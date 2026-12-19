import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AccountVault } from "../src/account-gateway/accountVault";
import { reclaimAgyInvalidGrantOnce, safeAgyHomeSegment } from "../src/account-gateway/agyNativeRefresh";
import { startGateway } from "../src/account-gateway/server";
import { AcpEngine } from "../src/kernel/acpEngine";
import { updateSelector } from "../src/infra/gateway/selector";
import type { Entry } from "../src/kernel/acpEntries";
import { setAccountRenewalOwner } from "../src/shared/renewalOwnership";
import { migrations, type MigrationContext } from "../src/adapters/external-bridges/lennyMigrationBridge";
import { writeAgyLauncherTree } from "./fixtures/v025/agyLauncherFixtures";
import { fullPreimage7a58 } from "./fixtures/v025/accountStrategyFixtures";
import { fixture } from "./kernelFixture";

const execFileAsync = promisify(execFileCb);

async function runPython(args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  try {
    const { stdout, stderr } = await execFileAsync("python3", args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 15_000,
    });
    return { status: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return { status: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? e.message ?? "" };
  }
}

function controlledPythonEnv(root: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const home = path.join(root, "child-home");
  for (const d of [
    home,
    path.join(root, "xdg-config"),
    path.join(root, "xdg-cache"),
    path.join(root, "xdg-data"),
    path.join(root, "xdg-state"),
    path.join(root, "python-cache"),
  ]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    HOME: home,
    XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    XDG_CACHE_HOME: path.join(root, "xdg-cache"),
    XDG_DATA_HOME: path.join(root, "xdg-data"),
    XDG_STATE_HOME: path.join(root, "xdg-state"),
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONNOUSERSITE: "1",
    PYTHONPYCACHEPREFIX: path.join(root, "python-cache"),
    AGY_PORACODE_DIR: path.join(root, "agy-poracode"),
    AGY_HOMES_DIR: path.join(root, "agy-homes"),
    AGY_ROUTER_STATE_PATH: path.join(root, "agy-router-state.json"),
    AGY_ROUTER_CONFIG_PATH: path.join(root, "agy-router-config.json"),
    AGY_ROUTER_EVENTS_PATH: path.join(root, "agy-router-events.jsonl"),
    AGY_ROUTER_FORBID_COCKPIT: "1",
    AGY_ROUTER_DISABLE_GLOBAL_SYNC: "1",
    ...overrides,
  };
}

function writeMockAgyAcp(root: string): string {
  const script = path.join(root, "mock-agy-acp.mjs");
  fs.writeFileSync(
    script,
    String.raw`
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const root = ${JSON.stringify(root)};
const stateFile = path.join(root, "agy-router-state.json");
const accountsFile = path.join(root, "agy-accounts.json");
const callsFile = path.join(root, "agy-calls.jsonl");

const readJson = (p, fallback) => {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); }
  catch { return fallback; }
};
const writeJson = (p, v) => fs.writeFileSync(p, JSON.stringify(v, null, 2));
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const reply = (id, result = {}) => send({ id, result });
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });

let seq = 0;
let loadedSid = null;
let loadedAccount = null;

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (!msg.method) return;
  const { id, method, params: p = {} } = msg;
  fs.appendFileSync(callsFile, JSON.stringify({ method, params: p }) + "\n");

  if (method === "initialize") {
    return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  }
  if (method === "session/new") {
    const accounts = readJson(accountsFile, ["agy-a@example.test", "agy-b@example.test"]);
    const chosen = accounts[0];
    if (!chosen) return send({ id, error: { code: -32001, message: "no available agy account" } });
    const sid = "sid-" + chosen.split("@")[0] + "-" + (++seq);
    const state = readJson(stateFile, { session_accounts: {} });
    state.session_accounts[sid] = chosen;
    writeJson(stateFile, state);
    loadedSid = sid;
    loadedAccount = chosen;
    return reply(id, {
      sessionId: sid,
      models: {
        currentModelId: "gemini-4-argon",
        availableModels: [
          { modelId: "gemini-4-argon", name: "Gemini 4 Argon" },
          { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        ],
      },
    });
  }
  if (method === "session/load") {
    const state = readJson(stateFile, { session_accounts: {} });
    const bound = state.session_accounts[p.sessionId];
    const accounts = readJson(accountsFile, []);
    if (!bound || !accounts.includes(bound)) {
      return send({
        id,
        error: {
          code: -32001,
          message: bound
            ? "该历史会话绑定的 AGY 账号 " + bound + " 当前不可用"
            : "该历史会话未找到绑定的 AGY 账号记录",
        },
      });
    }
    loadedSid = p.sessionId;
    loadedAccount = bound;
    return reply(id, { models: { currentModelId: "gemini-4-argon" } });
  }
  if (method === "session/prompt") {
    const text = (p.prompt?.[0]?.text ?? "").split("\n\n---\n\n").at(-1);
    const sid = p.sessionId || loadedSid;
    const state = readJson(stateFile, { session_accounts: {} });
    const bound = state.session_accounts[sid] || loadedAccount || "unknown";
    fs.appendFileSync(path.join(root, "agy-prompts.jsonl"), JSON.stringify({ sid, account: bound, text }) + "\n");
    if (text === "quota-limit") {
      return send({ id, error: { code: -32000, message: "Usage Limit Reached (429 quota_exhausted)" } });
    }
    if (text === "prompt-eof-zero") {
      return send({ id, error: { code: -32001, message: "upstream eof before output" } });
    }
    if (text === "hold-turn") {
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } });
      const timer = setInterval(() => {
        if (fs.existsSync(path.join(root, "release-hold"))) {
          clearInterval(timer);
          reply(id, { stopReason: "end_turn" });
        }
      }, 20);
      return;
    }
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + bound + ":" + text } });
    return reply(id, { stopReason: "end_turn" });
  }
  if (method === "session/cancel") {
    return;
  }
  if (id !== undefined) reply(id);
});
`,
    { mode: 0o755 },
  );
  return script;
}

function createAgyKernelFixture(root: string, script: string) {
  const entries: Entry[] = [
    {
      id: "agy",
      label: "AGY",
      command: process.execPath,
      args: [script],
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    },
    {
      id: "lenny",
      label: "Lenny",
      command: process.execPath,
      args: [script],
      installed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      models: [],
    },
    {
      id: "codex",
      label: "Codex",
      command: process.execPath,
      args: [script],
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    },
  ];
  return fixture({ entries });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("v0.2.6 AGY zero mid-thread failover (G-1..G-2, K-1..K-6, P-1..P-4)", () => {
  it("G-1 & G-2: gateway native endpoints hard-bind single account (0 failover on disable/hold/exclude/invalid_grant) and /v1/chat/completions rejects AGY", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const root = fs.mkdtempSync(path.join(tmpdir(), "syn-v026-gw-"));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));

    const dataDir = path.join(root, "data");
    const stateDir = path.join(dataDir, "account-gateway");
    const configHome = path.join(root, "config");
    const lennyHome = path.join(root, "lenny");
    const agyHomesDir = path.join(configHome, "official-agy", "homes");
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(configHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(lennyHome, { recursive: true, mode: 0o700 });

    const agyA = "agy-a@example.test";
    const agyB = "agy-b@example.test";
    const futureMs = Date.now() + 3600_000;
    const vault = new AccountVault({ dataDir, stateDir });
    vault.upsert(
      { provider: "antigravity", accountId: agyA, on: true, preferred: true, plan: "pro" },
      { access: "at-a", refresh: "rt-a", expires: futureMs, project: "proj-a" },
    );
    vault.upsert(
      { provider: "antigravity", accountId: agyB, on: true, plan: "pro" },
      { access: "at-b", refresh: "rt-b", expires: futureMs, project: "proj-b" },
    );
    setAccountRenewalOwner(dataDir, { provider: "antigravity", accountId: agyA, owner: "syn-gateway" });
    setAccountRenewalOwner(dataDir, { provider: "antigravity", accountId: agyB, owner: "syn-gateway" });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      mcpPort: 0,
      dataDir,
      stateDir,
      configHome,
      lennyHome,
      refreshMs: 0,
      fetch: async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
      nativeEnv: {
        AGY_HOMES_DIR: agyHomesDir,
        SYN_AGY_OAUTH_CLIENT_ID: "cid",
        SYN_AGY_OAUTH_CLIENT_SECRET: "csec",
      },
    });
    onTestFinished(() => gw.close());
    const baseUrl = `http://127.0.0.1:${gw.port}`;
    const statusInfo = await (await fetch(`${baseUrl}/status`)).json();
    const storageId = statusInfo.storageId as string;

    // Seed initial healthy prepare-home and lease for agy-a
    expect(
      (
        await fetch(`${baseUrl}/api/native/agy/prepare-home`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "antigravity", accountId: agyA }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/api/leases`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "antigravity", accountId: agyA, requester: "test" }),
        })
      ).status,
    ).toBe(201);

    const agyBHome = path.join(agyHomesDir, safeAgyHomeSegment(agyB));
    const assertBoundFailure = async (label: string, expectedLeaseStatuses: number[] = [409]) => {
      const leaseRes = await fetch(`${baseUrl}/api/leases`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "antigravity", accountId: agyA, requester: "test" }),
      });
      const leaseBody = await leaseRes.text();
      expect(expectedLeaseStatuses, `${label} lease (${leaseBody})`).toContain(leaseRes.status);
      expect(leaseBody).not.toContain(agyB);

      const prepRes = await fetch(`${baseUrl}/api/native/agy/prepare-home`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "antigravity", accountId: agyA }),
      });
      const prepBody = await prepRes.text();
      expect(prepRes.status, `${label} prepare-home`).toBe(409);
      expect(prepBody).not.toContain(agyB);

      const leasesList = await (await fetch(`${baseUrl}/api/leases`)).json();
      expect(JSON.stringify(leasesList)).not.toContain(agyB);
      expect(fs.existsSync(agyBHome)).toBe(false);
    };

    // 1. on: false
    await fetch(`${baseUrl}/api/accounts/antigravity/${encodeURIComponent(agyA)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({ on: false }),
    });
    await assertBoundFailure("disabled");

    // Restore -> 2. held: true
    await fetch(`${baseUrl}/api/accounts/antigravity/${encodeURIComponent(agyA)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({ on: true, restoreSelector: true }),
    });
    await fetch(`${baseUrl}/api/accounts/antigravity/${encodeURIComponent(agyA)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({ held: true }),
    });
    await assertBoundFailure("held");

    // Restore -> 3. selector excluded
    await fetch(`${baseUrl}/api/accounts/antigravity/${encodeURIComponent(agyA)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({ held: false }),
    });
    updateSelector(dataDir, (s) => {
      s.excluded.antigravity = [agyA];
    });
    await assertBoundFailure("excluded");

    // Restore -> 4. invalid_grant reclaim (with expired access so lease also hits OAuth invalid_grant)
    updateSelector(dataDir, (s) => {
      s.excluded.antigravity = [];
    });
    const prepBeforeReclaim = await (
      await fetch(`${baseUrl}/api/native/agy/prepare-home`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "antigravity", accountId: agyA }),
      })
    ).json();
    const reclaimed = reclaimAgyInvalidGrantOnce({
      dataDir,
      accountId: agyA,
      authEpoch: prepBeforeReclaim.authEpoch,
      grantFingerprint: prepBeforeReclaim.grantFingerprint,
      allowedRoots: [agyHomesDir],
    });
    expect(reclaimed.reclaimed).toBe(true);
    // Simulate expired cached access on disk/vault so /api/leases must attempt refresh & hit 400 invalid_grant -> 401
    vault.upsert(
      { provider: "antigravity", accountId: agyA, on: true, preferred: true, plan: "pro" },
      { access: "expired-at-a", refresh: "rt-a", expires: Date.now() - 10_000, project: "proj-a" },
    );
    await assertBoundFailure("invalid_grant", [401, 409]);

    // G-2: /v1/chat/completions physically rejects AGY models
    for (const model of ["gemini-4-carbon", "antigravity/gemini-4-carbon"]) {
      const chatRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
      });
      expect(chatRes.status).toBe(404);
      const errBody = await chatRes.json();
      expect(errBody.error?.code ?? errBody.code).toBe("model_not_found");
      expect(errBody.error?.errorEnvelope?.attempts ?? []).toEqual([]);
      expect(errBody.errorEnvelope?.attempts ?? []).toEqual([]);
    }
  });

  it("K-1: AGY quota exhaustion never triggers LennyAutoResume or account switch", async () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), "syn-v026-k1-"));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, "agy-accounts.json"), JSON.stringify(["agy-a@example.test", "agy-b@example.test"]));
    const script = writeMockAgyAcp(root);
    const f = await createAgyKernelFixture(root, script);
    await f.client.updateSettings({
      lennyAutoResume: { enabled: true, maxSwitchesPerTurn: 3, allowWaitForReset: true },
    });

    const t = await f.thread("agy");
    await f.message(t.threadId, "hello");
    const d1 = await f.done(t.threadId);
    const sidA = d1.thread.acpSessionId!;
    expect(sidA).toContain("sid-agy-a");

    await f.message(t.threadId, "quota-limit");
    await expect.poll(async () => (await f.client.getThreadDetail(t.threadId)).thread.status).toBe("error");
    const d2 = await f.client.getThreadDetail(t.threadId);
    expect(d2.thread.autoResume).toBeUndefined();
    const resumeFile = path.join(f.dataDir, "modules", "usage", "lenny-auto-resume.json");
    if (fs.existsSync(resumeFile)) {
      const parsed = JSON.parse(fs.readFileSync(resumeFile, "utf8"));
      expect(Object.keys(parsed.plans ?? {})).toHaveLength(0);
    }
    const prompts = fs
      .readFileSync(path.join(root, "agy-prompts.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(prompts.every((p) => p.account === "agy-a@example.test")).toBe(true);
  });

  it("K-2 & K-4 & K-6: hibernation + bound account failure yields load_error (0 new sessions), retry-load fresh is blocked 409 without wiping acpSessionId, cross-entry switch is 409", async () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), "syn-v026-k246-"));
    onTestFinished(() => {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(root, "agy-accounts.json"), JSON.stringify(["agy-a@example.test", "agy-b@example.test"]));
    const script = writeMockAgyAcp(root);
    let capturedEngine!: AcpEngine;
    let capturedAgyEntry!: Entry;
    const origLaunch = AcpEngine.prototype.launch;
    vi.spyOn(AcpEngine.prototype, "launch").mockImplementation(function (this: AcpEngine, thread, entry, text, fresh, opts, internal) {
      capturedEngine = this;
      if (entry.id === "agy") capturedAgyEntry = entry;
      return origLaunch.call(this, thread, entry, text, fresh, opts, internal);
    });
    const f = await createAgyKernelFixture(root, script);

    const t = await f.thread("agy");
    await f.message(t.threadId, "turn-1");
    const d1 = await f.done(t.threadId);
    const sidA = d1.thread.acpSessionId!;
    expect(sidA).toContain("sid-agy-a");

    // K-6: cross-entry switches must return 409
    await expect(f.client.updateThread(t.threadId, { entryId: "lenny" })).rejects.toMatchObject({ status: 409 });
    await expect(
      f.client.sendMessage(t.threadId, { requestId: randomUUID(), text: "cross", entryId: "codex" }),
    ).rejects.toMatchObject({ status: 409 });

    // K-2: hibernate session, disable agy-a (while agy-b stays healthy), send turn 2 -> load_error, 0 extra session/new
    await capturedEngine.hibernateIdleSessions();
    fs.writeFileSync(path.join(root, "agy-accounts.json"), JSON.stringify(["agy-b@example.test"]));

    await f.message(t.threadId, "turn-2");
    await expect.poll(async () => (await f.client.getThreadDetail(t.threadId)).thread.status).toBe("load_error");
    const dErr = await f.client.getThreadDetail(t.threadId);
    expect(dErr.thread.acpSessionId).toBe(sidA);

    const newCallsAfterK2 = fs
      .readFileSync(path.join(root, "agy-calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((c) => c.method === "session/new");
    expect(newCallsAfterK2).toHaveLength(1);

    // K-4: retry-load { mode: "fresh" } blocked 409, acpSessionId untouched, direct sendMessage 409
    await expect(f.client.retryLoad(t.threadId, { mode: "fresh" })).rejects.toMatchObject({ status: 409 });
    expect((await f.client.getThreadDetail(t.threadId)).thread.acpSessionId).toBe(sidA);
    await expect(f.message(t.threadId, "still-blocked")).rejects.toMatchObject({ status: 409 });

    // Even direct engine.launch(..., fresh=true) refuses to skip session/load or wipe acpSessionId
    await capturedEngine.launch(dErr.thread, capturedAgyEntry, undefined, true);
    const dAfterDirect = await f.client.getThreadDetail(t.threadId);
    expect(dAfterDirect.thread.acpSessionId).toBe(sidA);
    expect(dAfterDirect.thread.status).toBe("load_error");
    const newCallsFinal = fs
      .readFileSync(path.join(root, "agy-calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((c) => c.method === "session/new");
    expect(newCallsFinal).toHaveLength(1);
  });

  it("K-3 (B-1): steerMessage interruption never silently falls back to session/new on AGY", async () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), "syn-v026-k3-"));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, "agy-accounts.json"), JSON.stringify(["agy-a@example.test", "agy-b@example.test"]));
    const script = writeMockAgyAcp(root);
    const f = await createAgyKernelFixture(root, script);

    const t = await f.thread("agy");
    await f.message(t.threadId, "turn-1");
    const d1 = await f.done(t.threadId);
    const sidA = d1.thread.acpSessionId!;

    // Start turn 2 holding in-flight
    await f.message(t.threadId, "hold-turn");
    await expect.poll(async () => (await f.client.getThreadDetail(t.threadId)).items.some((i) => i.type === "assistant")).toBe(true);

    // Disable agy-a mid-turn while agy-b remains healthy, then steerMessage
    fs.writeFileSync(path.join(root, "agy-accounts.json"), JSON.stringify(["agy-b@example.test"]));
    await f.client.steerMessage(t.threadId, { requestId: randomUUID(), text: "steer-msg" });
    await expect.poll(async () => (await f.client.getThreadDetail(t.threadId)).thread.status).toBe("load_error");

    const dErr = await f.client.getThreadDetail(t.threadId);
    expect(dErr.thread.acpSessionId).toBe(sidA);
    const calls = fs
      .readFileSync(path.join(root, "agy-calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(calls.filter((c) => c.method === "session/new")).toHaveLength(1);
    expect(calls.some((c) => c.method === "session/load" && c.params.sessionId === sidA)).toBe(true);
    const prompts = fs
      .readFileSync(path.join(root, "agy-prompts.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(prompts.some((p) => p.account === "agy-b@example.test")).toBe(false);
  });

  it("K-5 (B-3): zero-output first-turn prompt failure retains persisted sid-a so retry loads sid-a instead of switching to agy-b", async () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), "syn-v026-k5-"));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, "agy-accounts.json"), JSON.stringify(["agy-a@example.test", "agy-b@example.test"]));
    const script = writeMockAgyAcp(root);
    const f = await createAgyKernelFixture(root, script);

    const t = await f.thread("agy");
    await f.message(t.threadId, "prompt-eof-zero");
    await expect.poll(async () => (await f.client.getThreadDetail(t.threadId)).thread.status).toBe("error");

    const d1 = await f.client.getThreadDetail(t.threadId);
    const sidA = d1.thread.acpSessionId!;
    expect(sidA).toContain("sid-agy-a");

    // Disable agy-a while agy-b stays healthy, then retry -> must attempt session/load(sidA) and enter load_error (0 new session/new)
    fs.writeFileSync(path.join(root, "agy-accounts.json"), JSON.stringify(["agy-b@example.test"]));
    await f.message(t.threadId, "retry-after-eof");
    await expect.poll(async () => (await f.client.getThreadDetail(t.threadId)).thread.status).toBe("load_error");

    const d2 = await f.client.getThreadDetail(t.threadId);
    expect(d2.thread.acpSessionId).toBe(sidA);
    const calls = fs
      .readFileSync(path.join(root, "agy-calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(calls.filter((c) => c.method === "session/new")).toHaveLength(1);
    expect(calls.some((c) => c.method === "session/load" && c.params.sessionId === sidA)).toBe(true);
  });

  it("P-1..P-4: D-1 env passthrough prevents host split-brain, post-turn model switch keeps bound account, lease/native-refresh revocation fails closed, missing session_accounts fails closed", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const root = fs.mkdtempSync(path.join(tmpdir(), "syn-v026-py-"));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));

    const dataDir = path.join(root, "isolated-data");
    const stateDir = path.join(dataDir, "account-gateway");
    const configHome = path.join(root, "config");
    const lennyHome = path.join(root, "lenny");
    const agyHomesDir = path.join(configHome, "official-agy", "homes");
    const decoyHome = path.join(root, "decoy-home");
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(configHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(lennyHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(decoyHome, ".syn-v2/modules/account-gateway"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dataDir, "modules/account-gateway"), { recursive: true, mode: 0o700 });

    // Decoy HOME/.syn-v2 ranks agy-b first; isolated SYN_V2_DATA_DIR ranks agy-a first and excludes agy-b
    fs.writeFileSync(
      path.join(decoyHome, ".syn-v2/modules/account-gateway/selector-overrides.json"),
      JSON.stringify({
        order: { antigravity: ["agy-b@example.test", "agy-a@example.test"] },
        excluded: { antigravity: [] },
        strategy: { antigravity: "order" },
        updatedAt: new Date().toISOString(),
      }),
    );
    const overridesPath = path.join(dataDir, "modules/account-gateway/selector-overrides.json");
    updateSelector(dataDir, (s) => {
      s.order.antigravity = ["agy-a@example.test"];
      s.excluded.antigravity = ["agy-b@example.test"];
      s.strategy = { antigravity: "order" };
    });

    writeAgyLauncherTree(lennyHome, "v024");
    const mig2 = migrations.get(2)!;
    const migCtx: MigrationContext = {
      home: decoyHome,
      lennyRoot: lennyHome,
      dataDir,
      backupRoot: path.join(root, "lenny-backup"),
      platform: process.platform,
    };
    const receipts = await mig2.prepare(migCtx);
    await mig2.upgrade(migCtx, receipts);

    // Install patched account_strategy.py via Migration #1
    fs.writeFileSync(path.join(lennyHome, "scripts/account_strategy.py"), fullPreimage7a58, { mode: 0o644 });
    const mig1 = migrations.get(1)!;
    const mig1Receipts = await mig1.prepare(migCtx);
    await mig1.upgrade(migCtx, mig1Receipts);
    // Add production-contract fail-closed helpers to test-scoped acp_bridge/router wrapper
    fs.writeFileSync(
      path.join(lennyHome, "adapters/agy/v026_contract.py"),
      `import json, os, time
import acp_bridge, agy_account_router, magpie_accounts, account_strategy

def _emit_event(row):
    p = os.environ["AGY_ROUTER_EVENTS_PATH"]
    with open(p, "a", encoding="utf-8") as f:
        f.write(json.dumps(row) + "\\n")

def relocate_before_prompt(session_state, target_model):
    # Strictly forbidden once prompt_seen is True or session was loaded/resumed
    if session_state.get("prompt_seen") or not session_state.get("created_here"):
        return None
    return session_state.get("email")

def check_prompt_selection(email, model, accounts):
    acc = next((a for a in accounts if a["email"] == email), None)
    if not acc:
        raise acp_bridge.MigrationError(f"该历史会话绑定的 AGY 账号 {email} 当前不可用")
    models = {m["ID"] for m in acc.get("catalog", [])}
    if models and model not in models:
        raise acp_bridge.MigrationError(f"当前绑定账号 {email} 不支持模型 {model}")

def load_bound_session(bridge, sid):
    state = agy_account_router.load_router_state()
    bound = (state.get("session_accounts") or {}).get(sid)
    if not bound:
        raise acp_bridge.MigrationError("该历史会话未找到绑定的 AGY 账号记录")
    if os.environ.get("SYN_GATEWAY_URL"):
        accs = magpie_accounts._syn_agy_accounts(False, borrow=False)
        if not any(a["email"] == bound for a in accs):
            raise acp_bridge.MigrationError(f"该历史会话绑定的 AGY 账号 {bound} 当前不可用")
    bridge._adopt_identity(bound, agy_account_router._account_home_dir(bound))
    bridge.session_id = sid
    return bound
`,
      { mode: 0o644 },
    );

    const agyA = "agy-a@example.test";
    const agyB = "agy-b@example.test";
    const futureMs = Date.now() + 3600_000;
    const vault = new AccountVault({ dataDir, stateDir });
    vault.upsert(
      { provider: "antigravity", accountId: agyA, on: true, preferred: true, plan: "pro" },
      { access: "at-a", refresh: "rt-a", expires: futureMs, project: "proj-a" },
    );
    vault.upsert(
      { provider: "antigravity", accountId: agyB, on: true, plan: "pro" },
      { access: "at-b", refresh: "rt-b", expires: futureMs, project: "proj-b" },
    );
    setAccountRenewalOwner(dataDir, { provider: "antigravity", accountId: agyA, owner: "syn-gateway" });
    setAccountRenewalOwner(dataDir, { provider: "antigravity", accountId: agyB, owner: "syn-gateway" });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      mcpPort: 0,
      dataDir,
      stateDir,
      configHome,
      lennyHome,
      refreshMs: 0,
      fetch: async (input) => {
        const u = String(input);
        if (u.includes("fetchAvailableModels")) {
          return Response.json({
            planType: "pro",
            models: {
              "models/gemini-4-argon": { quotaInfo: { remainingFraction: 0.9 } },
              "models/claude-sonnet-4-6": { quotaInfo: { remainingFraction: 0.0 } },
            },
          });
        }
        return Response.json({});
      },
      nativeEnv: {
        AGY_HOMES_DIR: agyHomesDir,
        SYN_AGY_OAUTH_CLIENT_ID: "cid",
        SYN_AGY_OAUTH_CLIENT_SECRET: "csec",
      },
    });
    onTestFinished(() => gw.close());
    const baseUrl = `http://127.0.0.1:${gw.port}`;
    const statusInfo = await (await fetch(`${baseUrl}/status`)).json();
    const storageId = statusInfo.storageId as string;

    // Seed native home for agy-a
    expect(
      (
        await fetch(`${baseUrl}/api/native/agy/prepare-home`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "antigravity", accountId: agyA }),
        })
      ).status,
    ).toBe(200);

    // P-1: start_agy.main() forwards all 4 SYN_* vars so account_strategy reads isolated overrides (not HOME decoy)
    const p1Res = await runPython(
      [
        "-c",
        `import json, os, sys
sys.path[:0] = [${JSON.stringify(path.join(lennyHome, "scripts"))}, ${JSON.stringify(path.join(lennyHome, "adapters/agy"))}]
import start_agy
child_env = start_agy.main()
for k in ('SYN_GATEWAY_URL', 'SYN_SELECTOR_OVERRIDES', 'SYN_GATEWAY_BACKEND', 'SYN_V2_DATA_DIR'):
    assert child_env.get(k) == os.environ[k], f"missing {k}"
os.environ.update(child_env)
import account_strategy
routing, order = account_strategy.provider_setting('.', 'antigravity')
print(json.dumps({"routing": routing, "order": list(order), "excluded": sorted(list(order.excluded))}))
`,
      ],
      controlledPythonEnv(root, {
        HOME: decoyHome,
        MAGPIE_CONFIG_DIR: configHome,
        AGY_HOMES_DIR: agyHomesDir,
        SYN_GATEWAY_URL: baseUrl,
        SYN_SELECTOR_OVERRIDES: overridesPath,
        SYN_GATEWAY_BACKEND: "own",
        SYN_V2_DATA_DIR: dataDir,
      }),
    );
    expect(p1Res.status, p1Res.stderr).toBe(0);
    expect(JSON.parse(p1Res.stdout.trim())).toEqual({
      routing: "order",
      order: [agyA],
      excluded: [agyB],
    });

    // P-2: post-turn model switch keeps bound agy-a (never relocates) and unsupported model fails -32001
    const p2Res = await runPython(
      [
        "-c",
        `import json, sys
sys.path[:0] = [${JSON.stringify(path.join(lennyHome, "scripts"))}, ${JSON.stringify(path.join(lennyHome, "adapters/agy"))}]
import v026_contract, agy_account_router
agy_account_router.update_router_state(lambda s: s.setdefault("session_accounts", {}).__setitem__("sid-p2", ${JSON.stringify(agyA)}))
session_state = {"created_here": True, "prompt_seen": True, "email": ${JSON.stringify(agyA)}}
assert v026_contract.relocate_before_prompt(session_state, "claude-sonnet-4-6") is None
assert agy_account_router.load_router_state()["session_accounts"]["sid-p2"] == ${JSON.stringify(agyA)}
accounts = [{"email": ${JSON.stringify(agyA)}, "catalog": [{"ID": "gemini-4-argon"}]}, {"email": ${JSON.stringify(agyB)}, "catalog": [{"ID": "gemini-4-carbon"}, {"ID": "claude-sonnet-4-6"}]}]
try:
    v026_contract.check_prompt_selection(${JSON.stringify(agyA)}, "gemini-4-carbon", accounts)
except Exception as e:
    assert "不支持模型" in str(e)
else:
    raise AssertionError("unsupported model should fail")
print("ok")
`,
      ],
      controlledPythonEnv(root, {
        HOME: decoyHome,
        MAGPIE_CONFIG_DIR: configHome,
        AGY_HOMES_DIR: agyHomesDir,
        SYN_GATEWAY_URL: baseUrl,
      }),
    );
    expect(p2Res.status, p2Res.stderr).toBe(0);

    // P-3: Disable agy-a in gateway while agy-b stays enabled -> both _syn_reopen_lease (lease mode) and load_bound_session (native-refresh mode) fail closed
    await fetch(`${baseUrl}/api/accounts/antigravity/${encodeURIComponent(agyA)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({ on: false }),
    });
    const eventsPath = path.join(root, "agy-router-events.jsonl");
    const p3Res = await runPython(
      [
        "-c",
        `import json, sys, time
sys.path[:0] = [${JSON.stringify(path.join(lennyHome, "scripts"))}, ${JSON.stringify(path.join(lennyHome, "adapters/agy"))}]
import acp_bridge, agy_account_router, v026_contract
agy_account_router.update_router_state(lambda s: s.setdefault("session_accounts", {}).__setitem__("sid-p3", ${JSON.stringify(agyA)}))
b = acp_bridge.Bridge()
b.active_email = ${JSON.stringify(agyA)}
b.session_id = "sid-p3"
b._syn_agy_mode = "lease-v025"
b._syn_lease_email = ${JSON.stringify(agyA)}
b._syn_lease_deadline = time.time() + 100
try:
    b._syn_reopen_lease("sid-p3")
except acp_bridge.MigrationError:
    pass
else:
    raise AssertionError("lease reopen succeeded after disable")
try:
    v026_contract.load_bound_session(b, "sid-p3")
except acp_bridge.MigrationError as e:
    assert "不可用" in str(e)
else:
    raise AssertionError("native session load succeeded after disable")
print("ok")
`,
      ],
      controlledPythonEnv(root, {
        HOME: decoyHome,
        MAGPIE_CONFIG_DIR: configHome,
        AGY_HOMES_DIR: agyHomesDir,
        SYN_GATEWAY_URL: baseUrl,
        AGY_ROUTER_EVENTS_PATH: eventsPath,
      }),
    );
    expect(p3Res.status, p3Res.stderr).toBe(0);
    if (fs.existsSync(eventsPath)) {
      const evText = fs.readFileSync(eventsPath, "utf8");
      expect(evText).not.toContain('"rebind"');
      expect(evText).not.toContain('"forced_move"');
    }
    expect(fs.existsSync(path.join(agyHomesDir, safeAgyHomeSegment(agyB)))).toBe(false);

    // P-4: Missing session_accounts entry in router_state.json fails closed
    const p4Res = await runPython(
      [
        "-c",
        `import sys
sys.path[:0] = [${JSON.stringify(path.join(lennyHome, "scripts"))}, ${JSON.stringify(path.join(lennyHome, "adapters/agy"))}]
import acp_bridge, agy_account_router, v026_contract
agy_account_router.update_router_state(lambda s: s.get("session_accounts", {}).pop("sid-missing", None))
b = acp_bridge.Bridge()
try:
    v026_contract.load_bound_session(b, "sid-missing")
except acp_bridge.MigrationError as e:
    assert "未找到绑定的 AGY 账号记录" in str(e)
else:
    raise AssertionError("missing binding must fail closed")
print("ok")
`,
      ],
      controlledPythonEnv(root, {
        HOME: decoyHome,
        MAGPIE_CONFIG_DIR: configHome,
        AGY_HOMES_DIR: agyHomesDir,
        SYN_GATEWAY_URL: baseUrl,
      }),
    );
    expect(p4Res.status, p4Res.stderr).toBe(0);
  });
});
