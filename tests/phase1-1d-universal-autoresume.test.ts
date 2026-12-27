import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { addTombstone } from "../src/adapters/legacy-magpie/tombstones";
import {
  readSelector,
  setAccountAutoSwitchInSelector,
  setVendorAutoSwitchInSelector,
  updateSelector,
} from "../src/infra/gateway/selector";
import type { Entry } from "../src/kernel/acpEntries";
import { threadSelectorPath } from "../src/kernel/agent/accountSwitch";
import { readOpenCodeAccounts } from "../src/kernel/agent/officialAccountCli";
import { ConversationMeta } from "../src/kernel/conversationMeta";
import type { GatewayBackend } from "../src/kernel/gateway/backend";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { LennyAutoResume, UniversalAutoResume } from "../src/kernel/lennyAutoResume";
import { buildErrorEnvelope, classifyErrorCause, isQuotaExhaustedCause } from "../src/shared/errorEnvelope";
import { QuotaAccount, type TranscriptItem } from "../src/shared/protocol";
import { fixture } from "./kernelFixture";

function makeTmpDir(prefix = "syn-phase1-1d-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeGatewayStub(opts: {
  dataDir: string;
  getAccounts: (source: string) => QuotaAccount[];
  getRoutingPatch?: () => Partial<Awaited<ReturnType<GatewayBackend["getRouting"]>>>;
  onPreferred?: (agent: string, email: string) => void;
  onRefresh?: (provider: string) => void;
}): GatewayService {
  const machine = { machineId: "m-1d", hostname: "host-1d", displayName: "Node 1D", osKind: "linux" as const };
  const backend: GatewayBackend = {
    kind: "own",
    probeStatus: async () => ({ running: true, port: 0 }),
    ensureRunning: async () => ({ running: true, port: 0 }),
    dispose: async () => {},
    getEnabledLennyModels: async () => null,
    getQuotas: async () => ({
      at: new Date().toISOString(),
      machine,
      sources: [
        {
          id: "codex",
          name: "Codex",
          kind: "agent",
          health: "ok",
          remainingPct: 80,
          accounts: opts.getAccounts("codex"),
          pools: [],
        },
        {
          id: "agy",
          name: "AGY",
          kind: "agent",
          health: "ok",
          remainingPct: 80,
          accounts: opts.getAccounts("agy"),
          pools: [],
        },
        {
          id: "devin",
          name: "Devin",
          kind: "lenny",
          health: "ok",
          remainingPct: 80,
          accounts: opts.getAccounts("devin"),
          pools: [],
        },
      ],
    }),
    getRouting: async () => ({
      at: new Date().toISOString(),
      machine,
      canChange: true,
      canArrangeAccounts: true,
      claudeNote: "独立",
      agy: { strategy: "order", accounts: [] },
      codex: { strategy: "order", accounts: [] },
      lenny: { routing: "order", affinity: "session", groups: 0, multi: 0, mixed: false, sources: [] },
      models: [],
      mcpConnections: [],
      ...(opts.getRoutingPatch?.() ?? {}),
    }),
    setRoutingStrategy: async () => {
      throw new Error("unused");
    },
    setAccountOrder: async () => {
      throw new Error("unused");
    },
    updateModels: async () => {
      throw new Error("unused");
    },
    listMcpConnections: async () => [],
    accountAdmin: {
      listAccounts: async () => ({ error: null, accounts: [] }),
      accountAction: async (action, input) => {
        if (action === "preferred") {
          const rec = input as { agent: string; email: string };
          opts.onPreferred?.(rec.agent, rec.email);
        } else if (action === "refresh") {
          const rec = input as { provider: string };
          opts.onRefresh?.(rec.provider);
        }
        return { ok: true };
      },
      loginStatus: () => {
        throw new Error("unused");
      },
      getLiveFeed: () => ({ events: [] }),
    },
  };
  return new GatewayService({
    backend,
    machine,
    dataDir: opts.dataDir,
    magpieConfigDir: opts.dataDir,
    lennyDir: opts.dataDir,
    claudeStatusProvider: () => ({ loggedIn: false }),
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Phase 1 · 1D Universal AutoResume, Two-Level Switches, Manual Override & Real Subprocess Continuation", () => {
  it("1. Classifies Codex 5h/weekly limits and AGY RESOURCE_EXHAUSTED as quota_exhausted while keeping transient retry-after<=5s as overloaded (L219)", () => {
    const codexCases = [
      { code: 429, status: 429, message: "You've hit your usage limit. Upgrade to Pro or try again at Apr 21st, 2026 3:00 PM." },
      { code: -32000, message: "You've hit your 5-hour usage limit. Resets in 4 hours." },
      { code: -32603, status: 429, message: "Weekly limit reached for your Plus plan; use a reset credit to continue." },
      { code: "usage_limit_reached", status: 429, message: "5h limit reached" },
      { code: "rate_limit_exceeded", status: 429, message: "You've hit your 5-hour limit; try again in 3 hours." },
    ];
    for (const c of codexCases) {
      const cause = classifyErrorCause({ ...c, hasUpstreamResponse: true });
      expect(cause.category, c.message).toBe("quota_exhausted");
      expect(cause.action).toBe("switch_account");
      expect(isQuotaExhaustedCause({ ...c, hasUpstreamResponse: true })).toBe(true);
    }

    const agyQuotaCases = [
      {
        code: "RESOURCE_EXHAUSTED",
        status: 429,
        message: "RESOURCE_EXHAUSTED: You have exhausted your capacity on this model. Your quota will reset after 4h.",
      },
      {
        code: -32603,
        status: 429,
        message: "RESOURCE_EXHAUSTED: daily limit reached (rateLimitExceeded)",
      },
      {
        code: "rateLimitExceeded",
        status: 429,
        message: "RESOURCE_EXHAUSTED: model quota exhausted",
      },
    ];
    for (const c of agyQuotaCases) {
      const cause = classifyErrorCause({ ...c, hasUpstreamResponse: true });
      expect(cause.category, c.message).toBe("quota_exhausted");
      expect(isQuotaExhaustedCause({ ...c, hasUpstreamResponse: true })).toBe(true);
    }

    // Transient concurrency jitter (retry-after <= 5s) MUST stay overloaded, never quota_exhausted
    const transientCases = [
      { code: "RESOURCE_EXHAUSTED", status: 429, message: "RESOURCE_EXHAUSTED: rateLimitExceeded, retry-after: 3s" },
      { code: "RESOURCE_EXHAUSTED", status: 429, retryAfterMs: 2500, message: "RESOURCE_EXHAUSTED: quota concurrency burst" },
      { code: "rate_limit", status: 429, message: "temporarily overloaded\nretry-after=3" },
      { code: -32000, status: 429, message: "Too many requests" },
    ];
    for (const c of transientCases) {
      const env = buildErrorEnvelope({ ...c, hasUpstreamResponse: true, callId: "call-t" });
      expect(env.category, c.message).toBe("overloaded");
      expect(env.action).toBe("retry");
      expect(isQuotaExhaustedCause({ ...c, hasUpstreamResponse: true, errorEnvelope: env })).toBe(false);
    }
  });

  it("2. Real Node ACP subprocess E2E: codex & agy hit quota mid-turn after tool_call, auto-switch via per-thread SYN_SELECTOR_OVERRIDES without mutating global selector or sibling threads", async () => {
    const tmp = makeTmpDir("syn-1d-e2e-");
    const callsLog = path.join(tmp, "acp-calls.jsonl");
    const acpScript = path.join(tmp, "mock-native-acp.mjs");
    fs.writeFileSync(
      acpScript,
      String.raw`
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const reply = (id, result = {}) => send({ id, result });
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });

function resolveActiveAccount(provider) {
  const file = process.env.SYN_SELECTOR_OVERRIDES;
  if (!file || !fs.existsSync(file)) return "unknown";
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  return doc?.locked?.[provider] ?? doc?.order?.[provider]?.[0] ?? "unknown";
}

let boundSid = null;
let boundProvider = null;

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (!msg.method) return;
  const { id, method, params: p = {} } = msg;
  const overridePath = process.env.SYN_SELECTOR_OVERRIDES || "";

  if (method === "initialize") {
    return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  }
  if (method === "session/new") {
    const entryArg = process.argv[2] || "codex";
    const isThreadSel = overridePath.includes("thread-selectors");
    boundProvider = entryArg === "agy" || entryArg === "antigravity" ? "antigravity" : "codex";
    const acct = resolveActiveAccount(boundProvider);
    boundSid = "sid-" + boundProvider + "-" + acct + "-" + Math.random().toString(36).slice(2, 7);
    const dataRoot = process.env.SYN_V2_DATA_DIR || "";
    if (dataRoot) {
      if (boundProvider === "codex") {
        const routesFile = path.join(dataRoot, "official-codex", "routes.json");
        fs.mkdirSync(path.dirname(routesFile), { recursive: true });
        const prev = fs.existsSync(routesFile) ? JSON.parse(fs.readFileSync(routesFile, "utf8")) : { threads: {} };
        prev.threads = { ...(prev.threads || {}), [boundSid]: acct };
        fs.writeFileSync(routesFile, JSON.stringify(prev), "utf8");
      } else {
        const stateFile = path.join(dataRoot, "official-agy", "router_state.json");
        fs.mkdirSync(path.dirname(stateFile), { recursive: true });
        const prev = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { session_accounts: {} };
        prev.session_accounts = { ...(prev.session_accounts || {}), [boundSid]: acct };
        fs.writeFileSync(stateFile, JSON.stringify(prev), "utf8");
      }
    }
    fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ method, overridePath, isThreadSel, provider: boundProvider, acct, sid: boundSid }) + "\n");
    return reply(id, { sessionId: boundSid });
  }
  if (method === "session/load") {
    fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ method, overridePath, sessionId: p.sessionId }) + "\n");
    boundSid = p.sessionId;
    return reply(id, {});
  }
  if (method === "session/prompt") {
    const promptText = String(p.prompt?.[0]?.text ?? "");
    const provider = boundProvider || "codex";
    const acct = resolveActiveAccount(provider);
    fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ method, overridePath, provider, acct, sid: p.sessionId, promptText }) + "\n");

    if (acct === "plus-a@example.test" && promptText.includes("RUN_CODEX_QUOTA")) {
      update(p.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-read-1",
        kind: "read",
        title: "Read config.json",
        status: "completed",
        rawInput: { path: "config.json" },
      });
      update(p.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Checking config before limit..." },
      });
      return send({
        id,
        error: {
          code: -32000,
          message: "You've hit your 5-hour usage limit. Upgrade to Pro or try again at Apr 21st, 2026 3:00 PM.",
        },
      });
    }

    if (acct === "agy-a@example.test" && promptText.includes("RUN_AGY_QUOTA")) {
      update(p.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-agy-1",
        kind: "read",
        title: "Read package.json",
        status: "completed",
        rawInput: { path: "package.json" },
      });
      return send({
        id,
        error: {
          code: -32603,
          message: "RESOURCE_EXHAUSTED: You have exhausted your capacity on this model. Quota will reset after 4h.",
        },
      });
    }

    update(p.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "DONE_ON:" + acct },
    });
    return reply(id, { stopReason: "end_turn" });
  }
  if (id !== undefined) reply(id, {});
});
`,
      { mode: 0o755 },
    );

    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    updateSelector(dataDir, (s) => {
      s.order = {
        codex: ["plus-a@example.test", "plus-b@example.test"],
        antigravity: ["agy-a@example.test", "agy-b@example.test"],
      };
      s.excluded = { codex: [], antigravity: [] };
    });

    const preferredMutations: Array<{ agent: string; email: string }> = [];
    const codexAccounts: QuotaAccount[] = [
      QuotaAccount.parse({ id: "plus-a@example.test", label: "Plus A", available: true, state: "ready", windows: [] }),
      QuotaAccount.parse({ id: "plus-b@example.test", label: "Plus B", available: true, state: "ready", windows: [] }),
    ];
    const agyAccounts: QuotaAccount[] = [
      QuotaAccount.parse({ id: "agy-a@example.test", label: "AGY A", available: true, state: "ready", windows: [] }),
      QuotaAccount.parse({ id: "agy-b@example.test", label: "AGY B", available: true, state: "ready", windows: [] }),
    ];

    const gw = makeGatewayStub({
      dataDir,
      getAccounts: (src) => (src === "codex" ? codexAccounts : agyAccounts),
      onPreferred: (agent, email) => preferredMutations.push({ agent, email }),
    });

    const entries: Entry[] = ["codex", "agy"].map((id) => ({
      id,
      label: id.toUpperCase(),
      command: process.execPath,
      args: [acpScript, id],
      installed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      models: [],
    }));

    const f = await fixture({ dataDir, gatewayService: gw, entries });
    await f.client.updateSettings({
      lennyAutoResume: { enabled: true, maxSwitchesPerTurn: 2, allowWaitForReset: true },
    });

    const project = await f.project();
    const threadA = await f.client.createThread({ projectId: project.projectId, entryId: "codex" });
    const threadB = await f.client.createThread({ projectId: project.projectId, entryId: "codex" });

    // Sibling threadB starts on plus-a@example.test
    await f.message(threadB.threadId, "SIBLING_INIT");
    const dB1 = await f.done(threadB.threadId);
    expect(dB1.items.some((i) => i.type === "assistant" && i.text.includes("DONE_ON:plus-a@example.test"))).toBe(true);

    // threadA executes tool_call then hits Codex 5h quota -> automatically switches to plus-b & continues seamlessly!
    await f.message(threadA.threadId, "RUN_CODEX_QUOTA_TASK");
    await expect.poll(async () => (await f.client.getThreadDetail(threadA.threadId)).thread.status, { timeout: 8_000 }).toBe("idle");
    const dA = await f.client.getThreadDetail(threadA.threadId);

    // Final assistant completed on plus-b@example.test
    expect(dA.items.some((i) => i.type === "assistant" && i.text.includes("DONE_ON:plus-b@example.test"))).toBe(true);
    // Original C2 quota_exhausted error preserved once
    expect(
      dA.items.filter((i): i is Extract<TranscriptItem, { type: "system_error" }> => i.type === "system_error" && i.errorEnvelope?.category === "quota_exhausted"),
    ).toHaveLength(1);
    // Global preferred MUST NOT be mutated! Global selector-overrides.json remains untouched!
    expect(preferredMutations).toEqual([]);
    const globalSelAfter = readSelector(dataDir);
    expect(globalSelAfter.order.codex).toEqual(["plus-a@example.test", "plus-b@example.test"]);
    expect(globalSelAfter.locked?.codex).toBeUndefined();

    // Per-thread selector for threadA locks plus-b; threadB has no per-thread selector and continues on plus-a!
    const selFileA = threadSelectorPath(dataDir, threadA.threadId);
    expect(fs.existsSync(selFileA)).toBe(true);
    expect(JSON.parse(fs.readFileSync(selFileA, "utf8")).locked.codex).toBe("plus-b@example.test");
    expect(fs.existsSync(threadSelectorPath(dataDir, threadB.threadId))).toBe(false);

    // Inspect wire calls: new ACP subprocess for threadA got SYN_SELECTOR_OVERRIDES=selFileA, session/new (not session/load),
    // packaged bootstrap context (original prompt + tool summary) and continuation toolSummary!
    const allCalls = fs.readFileSync(callsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const resumedPrompt = allCalls.find((c) => c.method === "session/prompt" && c.overridePath === selFileA);
    expect(resumedPrompt).toBeTruthy();
    expect(resumedPrompt.acct).toBe("plus-b@example.test");
    expect(resumedPrompt.promptText).toContain("RUN_CODEX_QUOTA_TASK");
    expect(resumedPrompt.promptText).toContain("Read config.json");
    expect(resumedPrompt.promptText).toContain("Checking config before limit...");
    expect(resumedPrompt.promptText).toContain("已执行的只读工具");
    expect(allCalls.some((c) => c.method === "session/load" && c.overridePath === selFileA)).toBe(false);

    // pendingBootstrap was consumed on end_turn while accountOverride stays bound to plus-b
    const metaA = new ConversationMeta(dataDir).getAccountOverride(threadA.threadId);
    expect(metaA?.account).toBe("plus-b@example.test");
    expect(metaA?.pendingBootstrap).toBeUndefined();

    // Verify sibling threadB still runs on plus-a@example.test!
    await f.message(threadB.threadId, "SIBLING_STILL_ON_A");
    const dB2 = await f.done(threadB.threadId);
    expect(dB2.items.filter((i) => i.type === "assistant" && i.text.includes("DONE_ON:plus-a@example.test"))).toHaveLength(2);

    // Also verify AGY native entry end-to-end auto-switch from agy-a to agy-b!
    const agyThread = await f.client.createThread({ projectId: project.projectId, entryId: "agy" });
    await f.message(agyThread.threadId, "RUN_AGY_QUOTA_TASK");
    await expect.poll(async () => (await f.client.getThreadDetail(agyThread.threadId)).thread.status, { timeout: 8_000 }).toBe("idle");
    const dAgy = await f.client.getThreadDetail(agyThread.threadId);
    expect(dAgy.items.some((i) => i.type === "assistant" && i.text.includes("DONE_ON:agy-b@example.test"))).toBe(true);
    expect(preferredMutations).toEqual([]);
    expect(readSelector(dataDir).order.antigravity).toEqual(["agy-a@example.test", "agy-b@example.test"]);
  }, 20_000);

  it("3. Strictly enforces vendor-level and account-level auto-switch toggles across UniversalAutoResume", async () => {
    const dir = makeTmpDir("syn-1d-toggles-");
    expect(UniversalAutoResume).toBe(LennyAutoResume);

    // (a) Account-level autoSwitchExcluded skips plus-b and selects plus-c
    updateSelector(dir, (s) => {
      setVendorAutoSwitchInSelector(s, "codex", true);
      setAccountAutoSwitchInSelector(s, "codex", "plus-b@example.test", false);
    });
    const selected: Array<{ source: string; account: string }> = [];
    const resumed: Array<{ threadId: string; account?: string }> = [];
    const stopped: Array<{ id: string; msg: string; outcome: string }> = [];
    const notified: Array<{ id: string; msg: string }> = [];

    const ar = new UniversalAutoResume(dir, {
      settings: () => ({ enabled: true, maxSwitchesPerTurn: 2, allowWaitForReset: true }),
      accounts: async () => [
        QuotaAccount.parse({ id: "plus-a@example.test", label: "A", available: false, state: "exhausted", windows: [] }),
        QuotaAccount.parse({ id: "plus-b@example.test", label: "B", available: true, state: "ready", windows: [] }),
        QuotaAccount.parse({ id: "plus-c@example.test", label: "C", available: true, state: "ready", windows: [] }),
      ],
      routing: async () => ({
        vendorAutoSwitch: { codex: true },
        autoSwitchExcluded: [{ provider: "codex", account: "plus-b@example.test" }],
      }),
      select: async (source, account) => {
        selected.push({ source, account });
      },
      resume: (plan, account) => {
        resumed.push({ threadId: plan.threadId, account });
      },
      notify: (id, msg) => notified.push({ id, msg }),
      stopped: (id, msg, outcome) => stopped.push({ id, msg, outcome }),
      valid: () => true,
    });
    onTestFinished(() => ar.dispose());

    await ar.exhausted({
      entryId: "codex",
      threadId: "t-acct-toggle",
      provider: "codex",
      account: "plus-a@example.test",
      retryCount: 0,
      requestId: "r-1",
    });
    expect(selected).toEqual([{ source: "codex", account: "plus-c@example.test" }]);
    expect(resumed).toEqual([{ threadId: "t-acct-toggle", account: "plus-c@example.test" }]);

    // (b) When vendor-level auto-switch is disabled, MUST NOT switch AND MUST NOT arm waiting_reset!
    selected.length = 0;
    resumed.length = 0;
    updateSelector(dir, (s) => {
      setVendorAutoSwitchInSelector(s, "codex", false);
    });
    await ar.exhausted({
      entryId: "codex",
      threadId: "t-vendor-off",
      provider: "codex",
      account: "plus-a@example.test",
      retryCount: 0,
      requestId: "r-2",
    });
    expect(selected).toEqual([]);
    expect(resumed).toEqual([]);
    expect(ar.plan("t-vendor-off")).toBeUndefined();
    expect(stopped).toContainEqual({
      id: "t-vendor-off",
      msg: "该厂商已关闭自动换号，已停止自动续跑",
      outcome: "error",
    });
  });

  it("4. Manual account switching has supreme authority over poolRemoved/excluded/autoSwitch flags, rejects deleted/needsLogin, and switches devin via clean_session_bootstrap without thread-selectors", async () => {
    const tmp = makeTmpDir("syn-1d-manual-");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    updateSelector(dataDir, (s) => {
      s.order = { codex: ["plus-a@example.test"], antigravity: ["agy-a@example.test"] };
      s.excluded = { codex: ["plus-removed@example.test"], antigravity: [] };
      s.locked = { codex: "plus-a@example.test" };
      setVendorAutoSwitchInSelector(s, "codex", false);
      setAccountAutoSwitchInSelector(s, "codex", "plus-removed@example.test", false);
    });
    addTombstone(dataDir, "codex", "plus-deleted@example.test");

    const gw = makeGatewayStub({
      dataDir,
      getAccounts: (src) => {
        if (src === "codex") {
          return [
            QuotaAccount.parse({ id: "plus-a@example.test", label: "A", available: true, state: "ready", windows: [] }),
            QuotaAccount.parse({
              id: "plus-removed@example.test",
              label: "Removed",
              available: false,
              state: "off",
              windows: [],
            }),
            QuotaAccount.parse({
              id: "plus-expired@example.test",
              label: "Expired",
              available: false,
              state: "needsLogin",
              needsReauth: true,
              authState: "expired",
              windows: [],
            }),
            QuotaAccount.parse({
              id: "plus-deleted@example.test",
              label: "Deleted",
              available: false,
              state: "off",
              windows: [],
            }),
          ];
        }
        if (src === "devin") {
          return [
            QuotaAccount.parse({ id: "devin-a@example.test", label: "Devin A", available: true, state: "ready", windows: [] }),
          ];
        }
        return [];
      },
    });
    // Include poolRemoved flag on GatewayQuotas account object as returned by real gateway
    vi.spyOn(gw, "getQuotas").mockResolvedValue({
      at: new Date().toISOString(),
      machine: { machineId: "m-1d", hostname: "host-1d", displayName: "Node 1D", osKind: "linux" },
      sources: [
        {
          id: "codex",
          name: "Codex",
          kind: "agent",
          health: "ok",
          remainingPct: 80,
          pools: [],
          accounts: [
            { id: "plus-a@example.test", label: "A", available: true, state: "ready", windows: [] },
            { id: "plus-removed@example.test", label: "Removed", available: false, state: "off", poolRemoved: true, windows: [] } as never,
            { id: "plus-expired@example.test", label: "Expired", available: false, state: "needsLogin", needsReauth: true, authState: "expired", windows: [] },
            { id: "plus-deleted@example.test", label: "Deleted", available: false, state: "off", windows: [] },
          ],
        },
        {
          id: "devin",
          name: "Devin",
          kind: "lenny",
          health: "ok",
          remainingPct: 80,
          pools: [],
          accounts: [
            { id: "devin-a@example.test", label: "Devin A", available: false, state: "off", poolRemoved: true, windows: [] } as never,
          ],
        },
        {
          id: "warp",
          name: "Warp",
          kind: "lenny",
          health: "ok",
          remainingPct: 80,
          pools: [],
          accounts: [
            { id: "warp-a@example.test", label: "Warp A", available: false, state: "off", poolRemoved: true, windows: [] } as never,
          ],
        },
      ],
    });

    const noopScript = path.join(tmp, "noop-acp.mjs");
    fs.writeFileSync(
      noopScript,
      `import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } }) + "\\n");
  else if (method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "s-1" } }) + "\\n");
  else if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }) + "\\n");
});`,
      { mode: 0o755 },
    );

    const entries: Entry[] = ["codex", "devin", "devin-cli", "lenny"].map((id) => ({
      id,
      label: id,
      command: process.execPath,
      args: [noopScript],
      installed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      models: [],
    }));
    const f = await fixture({ dataDir, gatewayService: gw, entries });
    const proj = await f.project();
    const codexThread = await f.client.createThread({ projectId: proj.projectId, entryId: "codex" });
    const devinThread = await f.client.createThread({ projectId: proj.projectId, entryId: "devin" });
    const devinCliThread = await f.client.createThread({ projectId: proj.projectId, entryId: "devin-cli" });
    const lennyThread = await f.client.createThread({ projectId: proj.projectId, entryId: "lenny" });

    // Manual switch into poolRemoved + excluded + autoSwitchExcluded + vendorAutoSwitch=false + locked-other account SUCCEEDS!
    const sw = await f.client.switchThreadAccount(codexThread.threadId, { account: "plus-removed@example.test" });
    expect(sw.account).toBe("plus-removed@example.test");
    expect(sw.mode).toBe("clean_session_bootstrap");
    const threadSel = JSON.parse(fs.readFileSync(threadSelectorPath(dataDir, codexThread.threadId), "utf8"));
    expect(threadSel.locked.codex).toBe("plus-removed@example.test");
    expect(threadSel.excluded.codex).not.toContain("plus-removed@example.test");
    // Global selector stays untouched!
    expect(readSelector(dataDir).excluded.codex).toContain("plus-removed@example.test");

    // Deleted account rejected with 400
    await expect(
      f.client.switchThreadAccount(codexThread.threadId, { account: "plus-deleted@example.test" }),
    ).rejects.toMatchObject({ status: 400 });

    // Expired / needsReauth account rejected with 409
    await expect(
      f.client.switchThreadAccount(codexThread.threadId, { account: "plus-expired@example.test" }),
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining("目标账号登录凭据已失效，请先重新登录") });

    // Official devin / devin-cli manual switch succeeds via XDG-isolated clean_session_bootstrap without writing thread-selectors
    for (const tid of [devinThread.threadId, devinCliThread.threadId]) {
      const devinSw = await f.client.switchThreadAccount(tid, { account: "devin-a@example.test" });
      expect(devinSw.mode).toBe("clean_session_bootstrap");
      expect(devinSw.account).toBe("devin-a@example.test");
      expect(fs.existsSync(threadSelectorPath(dataDir, tid))).toBe(false);
    }

    // Lenny entry switching to active warp:<account> (even poolRemoved!) still works 100%
    const lennySw = await f.client.switchThreadAccount(lennyThread.threadId, { account: "warp:warp-a@example.test" });
    expect(lennySw.mode).toBe("lenny_thread_override");
    expect(lennySw.account).toBe("warp-a@example.test");
  });

  it("5. L135 wake probes recovery when quota reset boundary passes with stale pre-reset snapshot, and L157 official CLI timeout kills hung child cleanly", async () => {
    // L135 test with fake timers
    vi.useFakeTimers();
    const baseMs = Date.parse("2026-12-13T10:00:00Z");
    vi.setSystemTime(baseMs);
    const dir = makeTmpDir("syn-1d-l135-");
    const resetIso = new Date(baseMs + 60_000).toISOString();
    const staleReadIso = new Date(baseMs - 10_000).toISOString();
    let refreshCalls = 0;
    let resumedCount = 0;
    let stopCount = 0;

    const ar = new LennyAutoResume(dir, {
      settings: () => ({ enabled: true, maxSwitchesPerTurn: 2, allowWaitForReset: true }),
      accounts: async () => [
        QuotaAccount.parse({
          id: "slot-1",
          label: "slot-1",
          state: "exhausted",
          available: false,
          stale: true,
          resetExpired: true,
          readAt: staleReadIso,
          nextResetAt: resetIso,
          windows: [],
        }),
      ],
      refreshAccounts: async () => {
        refreshCalls += 1;
        // Even if gateway cache is still lagging behind reset boundary, resetExpired + stale pre-reset readAt allows probing!
        return [
          QuotaAccount.parse({
            id: "slot-1",
            label: "slot-1",
            state: "exhausted",
            available: false,
            stale: true,
            resetExpired: true,
            readAt: staleReadIso,
            nextResetAt: resetIso,
            windows: [],
          }),
        ];
      },
      select: async () => {},
      resume: () => {
        resumedCount += 1;
      },
      notify: () => {},
      stopped: () => {
        stopCount += 1;
      },
      valid: () => true,
    });
    onTestFinished(() => ar.dispose());

    await ar.exhausted({
      entryId: "codex",
      threadId: "t-l135",
      provider: "codex",
      account: "slot-1",
      retryCount: 0,
      requestId: "req-l135",
    });
    expect(ar.plan("t-l135")?.state).toBe("waiting_reset");
    await vi.advanceTimersByTimeAsync(61_000);
    expect(refreshCalls).toBe(1);
    expect(resumedCount).toBe(1);
    expect(stopCount).toBe(0);
    vi.useRealTimers();

    // L157 test: hung official CLI process (ignores SIGTERM) is terminated within bounded timeout via SIGKILL
    const cliDir = makeTmpDir("syn-1d-l157-");
    const pidFile = path.join(cliDir, "hung.pid");
    const hungScript = path.join(cliDir, "hung-opencode.mjs");
    fs.writeFileSync(
      hungScript,
      `#!${process.execPath}
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on("SIGTERM", () => { /* intentionally ignore SIGTERM to test SIGKILL fallback */ });
setInterval(() => {}, 60000);
`,
      { mode: 0o755 },
    );
    const hungEntry: Entry = {
      id: "opencode",
      label: "OpenCode",
      command: hungScript,
      args: ["acp"],
      installed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      models: [],
    };
    const started = Date.now();
    await expect(readOpenCodeAccounts(hungEntry, { timeoutMs: 150 })).rejects.toMatchObject({
      status: 504,
      message: expect.stringContaining("官方 CLI 响应超时"),
    });
    expect(Date.now() - started).toBeLessThan(3_000);

    // Confirm child process actually exited via SIGKILL fallback
    const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    await expect
      .poll(
        () => {
          try {
            process.kill(childPid, 0);
            return "alive";
          } catch {
            return "dead";
          }
        },
        { timeout: 2_000, interval: 50 },
      )
      .toBe("dead");
  });

  it("6. Priority 4 attribution resolves unique active account from selector+quotas and stops honestly when ambiguous", async () => {
    const dir = makeTmpDir("syn-1d-p4-");
    const resumed: Array<{ threadId: string; account?: string }> = [];
    const stopped: Array<{ id: string; msg: string }> = [];
    let quotaRows: QuotaAccount[] = [
      QuotaAccount.parse({ id: "only-active@example.test", label: "Only", available: true, state: "ready", windows: [] }),
      QuotaAccount.parse({ id: "backup@example.test", label: "Backup", available: false, state: "off", windows: [] }),
      QuotaAccount.parse({ id: "standby@example.test", label: "Standby", available: true, state: "ready", windows: [] }),
    ];
    // Mark backup as off via selector excluded so only-active & standby remain; first test with single active, then ambiguous 2 active!
    quotaRows = [
      QuotaAccount.parse({ id: "only-active@example.test", label: "Only", available: true, state: "ready", windows: [] }),
      QuotaAccount.parse({ id: "removed-acct@example.test", label: "Rem", available: false, state: "off", windows: [] }),
    ];
    const ar = new LennyAutoResume(dir, {
      settings: () => ({ enabled: true, maxSwitchesPerTurn: 2, allowWaitForReset: false }),
      accounts: async () => quotaRows,
      select: async () => {},
      resume: (p, acct) => resumed.push({ threadId: p.threadId, account: acct }),
      notify: () => {},
      stopped: (id, msg) => stopped.push({ id, msg }),
      valid: () => true,
    });
    onTestFinished(() => ar.dispose());

    // Single active account in quotas (even without selector.order) -> resolves only-active@example.test, then stops because no backup exists
    await ar.exhausted({
      entryId: "codex",
      threadId: "t-unique",
      provider: "codex",
      account: "",
      retryCount: 0,
      requestId: "req-u",
    });
    expect(stopped).toContainEqual({
      id: "t-unique",
      msg: "额度用尽，没有可用账号或可靠的重置时间，请手动继续",
    });

    // Two active accounts with empty selector.order and no locked -> genuinely ambiguous -> honest stop
    stopped.length = 0;
    quotaRows = [
      QuotaAccount.parse({ id: "ambig-a@example.test", label: "A", available: true, state: "ready", windows: [] }),
      QuotaAccount.parse({ id: "ambig-b@example.test", label: "B", available: true, state: "ready", windows: [] }),
    ];
    await ar.exhausted({
      entryId: "codex",
      threadId: "t-ambig",
      provider: "codex",
      account: "",
      retryCount: 0,
      requestId: "req-a",
    });
    expect(resumed).toEqual([]);
    expect(stopped).toContainEqual({
      id: "t-ambig",
      msg: "额度用尽，无法确认当前来源账号，已停止自动续跑",
    });
  });
});
