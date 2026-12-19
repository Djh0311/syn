import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLocalCallerToken } from "../infra/localCallerToken";
import { createOAuthRelayManager, validateOAuthRelayCompletePath, validateOAuthRelayTarget } from "./oauthRelay";
import { formatProxyTransportError, proxyTimeoutMs } from "./proxyTimeout";

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.2.7 S1-A Electron main process contracts", () => {
  it("F-032: has zero L4->L3 kernel imports in main.ts and spotlightWindow.ts", () => {
    const mainSrc = fs.readFileSync(path.resolve("src/main/main.ts"), "utf8");
    const spotlightSrc = fs.readFileSync(path.resolve("src/main/spotlightWindow.ts"), "utf8");
    expect(mainSrc).not.toMatch(/\.\.\/kernel\//);
    expect(spotlightSrc).not.toMatch(/\.\.\/kernel\//);
    expect(mainSrc).toContain("localCallerToken");
    expect(mainSrc).toContain("oauthRelay");
  });

  it("F-032: reads sealed v2 local caller tokens and falls back to v1 without authStore", () => {
    const dir = makeTempDir("syn-s1a-token-");
    const machineId = "machine-s1a-test-id";
    const sealBytes = randomBytes(32);
    fs.writeFileSync(path.join(dir, "machine.json"), JSON.stringify({ machineId }));
    fs.writeFileSync(path.join(dir, "auth.seal"), sealBytes);

    const rawToken = "syn_desktop_secret_token_v2";
    const salt = randomBytes(16).toString("hex");
    const hash = createHmac("sha256", Buffer.from(salt, "hex")).update(rawToken).digest("hex");
    const key = createHmac("sha256", sealBytes).update(machineId).digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from("desktop"));
    const ciphertext = Buffer.concat([cipher.update(rawToken, "utf8"), cipher.final()]).toString("base64");
    const tag = cipher.getAuthTag().toString("base64");

    fs.writeFileSync(
      path.join(dir, "auth.json"),
      JSON.stringify({
        version: 2,
        tokens: [
          {
            id: "tok-1",
            caller: "desktop",
            label: "desktop",
            prefix: rawToken.slice(0, 8),
            salt,
            hash,
            createdAt: new Date().toISOString(),
          },
        ],
        localSealed: {
          desktop: {
            alg: "aes-256-gcm",
            iv: iv.toString("base64"),
            tag,
            ciphertext,
          },
        },
      }),
    );

    expect(readLocalCallerToken(dir, "desktop")).toBe(rawToken);
    expect(readLocalCallerToken(dir, "cli")).toBeNull();

    // Revoked token is rejected
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf8"));
    parsed.tokens[0].revokedAt = new Date().toISOString();
    fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify(parsed));
    expect(readLocalCallerToken(dir, "desktop")).toBeNull();

    // Legacy v1 fallback works cleanly
    fs.writeFileSync(
      path.join(dir, "auth.json"),
      JSON.stringify({
        activeTokens: ["legacy-revoked", "legacy-active"],
        revokedTokens: ["legacy-revoked"],
      }),
    );
    expect(readLocalCallerToken(dir, "desktop")).toBe("legacy-active");
  });

  it("F-076: preserves status, timeout reason, and errorEnvelope codes in proxy transport errors", () => {
    expect(proxyTimeoutMs("GET", "/api/events")).toBeGreaterThanOrEqual(60_000);
    expect(proxyTimeoutMs("GET", "/api/health")).toBeGreaterThanOrEqual(5_000);

    const aborted = formatProxyTransportError(new DOMException("aborted", "AbortError"), true);
    expect(aborted).toMatchObject({ status: 499, cancelled: true });

    const timeoutErr = formatProxyTransportError(new DOMException("timed out", "TimeoutError"), false);
    expect(timeoutErr).toMatchObject({ status: 504 });
    const timeoutBody = JSON.parse((timeoutErr as { bodyText: string }).bodyText);
    expect(timeoutBody.code).toBe("gateway_timeout");
    expect(timeoutBody.errorEnvelope.category).toBe("timeout");
    expect(timeoutBody.error).toBeTruthy();

    const etimedout = Object.assign(new Error("connect ETIMEDOUT 10.0.0.2:443"), {
      cause: { code: "ETIMEDOUT" },
    });
    const etimedoutRes = formatProxyTransportError(etimedout, false);
    expect(etimedoutRes).toMatchObject({ status: 504 });

    const refused = Object.assign(new Error("fetch failed"), {
      cause: { code: "ECONNREFUSED" },
    });
    const refusedRes = formatProxyTransportError(refused, false);
    expect(refusedRes).toMatchObject({ status: 502 });
    const refusedBody = JSON.parse((refusedRes as { bodyText: string }).bodyText);
    expect(refusedBody.error).toContain("ECONNREFUSED");
    expect(refusedBody.code).toBe("ECONNREFUSED");
    expect(refusedBody.errorEnvelope.category).toBe("network");
  });

  it("F-029: relays AGY, Codex, and MCP cross-machine OAuth callbacks, rejects mismatched state, and supports bind/cancel", async () => {
    const received: Array<{ path: string; auth: string | undefined; body: Record<string, unknown> }> = [];
    const upstream = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      received.push({
        path: req.url ?? "",
        auth: req.headers.authorization,
        body,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, relayedPath: req.url }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const upstreamPort = (upstream.address() as { port: number }).port;
    const nodeBaseUrl = `http://127.0.0.1:${upstreamPort}`;
    const mgr = createOAuthRelayManager();

    try {
      // 1. AGY relay with state validation
      const agy = await mgr.start({
        kind: "account",
        provider: "agy",
        nodeBaseUrl,
        completePath: "/api/accounts/login/sess-agy/complete",
        authToken: "node-bearer-1",
        expectedState: "state-agy-1",
        relayToken: "relay-tok-1",
      });
      expect(agy.callbackUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth2callback$/);

      const badState = await fetch(`${agy.callbackUrl}?code=bad&state=wrong-state`);
      expect(badState.status).toBe(400);
      expect(received).toHaveLength(0);

      // MF-2: ?error=access_denied without matching state must return 400 and keep relay server alive
      const badStateErr = await fetch(`${agy.callbackUrl}?error=access_denied`);
      expect(badStateErr.status).toBe(400);
      expect(received).toHaveLength(0);

      const okAgy = await fetch(`${agy.callbackUrl}?code=agy-code&state=state-agy-1`);
      expect(okAgy.status).toBe(200);
      const agyResult = await mgr.waitForResult(agy.relayId);
      expect(agyResult).toMatchObject({ ok: true, status: 200 });
      expect(received[0]).toEqual({
        path: "/api/accounts/login/sess-agy/complete",
        auth: "Bearer node-bearer-1",
        body: { code: "agy-code", state: "state-agy-1", relayToken: "relay-tok-1" },
      });

      // 2. Codex localhost relay + dynamic bind()
      const codex = await mgr.start({
        kind: "account",
        provider: "codex",
        nodeBaseUrl,
        completePath: "/api/accounts/login/pending/complete",
      });
      expect(codex.callbackUrl).toMatch(/^http:\/\/localhost:\d+\/auth\/callback$/);
      mgr.bind(codex.relayId, {
        completePath: "/api/accounts/login/sess-codex/complete",
        expectedState: "state-codex",
        relayToken: "relay-codex",
      });
      const okCodex = await fetch(`${codex.callbackUrl.replace("localhost", "127.0.0.1")}?code=codex-code&state=state-codex`);
      expect(okCodex.status).toBe(200);
      expect(await mgr.waitForResult(codex.relayId)).toMatchObject({ ok: true, status: 200 });
      expect(received[1]).toEqual({
        path: "/api/accounts/login/sess-codex/complete",
        auth: undefined,
        body: { code: "codex-code", state: "state-codex", relayToken: "relay-codex" },
      });

      // 3. MCP relay + cancel
      const mcp = await mgr.start({
        kind: "mcp",
        nodeBaseUrl,
        completePath: "/api/mcp/oauth/complete",
      });
      expect(mcp.callbackUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
      mgr.cancel(mcp.relayId);
      expect(await mgr.waitForResult(mcp.relayId)).toMatchObject({ ok: false, status: 499 });

      // MF-2: completePath & node origin SSRF protection
      expect(() => validateOAuthRelayCompletePath("//evil.example.com/steal")).toThrow();
      expect(() =>
        validateOAuthRelayTarget({
          nodeBaseUrl: "http://127.0.0.1:18940",
          completePath: "//evil.example.com/steal",
          localOrigin: "http://127.0.0.1:18940",
        }),
      ).toThrow();
      expect(() =>
        validateOAuthRelayTarget({
          nodeBaseUrl: "https://evil.example.com",
          completePath: "/api/mcp/gateway/oauth-complete",
          localOrigin: "http://127.0.0.1:18940",
          configuredNodeUrls: ["https://paired.example.ts.net"],
        }),
      ).toThrow();
      expect(
        validateOAuthRelayTarget({
          nodeBaseUrl: "https://paired.example.ts.net/extra",
          completePath: "/api/gateway/accounts/login/sess-1/complete",
          localOrigin: "http://127.0.0.1:18940",
          configuredNodeUrls: ["https://paired.example.ts.net"],
        }),
      ).toEqual({
        nodeOrigin: "https://paired.example.ts.net",
        completePath: "/api/gateway/accounts/login/sess-1/complete",
      });
    } finally {
      mgr.closeAll();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
