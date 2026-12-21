import { pluginWorkerFixture } from "./fixtures/upgrade-plugin-worker";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { beforeEach, onTestFinished, expect, test, vi } from "vitest";
import { fixture } from "./kernelFixture";
import { CapabilityRegistry } from "../src/kernel/capabilityRegistry";
import { digestArgs } from "../src/kernel/gavelGate";
import { AuditStore } from "../src/kernel/auditStore";
import { TrashStore } from "../src/kernel/trashStore";
import { applyVersion, stageVersion, probeVersion, readUpgradeState, rollbackVersion, VERSION_BUNDLE_FILES } from "../src/shared/selfUpgrade";

let root: string, dataDir: string, sourceDir: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "m52b-"));
  dataDir = path.join(root, "data");
  sourceDir = path.join(root, "bundle");
  fs.mkdirSync(sourceDir);
  onTestFinished(() => fs.rmSync(root, {recursive:true, force:true}));
});

test("F10 shares a single ticket and replays the original response byte-for-byte", async () => {
  const handler = vi.fn(async (n: number) => ({n, password:"test-only"}));
  const onGavelResolved = vi.fn();
  function registry() {
    const registry = new CapabilityRegistry({dataDir, onGavelResolved});
    registry.register({id:"edit", moduleId:"test", title:"编辑", description:"", permission:"gavel",
      gavelCategory:"archive_item", mutating:true, inputSchema:z.number(), handler});
    return registry;
  }
  const r = registry();
  const ctx = {caller:"test", idempotencyKey:"one"};
  await expect(r.invoke("edit", 1, ctx)).rejects.toMatchObject({code:"GAVEL_REQUIRED"});
  const [ticket] = r.gavelGate.listTickets();
  await expect(r.invoke("edit", 1, ctx)).rejects.toMatchObject({code:"GAVEL_REQUIRED", ticket:{id:ticket.id}});
  expect(r.gavelGate.listTickets()).toHaveLength(1);
  expect(onGavelResolved).not.toHaveBeenCalled();
  r.gavelGate.confirmTicket(ticket.id);
  const confirmed = {...ctx, gavelTicketId:ticket.id};
  const first = r.invoke("edit", 1, confirmed);
  const shared = r.invoke("edit", 1, confirmed);
  await expect(r.invoke("edit", 2, confirmed)).rejects.toMatchObject({statusCode:409});
  await first;
  const replay = {result:{n:1, password:"test-only"}, replayed:true};
  expect(await shared).toMatchObject(replay);
  expect(await r.invoke("edit", 1, confirmed)).toMatchObject(replay);
  expect(await registry().invoke("edit", 1, ctx)).toMatchObject(replay);
  await expect(registry().invoke("edit", 2, ctx)).rejects.toMatchObject({statusCode:409});
  expect(handler).toHaveBeenCalledOnce();
  expect(onGavelResolved).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({id:ticket.id, status:"consumed"}));
  expect(fs.readFileSync(path.join(dataDir,"modules/governance/idempotency.json"), "utf8")).toContain("test-only");
});

test("F10 bounds legacy pending records and releases reservations after a handler rejects input", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const dir = path.join(dataDir, "modules/governance");
  fs.mkdirSync(dir, {recursive:true});
  const ctx = {caller:"me", idempotencyKey:"legacy"};
  fs.writeFileSync(path.join(dir, "idempotency.json"), JSON.stringify([{
    key:JSON.stringify([ctx.caller, "edit", ctx.idempotencyKey]), digest:digestArgs(1),
  }]));
  const registry = new CapabilityRegistry({dataDir, idempotencyTtlMs:100});
  const handler = vi.fn().mockRejectedValueOnce(Object.assign(Error("invalid"), {status:422})).mockResolvedValue(1);
  registry.register({id:"edit", moduleId:"test", title:"edit", description:"", permission:"normal",
    mutating:true, inputSchema:z.number(), handler});
  const run = () => registry.invoke("edit", 1, ctx);
  await expect(run()).rejects.toMatchObject({code:"IDEMPOTENCY_UNRESOLVED"});
  expect(handler).not.toHaveBeenCalled();
  vi.advanceTimersByTime(101);
  await expect(run()).rejects.toMatchObject({status:422});
  await expect(run()).resolves.toMatchObject({result:1, idempotentReplay:false});
  expect(handler).toHaveBeenCalledTimes(2);
});

test.each([
  {name:"optional fields", result:{a:1, b:undefined}, expected:{a:1}},
  {name:"non-JSON result", result:{a:1n}, expected:{ok:true, summary:"已保存"}},
])("F27 completes and replays a mutation with $name", async ({result, expected}) => {
  const registry = new CapabilityRegistry({dataDir});
  const handler = vi.fn(() => result);
  registry.register({id:"edit", moduleId:"test", title:"编辑", description:"", permission:"normal",
    mutating:true, inputSchema:z.number(), handler, summarize:() => "已保存"});
  const run = () => registry.invoke("edit", 1, {caller:"me", idempotencyKey:"one"});
  expect((await run()).result).toStrictEqual(expected);
  const [row] = JSON.parse(fs.readFileSync(path.join(dataDir,"modules/governance/idempotency.json"), "utf8"));
  expect(row.status).toBe("completed");
  expect(row.response.result).toStrictEqual(expected);
  expect(await run()).toMatchObject({result:expected, idempotentReplay:true});
  expect(handler).toHaveBeenCalledOnce();
});

test("F27 upgrade_apply completes and replays through the kernel capability endpoint", async () => {
  const f = await fixture();
  bundle();
  const options = {idempotencyKey:"apply-once"};
  const call = (gavelTicketId?: string) => f.client.invokeCapability("upgrade_apply",
    {version:"v1", sourceDir, nodeBin:process.execPath, skipProbe:true}, {...options, gavelTicketId});
  await expect(call()).rejects.toMatchObject({code:"GAVEL_REQUIRED"});
  const [ticket] = await f.client.listGavelTickets();
  // v0.3.13 explicit two-step mode for gavelTicketId retry & idempotent replay coverage
  await f.client.confirmGavelTicket(ticket.id, { autoExecute: false });
  const first = await call(ticket.id);
  expect(first).toMatchObject({result:{state:{activeVersion:"v1"}}, idempotentReplay:false});
  expect(await call()).toMatchObject({result:first.result, idempotentReplay:true});
  expect(readUpgradeState(f.dataDir).history.filter(e => e.action === "apply")).toHaveLength(1);
});

test("F16/F20 persist scrubbed versions, target and size-limited MCP attachments", async () => {
  const {auditId} = new AuditStore(dataDir).record({capabilityId:"edit", moduleId:"mcp", caller:"me",
    summary:"update", beforeVersion:"v1", afterVersion:"v2", target:"password=fixture-only"});
  const row = new AuditStore(dataDir).get(auditId);
  expect(row).toMatchObject({beforeVersion:"v1", afterVersion:"v2", target:expect.stringContaining("[REDACTED]")});
  const trash = new TrashStore(dataDir);
  const item = {kind:"mcp" as const, deletedBy:"me", title:"entry", resourceId:"test", payload:{}};
  const {trashId} = trash.put({...item, attachments:{dedup:[1,2], logs:[{token:"fixture-only"}]}});
  await new TrashStore(dataDir).restore(trashId, saved =>
    expect(saved.attachments).toEqual({dedup:[1,2], logs:[{token:"[REDACTED]"}]}));
  expect(() => trash.put({...item, attachments:{logs:"x".repeat(300_000)}})).toThrow(expect.objectContaining({status:413, statusCode:413}));
  expect(trash.list({includeRestored:true})).toHaveLength(1);
});

function bundle(version: string | null = "v1", gatewayVersion?: string) {
  for (const name of VERSION_BUNDLE_FILES) fs.writeFileSync(path.join(sourceDir, name), "// fixture");
  fs.copyFileSync(path.resolve("dist/main/bridge.cjs"),path.join(sourceDir,"bridge.cjs"));
  fs.writeFileSync(path.join(sourceDir, "syn.cjs"), 'console.log("syn")');
  fs.writeFileSync(path.join(sourceDir, "syn-mcp.cjs"), 'require("node:readline").createInterface({input:process.stdin}).on("line",line=>{const {id,method}=JSON.parse(line);if(method==="ping") console.log(JSON.stringify({id,jsonrpc:"2.0",result:{}}));});');
  const server = pluginWorkerFixture + 'const port=Number(process.argv[process.argv.indexOf("--port")+1]);const serve=body=>require("node:http").createServer((q,r)=>{if(!body.backend || !pluginResponse(q,r)) r.end(JSON.stringify(body));}).listen(port,"127.0.0.1");';
  fs.writeFileSync(path.join(sourceDir, "account-gateway.cjs"), server + "serve(" + JSON.stringify({ok:true, backend:"syn-account-gateway", version:gatewayVersion}) + ");");
  fs.writeFileSync(path.join(sourceDir, "kernel.cjs"), server +
    'new (require("node:sqlite").DatabaseSync)("kernel.sqlite").exec("PRAGMA user_version=2");serve(' + JSON.stringify({ok:true, version:version ?? undefined}) + ');');
}
test.each(["ok","kernel","missing version","gateway","mcp","bridge","database"])("F22 validates the isolated release (%s)", async stage => {
  bundle(stage === "missing version" ? null : stage === "kernel" ? "wrong" : "v1", stage === "gateway" ? "wrong" : undefined);
  if (stage === "mcp") fs.writeFileSync(path.join(sourceDir, "syn-mcp.cjs"), 'console.log("{}")');
  if (stage === "bridge") fs.writeFileSync(path.join(sourceDir, "bridge.cjs"), 'broken(');
  stageVersion({dataDir, sourceDir, version:"v1"});
  const file = path.join(dataDir, "kernel.sqlite");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA user_version=" + (stage === "database" ? 3 : 1));
  db.close();
  const bytes = fs.readFileSync(file);
  const result = await probeVersion({dataDir, version:"v1", nodeBin:process.execPath});
  expect(result).toMatchObject(stage === "ok" ? {ok:true} : {ok:false,stage:stage === "missing version" ? "kernel" : stage});
  expect(fs.readFileSync(file)).toEqual(bytes);
});

test.each(["linux","darwin"] as const)("F25/F28 recovery and service configuration on %s", async platform => {
  bundle();
  const options = {dataDir, sourceDir, home:root, nodeBin:process.execPath, platform, skipProbe:true, updateServiceFiles:true};
  const {serviceFiles, rescueCommand} = await applyVersion({...options, version:"v1"});
  expect(rescueCommand).toContain(path.join(dataDir, "rollback-launcher.mjs"));
  expect(rescueCommand).toMatch(/ --reload$/);
  expect(readUpgradeState(dataDir).rescueCommand).toBe(rescueCommand);
  const [file] = serviceFiles;
  const linux = platform === "linux";
  const custom = linux ? 'Environment="CUSTOM=a b"' : "<key>CUSTOM</key><string>a b</string>";
  const arg = linux ? '"--extra" "x y"' : "<string>--extra</string><string>x y</string>";
  const customPath = "/opt/custom/bin:/usr/bin";
  const unit = fs.readFileSync(file, "utf8").replace(linux ? /(Environment="PATH=)[^"]+/ : /(<key>PATH<\/key><string>)[^<]+/, "$1" + customPath);
  fs.writeFileSync(file, linux ? unit.replace("[Service]", "[Service]\n" + custom).replace(/ExecStart=.+/, line => line + " " + arg)
    : unit.replace("<key>HOME", custom + "<key>HOME").replace("</array>", arg + "</array>"));
  await applyVersion({...options, version:"v2"});
  await rollbackVersion(options);
  await applyVersion({...options, sourceDir:undefined, version:"v2"});
  expect(fs.readFileSync(file, "utf8")).toContain("versions/v2/");
  fs.rmSync(path.join(dataDir,"versions/v2"), {recursive:true});
  const launcher = path.join(dataDir,"rollback-launcher.mjs");
  if (process.platform === "win32") {
    execFileSync(process.execPath, [launcher]);
  } else {
    const commands = path.join(root, "commands");
    const stub = path.join(root, linux ? "systemctl" : "launchctl");
    fs.writeFileSync(stub, '#!/bin/sh\necho "$*" >> "$COMMANDS"\n[ "$1" != bootout ]\n', {mode:0o700});
    execFileSync(process.execPath, [launcher, "--reload"], {env:{PATH:root, COMMANDS:commands}});
    const calls = fs.readFileSync(commands, "utf8").trim().split("\n");
    if (linux) expect(calls).toEqual(["--user daemon-reload", "--user restart syn-account-gateway.service syn-kernel.service"]);
    else expect(calls.map(line => line.split(" ")[0])).toEqual(["bootout","bootstrap","bootout","bootstrap","bootout","bootstrap"]);
  }
  expect(readUpgradeState(dataDir)).toMatchObject({activeVersion:"v1",previousVersion:"v2"});
  expect(fs.readFileSync(path.join(dataDir,"bin/syn"), "utf8")).toContain("/versions/v1/syn.cjs");
  expect(fs.readFileSync(file, "utf8").match(linux ? /Environment="PATH=/g : /<key>PATH<\/key>/g)).toHaveLength(1);
  for (const value of ["versions/v1/", custom, arg, customPath]) expect(fs.readFileSync(file, "utf8")).toContain(value);
});

test.skipIf(process.platform === "win32")("F27 generates Windows task updates on apply and rollback", async () => {
  bundle();
  const options = {dataDir, sourceDir, platform:"win32" as const, nodeBin:"C:\\node.exe", skipProbe:true, updateServiceFiles:true};
  await applyVersion({...options, version:"v1"});
  await applyVersion({...options, version:"v2"});
  const updater = () => fs.readFileSync(path.join(dataDir,"upgrade/SynV2Bridge.ps1"), "utf8");
  expect(updater()).toContain("versions\\v2\\dist\\main\\bridge.cjs");
  expect(updater()).toContain("Set-ScheduledTask");
  await rollbackVersion(options);
  expect(updater()).toContain("versions\\v1\\dist\\main\\bridge.cjs");
  expect(fs.readFileSync(path.join(dataDir,"versions/v1/dist/main/bridge.cjs"))).toEqual(fs.readFileSync(path.join(sourceDir,"bridge.cjs")));
});

test.skipIf(process.platform !== "linux")("explicit WSL bridge upgrade and rollback track the Windows task independently",async()=>{
  bundle();
  const bin=path.join(root,"mock-bin"), log=path.join(root,"ps-calls");
  fs.mkdirSync(bin);
  const oldHash="1".repeat(64);
  const nextHash=(await import("node:crypto")).createHash("sha256").update(fs.readFileSync(path.join(sourceDir,"bridge.cjs"))).digest("hex");
  const marker=path.join(root,"registration");
  fs.writeFileSync(marker,"win-old "+oldHash);
  fs.writeFileSync(path.join(bin,"powershell.exe"),"#!"+process.execPath+"\n"+`
    const fs=require("node:fs"), args=process.argv.slice(2);
    if(args[args.indexOf("-InputFormat")+1]!=="None" || fs.readFileSync(0).length) process.exit(1);
    const command=Buffer.from(args.at(-1),"base64").toString("utf16le");
    fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(command)+"\\n");
    if(command.includes("[Console]::Write")) process.stdout.write(fs.readFileSync(${JSON.stringify(marker)}));
    else fs.writeFileSync(${JSON.stringify(marker)},command.includes("Source changed")?${JSON.stringify("new "+nextHash)}:${JSON.stringify("win-old "+oldHash)});
  `,{mode:0o700});
  fs.writeFileSync(path.join(bin,"wslpath"),'#!/bin/sh\necho "C:/mock/bridge.cjs"\n',{mode:0o700});
  vi.stubEnv("PATH",bin+path.delimiter+process.env.PATH);
  const release=vi.spyOn(os,"release").mockReturnValue("microsoft-fixture");
  try {
    const options={dataDir,sourceDir,nodeBin:process.execPath,skipProbe:true};
    await applyVersion({...options,version:"old"});
    const applied=await applyVersion({...options,version:"new",updateWindowsBridge:true});
    expect(applied.state).toMatchObject({bridgeVersion:"new",previousBridgeVersion:"win-old"});
    const restored=await rollbackVersion(options);
    expect(restored.state).toMatchObject({activeVersion:"old",bridgeVersion:"win-old",previousBridgeVersion:"new"});
    expect(fs.readFileSync(log,"utf8")).not.toMatch(/Stop-Process|Start-ScheduledTask|Stop-ScheduledTask/);
  } finally {release.mockRestore();vi.unstubAllEnvs();}
});
