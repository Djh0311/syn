import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { startKernel } from "../src/kernel/server";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import * as P from "../src/shared/protocol";
import { invoke, tools } from "../src/cli/workbench";
import type { UpgradeOptions } from "../src/kernel/gateway/upgradeService";

afterEach(() => vi.unstubAllEnvs());

async function setup() {
  const dir = fs.mkdtempSync(join(tmpdir(), "syn-m3-server-"));
  const file = join(dir, "claude");
  fs.writeFileSync(file, `#!/bin/sh
case "$1 $2" in
  "auth status") echo probe >> "$0.probes"; echo '{"loggedIn":true}' ;;
  "--version ") echo '1.0.0' ;;
  "-p "*) echo '{"type":"system","subtype":"init","session_id":"fixture-sid"}'
          echo '{"type":"result","result":"ok","rate_limit_info":{"status":"allowed"}}' ;;
  *) printf 'pid=%s tty=%s args=[%s]\\n' "$$" "$(test -t 0 && echo yes)" "$*"; read -r line ;;
esac
`, { mode: 0o700 });
  const token = randomUUID();
  vi.stubEnv("SYN_V2_CLAUDE_BIN", file);
  vi.stubEnv("SYN_V2_AUTH_TOKEN", token);
  const machine: P.MachineDescriptor = { machineId: "mock", displayName: "Mock", osKind: "linux", hostname: "mock" };
  const magpie: P.MagpieStatus = { installed: true, running: true, gatewayPort: 3425, webPort: 3430, ownership: "external" };
  const magpieManager = { probeRunning: vi.fn(async () => magpie), ensureRunning: vi.fn(async () => magpie), dispose: vi.fn(async () => {}) };
  const at = new Date().toISOString();
  const routing: P.GatewayRoutingResponse = { at, machine, canChange: true, canArrangeAccounts: true, claudeNote: "",
    agy: { strategy: "", accounts: [] }, codex: { strategy: "", accounts: [] },
    lenny: { routing: "", affinity: "", groups: 0, multi: 0, mixed: false, sources: [] }, models: [], mcpConnections: [] };
  const gatewayService = {
    getQuotas: vi.fn(async () => ({ at, machine, sources: [] })), getRouting: vi.fn(async () => routing),
    setRoutingStrategy: vi.fn(async (_req: P.SetRoutingStrategyRequest) => routing),
    setAccountOrder: vi.fn(async (_req: P.SetAccountOrderRequest) => routing),
    updateModels: vi.fn(async (_req: P.UpdateModelsRequest) => routing),
  };
  const totals = { totalTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, cacheCreationTokens: 0,
    outputTokens: 0, reasoningTokens: 0, cacheSavingsUsd: 0, estimatedUsd: 0, conversations: 0 };
  const usageService = { getSummary: vi.fn(async (range: P.UsageRange) => ({ range, generatedAt: at, machine, pricingNote: "",
    overview: { totals, providers: [], series: [], byModel: [], byDate: [] }, projects: [],
    scanMeta: {partial:false, filesScanned: 0, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 0 } })) };
  const upgrades = { machine, at, components: [], history: [] };
  const entriesFile = join(dir, "entries.json");
  const upgradeService = (options: UpgradeOptions) => {
    function activate(command: string) {
      fs.writeFileSync(entriesFile, JSON.stringify([{ id: "codex", command, capabilities: { mcp: true, cancel: true, loadSession: true } }]));
      options.onActiveVersionsChanged!();
    }
    return {
      getUpgrades: async () => upgrades,
      stageAndVerify: async (req: P.StageVerifyUpgradeRequest) => {
        activate("/fixture/" + req.targetVersion);
        return { ...upgrades, ok: true, targetVersion: req.targetVersion!, checkedAt: at, steps: [], summary: "ok" };
      },
      rollback: async (req: P.RollbackUpgradeRequest) => { activate("/fixture/" + req.targetVersion); return upgrades; },
    };
  };
  const kernel = await startKernel({ host: "127.0.0.1", port: 0, dataDir: dir, entriesFile, authToken: token,
    disableAutoMagpie: true, mcpServers: [], gatewayService, usageService, upgradeService });
  onTestFinished(async () => { await kernel.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const client = new RemoteKernelClient(kernel.baseUrl, { token });
  const raw = (path: string, init?: RequestInit) => fetch(kernel.baseUrl + path, { ...init, headers: { authorization: "Bearer " + token } });
  return { kernel, client, raw, dir, file, magpieManager, gatewayService, routing, upgrades };
}

test("Claude status caches the official auth probe and persists both mode verbs", async () => {
  const { client, raw, dir, file, magpieManager, kernel } = await setup();
  const status = await client.gatewayStatus();
  expect(status.claude).toMatchObject({ installed: true, binaryPath: file, loggedIn: true, mode: "structured" });
  expect(magpieManager.ensureRunning).not.toHaveBeenCalled();
  expect((await raw("/api/gateway/magpie/ensure", { method: "POST" })).status).toBe(410);
  expect(magpieManager.ensureRunning).not.toHaveBeenCalled();
  expect(await client.setClaudeMode({ mode: "terminal" })).toMatchObject({ mode: "terminal" });
  expect(JSON.parse(fs.readFileSync(join(dir, "gateway/claude-mode.json"), "utf8"))).toEqual({ mode: "terminal" });
  expect(await (await raw("/api/gateway/claude/mode", { method: "PUT", body: '{"mode":"structured"}' })).json()).toMatchObject({ mode: "structured" });
  expect(fs.readFileSync(file + ".probes", "utf8").trim()).toBe("probe");
  await kernel.dispose();
  // v0.2.7 F-096: MagpieManager is retired; disposed kernel no longer manages legacy magpie.
  expect(magpieManager.dispose).not.toHaveBeenCalled();
});

test("official login and structured-session handoff use a real project PTY and reap the process", async () => {
  const { client, dir, file } = await setup();
  const { projectId } = await client.createProject({ name: "PTY", cwd: dir });
  const { threadId } = await client.createThread({ projectId, entryId: "claude" });
  await client.sendMessage(threadId, { text: "hello", requestId: randomUUID() });
  await expect.poll(async () => (await client.getThreadDetail(threadId)).thread.acpSessionId).toBe("fixture-sid");
  await expect.poll(async () => (await client.gatewayStatus()).claude.lastRateLimits).toEqual({ status: "allowed" });
  for (const [terminal, args] of [
    [await client.claudeLoginTerminal({}), "auth login"],
    [await client.claudeTerminalResume({ projectId, threadId }), "--resume fixture-sid"],
    [await client.claudeTerminalResume({ projectId, sessionId: "explicit" }), "--resume explicit"],
    [await client.claudeTerminalResume({ projectId }), ""],
  ] as const) {
    expect(terminal).toMatchObject({ projectId, shell: file, cwd: dir });
    const output = async () => (await client.readTerminalOutput(terminal.terminalId)).output;
    await expect.poll(output).toContain("tty=yes args=[" + args + "]");
    const pid = Number(/pid=(\d+)/.exec(await output())![1]);
    await client.deleteTerminal(terminal.terminalId);
    expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
  }
  await expect(client.claudeTerminalResume({ projectId, sessionId: "--version" })).rejects.toMatchObject({ status: 400 });
  expect(await client.listTerminals()).toEqual([]);
});

test("usage, gateway routing and read-only module and workbench commands dispatch through HTTP", async () => {
  const { client, raw, gatewayService, routing, dir, kernel } = await setup();
  expect((await client.usage("7d")).range).toBe("7d");
  expect(await (await raw("/api/usage")).json()).toMatchObject({ range: "30d" });
  expect((await raw("/api/usage?range=1y")).status).toBe(400);
  expect(await client.gatewayRouting()).toEqual(routing);
  const strategy = { engine: "agy", routing: "order" } as const;
  expect(await client.setRoutingStrategy(strategy)).toEqual(routing);
  expect(gatewayService.setRoutingStrategy).toHaveBeenCalledWith(strategy);
  await client.setAccountFirst({ engine: "codex", user: "a" });
  await client.setAccountOrder({ engine: "agy", users: ["b","a"] });
  expect(gatewayService.setAccountOrder.mock.calls).toEqual([[{ engine: "codex", user: "a" }], [{ engine: "agy", users: ["b","a"] }]]);
  expect(await client.updateModels({ sources: [] })).toEqual(routing);
  expect(gatewayService.updateModels).toHaveBeenCalledWith({ sources: [] });
  const commands = (await client.listCommands()).filter(c => c.moduleId === "model-gateway");
  expect(commands.map(c => c.commandId).sort()).toEqual(["gateway.quotas", "gateway.status", "gateway.usage"]);
  const workbench = (name: string, args = {}) => invoke(name, args, "mcp", { url: kernel.baseUrl, dataDir: dir });
  for (const [commandId, name, expected] of [
    ["gateway.status", "gateway_status", { claude: { loggedIn: true } }],
    ["gateway.quotas", "gateway_quotas", { sources: [] }],
    ["gateway.usage", "usage_summary", { range: "90d" }],
  ] as const) {
    const input = name === "usage_summary" ? { range: "90d" } : {};
    expect((await client.invokeCommand({ commandId, input })).result).toMatchObject(expected);
    expect(await workbench(name, input)).toMatchObject(expected);
  }
  expect([...tools.keys()].filter(n => /gateway|usage|terminal|routing|upgrade|model|claude|settings|crossagent|git|pull_request/i.test(n)).sort())
    .toEqual([...Object.values(P.gatewayAccountCapabilities),"gateway_account_set_order","gateway_accounts_list","gateway_live_feed","gateway_login_status","gateway_login_cancel","gateway_quotas","gateway_realtime_state","gateway_routing","gateway_status","get_project_git_info","list_terminals","read_terminal","usage_agy_metering","usage_ledger","usage_summary"].sort());
});

test("upgrade and rollback reload the catalog and publish the new entries over WebSocket", async () => {
  const { client, upgrades } = await setup();
  expect(await client.gatewayUpgrades()).toEqual(upgrades);
  expect(await client.checkUpgrades()).toEqual(upgrades);
  const snapshot = await client.snapshot();
  const ws = await client.openSocket(snapshot.epoch, snapshot.seq, new AbortController().signal);
  const commands: string[] = [];
  ws.onmessage = e => {
    const event = JSON.parse(String(e.data)).event;
    if (event?.type === "entries-updated") commands.push(event.entries.find((v: P.AcpEntryDescriptor) => v.id === "codex").command);
  };
  try {
    await new Promise(resolve => ws.onopen = resolve);
    expect(await confirmed(client, c=>c.stageVerifyUpgrade({ componentId: "codex-acp", targetVersion: "new" }))).toEqual(upgrades);
    expect((await client.entries()).find(e => e.id === "codex")?.command).toBe("/fixture/new");
    await confirmed(client, c=>c.rollbackUpgrade({ componentId: "codex-acp", targetVersion: "old" }));
    await expect.poll(() => commands).toEqual(["/fixture/new", "/fixture/old"]);
    expect((await client.entries()).find(e => e.id === "codex")?.command).toBe("/fixture/old");
  } finally { ws.close(); }
});

async function confirmed<T>(client:import("../src/shared/remoteClient").RemoteKernelClient, op:(c:typeof client)=>Promise<T>) {
  const ticket=await op(client).then(()=>{throw Error("Expected confirmation")}, error=>{
    expect(error.code).toBe("GAVEL_REQUIRED");
    return error.ticket.id;
  });
  // v0.3.13 explicit two-step mode for withGavelTicket retry
  await client.confirmGavelTicket(ticket, { autoExecute: false });
  return op(client.withGavelTicket(ticket));
}
