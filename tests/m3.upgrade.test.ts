import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UpgradeService, type UpgradeOptions } from "../src/kernel/gateway/upgradeService";
import { entries } from "../src/kernel/acpEntries";
let dir: string, options: UpgradeOptions, service: UpgradeService;
const notify = vi.fn(),
  changed = vi.fn();
const manifest = () => JSON.parse(fs.readFileSync(join(dir, "gateway/active-versions.json"), "utf8"));
function file(rel: string, body: string) {
  const path = join(dir, rel);
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, body, { mode: 0o700 });
  return path;
}
// A fixture ACP adapter speaks initialize and session/new. It records if session/prompt is ever called (must remain zero-cost!).
const adapter = String.raw`
const {createInterface}=require("node:readline"),fs=require("node:fs");
const send=m=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",...m})+"\n");
createInterface({input:process.stdin}).on("line",async line=>{
 const m=JSON.parse(line);
 if(m.method==="initialize")return send({id:m.id,result:{protocolVersion:1}});
 if(m.method==="session/new"){
   return send({id:m.id,result:{sessionId:"session",models:{availableModels:[{modelId:"fixture"}]}}});
 }
 if(m.method==="session/prompt"){
   fs.writeFileSync(require("node:path").join(process.cwd(),"prompt-invoked"),"1");
   return send({id:m.id,result:{stopReason:"end_turn"}});
 }
});`;
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), "syn-upgrade-"));
  notify.mockClear();
  changed.mockClear();
  const old = file("vendor/codex-acp/2.5.0/dist/index.js", adapter);
  file("gateway/slots/codex-acp/2.6.0/dist/index.js", adapter);
  file("bin/codex-acp", "#!/bin/sh\nexec node " + old + "\n");
  file("vendor/pi/1.5.2/pi", "#!/bin/sh\necho 1.5.2\n");
  file(
    "plugins/package.json",
    JSON.stringify({ dependencies: { "@magpie-community/opencode-cursor-auth": "1.2.3" } }),
  );
  options = {
    dataDir: dir,
    lennyDir: dir,
    magpieConfigDir: dir,
    magpieBin: file("bin/magpie", "#!/bin/sh\necho 'magpie 0.1.3446'\n"),
    claudeBin: file("bin/claude", "#!/bin/sh\necho '2.1.0'\n"),
    codexBin: join(dir, "absent"),
    machine: { machineId: "test", displayName: "Test", osKind: "linux", hostname: "test" },
    notify,
    onActiveVersionsChanged: changed,
  };
  service = new UpgradeService(options);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
it("discovers four component categories and real parallel slots", async () => {
  const snapshot = await service.getUpgrades();
  expect(new Set(snapshot.components.map((c) => c.category))).toEqual(
    new Set(["official-cli", "acp-adapter", "subscription-plugin", "gateway-engine"]),
  );
  expect(snapshot.components.find((c) => c.componentId === "codex-acp")).toMatchObject({
    currentVersion: "2.5.0",
    availableVersions: ["2.5.0", "2.6.0"],
  });
  for (const id of ["lenny-plugins","magpie-engine"]) expect(snapshot.components.find(c=>c.componentId===id)).toMatchObject({canSwitch:false,canRollback:false});
  expect(snapshot.components.find((c) => c.componentId === "magpie-engine")?.currentVersion).toBe("0.1.3446");
});
it("verifies zero-cost ACP launch+models without invoking session/prompt, switches entries, and audits rollback", async () => {
  const map = entries(dir),
    before = map.get("codex")!;
  const result = await service.stageAndVerify({ componentId: "codex-acp", targetVersion: "2.6.0" });
  expect(result.steps.map((s) => [s.step, s.ok])).toEqual([
    ["launch", true],
    ["models", true],
  ]);
  expect(result.ok).toBe(true);
  expect(changed).toHaveBeenCalledTimes(1);
  const saved = manifest(),
    next = map.get("codex")!;
  expect(next.command).toBe(saved.codex.command);
  expect(next.command).not.toBe(before.command);
  expect(saved["codex-acp"]).toMatchObject({ currentVersion: "2.6.0", previousVersion: "2.5.0" });
  expect(fs.statSync(join(dir, "gateway/slots/codex-acp/active-wrapper.sh")).mode & 0o100).toBeTruthy();
  const failure = await service.stageAndVerify({
    componentId: "codex-acp",
    targetVersion: "2.5.0",
    forceFailStep: "models",
  });
  expect(failure).toMatchObject({ ok: false, autoRolledBack: true });
  expect(manifest()).toEqual(saved);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({ level: "warn", title: "组件升级自检失败，已自动退回" }),
  );
  const rolled = await service.rollback({ componentId: "codex-acp" });
  expect(rolled.history.map((h) => h.action)).toEqual(["rollback", "auto_rollback", "verify_and_switch"]);
  expect(changed).toHaveBeenCalledTimes(2);
  expect(manifest().codex.currentVersion).toBe("2.5.0");
  expect(next.command).toBe(saved.codex.command);
  expect(map.get("codex")?.command).not.toBe(next.command);
});
it.each(["launch", "models"] as const)(
  "stops after failed %s and leaves initial slot untouched",
  async (step) => {
    options.customVerifier = vi.fn(async (ctx) => ctx.step !== step);
    const result = await service.stageAndVerify({ componentId: "codex-acp", targetVersion: "2.6.0" });
    expect(result.autoRolledBack).toBe(true);
    expect(result.steps.at(-1)).toMatchObject({ step, ok: false });
    expect(fs.existsSync(join(dir, "gateway/active-versions.json"))).toBe(false);
    expect(changed).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
  },
);
it("rejects unverified rollback and surfaces concrete step error details", async () => {
  await expect(service.rollback({ componentId: "codex-acp", targetVersion: "2.6.0" })).rejects.toMatchObject({
    status: 409,
  });
  options.customVerifier = vi.fn(async (ctx) => {
    if (ctx.step === "models") throw new Error("concrete-models-handshake-boom");
    return true;
  });
  const result = await service.stageAndVerify({ componentId: "codex-acp", targetVersion: "2.6.0" });
  expect(result.ok).toBe(false);
  expect(result.steps.at(-1)?.detail).toContain("concrete-models-handshake-boom");
});
it.each([
  ["launch", "protocolVersion:1", "protocolVersion:0"],
  ["models", 'availableModels:[{modelId:"fixture"}]', "availableModels:[]"],
])("rejects an invalid ACP response during %s", async (step, valid, invalid) => {
  file("gateway/slots/codex-acp/2.7.1/dist/index.js", adapter.replace(valid, invalid));
  const result = await service.stageAndVerify({ componentId: "codex-acp", targetVersion: "2.7.1" });
  expect(result.steps.at(-1)).toMatchObject({ step, ok: false });
  expect(result.autoRolledBack).toBe(true);
  expect(result.components.find((c) => c.componentId === "codex-acp")?.currentVersion).toBe("2.5.0");
});
it("F-044: official-pi-cli checks launch+models locally without calling session/prompt or burning quota, and bounds upgrade history", async () => {
  const promptFlag = join(dir, "pi-prompt-called");
  const piAdapter = String.raw`const {spawnSync}=require('child_process'),fs=require('fs'),rl=require('readline').createInterface({input:process.stdin});const send=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m}));rl.on('line',l=>{const m=JSON.parse(l);if(m.method==='initialize')send({id:m.id,result:{protocolVersion:1}});else if(m.method==='session/new'){const r=spawnSync(process.env.PI_ACP_PI_COMMAND,['--list-models'],{encoding:'utf8'});send({id:m.id,result:{sessionId:'pi',models:{availableModels:r.status===0?[{modelId:'fixture'}]:[]}}});}else if(m.method==='session/prompt'){fs.writeFileSync(${JSON.stringify(promptFlag)},'burned');send({id:m.id,result:{stopReason:'end_turn'}});}});`;
  file('vendor/pi-acp/1.0.0/dist/index.js', piAdapter);
  file('gateway/slots/official-pi-cli/1.6.0/pi', `#!${process.execPath}\nif(process.argv.includes('--version'))console.log('1.6.0');else if(process.argv.includes('--list-models'))console.log('fixture model 1 2 yes no');`);
  const historyPath = join(dir, 'gateway/upgrade-history.jsonl');
  fs.mkdirSync(dirname(historyPath), { recursive: true });
  const seedRows = Array.from({ length: 215 }, (_, idx) => JSON.stringify({
    at: '2026-01-01T00:00:00.000Z',
    componentId: 'codex-acp',
    fromVersion: '2.5.0',
    toVersion: `2.5.${idx}`,
    ok: true,
    action: 'verify_and_switch',
    summary: 'seed',
  }));
  fs.writeFileSync(historyPath, seedRows.join('\n') + '\n');
  const result = await service.stageAndVerify({ componentId: 'official-pi-cli', targetVersion: '1.6.0' });
  expect(result.ok).toBe(true);
  expect(result.steps.map(s => s.step)).toEqual(['launch', 'models']);
  expect(fs.existsSync(promptFlag)).toBe(false);
  const lines = fs.readFileSync(historyPath, 'utf8').trim().split('\n');
  expect(lines).toHaveLength(200);
});
