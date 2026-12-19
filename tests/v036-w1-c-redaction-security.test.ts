import fs from "node:fs";
import http, { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import WsClient from "ws";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { registerAccountSecrets } from "../src/account-gateway/accountVault";
import { createGatewayRedactionExit } from "../src/account-gateway/gatewayRedactionExit";
import { McpVault } from "../src/account-gateway/mcpVault";
import { startGateway } from "../src/account-gateway/server";
import { GavelGate } from "../src/infra/gateway/gavelGate";
import * as workbench from "../src/cli/workbench";
import { readLocalCallerToken } from "../src/kernel/authStore";
import { runDoctorChecks } from "../src/kernel/doctor";
import { createNodeService } from "../src/kernel/modules/machinesNodes";
import { handle as handleMcpCall } from "../src/mcp/synMcpServer";
import { createRendererRedactionExit } from "../src/renderer/utils/redactionExit";
import {
  createRedactLineState,
  createRedactionExit,
  isPresignedUrl,
  isSensitiveKey,
  preserveTransportText,
  preserveTransportValue,
  redactSecrets,
  redactValue,
  registerRedactionSecretProvider,
  registerRedactionSecrets,
} from "../src/shared/redaction";
import { RemoteHttpError } from "../src/shared/remoteClient";
import { fixture } from "./kernelFixture";

function tempDir(prefix = "syn-v036-w1c-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pushAcrossEverySplit(
  factory: () => { push(chunk: string): string; flush(): string },
  sample: string,
  step: number,
): string {
  const stream = factory();
  let out = "";
  for (let i = 0; i < sample.length; i += step) {
    out += stream.push(sample.slice(i, i + step));
  }
  out += stream.flush();
  return out;
}

function rawHttpRequest(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("v0.3.6 W1-C: unified redaction (1 engine x 3 tiers x 4 exits) & 2 zero-friction security baselines", () => {
  it("keeps all legacy redaction exports backward-compatible", () => {
    expect(typeof redactSecrets).toBe("function");
    expect(typeof redactValue).toBe("function");
    expect(typeof createRedactLineState).toBe("function");
    expect(typeof isPresignedUrl).toBe("function");
    expect(preserveTransportText("keep-verbatim")).toBe("keep-verbatim");
    expect(preserveTransportValue({ a: 1 })).toEqual({ a: 1 });
    expect(isSensitiveKey("apiKey")).toBe(true);
    expect(isSensitiveKey("uploadToken")).toBe(false);
  });

  it("anti-example #07: all 4 exits block split sentinel secrets across chunk boundaries without corrupting code, IDs, or presigned URLs", () => {
    const sentinel = "vault_box_sentinel_w1c_9988776655";
    const providerSecret = "provider_cb_secret_w1c_4433221100";
    const gatewayVaultSecret = "gw_vault_only_secret_w1c_55667788";
    const skSecret = "sk-proj-0123456789abcdefghijklmnopqrstuvwxyz";
    const jwtSecret = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sigABCDEF123456";
    const pemSecret = "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBALeakedKeyDataLine123\n-----END RSA PRIVATE KEY-----";
    const presignedAws =
      "https://runwayml.s3.amazonaws.com/uploads/video.mp4?X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261201%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Security-Token=FQoGZXIvYXdzEBYaDKfakeSessionTokenValue&X-Amz-Signature=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const presignedSig =
      "https://uploads.example.com/pkg.tgz?sig=ExactSignature98765&token=PresignedBearerValue&Expires=1893456000";
    const codeSample =
      "const token = process.env.API_TOKEN; function check(password) { return password.length > 8; } const args = ['./sk-proj-notes', '--token', 'plain-arg'];";
    const ordinaryIds = {
      uuid: "eed7b95c-2dc2-4263-9362-1337793080da",
      uploadToken: "upload-tok-12345",
      nextPageToken: "page-2",
      runId: "run-991122",
      turnId: "turn-334455",
      callId: "call-667788",
    };

    const unreg1 = registerRedactionSecrets([sentinel]);
    const unreg2 = registerRedactionSecretProvider(() => [providerSecret]);
    registerAccountSecrets({ apiKey: gatewayVaultSecret });
    onTestFinished(() => {
      unreg1();
      unreg2();
    });

    const exits = [
      createGatewayRedactionExit(),
      createRedactionExit("kernel"),
      createRedactionExit("mcp-cli"),
      createRendererRedactionExit(),
    ];

    const samplePayload = [
      codeSample,
      `ids=${JSON.stringify(ordinaryIds)}`,
      `uploadUrl=${presignedAws}`,
      `dl=${presignedSig}`,
      `leak1=${sentinel}`,
      `leak2=${providerSecret}`,
      `leak3=${skSecret}`,
      `leak4=${jwtSecret}`,
      `leak5=${pemSecret}`,
    ].join("\n");

    for (const exit of exits) {
      for (const step of [1, 3, 5, 11]) {
        const bizOut = pushAcrossEverySplit(() => exit.createBusinessStream(), samplePayload, step);
        expect(bizOut).not.toContain(sentinel);
        expect(bizOut).not.toContain(providerSecret);
        expect(bizOut).not.toContain(skSecret);
        expect(bizOut).not.toContain(jwtSecret);
        expect(bizOut).not.toContain("MIIBOgIBAAJBALeakedKeyDataLine123");
        expect(bizOut).toContain(codeSample);
        expect(bizOut).toContain(ordinaryIds.uuid);
        expect(bizOut).toContain(ordinaryIds.uploadToken);
        expect(bizOut).toContain(presignedAws);
        expect(bizOut).toContain(presignedSig);

        const diagOut = pushAcrossEverySplit(() => exit.createDiagnosticStream(), samplePayload, step);
        expect(diagOut).not.toContain(sentinel);
        expect(diagOut).not.toContain(providerSecret);
        expect(diagOut).not.toContain(skSecret);
        expect(diagOut).not.toContain(jwtSecret);
        expect(diagOut).not.toContain("MIIBOgIBAAJBALeakedKeyDataLine123");
        expect(diagOut).toContain("https://runwayml.s3.amazonaws.com/uploads/video.mp4?");
        expect(diagOut).toContain("X-Amz-Signature=[REDACTED]");
        expect(diagOut).toContain("X-Amz-Credential=[REDACTED]");
        expect(diagOut).toContain("X-Amz-Security-Token=[REDACTED]");
        expect(diagOut).not.toContain("AKIAIOSFODNN7EXAMPLE");
        expect(diagOut).not.toContain("FQoGZXIvYXdzEBYaDKfakeSessionTokenValue");
        expect(diagOut).not.toContain("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
        expect(diagOut).toContain("https://uploads.example.com/pkg.tgz?");
        expect(diagOut).toContain("Expires=1893456000");
        expect(diagOut).toContain("sig=[REDACTED]");
        expect(diagOut).toContain("token=[REDACTED]");
        expect(diagOut).not.toContain("ExactSignature98765");
        expect(diagOut).not.toContain("PresignedBearerValue");
        expect(diagOut).toContain(ordinaryIds.runId);
        expect(diagOut).toContain(ordinaryIds.turnId);
        expect(diagOut).toContain(ordinaryIds.callId);
      }
    }

    // Gateway exit specifically catches secrets registered only inside accountVault/mcpVault across arbitrary splits
    const gwExit = exits[0];
    for (const step of [2, 5]) {
      const gwOut = pushAcrossEverySplit(
        () => gwExit.createBusinessStream(),
        `prefix ${gatewayVaultSecret} ${presignedSig} suffix`,
        step,
      );
      expect(gwOut).not.toContain(gatewayVaultSecret);
      expect(gwOut).toContain(presignedSig);
    }
  });

  it("Tier 1 diagnostic preserves HTTP error codes, model names, account aliases, and trace IDs; Tier 3 targeted preserves verbatim and drops to Tier 1", () => {
    const exit = createRedactionExit("kernel");
    const secret = "sk-proj-secretValue9876543210abcdef";
    const diagInput = {
      status: 429,
      code: "rate_limit_exceeded",
      model: "claude-sonnet-4-5",
      accountAlias: "work-primary",
      runId: "run-12345",
      turnId: "turn-67890",
      callId: "call-abcde",
      error: `HTTP 429 from claude-sonnet-4-5 (work-primary) Authorization: Bearer ${secret} runId=run-12345`,
    };
    const diag = exit.diagnosticValue(diagInput);
    expect(diag.status).toBe(429);
    expect(diag.code).toBe("rate_limit_exceeded");
    expect(diag.model).toBe("claude-sonnet-4-5");
    expect(diag.accountAlias).toBe("work-primary");
    expect(diag.runId).toBe("run-12345");
    expect(diag.turnId).toBe("turn-67890");
    expect(diag.callId).toBe("call-abcde");
    expect(diag.error).toContain("429");
    expect(diag.error).toContain("claude-sonnet-4-5");
    expect(diag.error).toContain("work-primary");
    expect(diag.error).toContain("runId=run-12345");
    expect(diag.error).not.toContain(secret);

    const targeted = exit.targeted({ authorization: `Bearer ${secret}`, status: 400, model: "gpt-5.2", callId: "call-99" }, "upstream");
    expect(targeted.unwrap().authorization).toBe(`Bearer ${secret}`);
    const copy = targeted.toDiagnosticCopy();
    expect(copy.authorization).toBe("[REDACTED]");
    expect(copy.status).toBe(400);
    expect(copy.model).toBe("gpt-5.2");
    expect(copy.callId).toBe("call-99");
  });

  it("synMcpServer.ts redacts BOTH tools/call success JSON (Tier 2) and errors (Tier 1) while keeping presigned URLs & code intact", async () => {
    const sentinel = "mcp_sentinel_secret_w1c_778899";
    const unreg = registerRedactionSecrets([sentinel]);
    onTestFinished(unreg);

    const presigned =
      "https://uploads.example.com/pkg.tgz?sig=ExactSignature98765&token=PresignedBearerValue&Expires=1893456000";
    const skSecret = "sk-proj-mcpleak0123456789abcdefghijk";
    const frames: Array<Record<string, unknown>> = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      for (const line of text.split("\n").filter(Boolean)) frames.push(JSON.parse(line));
      return true;
    }) as typeof process.stdout.write);

    const invokeSpy = vi.spyOn(workbench, "invoke");
    invokeSpy.mockResolvedValueOnce({
      uploadUrl: presigned,
      code: "const token = env.TOKEN;",
      leaked: `bad=${skSecret} and ${sentinel}`,
    });

    await handleMcpCall(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "kb_read", arguments: { path: "doc.md" } },
      }),
    );

    const okFrame = frames.find((f) => f.id === 1) as { result: { content: Array<{ text: string }> } };
    const okParsed = JSON.parse(okFrame.result.content[0].text);
    expect(okParsed.uploadUrl).toBe(presigned);
    expect(okParsed.code).toBe("const token = env.TOKEN;");
    expect(okParsed.leaked).not.toContain(skSecret);
    expect(okParsed.leaked).not.toContain(sentinel);
    expect(okParsed.leaked).toContain("[REDACTED]");

    invokeSpy.mockRejectedValueOnce(
      Object.assign(
        new RemoteHttpError(500, `HTTP 500 model=claude-opus-4-6 callId=call-1 secret=${sentinel}`),
        { code: "INTERNAL_ERROR" },
      ),
    );
    await handleMcpCall(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "kb_read", arguments: { path: "bad.md" } },
      }),
    );
    const errFrame = frames.find((f) => f.id === 2) as {
      result: { isError: boolean; structuredContent: { status: number; code: string; error: string } };
    };
    expect(errFrame.result.isError).toBe(true);
    expect(errFrame.result.structuredContent.status).toBe(500);
    expect(errFrame.result.structuredContent.code).toBe("INTERNAL_ERROR");
    expect(errFrame.result.structuredContent.error).toContain("claude-opus-4-6");
    expect(errFrame.result.structuredContent.error).toContain("call-1");
    expect(errFrame.result.structuredContent.error).not.toContain(sentinel);
  });

  it("kernel/server.ts redacts preSerialized + JSON (Tier 2) and errors (Tier 1), preserves targeted /api/tokens/issue (Tier 3), and enforces 18940 Host/Origin gate", async () => {
    const sentinel = "kernel_sentinel_secret_w1c_112233";
    const unreg = registerRedactionSecrets([sentinel]);
    onTestFinished(unreg);

    const f = await fixture();
    const port = Number(new URL(f.url).port);
    const presigned =
      "https://runwayml.s3.amazonaws.com/uploads/video.mp4?X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261201%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Security-Token=FQoGZXIvYXdzEBYaDKfakeSessionTokenValue&X-Amz-Signature=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const skSecret = "sk-proj-kernel0123456789abcdefghijk";

    // 1. preSerialized branch (GET /api/threads/:id) redacts secrets while keeping presigned URL verbatim
    const t = await f.thread();
    await f.message(t.threadId, `${presigned} :: secret=${skSecret} :: box=${sentinel}`);
    await f.done(t.threadId);
    const detail = await f.client.getThreadDetail(t.threadId);
    const detailText = JSON.stringify(detail);
    expect(detailText).toContain(presigned);
    expect(detailText).not.toContain(skSecret);
    expect(detailText).not.toContain(sentinel);

    // 2. Normal JSON branch (non-preSerialized) redacts secrets while keeping ordinary fields
    const projDir = tempDir("proj-");
    const proj = await f.client.createProject({ cwd: projDir, name: `proj-${sentinel}` });
    expect(proj.name).not.toContain(sentinel);
    expect(proj.name).toContain("[REDACTED]");

    // 3. Tier 3 targeted branch: /api/tokens/issue returns raw syn_remote_ token verbatim
    const remoteIssued = await f.client.issueToken({ caller: "remote", label: "paired-node" });
    expect(remoteIssued.token).toMatch(/^syn_remote_/);

    // 4. 18940 Host/Origin gate: blocks malicious cross-site/origin/DNS-rebinding with 403
    const badOrigin = await rawHttpRequest({
      port,
      method: "GET",
      path: "/api/health",
      headers: { host: `127.0.0.1:${port}`, origin: "https://evil.attacker.invalid" },
    });
    expect(badOrigin.status).toBe(403);

    const nullOrigin = await rawHttpRequest({
      port,
      method: "GET",
      path: "/api/health",
      headers: { host: `127.0.0.1:${port}`, origin: "null" },
    });
    expect(nullOrigin.status).toBe(403);

    const crossSite = await rawHttpRequest({
      port,
      method: "GET",
      path: "/api/health",
      headers: { host: `127.0.0.1:${port}`, "sec-fetch-site": "cross-site" },
    });
    expect(crossSite.status).toBe(403);

    const dnsRebindNoAuth = await rawHttpRequest({
      port,
      method: "GET",
      path: "/api/health",
      headers: { host: `evil.attacker.invalid:${port}` },
    });
    expect(dnsRebindNoAuth.status).toBe(403);

    // 5. Zero-friction pass-throughs: Electron file://, localhost UI, no-origin CLI/MCP, paired remote node with Bearer token, OAuth callback
    const electronFile = await rawHttpRequest({
      port,
      method: "GET",
      path: "/api/health",
      headers: { host: `127.0.0.1:${port}`, origin: "file://" },
    });
    expect(electronFile.status).toBe(200);

    const localUi = await rawHttpRequest({
      port,
      method: "GET",
      path: "/api/health",
      headers: { host: `127.0.0.1:${port}`, origin: "http://localhost:5173" },
    });
    expect(localUi.status).toBe(200);

    const pairedRemote = await rawHttpRequest({
      port,
      method: "GET",
      path: "/api/health",
      headers: {
        host: `100.64.10.5:${port}`,
        authorization: `Bearer ${remoteIssued.token}`,
      },
    });
    expect(pairedRemote.status).toBe(200);

    const oauthCallback = await rawHttpRequest({
      port,
      method: "GET",
      path: "/api/mcp/oauth/callback?code=ok",
      headers: { host: `127.0.0.1:${port}`, "sec-fetch-site": "cross-site", origin: "https://idp.example.com" },
    });
    expect(oauthCallback.status).not.toBe(403);

    // 6. P0-1: /ws upgrade allows packaged/dev Electron (sec-fetch-site: cross-site + file:// / localhost:5173) locally and remotely with valid WS ticket, while blocking evil Origin & unauthenticated non-loopback
    const issueWsTicket = async (token: string) => {
      const res = await fetch(`${f.url}/api/ws-ticket`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { ticket: string }).ticket;
    };
    const connectWs = (ticket: string, headers: Record<string, string>) =>
      new Promise<void>((resolve, reject) => {
        const ws = new WsClient(`ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(ticket)}`, { headers });
        ws.once("open", () => {
          ws.close();
          resolve();
        });
        ws.once("error", reject);
        ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode ?? 0}`)));
      });

    const localWsTicket = await issueWsTicket(readLocalCallerToken(f.dataDir, "desktop")!);
    await expect(
      connectWs(localWsTicket, {
        host: `127.0.0.1:${port}`,
        origin: "file://",
        "sec-fetch-site": "cross-site",
      }),
    ).resolves.toBeUndefined();

    const devUiWsTicket = await issueWsTicket(readLocalCallerToken(f.dataDir, "desktop")!);
    await expect(
      connectWs(devUiWsTicket, {
        host: `127.0.0.1:${port}`,
        origin: "http://localhost:5173",
        "sec-fetch-site": "cross-site",
      }),
    ).resolves.toBeUndefined();

    const remoteWsTicket = await issueWsTicket(remoteIssued.token);
    await expect(
      connectWs(remoteWsTicket, {
        host: `100.64.10.5:${port}`,
        origin: "file://",
        "sec-fetch-site": "cross-site",
      }),
    ).resolves.toBeUndefined();

    const evilWsTicket = await issueWsTicket(remoteIssued.token);
    await expect(
      connectWs(evilWsTicket, {
        host: `127.0.0.1:${port}`,
        origin: "https://evil.attacker.invalid",
        "sec-fetch-site": "cross-site",
      }),
    ).rejects.toThrow();

    await expect(
      connectWs("forged-non-existent-ticket", {
        host: `100.64.10.5:${port}`,
        origin: "file://",
        "sec-fetch-site": "cross-site",
      }),
    ).rejects.toThrow();
  });

  it("P1-1: /btw preserves unregistered sk-test-* examples while masking registered secret-box values & syn_* tokens; McpVault provider blocks across all exits", async () => {
    const vaultSentinel = "vault_btw_sentinel_w1c_99887766";
    const synInternalTok = "syn_desktop_leak_w1c_abcdef123456";
    const exampleSk = "sk-test-" + "a".repeat(40);
    const unregSentinel = registerRedactionSecrets([vaultSentinel]);
    onTestFinished(unregSentinel);

    // McpVault unsealed secrets feed into global redaction across exits
    const mcpVaultDir = tempDir("syn-mcpvault-w1c-");
    const mcpVault = new McpVault(mcpVaultDir);
    const mcpHeaderSecret = "mcp_vault_header_secret_w1c_554433";
    const mcpEnvSecret = "mcp_vault_env_secret_w1c_998877";
    mcpVault.update("svc-vault-w1c", {
      headers: { Authorization: `Bearer ${mcpHeaderSecret}` },
      env: { SERVICE_API_KEY: mcpEnvSecret },
    });
    expect(createRedactionExit("kernel").businessText(`hdr=${mcpHeaderSecret} env=${mcpEnvSecret}`)).toBe(
      "hdr=[REDACTED] env=[REDACTED]",
    );
    expect(createRendererRedactionExit().businessText(`hdr=${mcpHeaderSecret}`)).toBe("hdr=[REDACTED]");

    const gwServer = createServer(async (req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "mock" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: `example=${exampleSk} box=${vaultSentinel} mcp=${mcpHeaderSecret} tok=${synInternalTok}`,
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    gwServer.listen(0, "127.0.0.1");
    await once(gwServer, "listening");
    onTestFinished(() => new Promise<void>((resolve) => gwServer.close(() => resolve())));
    const gwPort = (gwServer.address() as { port: number }).port;
    vi.stubEnv("SYN_OWN_GATEWAY_URL", `http://127.0.0.1:${gwPort}`);

    const f = await fixture();
    const t = await f.thread();
    const desktopToken = readLocalCallerToken(f.dataDir, "desktop")!;
    const btwRes = await fetch(`${f.url}/api/threads/${t.threadId}/btw`, {
      method: "POST",
      headers: { authorization: `Bearer ${desktopToken}`, "content-type": "application/json" },
      body: JSON.stringify({ question: `检查 ${exampleSk}` }),
    });
    expect(btwRes.status).toBe(200);
    const btwBody = (await btwRes.json()) as { answer: string };
    expect(btwBody.answer).toContain(exampleSk);
    expect(btwBody.answer).not.toContain(vaultSentinel);
    expect(btwBody.answer).not.toContain(mcpHeaderSecret);
    expect(btwBody.answer).not.toContain(synInternalTok);
    expect(btwBody.answer).toContain("[REDACTED]");
  });

  it("baseline #2: tightens 428 gavel gates in router.ts & mcpRoutes.ts without breaking normal archive/trash or desktop flows", async () => {
    const legacyToken = randomUUID();
    const f = await fixture({ authToken: legacyToken });
    const { projectId } = await f.project();
    const desktopToken = readLocalCallerToken(f.dataDir, "desktop")!;
    const mcpToken = readLocalCallerToken(f.dataDir, "mcp")!;
    const remoteToken = (await f.client.issueToken({ caller: "remote", label: "peer" })).token;

    // 1. Archive (update_thread archived: true) stays zero-friction for desktop and remote direct routes
    const tArchive = await f.client.createThread({ projectId, entryId: "mock", title: "archive-me" });
    const archiveRes = await fetch(`${f.url}/api/threads/${tArchive.threadId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${remoteToken}`, "content-type": "application/json" },
      body: JSON.stringify({ archived: true }),
    });
    expect(archiveRes.status).toBe(200);

    // 2. threads.delete / delete_thread: remote and mcp callers hit 428 destructive_delete
    const tDelete = await f.client.createThread({ projectId, entryId: "mock", title: "delete-guard" });
    for (const tok of [remoteToken, mcpToken]) {
      const res = await fetch(`${f.url}/api/threads/${tDelete.threadId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${tok}` },
      });
      expect(res.status).toBe(428);
      expect(await res.json()).toMatchObject({ code: "GAVEL_REQUIRED", ticket: { category: "destructive_delete" } });
    }

    // Desktop direct DELETE /api/threads/:id succeeds cleanly (trash move)
    const desktopDel = await fetch(`${f.url}/api/threads/${tDelete.threadId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${desktopToken}` },
    });
    expect(desktopDel.status).toBe(200);

    // 3. gateway_account_reset_quota: remote, legacy, and non-direct capability invoke hit 428 spend_or_billing
    const viaCapability = await fetch(`${f.url}/api/capabilities/gateway_account_reset_quota/invoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${desktopToken}`, "content-type": "application/json" },
      body: JSON.stringify({ input: { agent: "codex", email: "user@example.com", cardId: "card-1" } }),
    });
    expect(viaCapability.status).toBe(428);
    expect(await viaCapability.json()).toMatchObject({ code: "GAVEL_REQUIRED", ticket: { category: "spend_or_billing" } });
    for (const tok of [remoteToken, legacyToken]) {
      const res = await fetch(`${f.url}/api/gateway/accounts/reset-quota`, {
        method: "POST",
        headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
        body: JSON.stringify({ agent: "codex", email: "user@example.com", cardId: "card-1" }),
      });
      expect(res.status).toBe(428);
      expect(await res.json()).toMatchObject({ code: "GAVEL_REQUIRED", ticket: { category: "spend_or_billing" } });
    }

    // 4. mcpRoutes.ts: DELETE /api/mcp/services/:id requires 428 confirmation and rejects cross-site browser requests
    const gwRoot = tempDir("syn-v036-gw-");
    const gw = await startGateway({ stateDir: gwRoot, configHome: gwRoot, lennyHome: gwRoot, port: 0, mcpPort: 0, onLog() {} });
    onTestFinished(() => gw.close());
    const gwBase = `http://127.0.0.1:${gw.port}`;
    const mcpBase = `http://127.0.0.1:${gw.mcpPort}`;
    const { storageId } = (await (await fetch(`${gwBase}/status`)).json()) as { storageId: string };
    expect(
      (
        await fetch(`${mcpBase}/api/mcp/services`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "svc-w1c",
            transport: "stdio",
            command: process.execPath,
            args: ["-e", "process.exit(0)"],
          }),
        })
      ).status,
    ).toBe(201);

    expect((await fetch(`${mcpBase}/api/mcp/services/svc-w1c`, { method: "DELETE" })).status).toBe(428);
    // Forged UUID in x-gavel-ticket MUST be rejected with 409/428
    const forgedDel = await fetch(`${mcpBase}/api/mcp/services/svc-w1c`, {
      method: "DELETE",
      headers: { "x-gavel-ticket": "00000000-0000-0000-0000-000000000000" },
    });
    expect([409, 428]).toContain(forgedDel.status);

    // Issue real ticket via 428, reject unconfirmed pending ticket, confirm via GavelGate, allow once, then reject reuse!
    const challengeRes = await fetch(`${mcpBase}/api/mcp/services/svc-w1c`, { method: "DELETE" });
    expect(challengeRes.status).toBe(428);
    const challengeBody = (await challengeRes.json()) as { ticket?: { id: string } };
    const ticketId = challengeBody.ticket!.id;
    expect(
      (
        await fetch(`${mcpBase}/api/mcp/services/svc-w1c`, {
          method: "DELETE",
          headers: { "x-gavel-ticket": ticketId },
        })
      ).status,
    ).toBe(409);

    new GavelGate(gwRoot).confirmTicket(ticketId, "w1c-tester");
    expect(
      (
        await fetch(`${mcpBase}/api/mcp/services/svc-w1c`, {
          method: "DELETE",
          headers: { "x-gavel-ticket": ticketId },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${mcpBase}/api/mcp/services/svc-w1c`, {
          method: "DELETE",
          headers: { "x-gavel-ticket": ticketId },
        })
      ).status,
    ).toBe(409);

    // Re-create svc-w1c2 to verify confirmHeader + storageId flow still passes cleanly
    expect(
      (
        await fetch(`${mcpBase}/api/mcp/services`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "svc-w1c2",
            transport: "stdio",
            command: process.execPath,
            args: ["-e", "process.exit(0)"],
          }),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await fetch(`${mcpBase}/api/mcp/services/svc-w1c2`, {
          method: "DELETE",
          headers: { "sec-fetch-site": "cross-site", "x-syn-storage-id": storageId, "x-syn-mcp-confirm": "1" },
        })
      ).status,
    ).toBe(403);
    const deleted = await fetch(`${mcpBase}/api/mcp/services/svc-w1c2`, {
      method: "DELETE",
      headers: { "x-syn-storage-id": storageId, "x-syn-mcp-confirm": "1" },
    });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });
  });

  it("cross-machine /api/health probes in machinesNodes and doctor send Bearer token for non-loopback peers", async () => {
    const receivedAuth: string[] = [];
    const peerToken = "paired-peer-secret-token";
    const srv = http.createServer((req, res) => {
      const auth = req.headers.authorization ?? "";
      receivedAuth.push(`${req.url}:${auth}`);
      if (auth !== `Bearer ${peerToken}`) {
        res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "Invalid origin" }));
        return;
      }
      if (req.url === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            ok: true,
            version: "0.3.6",
            activeVersion: "0.3.6",
            dbSchemaVersion: 1,
            pid: 1234,
            epoch: "e1",
            seq: 1,
            uptimeMs: 100,
            protocolVersion: 1,
            machine: { machineId: "mac-peer", displayName: "Mac", osKind: "mac", hostname: "mac.local" },
          }),
        );
        return;
      }
      if (req.url === "/api/modules") {
        res.writeHead(200, { "content-type": "application/json" }).end("[]");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    onTestFinished(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const port = (srv.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-remote-health-auth-"));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));

    // 1. machinesNodes.createNodeService sends Bearer token on /api/health
    const prober = createNodeService(
      dir,
      { machineId: "local-wsl", displayName: "WSL", osKind: "wsl", hostname: "wsl" },
      () => baseUrl,
    );
    const probeRes = await prober.nodeStatus([
      { nodeId: "peer-mac", label: "Mac", baseUrl, token: peerToken, isLocal: false },
    ]);
    expect(probeRes.nodes[0]?.online).toBe(true);
    expect(probeRes.nodes[0]?.version).toBe("0.3.6");
    expect(receivedAuth).toContain(`/api/health:Bearer ${peerToken}`);

    // 2. doctor.runDoctorChecks sends Bearer token on bridgeEndpoints /api/health
    receivedAuth.length = 0;
    const report = await runDoctorChecks({
      dataDir: dir,
      kernelUrl: baseUrl,
      bridgeEndpoints: [{ label: "Mac", baseUrl, token: peerToken }],
      force: true,
      fast: false,
    });
    const bridgeCheck = report.checks.find((c) => c.id === "bridge_e2e");
    expect(bridgeCheck?.status).toBe("ok");
    expect(receivedAuth).toContain(`/api/health:Bearer ${peerToken}`);
  });
});
