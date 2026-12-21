import { pluginWorkerFixture } from "./fixtures/upgrade-plugin-worker";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { promisify } from "node:util";
import { spawnSync, execFile } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { act, createElement } from "react";
import { Window } from "happy-dom";
import { createRoot } from "react-dom/client";
import { runDoctorChecks } from "../src/kernel/doctor";
import { CURRENT_DB_SCHEMA_VERSION } from "../src/kernel/db";
import { ensureSynCliShim } from "../src/kernel/nodeRuntime";
import { applyVersion, OPTIONAL_VERSION_BUNDLE_FILES, VERSION_BUNDLE_FILES } from "../src/shared/selfUpgrade";
import { getAppVersion } from "../src/shared/serviceUnit";
import { renewalOwnershipPath, readRenewalOwnershipStatus } from "../src/shared/renewalOwnership";
import { diagnoseNode, useWorkbench } from "../src/renderer/store/workbenchStore";
import { SelectorDiagnostic } from "../src/renderer/widgets/AccountCard/SelectorDiagnostic";
import { fixture } from "./kernelFixture";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-wiring-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
});
function cli(args: string[], code = 0) {
  const res = spawnSync(process.execPath, ["dist/main/syn.cjs", ...args, "--data-dir", dir, "--json"], {
    encoding: "utf8", env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH, SYN_V2_DATA_DIR: path.join(dir, "default"), NODE_NO_WARNINGS: "1" },
    timeout: 20000,
  });
  expect(res.status, res.stderr).toBe(code);
  return JSON.parse(res.stdout || res.stderr);
}
it("rejects the removed online restore option before touching the data directory", () => {
  expect(cli(["backup", "restore", "--allow-while-running"], 1)).toEqual({ error: "Unexpected option" });
  expect(fs.readdirSync(dir)).toEqual([]);
});

it.each(["apply", "rollback"])("rejects upgrade %s service changes for a custom data directory", action => {
  expect(cli(["upgrade", action, "--version", "0.1.1", "--apply-service"], 1).error)
    .toBe("--apply-service 仅允许对默认数据目录执行，避免测试目录改写本机服务");
  expect(fs.readdirSync(dir)).toEqual([]);
});

it("restores a deleted SQLite row and dialogue file through the CLI", () => {
  const dest = path.join(dir, "backup", "copy");
  const chat = path.join(dir, "threads", "chat.jsonl");
  fs.mkdirSync(path.dirname(chat));
  fs.writeFileSync(chat, '{"text":"hello"}\n');
  const file = path.join(dir, "kernel.sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE projects(id TEXT); INSERT INTO projects VALUES ('example')");
    cli(["backup", "run", "--dest", dest]);
    expect(cli(["backup", "status", "--dest", dest, "--verify"])).toMatchObject({ integrityOk: true });
    db.exec("DELETE FROM projects");
  } finally { db.close(); }
  fs.unlinkSync(chat);
  cli(["backup", "restore", "--from", dest]);
  const restored = new DatabaseSync(file, { readOnly: true });
  try { expect(restored.prepare("SELECT id FROM projects").get()?.id).toBe("example"); }
  finally { restored.close(); }
  expect(fs.readFileSync(chat, "utf8")).toBe('{"text":"hello"}\n');
});

it("stages, probes, blocks a broken build and rolls back a forced CLI activation", async () => {
  const f=await fixture({dataDir:dir});
  async function switchVersion(args:string[], expected=0) {
    const run=(extra:string[])=>promisify(execFile)(process.execPath,["dist/main/syn.cjs","--json","--url",f.url,"--data-dir",dir,...args,...extra],
      {env:{...process.env,SYN_V2_AUTH_TOKEN:"",NODE_NO_WARNINGS:"1"}});
    const blocked=await run([]).then(()=>{throw Error("Expected ticket")},e=>JSON.parse(e.stderr));
    expect(blocked.code).toBe("GAVEL_REQUIRED");
    // v0.3.13 explicit two-step mode for CLI --gavel-ticket retry
    await f.client.confirmGavelTicket(blocked.ticket.id, { autoExecute: false });
    const status=await run(["--gavel-ticket",blocked.ticket.id]).then(({stdout})=>{
      expect(JSON.parse(stdout).rescueCommand).toContain(path.join(dir,"rollback-launcher.mjs"));
      return 0;
    },e=>e.code);
    expect(status).toBe(expected);
  }
  const source = path.join(dir, "source");
  fs.mkdirSync(source);
  for (const file of [...VERSION_BUNDLE_FILES, ...OPTIONAL_VERSION_BUNDLE_FILES]) fs.copyFileSync(path.join("dist/main", file), path.join(source, file));
  const node = ["--node-bin", process.execPath];
  cli(["upgrade", "stage", "--version", getAppVersion(), "--from", source]);
  expect(cli(["upgrade", "test", "--version", getAppVersion(), ...node]).ok).toBe(true);
  await switchVersion(["upgrade", "apply", "--version", getAppVersion(), ...node]);
  fs.writeFileSync(path.join(source, "kernel.cjs"), "process.exit(1)");
  cli(["upgrade", "stage", "--version", "broken", "--from", source]);
  expect(cli(["upgrade", "test", "--version", "broken", ...node], 1)).toMatchObject({ok:false,stage:"gateway",error:expect.stringContaining("版本")});
  // Give the synthetic release its matching gateway so probing reaches the broken kernel.
  fs.writeFileSync(path.join(source, "account-gateway.cjs"), pluginWorkerFixture + `require("node:http").createServer((req,res) =>
    pluginResponse(req,res) || res.end(JSON.stringify({ok:true,backend:"syn-account-gateway",version:"broken"})))
    .listen(Number(process.argv[process.argv.indexOf("--port")+1]),"127.0.0.1")`);
  cli(["upgrade","stage","--version","broken","--from",source,"--overwrite"]);
  expect(cli(["upgrade","test","--version","broken",...node],1)).toMatchObject({ok:false,stage:"kernel"});
  await switchVersion(["upgrade", "apply", "--version", "broken", ...node], 1);
  expect(cli(["upgrade", "status"]).activeVersion).toBe(getAppVersion());
  await switchVersion(["upgrade", "apply", "--version", "broken", "--skip-probe", ...node]);
  expect(cli(["upgrade", "status"]).activeVersion).toBe("broken");
  await switchVersion(["upgrade", "rollback", ...node]);
  expect(cli(["upgrade", "status"])).toMatchObject({ activeVersion: getAppVersion(), previousVersion: "broken" });
}, 60000);

it("edits local renewal ownership and rejects a Claude Team gateway rule", () => {
  cli(["renewal", "set-default", "--owner", "external"]);
  expect(cli(["renewal", "set-default", "--owner", "syn-gateway"], 1).error).toContain("逐个用 syn renewal set 登记");
  cli(["renewal", "set", "--provider", "local", "--account-id", "test", "--owner", "magpie"]);
  expect(cli(["renewal", "set", "--provider", "claude-team", "--account-id", "test", "--owner", "syn-gateway"], 1).error).toContain("Claude Team");
  expect(cli(["renewal", "show"]).summary).toMatchObject({ valid: true, defaultOwner: "external", magpieOwnedCount: 1 });
});

const machine = { machineId: "test", displayName: "test", hostname: "test", osKind: "linux" as const };
const health = { ok: true, machine, version: getAppVersion(), activeVersion: null, protocolVersion: 1 as const,
  epoch: "test", seq: 0, uptimeMs: 1 };
async function listen(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const close = async () => {
    if (server.listening) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  };
  onTestFinished(close);
  return { url: "http://127.0.0.1:" + (server.address() as { port: number }).port, close };
}
it("skips startup capability probing even when the Claude executable is installed", async () => {
  const fake = path.join(dir, "claude");
  const marker = path.join(dir, "claude-started");
  fs.writeFileSync(fake, '#!/bin/sh\n: > "$(dirname "$0")/claude-started"\n', { mode: 0o755 });
  vi.stubEnv("SYN_V2_CLAUDE_BIN", fake);
  vi.stubEnv("SYN_V2_DISABLE_AUTO_PROBE", "1");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const kernel = await fixture({ entries: undefined });
  expect((await kernel.client.entries()).find(entry => entry.id === "claude"))
    .toMatchObject({ command: fake, installed: true });
  await new Promise(resolve => setTimeout(resolve, 250));
  expect(fs.existsSync(marker)).toBe(false);
});

it("preserves the active version's CLI shim when the kernel starts", async () => {
  const version = "0.1.1";
  const slot = path.join(dir, "versions", version);
  fs.mkdirSync(slot, { recursive: true });
  fs.writeFileSync(path.join(dir, "versions/state.json"), JSON.stringify({
    schemaVersion: 1, activeVersion: version, previousVersion: null, updatedAt: new Date().toISOString(), history: [],
  }));
  const bundle = path.join(slot, "syn.cjs");
  fs.writeFileSync(bundle, "// fixture");
  const windows = process.platform === "win32";
  const shim = path.join(dir, "bin", windows ? "syn.cmd" : "syn");
  fs.mkdirSync(path.dirname(shim));
  const content = windows ? `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${process.execPath}" "${bundle}" %*\r\n`
    : `#!/bin/sh\nexec '${process.execPath}' '${bundle}' "$@"\n`;
  fs.writeFileSync(shim, content, { mode: 0o755 });
  const kernel = await fixture({ dataDir: dir });
  expect((await kernel.client.health()).activeVersion).toBe(version);
  expect(fs.readFileSync(shim, "utf8")).toBe(content);
});

it("keeps health available while doctor reports a corrupt upgrade state", async () => {
  const stub = await listen((_, res) => res.writeHead(503).end());
  vi.stubEnv("SYN_OWN_GATEWAY_URL", stub.url);
  vi.stubEnv("SYN_OWN_MCP_URL", stub.url);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  fs.mkdirSync(path.join(dir, "versions"));
  fs.writeFileSync(path.join(dir, "versions/state.json"), "{");
  const kernel = await fixture({ dataDir: dir });
  expect((await fetch(kernel.url + "/api/health")).status).toBe(200);
  expect(await kernel.client.health()).toMatchObject({ ok: true, activeVersion: null, upgradeStateError: true });
  const report = await kernel.client.doctor();
  expect(report.checks.find(c => c.id === "version_consistency")).toMatchObject({ status: "fail" });
  expect(report.checks.find(c => c.id === "bridge_e2e")).toMatchObject({
    label: "远端节点可达", status: "warn", summary: "未配置远端节点，未验证",
  });
});

it("accepts Windows shims written by both the runtime and the upgrader", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  vi.stubEnv("PATH", path.join(dir, "bin"));
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const { synBin } = ensureSynCliShim(dir);
    expect(path.basename(synBin)).toBe("syn.cmd");
    const checkShim = async (ending: string) => {
      expect(fs.readFileSync(synBin, "utf8").endsWith(ending)).toBe(true);
      const report = await runDoctorChecks({ dataDir: dir, home: dir, machine,
        kernelUrl: "invalid", gatewayUrl: "invalid", mcpUrl: "invalid" });
      expect(report.checks.find(c => c.id === "entry_integrity")).toMatchObject({ status: "ok" });
    };
    await checkShim("%*");
    await applyVersion({ dataDir: dir, version: "0.1.1", sourceDir: path.resolve("dist/main"), skipProbe: true });
    await checkShim("%*\r\n");
  } finally {
    Object.defineProperty(process, "platform", platform);
    vi.unstubAllEnvs();
  }
});

it("diagnoses downgrade, policy conflicts, active version skew, unstable Node and bridge health", async () => {
  let gatewayOwnership = readRenewalOwnershipStatus(dir).summary;
  const server = await listen((req, res) => res.end(JSON.stringify(req.url === "/status" ?
    { backend: "syn-account-gateway", ok: true, mcpRunning: true, renewalOwnership: gatewayOwnership } : health)));
  const deps = { dataDir: dir, home: dir, machine, kernelUrl: server.url, mcpUrl: server.url, gatewayUrl: server.url,
    bridgeEndpoints: [{ label: "测试桥", baseUrl: server.url }] };
  const db = new DatabaseSync(path.join(dir, "kernel.sqlite"));
  db.exec("PRAGMA user_version=" + (CURRENT_DB_SCHEMA_VERSION + 1));
  db.close();
  const versions = path.join(dir, "versions");
  for (const version of [health.version, "other"]) fs.mkdirSync(path.join(versions, version), { recursive: true });
  fs.writeFileSync(path.join(versions, "state.json"), JSON.stringify({ schemaVersion: 1, activeVersion: "other",
    previousVersion: null, updatedAt: new Date().toISOString(), history: [] }));
  const node = path.join(dir, "node");
  fs.symlinkSync(process.execPath, node);
  const script = path.join(versions, health.version, "kernel.cjs");
  fs.writeFileSync(script, "// fixture");
  const units = path.join(dir, ".config/systemd/user");
  fs.mkdirSync(units, { recursive: true });
  fs.writeFileSync(path.join(units, "syn-kernel.service"), "ExecStart=" + node + " " + script);
  // Install a valid shim so the warning can be distinguished from an invalid entry.
  fs.mkdirSync(path.join(dir, "bin"));
  const syn = path.join(versions, health.version, "syn.cjs");
  fs.writeFileSync(syn, "// fixture");
  fs.writeFileSync(path.join(dir, "bin/syn"), "#!/bin/sh\nexec '" + node + "' '" + syn + "' \"$@\"\n", {mode: 0o755});
  vi.stubEnv("PATH", path.join(dir, "bin"));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const check = async () => Object.fromEntries((await runDoctorChecks(deps)).checks.map(c => [c.id, c]));
  const first = await check();
  expect(first.database).toMatchObject({ ready: false, status: "fail", summary: expect.stringContaining("已拒绝打开以保护数据") });
  expect(first.version_consistency).toMatchObject({ status: "warn", summary: expect.stringContaining("激活版本 other") });
  expect(first.entry_integrity).toMatchObject({ status: "warn", summary: expect.stringContaining("易变动目录") });
  expect(first.renewal_ownership.status).toBe("ok");
  expect(first.bridge_e2e.status).toBe("ok");
  gatewayOwnership = { ...gatewayOwnership, conflictCount: 1, valid: false };
  expect((await check()).renewal_ownership).toMatchObject({ status: "fail", ready: false });
  const policy = cli(["renewal", "set", "--provider", "demo", "--account-id", "a", "--owner", "magpie"]);
  policy.accounts.push({ ...policy.accounts[0], owner: "external" });
  fs.writeFileSync(renewalOwnershipPath(dir), JSON.stringify(policy));
  await server.close();
  const last = await check();
  expect(last.renewal_ownership).toMatchObject({ status: "fail", ready: false });
  expect(last.bridge_e2e).toMatchObject({ status: "warn", summary: expect.stringContaining("测试桥") });
});

it("reports live reachability independently of pairing and timestamps the CLI cache", async () => {
  const local = await fixture(), remote = await fixture({ authToken: "fixture-only" });
  expect(await local.client.health()).toMatchObject({ dbSchemaVersion: CURRENT_DB_SCHEMA_VERSION, activeVersion: null });
  const node = { nodeId: "remote", label: "Remote", baseUrl: remote.url, token: "fixture-only", isLocal: false };
  for (const [token, authorized] of [["fixture-only", true], ["wrong", false], ["", null]] as const) {
    await local.client.saveNodes([{ ...node, token }]);
    const live = await local.client.listNodes();
    expect(live.source).toBe("live");
    for (const n of live.nodes) expect(n).toMatchObject({ reachable: true, authorized: n.isLocal || authorized,
      source: "live", checkedAt: expect.any(String), cachedAt: expect.any(String) });
    expect(JSON.stringify(live)).not.toMatch(/"token"|fixture-only/);
  }
  const file = path.join(dir, "desktop-nodes.json");
  fs.writeFileSync(file, JSON.stringify([node]));
  const observed=(await local.client.listNodes()).nodes;
  fs.mkdirSync(path.join(dir,"modules/machines"),{recursive:true});
  fs.writeFileSync(path.join(dir,"modules/machines/probe-cache.json"),JSON.stringify(observed));
  fs.utimesSync(file,new Date(0),new Date(0));
  const url = local.url;
  await local.dispose();
  const cache = cli(["nodes", "list", "--url", url]);
  expect(cache[1]).toMatchObject({ source: "cached", authorized: null, cachedAt: observed[1].cachedAt, lastProbedAt:observed[1].lastProbedAt });
  expect(cache[1].reachable).toBe(true);
  expect(JSON.stringify(cache)).not.toMatch(/"token"|fixture-only/);
});

it("distinguishes network, authorization and doctor failure and renders version skew", async () => {
  let status = 401;
  const server = await listen((req, res) => req.url === "/api/health" ? res.end(JSON.stringify(health)) : res.writeHead(status).end());
  const window = new Window();
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", window.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useWorkbench.getState();
  onTestFinished(() => { useWorkbench.setState(previous, true); vi.unstubAllGlobals(); });
  const config = { nodeId: "target", label: "测试机", baseUrl: server.url, isLocal: false, token: "invalid" };
  useWorkbench.setState({ nodes: { target: { config, status: "unauthorized" } } });
  for (const [code, label] of [[401, "连接口令"], [403, "连接口令"], [503, "自检接口"]] as const) {
    status = code;
    const report = await diagnoseNode("target");
    expect(report).toMatchObject({ alive: true, ready: false });
    expect(report.checks.at(-1)).toMatchObject({ label, status: "fail" });
  }
  await server.close();
  expect(await diagnoseNode("target")).toMatchObject({ alive: false, ready: false, checks: [{ label: "网络连接" }] });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => {
      root.render(createElement(SelectorDiagnostic, { nodeId: "target" }));
    });
    const check = [...document.querySelectorAll("button")].find(b => b.textContent === "检查目标节点选号策略")!;
    expect(check.disabled).toBe(false);
    await act(async () => { check.click(); });
    await vi.waitFor(() => expect(document.body.textContent).toContain("操作失败，请检查机器连接后重试"));
  } finally {
    await act(async () => root.unmount());
    await window.happyDOM.close();
  }
});
it("keeps native select, datalist and raw HTML out of every renderer source file", () => {
  for (const file of fs.readdirSync("src/renderer", { recursive: true, encoding: "utf8" }).filter(f => /\.[tj]sx?$/i.test(f)))
    expect(fs.readFileSync(path.join("src/renderer", file), "utf8"), file).not.toMatch(/<(?:select|datalist)\b|innerHTML/i);
});
