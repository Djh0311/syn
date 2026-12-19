import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BROWSER_ACT_HTTP_TIMEOUT_MS } from "../shared/remoteClientTimeout";
import { runBrowserCli } from "./browserCli";

describe("browserCli", () => {
  it("obeys L4 boundary with zero kernel/main/renderer imports", () => {
    const src = fs.readFileSync(path.resolve("src/cli/browserCli.ts"), "utf8");
    expect(src).not.toMatch(/\.\.\/kernel\//);
    expect(src).not.toMatch(/\.\.\/main\//);
    expect(src).not.toMatch(/\.\.\/renderer\//);
    expect(src).not.toMatch(/\.\.\/account-gateway\//);
  });

  it("invokes browser_inspect with --space --diff --since --screenshot --json", async () => {
    const calls: { url: string; body: unknown; auth?: string }[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? "{}")),
        auth: (init?.headers as Record<string, string>)?.authorization,
      });
      return new Response(
        JSON.stringify({
          idempotentReplay: false,
          result: {
            ok: true,
            spaceId: "social",
            url: "https://example.org",
            title: "Org",
            controlMode: "ai",
            snapshotId: "snap-2",
            baseSnapshotId: "snap-1",
            isDiff: true,
            elements: [{ ref: "@1", role: "link", tag: "a", name: "Docs" }],
            textExcerpt: "Org docs",
            timestamp: "2026-12-09T00:00:00.000Z",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const out: string[] = [];
    const err: string[] = [];
    const code = await runBrowserCli(
      ["inspect", "--space", "social", "--diff", "--since", "snap-1", "--screenshot", "--json"],
      {
        baseUrl: "http://127.0.0.1:18940",
        token: "tok-1",
        fetchImpl: fetchMock,
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
      },
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(calls[0].url).toBe("http://127.0.0.1:18940/api/capabilities/browser_inspect/invoke");
    expect(calls[0].auth).toBe("Bearer tok-1");
    expect(calls[0].body).toEqual({
      input: {
        spaceId: "social",
        mode: "diff",
        sinceSnapshotId: "snap-1",
        includeScreenshot: true,
      },
    });
    expect(JSON.parse(out[0])).toMatchObject({ snapshotId: "snap-2", isDiff: true });
  });

  it("invokes browser_act with --steps-json and convenience flags (--url, --click, --type, --idempotency-key)", async () => {
    const bodies: unknown[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(
        JSON.stringify({
          idempotentReplay: false,
          result: {
            ok: true,
            spaceId: "dev",
            actionReceiptId: "rcpt-1",
            receipts: [],
            url: "https://github.com",
            title: "GitHub",
            controlMode: "ai",
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const out: string[] = [];
    const code = await runBrowserCli(
      [
        "act",
        "--space",
        "dev",
        "--url",
        "https://github.com",
        "--click",
        "@3",
        "--ref",
        "@4",
        "--type",
        "syn",
        "--idempotency-key",
        "idem-42",
      ],
      {
        baseUrl: "http://127.0.0.1:18940",
        token: "tok-2",
        fetchImpl: fetchMock,
        stdout: (s) => out.push(s),
        stderr: () => {},
      },
    );

    expect(code).toBe(0);
    expect(bodies[0]).toEqual({
      input: {
        spaceId: "dev",
        steps: [
          { type: "navigate", url: "https://github.com" },
          { type: "click", ref: "@3" },
          { type: "type", ref: "@4", text: "syn" },
        ],
        idempotencyKey: "idem-42",
      },
      idempotencyKey: "idem-42",
    });

    const jsonStepsCode = await runBrowserCli(
      ["act", "--steps-json", JSON.stringify([{ type: "reload" }]), "--json"],
      {
        baseUrl: "http://127.0.0.1:18940",
        token: "tok-2",
        fetchImpl: fetchMock,
        stdout: (s) => out.push(s),
        stderr: () => {},
      },
    );
    expect(jsonStepsCode).toBe(0);
    expect(bodies[1]).toEqual({
      input: { steps: [{ type: "reload" }] },
    });
  });

  it("returns exit code 1 with clear error message on missing steps or HTTP failure", async () => {
    const err: string[] = [];
    const code1 = await runBrowserCli(["act"], {
      stdout: () => {},
      stderr: (s) => err.push(s),
    });
    expect(code1).toBe(1);
    expect(err[0]).toMatch(/需要至少一个操作步骤/);

    const failFetch = vi.fn(async () => new Response(JSON.stringify({ error: "无在线桌面端" }), { status: 503 })) as unknown as typeof fetch;
    const code2 = await runBrowserCli(["inspect"], {
      baseUrl: "http://127.0.0.1:18940",
      fetchImpl: failFetch,
      stdout: () => {},
      stderr: (s) => err.push(s),
    });
    expect(code2).toBe(1);
    expect(err[1]).toContain("无在线桌面端");
  });

  it("uses 120s default HTTP timeout and never leaks local cli caller token to non-loopback remote URLs (R2-B05 / B10)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-browser-cli-"));
    const prevAuthEnv = process.env.SYN_V2_AUTH_TOKEN;
    delete process.env.SYN_V2_AUTH_TOKEN;
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const observedAuth: Array<{ url: string; auth?: string }> = [];

    try {
      fs.writeFileSync(
        path.join(tmpDir, "auth.json"),
        JSON.stringify({ activeTokens: ["local-cli-secret-token"], revokedTokens: [] }),
      );
      const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        observedAuth.push({
          url: String(url),
          auth: (init?.headers as Record<string, string>)?.authorization,
        });
        return new Response(
          JSON.stringify({
            result: {
              ok: true,
              spaceId: "research",
              url: "https://example.com",
              title: "Example",
              controlMode: "ai",
              snapshotId: "snap-1",
              isDiff: false,
              elements: [],
              textExcerpt: "ok",
              timestamp: "2026-12-16T00:00:00.000Z",
            },
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;

      // 1. Loopback URL uses local cli token + 120s timeout
      const localCode = await runBrowserCli(["inspect", "--json"], {
        baseUrl: "http://127.0.0.1:18940",
        dataDir: tmpDir,
        fetchImpl: fetchMock,
        stdout: () => {},
        stderr: () => {},
      });
      expect(localCode).toBe(0);
      expect(BROWSER_ACT_HTTP_TIMEOUT_MS).toBe(120_000);
      expect(timeoutSpy).toHaveBeenCalledWith(120_000);
      expect(observedAuth[0]?.auth).toBe("Bearer local-cli-secret-token");

      // 2. Non-loopback remote URL without explicit token MUST NOT leak local cli token
      const remoteCode = await runBrowserCli(["inspect", "--kernel-url", "https://remote-kernel.example.com", "--json"], {
        dataDir: tmpDir,
        fetchImpl: fetchMock,
        stdout: () => {},
        stderr: () => {},
      });
      expect(remoteCode).toBe(0);
      expect(observedAuth[1]?.url).toBe("https://remote-kernel.example.com/api/capabilities/browser_inspect/invoke");
      expect(observedAuth[1]?.auth).toBeUndefined();

      // 3. B10: Even when SYN_V2_AUTH_TOKEN is actively set in process.env, non-loopback --kernel-url without --token MUST NOT leak it
      process.env.SYN_V2_AUTH_TOKEN = "local-env-secret";
      const envRemoteCode = await runBrowserCli(
        ["inspect", "--kernel-url", "https://remote.example.test:18940", "--json"],
        {
          dataDir: tmpDir,
          fetchImpl: fetchMock,
          stdout: () => {},
          stderr: () => {},
        },
      );
      expect(envRemoteCode).toBe(0);
      expect(observedAuth[2]?.url).toBe("https://remote.example.test:18940/api/capabilities/browser_inspect/invoke");
      expect(observedAuth[2]?.auth).toBeUndefined();

      // Loopback target MAY still consume SYN_V2_AUTH_TOKEN when no explicit --token is supplied
      const envLocalCode = await runBrowserCli(["inspect", "--kernel-url", "http://127.0.0.1:18940", "--json"], {
        dataDir: tmpDir,
        fetchImpl: fetchMock,
        stdout: () => {},
        stderr: () => {},
      });
      expect(envLocalCode).toBe(0);
      expect(observedAuth[3]?.auth).toBe("Bearer local-env-secret");
    } finally {
      timeoutSpy.mockRestore();
      if (prevAuthEnv !== undefined) process.env.SYN_V2_AUTH_TOKEN = prevAuthEnv;
      else delete process.env.SYN_V2_AUTH_TOKEN;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
