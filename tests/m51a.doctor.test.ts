import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { AccountsEngine } from "../src/account-gateway/accountsEngine";
import { startGateway } from "../src/account-gateway/server";
import { getAppVersion } from "../src/shared/serviceUnit";
import { fixture } from "./kernelFixture";
import { runDoctorChecks } from "../src/kernel/doctor";
import { DoctorReport, type MachineDescriptor } from "../src/shared/protocol";
import { RemoteSocketCoordinator } from "../src/shared/remoteClient";
import { SelectorDiagnostic } from "../src/renderer/widgets/AccountCard/SelectorDiagnostic";
import * as wb from "../src/renderer/store/workbenchStore";
import { invoke } from "../src/cli/workbench";

const machine: MachineDescriptor = {machineId:"doctor",displayName:"测试机器",hostname:"test",osKind:"linux"};
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"syn-doctor-"));
  onTestFinished(() => fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
async function listener(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve,reject) => server.once("error",reject).listen(0,"127.0.0.1",resolve));
  const url = "http://127.0.0.1:" + (server.address() as {port:number}).port;
  const close = async () => {
    if (server.listening) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  };
  onTestFinished(close);
  return { url, close };
}
function cli(dir: string,url: string,token: string | undefined,gateway: string) {
  return new Promise<{code:number|null; out:string; err:string}>((resolve,reject) => {
    const child = spawn(process.execPath, ["dist/main/syn.cjs","doctor","--json","--url",url,"--data-dir",dir], {
      env:{...process.env, HOME:dir,SYN_V2_DATA_DIR:path.join(dir,"unused"),SYN_V2_AUTH_TOKEN:token,SYN_OWN_GATEWAY_URL:gateway,SYN_OWN_MCP_URL:gateway},
    });
    let out = "",err = "";
    child.stdout.on("data",chunk => { out += chunk; });
    child.stderr.on("data",chunk => { err += chunk; });
    child.once("error",reject);
    child.once("close",code => resolve({code,out,err}));
  });
}
const find = (report: DoctorReport,id: string) => report.checks.find(c => c.id === id);

it("remote doctor health probing accepts a response slower than the former 1500 ms deadline", async () => {
  const health = {
    ok: true, machine, epoch: "slow-probe", seq: 1, uptimeMs: 1, protocolVersion: 1, activeVersion: null, version: "test",
  };
  const quick = await listener((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(health));
  });
  const slow = await listener((_req, res) => {
    setTimeout(() => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(health));
    }, 1750);
  });
  const startedAt = performance.now();
  const report = await runDoctorChecks({
    dataDir: temp(),
    home: temp(),
    machine,
    kernelUrl: quick.url,
    gatewayUrl: quick.url,
    mcpUrl: quick.url,
    bridgeEndpoints: [slow.url.replace("127.0.0.1", "[::ffff:127.0.0.1]")],
    fast: false,
    force: true,
  });
  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(1700);
  expect(find(report, "bridge_e2e")).toMatchObject({ status: "ok", summary: expect.stringContaining("健康接口可达") });
});

it("identifies a listening but unusable service, corrupt database, version skew, expired login and replaced CLI",async () => {
  vi.stubEnv("PATH",temp());
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const dir = temp(), bad = await listener((_,res) => res.writeHead(500).end());
  fs.writeFileSync(path.join(dir,"kernel.sqlite"),"not SQLite");
  fs.mkdirSync(path.join(dir,"bin"));
  fs.writeFileSync(path.join(dir,"bin/syn"),"#!/bin/sh\nexit 0",{mode:0o755});
  fs.mkdirSync(path.join(dir,"logs"));
  fs.writeFileSync(path.join(dir,"logs/crashes.log"), new Date().toISOString()+" [crashes] [uncaught] component=kernel pid=5");
  const secret = "sk-"+"A".repeat(30);
  const deps = {dataDir:dir,home:dir,machine,kernelUrl:bad.url,gatewayUrl:bad.url,mcpUrl:bad.url,
    nodes:[{label:"测试节点",online:true,version:"other"}],entries:[{label:"工具 "+secret,authState:"logged_out" as const}]};
  const report = await runDoctorChecks(deps);
  for (const id of ["kernel_port","gateway_service"])
    expect(find(report,id)).toMatchObject({alive:true,ready:false,status:"fail"});
  expect(find(report,"database")).toMatchObject({status:"fail",ready:false});
  expect(find(report,"version_consistency")).toMatchObject({status:"warn",summary:expect.stringContaining("测试节点")});
  expect(find(report,"external_tools_auth")).toMatchObject({status:"warn",summary:expect.stringContaining("工具")});
  expect(find(report,"entry_integrity")?.status).toBe("fail");
  expect(find(report,"blackbox_logs")?.summary).toContain("kernel");
  expect(JSON.stringify(report).includes(secret)).toBe(false);
  fs.mkdirSync(path.join(dir,".config/systemd/user"),{recursive:true});
  fs.writeFileSync(path.join(dir,".config/systemd/user/syn-kernel.service"),"ExecStart="+process.execPath+" "+dir+"/versions/lost/kernel.cjs");
  expect(find(await runDoctorChecks(deps),"version_consistency")?.status).toBe("fail");
});

it("authenticates the endpoint, serves CLI and MCP, and preserves local evidence on offline fallback",async () => {
  let allExpired = false, routingUnavailable = false;
  const storageId = randomUUID();
  const own = await listener((req,res) => res.end(JSON.stringify(req.url === "/status" ?
    {ok:true,backend:"syn-account-gateway",mcpRunning:true,storageId,routing:routingUnavailable ? "unavailable" : undefined} :
    req.url === "/api/vault/status" ? {backend:"linux-protected-file",accountCount:1,synOwnedCount:1,activeLeaseCount:0,quotaRevision:2} :
    req.url === "/api/quotas" ? {sources:[{name:"订阅",accounts:[
      {label:"账号甲",state:"needsLogin"},{label:"账号乙",state:allExpired ? "needsLogin" : "ready"}]}]} :
    {connections:[{id:"lazy",name:"按需工具",enabled:true,status:"stopped",transport:"stdio"}]})));
  vi.stubEnv("HOME",temp());
  vi.stubEnv("PATH",temp());
  vi.stubEnv("SYN_OWN_GATEWAY_URL",own.url);
  vi.stubEnv("SYN_OWN_MCP_URL",own.url);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const token = randomUUID(), f = await fixture({authToken:token});
  fs.writeFileSync(path.join(f.dataDir,"machine.json"),JSON.stringify({...machine,machineId:(await f.client.health()).machine.machineId}));
  await f.restart();
  fs.mkdirSync(path.join(f.dataDir,"logs"),{recursive:true});
  expect((await fetch(f.url+"/api/doctor")).status).toBe(401);
  const report = DoctorReport.parse(await f.client.doctor());
  // v0.3.14：旧 15 项 → 新 16 项，纳入苦力 Docker 沙箱就绪检查。
  expect(report.checks.map(c => c.id).sort()).toEqual([
    "selector_strategy", "kernel_port", "gateway_service", "gateway_storage_identity", "gateway_vault", "database", "version_consistency", "wsl_windows_interop",
    "bridge_e2e", "renewal_ownership", "external_tools_auth", "entry_integrity", "blackbox_logs", "kb_sync", "c4_migrations", "pure_labor_sandbox",
  ].sort());
  expect(find(report,"gateway_service")).toMatchObject({status:"ok",ready:true});
  expect(find(report,"gateway_vault")).toMatchObject({status:"ok"});
  expect(report.checks.filter(c => c.status === "fail").map(c => c.id)).toEqual([]);
  expect(report).toMatchObject({alive:true,ready:true,ok:true});
  expect(find(report,"external_tools_auth")).toMatchObject({status:"warn",ready:true});
  expect(find(report,"external_tools_auth")?.summary).not.toContain("按需工具");
  if (["darwin","linux"].includes(process.platform))
    expect(find(report,"entry_integrity")).toMatchObject({status:"warn",summary:expect.stringContaining("未找到内核常驻服务定义")});
  vi.stubEnv("SYN_V2_AUTH_TOKEN",undefined);
  vi.stubEnv("SYN_V2_DATA_DIR",f.dataDir);
  vi.stubEnv("SYN_V2_URL",f.url);
  const mcp = DoctorReport.parse(await invoke("doctor",{},"mcp"));
  expect(mcp.ready).toBe(true);
  expect(JSON.stringify(mcp).includes(token)).toBe(false);
  const run = await cli(f.dataDir,f.url,undefined,own.url);
  expect(run.code).toBe(0);
  expect(DoctorReport.parse(JSON.parse(run.out))).toMatchObject({ok:true,ready:true});
  expect([run.out,run.err,JSON.stringify(report)].every(s => !s.includes(token))).toBe(true);
  allExpired = true;
  routingUnavailable = true;
  const degraded = await f.client.doctor();
  expect(degraded).toMatchObject({ok:true,ready:false});
  expect(find(degraded,"external_tools_auth")).toMatchObject({status:"warn",ready:false});
  expect(find(degraded,"gateway_service")).toMatchObject({status:"warn",summary:expect.stringContaining("路由快照")});
  const wrong = randomUUID();
  const unauthorized = await cli(f.dataDir,f.url,wrong,own.url);
  expect(unauthorized.code).toBe(1);
  expect((unauthorized.out + unauthorized.err).includes(wrong)).toBe(false);
  expect(find(DoctorReport.parse(JSON.parse(unauthorized.out)),"kernel_port")).toMatchObject({alive:true,ready:false,summary:"内核已响应，但本机配对令牌无效或已撤销"});
  const down = await listener((_,res) => res.end());
  await down.close();
  const offline = await cli(f.dataDir,down.url,token,own.url);
  expect(offline.code).toBe(1);
  const local = DoctorReport.parse(JSON.parse(offline.out));
  expect(local.ok).toBe(false);
  expect(find(local,"kernel_port")).toMatchObject({alive:false,ready:false,status:"fail"});
  expect(find(local,"database")?.status).toBe("ok");
});

it("clicks the selector diagnostic action, fetches the selected node /api/doctor, and renders summary + suggestion", async () => {
  const fake = await listener((req,res) => {
    if (req.url !== "/api/doctor") {res.writeHead(404).end(); return;}
    hits++;
    res.end(JSON.stringify({machine,version:"1",alive:true,ready:false,ok:false,overall:"fail",checkedAt:new Date().toISOString(),
      summary:"自检异常",checks:[{id:"selector_strategy",label:"选号策略",category:"integrity",status:"fail",summary:"数据库损坏",suggestion:"检查备份"}]}));
  });
  let hits = 0;
  const window = new Window();
  vi.stubGlobal("window",window);
  vi.stubGlobal("document",window.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  vi.spyOn(RemoteSocketCoordinator.prototype,"start").mockImplementation(() => {});
  const config = {nodeId:"doctor-ui",label:"测试",baseUrl:fake.url,isLocal:false,token:"fixture"};
  Object.assign(window,{synDesktop:{ getBootstrap:async () => ({nodes:[config]}) }});
  await wb.bootstrap();
  Object.assign(window,{synDesktop:undefined});
  wb.useWorkbench.setState({nodes:{[config.nodeId]:{config,status:"online"}}});
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(createElement(SelectorDiagnostic,{nodeId:config.nodeId})));
    const button = (name: string) => [...document.querySelectorAll("button")].find(b => b.textContent === name)!;
    await act(async () => {button("检查目标节点选号策略").click(); await vi.waitFor(() => expect(hits).toBe(1));});
    await act(async () => { await vi.waitFor(() => expect(document.body.textContent).toContain("检查备份")); });
    expect(hits).toBe(1);
    expect(document.body.textContent).toContain("数据库损坏");
    expect(document.querySelector("select,datalist")).toBeNull();
    expect(fs.readFileSync("src/renderer/widgets/AccountCard/SelectorDiagnostic.tsx","utf8")).not.toMatch(/innerHTML|<select\b|<datalist\b/);
  } finally {
    await act(async () => root.unmount());
    Object.assign(window,{synDesktop:{deleteNode:vi.fn()}});
    await wb.removeNode(config.nodeId);
    vi.restoreAllMocks(); vi.unstubAllGlobals();
    await window.happyDOM.close();
  }
});

it("keeps gateway version and listener status visible during routing snapshot failure", async () => {
  const dir = temp();
  const gateway = await startGateway({stateDir:dir,configHome:dir,lennyHome:dir,port:0,mcpPort:0});
  try {
    const status = async () => (await fetch("http://127.0.0.1:" + gateway.port + "/status")).json();
    expect(await status()).toMatchObject({ok:true,version:getAppVersion()});
    vi.spyOn(AccountsEngine.prototype,"explain").mockImplementationOnce(() => { throw Error("snapshot unavailable"); });
    expect(await status()).toMatchObject({ok:true,mcpRunning:true,routing:"unavailable",version:getAppVersion()});
  } finally { vi.restoreAllMocks(); await gateway.close(); }
});

it("online doctor includes the invoking CLI in component comparison",async()=>{
  const peer=await listener((_req,res)=>res.setHeader("content-type","application/json").end(JSON.stringify({
    idempotentReplay:false,result:{machine,version:"9.0.0",overall:"ok",ok:true,alive:true,ready:true,checkedAt:new Date().toISOString(),summary:"自检通过",checks:[]}
  })));
  const report=DoctorReport.parse(JSON.parse((await cli(temp(),peer.url,"fixture",peer.url)).out));
  expect(report.overall).toBe("warn");
  expect(find(report,"version_consistency")?.summary).toContain("本地 CLI "+getAppVersion());
});

it("doctor version_consistency uses live bridge_e2e remote health version over stale cached node version", async () => {
  const liveVer = getAppVersion();
  const staleVer = liveVer === "0.3.9" ? "0.3.8" : "0.3.9";
  const localHealth = {
    ok: true,
    machine,
    epoch: "live-local",
    seq: 1,
    uptimeMs: 10,
    protocolVersion: 1,
    activeVersion: null,
    version: liveVer,
  };
  const remoteHealth = {
    ...localHealth,
    epoch: "live-remote",
    machine: { machineId: "remote-node", displayName: "远端主机", hostname: "remote-host", osKind: "mac" as const },
  };
  const localSrv = await listener((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/status") {
      res.end(JSON.stringify({ ok: true, backend: "syn-account-gateway", mcpRunning: true, version: liveVer }));
      return;
    }
    res.end(JSON.stringify(localHealth));
  });
  const remoteSrv = await listener((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(remoteHealth));
  });

  const dir = temp();
  const home = temp();
  const baseDeps = {
    dataDir: dir,
    home,
    machine,
    kernelUrl: localSrv.url,
    gatewayUrl: localSrv.url,
    mcpUrl: localSrv.url,
    nodes: [{ label: "远端主机", online: true, version: staleVer, lastProbedAt: "2026-12-18T00:00:00.000Z" }],
    fast: false,
    force: true,
  };

  // With live bridge_e2e returning liveVer (e.g. 0.3.10), stale cached version (0.3.9) must NOT falsely warn
  const liveReport = await runDoctorChecks({
    ...baseDeps,
    remoteNodes: [{ label: "远端主机", baseUrl: remoteSrv.url.replace("127.0.0.1", "[::ffff:127.0.0.1]"), token: "fixture-tok" }],
  });
  expect(find(liveReport, "bridge_e2e")).toMatchObject({ status: "ok", summary: expect.stringContaining(liveVer) });
  const versionCheck = find(liveReport, "version_consistency");
  expect(versionCheck?.status).toBe("ok");
  expect(versionCheck?.summary).not.toContain(staleVer);
  expect(versionCheck?.summary).not.toContain("不一致");

  // Control: without a live bridge probe, the same stale cached node version still triggers warn
  const staleReport = await runDoctorChecks(baseDeps);
  expect(find(staleReport, "version_consistency")).toMatchObject({
    status: "warn",
    summary: expect.stringContaining(staleVer),
  });

  // P2: older cached bridge probe timestamp must NOT override a newer node version observation
  const remoteBaseUrl = remoteSrv.url.replace("127.0.0.1", "[::ffff:127.0.0.1]");
  // Seed bridge cache (non-force) at current time with liveVer
  const seeded = await runDoctorChecks({
    ...baseDeps,
    force: false,
    nodes: [{ label: "远端主机", online: true, version: liveVer, lastProbedAt: "2026-12-18T00:00:00.000Z" }],
    remoteNodes: [{ label: "远端主机", baseUrl: remoteBaseUrl, token: "fixture-tok" }],
  });
  expect(find(seeded, "version_consistency")?.status).toBe("ok");
  // Now node table reports a NEWER observation timestamp carrying staleVer -> older bridge cache must NOT overwrite it
  const newerNodeReport = await runDoctorChecks({
    ...baseDeps,
    force: false,
    nodes: [{ label: "远端主机", online: true, version: staleVer, lastProbedAt: new Date(Date.now() + 60_000).toISOString() }],
    remoteNodes: [{ label: "远端主机", baseUrl: remoteBaseUrl, token: "fixture-tok" }],
  });
  expect(find(newerNodeReport, "version_consistency")).toMatchObject({
    status: "warn",
    summary: expect.stringContaining(staleVer),
  });
});
