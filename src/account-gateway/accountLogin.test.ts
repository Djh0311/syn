import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startGateway } from "./server";
import { discoverLocalCliCredentials, importCredentialFiles } from "./cliDiscovery";
import { AccountVault } from "./accountVault";
import { loadRenewalOwnershipPolicy, resolveAccountRenewalOwner } from "../shared/renewalOwnership";
import { GatewayService } from "../kernel/gateway/gatewayService";

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempDir(prefix = "syn-login-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function fakeJwt(payload: Record<string, unknown>) {
  const head = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${head}.${body}.sig`;
}

afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()!();
    } catch {
      // ignore cleanup errors
    }
  }
  while (temps.length) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("own gateway native login, plugin OAuth, CLI discovery & safe import", () => {
  it("runs AGY & Codex native OAuth loopback flows in pure own mode without legacyAdmin", async () => {
    const dir = tempDir();
    const tokenServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const params = new URLSearchParams(body);
        const code = params.get("code");
        if (req.url === "/agy/token" && code === "agy-code-123") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: "test-agy-access-token",
              refresh_token: "1//fake-agy-refresh",
              id_token: fakeJwt({ email: "native-agy@example.test", exp: Math.floor(Date.now() / 1000) + 3600 }),
              expires_in: 3600,
            }),
          );
          return;
        }
        if (req.url === "/codex/token" && code === "codex-code-456") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: fakeJwt({ email: "native-codex@example.test", exp: Math.floor(Date.now() / 1000) + 3600 }),
              refresh_token: "rt_fake_codex_refresh_token",
              id_token: fakeJwt({
                email: "native-codex@example.test",
                "https://api.openai.com/auth": { chatgpt_account_id: "acct_codex_99" },
              }),
              expires_in: 3600,
            }),
          );
          return;
        }
        if (req.url === "/agy/quota") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ plan: "ultra", models: { "gemini-4-neon": { quotaInfo: { remainingFraction: 0.9 } } } }));
          return;
        }
        if (req.url === "/codex/usage") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ plan_type: "plus", rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 18000 } } }));
          return;
        }
        res.writeHead(400).end(JSON.stringify({ error: "invalid_grant" }));
      });
    });
    await new Promise<void>((r) => tokenServer.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => tokenServer.close(() => r())));
    const tokAddr = tokenServer.address();
    if (!tokAddr || typeof tokAddr === "string") throw new Error("bad tokenServer addr");
    const tokBase = `http://127.0.0.1:${tokAddr.port}`;

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: dir,
      SYN_SECRET_STORE: "file",
      SYN_AGY_OAUTH_CLIENT_ID: "test-agy-client-id",
      SYN_AGY_OAUTH_CLIENT_SECRET: "test-agy-client-secret",
      SYN_AGY_AUTH_URL: "https://accounts.google.com/o/oauth2/v2/auth",
      SYN_AGY_OAUTH_URL: `${tokBase}/agy/token`,
      SYN_AGY_QUOTA_URL: `${tokBase}/agy/quota`,
      SYN_CODEX_AUTH_URL: "https://auth.openai.com/oauth/authorize",
      SYN_CODEX_OAUTH_URL: `${tokBase}/codex/token`,
      SYN_CODEX_USAGE_URL: `${tokBase}/codex/usage`,
      SYN_CODEX_CALLBACK_PORT: "0",
    };

    const gw = await startGateway({
      dataDir: dir,
      stateDir: path.join(dir, "account-gateway"),
      lennyHome: dir,
      configHome: dir,
      port: 0,
      mcpPort: 0,
      nativeEnv: env,
    });
    cleanups.push(() => gw.close());

    vi.stubEnv("SYN_OWN_GATEWAY_URL", `http://127.0.0.1:${gw.port}`);
    vi.stubEnv("SYN_OWN_MCP_URL", `http://127.0.0.1:${gw.mcpPort}`);
    cleanups.push(() => { vi.unstubAllEnvs(); });
    const service = new GatewayService({
      backend: "own",
      machine: { machineId: "m1", displayName: "M1", osKind: "linux", hostname: "h" },
      dataDir: dir,
      claudeStatusProvider: () => ({ loggedIn: false }),
    });

    // 1. AGY native OAuth start -> callback -> completed -> persisted in vault
    const agyStart = await service.accountAdmin.accountAction("login", {
      agent: "antigravity",
      email: "native-agy@example.test",
    });
    expect("sessionId" in agyStart && agyStart.state).toBe("running");
    if (!("sessionId" in agyStart)) throw new Error("expected login session");
    const agyAuthUrl = new URL(agyStart.url!);
    expect(agyAuthUrl.origin).toBe("https://accounts.google.com");
    expect(agyAuthUrl.searchParams.get("login_hint")).toBe("native-agy@example.test");
    const agyCb = new URL(agyAuthUrl.searchParams.get("redirect_uri")!);
    agyCb.searchParams.set("state", agyAuthUrl.searchParams.get("state")!);
    agyCb.searchParams.set("code", "agy-code-123");
    const agyCbResp = await fetch(agyCb);
    expect(agyCbResp.status).toBe(200);
    const agyDone = await service.accountAdmin.loginStatus(agyStart.sessionId);
    expect(agyDone).toMatchObject({ state: "completed", ok: true, account: "native-agy@example.test" });

    // 2. Codex native OAuth start -> stray bad-state callback ignored -> valid callback completes -> persisted in vault
    const codexStart = await service.accountAdmin.accountAction("login", { agent: "codex" });
    if (!("sessionId" in codexStart)) throw new Error("expected codex login session");
    const codexAuthUrl = new URL(codexStart.url!);
    expect(codexAuthUrl.origin).toBe("https://auth.openai.com");
    expect(codexAuthUrl.searchParams.get("id_token_add_organizations")).toBe("true");
    expect(codexAuthUrl.searchParams.get("originator")).toBe("codex_cli_rs");
    const rawRedirect = new URL(codexAuthUrl.searchParams.get("redirect_uri")!);
    expect(rawRedirect.hostname).toBe("localhost");
    expect(rawRedirect.pathname).toBe("/auth/callback");
    // Stray mismatched state callback must NOT kill the running session!
    const strayCb = new URL(rawRedirect.toString());
    strayCb.hostname = "127.0.0.1";
    strayCb.searchParams.set("state", "wrong-state");
    strayCb.searchParams.set("code", "wrong-code");
    expect((await fetch(strayCb)).status).toBe(400);
    expect((await service.accountAdmin.loginStatus(codexStart.sessionId)).state).toBe("running");

    const codexCb = new URL(rawRedirect.toString());
    codexCb.hostname = "127.0.0.1";
    codexCb.searchParams.set("state", codexAuthUrl.searchParams.get("state")!);
    codexCb.searchParams.set("code", "codex-code-456");
    const codexCbResp = await fetch(codexCb);
    expect(codexCbResp.status).toBe(200);
    const codexDone = await service.accountAdmin.loginStatus(codexStart.sessionId);
    expect(codexDone).toMatchObject({ state: "completed", ok: true, account: "native-codex@example.test" });

    // Re-login must bind to the originally selected account. Loopback only.
    for (const [target, expected] of [["other@example.test","failed"],["NATIVE-CODEX@example.test","completed"]] as const) {
      const relogin = await service.accountAdmin.accountAction("login", {agent:"codex", email:target});
      if (!("sessionId" in relogin)) throw new Error("missing isolated login");
      const authorize = new URL(relogin.url!);
      const callback = new URL(authorize.searchParams.get("redirect_uri")!);
      callback.hostname = "127.0.0.1";
      callback.searchParams.set("state", authorize.searchParams.get("state")!);
      callback.searchParams.set("code", "codex-code-456");
      const reply = await fetch(callback);
      expect((await service.accountAdmin.loginStatus(relogin.sessionId)).state).toBe(expected);
      expect(reply.ok).toBe(expected==="completed");
    }

    // 3. Cancel session cleanly aborts and closes loopback server
    const cancelStart = await service.accountAdmin.accountAction("login", { agent: "codex" });
    if (!("sessionId" in cancelStart)) throw new Error("expected cancel session");
    const cancelled = await service.accountAdmin.loginStatus(cancelStart.sessionId, true);
    expect(cancelled.state).toBe("cancelled");

    const expiring = await service.accountAdmin.accountAction("login", { agent: "codex", email: "native-codex@example.test" });
    if (!("sessionId" in expiring)) throw new Error("expected isolated login");
    const late = Date.now() + 11 * 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(late);
    try {
      expect(await service.accountAdmin.loginStatus(expiring.sessionId)).toMatchObject({
        state: "failed", error: expect.stringContaining("超时"),
      });
    } finally {
      clock.mockRestore();
    }

    // 4. Verify accounts are in vault with syn-gateway renewal ownership
    const listed = await service.accountAdmin.listAccounts();
    expect(listed.accounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ agent: "antigravity", email: "native-agy@example.test", storage: "vault", renewalOwner: "syn-gateway" }),
        expect.objectContaining({ agent: "codex", email: "native-codex@example.test", storage: "vault", renewalOwner: "syn-gateway" }),
      ]),
    );
  });

  it("supports plugin auth.methods device OAuth with userCode & instructions and writes to vault", async () => {
    const dir = tempDir();
    let finishDevice!: (val: Record<string, unknown>) => void;
    const deviceWait = new Promise<Record<string, unknown>>((resolve) => {
      finishDevice = resolve;
    });
    const gw = await startGateway({
      dataDir: dir,
      stateDir: path.join(dir, "account-gateway"),
      lennyHome: dir,
      configHome: dir,
      port: 0,
      mcpPort: 0,
      nativeEnv: { ...process.env, HOME: dir, SYN_SECRET_STORE: "file" },
      plugins: {
        warp: () => ({
          auth: {
            methods: [
              {
                type: "oauth",
                label: "Warp Device Login",
                authorize: async () => ({
                  url: "https://app.warp.dev/login/device",
                  userCode: "WRP4-9821",
                  instructions: "Open https://app.warp.dev/login/device and enter code: WRP4-9821",
                  callback: () => deviceWait,
                }),
              },
            ],
          } as never,
        }),
      },
    });
    cleanups.push(() => gw.close());

    const startRes = await fetch(`http://127.0.0.1:${gw.port}/api/accounts/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "warp" }),
    });
    expect(startRes.status).toBe(200);
    const session = (await startRes.json()) as { sessionId: string; state: string; url?: string; userCode?: string; instructions?: string };
    expect(session.state).toBe("running");
    expect(session.url).toBe("https://app.warp.dev/login/device");
    expect(session.userCode).toBe("WRP4-9821");

    finishDevice({
      type: "success",
      access: "warp-access-token",
      refresh: "warp-refresh-token",
      expires: Date.now() + 3600_000,
      accountId: "warp-user@example.test",
      metadata: { email: "warp-user@example.test" },
    });

    await new Promise((r) => setTimeout(r, 30));
    const pollRes = await fetch(`http://127.0.0.1:${gw.port}/api/accounts/login/${session.sessionId}`);
    expect(pollRes.status).toBe(200);
    const done = (await pollRes.json()) as { state: string; ok?: boolean; account?: string };
    expect(done).toMatchObject({ state: "completed", ok: true, account: "warp-user@example.test" });
  });

  it("discovers local CLI credentials safely, enforces Codex single-party refresh, and rejects bad/mismatched files atomically", () => {
    const dir = tempDir();
    const prevStore = process.env.SYN_SECRET_STORE;
    process.env.SYN_SECRET_STORE = "file";
    cleanups.push(() => {
      if (prevStore === undefined) delete process.env.SYN_SECRET_STORE;
      else process.env.SYN_SECRET_STORE = prevStore;
    });

    const vault = new AccountVault({ stateDir: path.join(dir, "state"), dataDir: dir });
    cleanups.push(() => vault.close());

    // Stage mock official CLI files in isolated temp HOME
    const agyFile = path.join(dir, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    fs.mkdirSync(path.dirname(agyFile), { recursive: true });
    fs.writeFileSync(
      agyFile,
      JSON.stringify({
        client_id: "fake.apps.googleusercontent.com",
        access_token: "test-cli-agy-access-111",
        refresh_token: "1//fake-cli-refresh-secret-222",
        id_token: fakeJwt({ email: "cli-agy@example.test" }),
      }),
    );

    const codexFile = path.join(dir, ".codex", "auth.json");
    fs.mkdirSync(path.dirname(codexFile), { recursive: true });
    fs.writeFileSync(
      codexFile,
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          access_token: fakeJwt({ email: "cli-codex@example.test", exp: Math.floor(Date.now() / 1000) + 3600 }),
          refresh_token: "rt_codex_rotating_do_not_steal",
          id_token: fakeJwt({ email: "cli-codex@example.test" }),
          account_id: "acct_123",
        },
      }),
    );

    const devinFile = path.join(dir, ".local", "share", "devin", "credentials.toml");
    fs.mkdirSync(path.dirname(devinFile), { recursive: true });
    fs.writeFileSync(
      devinFile,
      `[auth]\nwindsurf_api_key = "ws_fake_devin_key_999"\n[user]\nemail = "cli-devin@example.test"\n`,
    );

    // Discovery returns metadata only — zero secrets leaked, Claude never discovered
    const disc = discoverLocalCliCredentials({ homeDir: dir, env: { HOME: dir }, vault });
    const serialized = JSON.stringify(disc);
    expect(serialized).not.toContain("test-cli-agy-access-111");
    expect(serialized).not.toContain("fake-cli-refresh-secret-222");
    expect(serialized).not.toContain("rt_codex_rotating_do_not_steal");
    expect(serialized).not.toContain("ws_fake_devin_key_999");
    expect(disc.items.some((i) => i.provider === "claude")).toBe(false);
    expect(disc.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: "antigravity", accountHint: "cli-agy@example.test", rotatingRefresh: false }),
        expect.objectContaining({ provider: "codex", accountHint: "cli-codex@example.test", rotatingRefresh: true, recommendedAccessOnly: true }),
        expect.objectContaining({ provider: "devin", accountHint: "cli-devin@example.test", rotatingRefresh: false }),
      ]),
    );

    // Importing official ~/.codex/auth.json defaults to accessOnly (external renewal owner, strips refresh_token!)
    const codexImport = importCredentialFiles({ provider: "codex", files: [codexFile], vault, dataDir: dir, homeDir: dir });
    expect(codexImport.ok).toBe(true);
    expect(codexImport.warning).toContain("单次轮换");
    expect(vault.getAuth("codex", "cli-codex@example.test")?.refresh).toBeUndefined();
    expect(resolveAccountRenewalOwner(loadRenewalOwnershipPolicy(dir), "codex", "cli-codex@example.test").owner).toBe("external");

    // Importing AGY CLI file persists refresh token with syn-gateway owner
    const agyImport = importCredentialFiles({ provider: "antigravity", files: [agyFile], vault, dataDir: dir, homeDir: dir });
    expect(agyImport.ok).toBe(true);
    expect(resolveAccountRenewalOwner(loadRenewalOwnershipPolicy(dir), "antigravity", "cli-agy@example.test").owner).toBe("syn-gateway");

    // Importing Devin CLI TOML persists static key without metadata.cli
    const devinImport = importCredentialFiles({ provider: "devin", files: [devinFile], vault, dataDir: dir, homeDir: dir });
    expect(devinImport.ok).toBe(true);
    expect(vault.getAuth("devin", "cli-devin@example.test")?.metadata?.cli).toBeUndefined();

    // M4: Copied Codex CLI file at arbitrary path AND explicit accessOnly:false MUST STILL strip refresh & set owner=external!
    const copiedCodexFile = path.join(dir, "copied-codex-backup.json");
    fs.copyFileSync(codexFile, copiedCodexFile);
    const copiedImport = importCredentialFiles({
      provider: "codex",
      files: [copiedCodexFile],
      accessOnly: false,
      vault,
      dataDir: dir,
      homeDir: dir,
    });
    expect(copiedImport.ok).toBe(true);
    expect(vault.getAuth("codex", "cli-codex@example.test")?.refresh).toBeUndefined();
    expect(resolveAccountRenewalOwner(loadRenewalOwnershipPolicy(dir), "codex", "cli-codex@example.test").owner).toBe("external");

    // M4: Official path with explicit accessOnly:false MUST STILL strip refresh & set owner=external!
    const officialOptOut = importCredentialFiles({
      provider: "codex",
      files: ["~/.codex/auth.json"],
      accessOnly: false,
      vault,
      dataDir: dir,
      homeDir: dir,
    });
    expect(officialOptOut.ok).toBe(true);
    expect(vault.getAuth("codex", "cli-codex@example.test")?.refresh).toBeUndefined();
    expect(resolveAccountRenewalOwner(loadRenewalOwnershipPolicy(dir), "codex", "cli-codex@example.test").owner).toBe("external");

    // M4: Factory CLI file with explicit accessOnly:false MUST STILL strip refresh & set owner=external!
    const factoryFile = path.join(dir, "factory-copy.json");
    fs.writeFileSync(
      factoryFile,
      JSON.stringify({
        email: "cli-factory@example.test",
        access_token: "factory-access-fixture",
        refresh_token: "factory-rotating-refresh-do-not-steal",
      }),
    );
    const factoryImport = importCredentialFiles({
      provider: "factory",
      files: [factoryFile],
      accessOnly: false,
      vault,
      dataDir: dir,
      homeDir: dir,
    });
    expect(factoryImport.ok).toBe(true);
    expect(vault.getAuth("factory", "cli-factory@example.test")?.refresh).toBeUndefined();
    expect(resolveAccountRenewalOwner(loadRenewalOwnershipPolicy(dir), "factory", "cli-factory@example.test").owner).toBe("external");

    // Corrupt truncated JSON AND provider-mismatched file leave ZERO partial accounts in vault!
    const truncated = path.join(dir, "truncated.json");
    fs.writeFileSync(truncated, '{"access_token":"abc');
    const beforeCount = vault.list().length;
    expect(() =>
      importCredentialFiles({ provider: "antigravity", files: [truncated], vault, dataDir: dir, homeDir: dir }),
    ).toThrow(/合法 JSON/);
    expect(() =>
      importCredentialFiles({ provider: "antigravity", files: [codexFile], vault, dataDir: dir, homeDir: dir }),
    ).toThrow(/不匹配/);
    expect(() =>
      importCredentialFiles({ provider: "claude", files: [agyFile], vault, dataDir: dir, homeDir: dir }),
    ).toThrow();
    expect(vault.list().length).toBe(beforeCount);
  });

  it("GW-09: issues and revokes 5 concurrent leases cleanly with zero cross-account token leakage", async () => {
    const dir = tempDir();
    const stateDir = path.join(dir, "account-gateway");
    const vault = new AccountVault({ stateDir, dataDir: dir });
    for (let i = 1; i <= 5; i++) {
      vault.upsert(
        { provider: "codex", accountId: `lease-${i}@example.test`, on: true },
        { access: fakeJwt({ email: `lease-${i}@example.test`, seq: i, exp: 4102444800 }), expires: Date.now() + 3600_000 },
      );
    }
    vault.close();

    const gw = await startGateway({
      dataDir: dir,
      stateDir,
      lennyHome: dir,
      configHome: dir,
      port: 0,
      mcpPort: 0,
      nativeEnv: { ...process.env, HOME: dir, SYN_SECRET_STORE: "file" },
    });
    cleanups.push(() => gw.close());

    const leases = await Promise.all(
      [1, 2, 3, 4, 5].map(async (i) => {
        const res = await fetch(`http://127.0.0.1:${gw.port}/api/leases`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "codex", accountId: `lease-${i}@example.test`, requester: `worker-${i}`, ttlSec: 60 }),
        });
        expect(res.status).toBe(201);
        return (await res.json()) as { leaseId: string; accountId: string; access: string };
      }),
    );
    expect(new Set(leases.map((l) => l.leaseId)).size).toBe(5);
    for (let i = 0; i < 5; i++) {
      const payload = JSON.parse(Buffer.from(leases[i].access.split(".")[1], "base64url").toString("utf8"));
      expect(payload.email).toBe(`lease-${i + 1}@example.test`);
      expect(payload.seq).toBe(i + 1);
    }
    await Promise.all(
      leases.map((l) => fetch(`http://127.0.0.1:${gw.port}/api/leases/${l.leaseId}`, { method: "DELETE" })),
    );
    const remaining = (await (await fetch(`http://127.0.0.1:${gw.port}/api/leases`)).json()) as { leases: unknown[] };
    expect(remaining.leases).toEqual([]);
  });

  it("M5: Codex native OAuth returns plain-language 409 when callback port is occupied", async () => {
    const dir = tempDir();
    const blocker = http.createServer((_req, res) => res.end("busy"));
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => blocker.close(() => r())));
    const busyPort = (blocker.address() as { port: number }).port;

    const gw = await startGateway({
      dataDir: dir,
      stateDir: path.join(dir, "account-gateway"),
      lennyHome: dir,
      configHome: dir,
      port: 0,
      mcpPort: 0,
      nativeEnv: { ...process.env, HOME: dir, SYN_SECRET_STORE: "file", SYN_CODEX_CALLBACK_PORT: String(busyPort) },
    });
    cleanups.push(() => gw.close());

    const res = await fetch(`http://127.0.0.1:${gw.port}/api/accounts/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "codex" }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error?: { message?: string } | string };
    const msg = typeof body.error === "string" ? body.error : body.error?.message ?? "";
    expect(msg).toContain(`端口 ${busyPort} 已被占用`);
  });
});
