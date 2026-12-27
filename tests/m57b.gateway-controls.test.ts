import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, expect, onTestFinished, vi } from "vitest";
import { startGateway } from "../src/account-gateway/server";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { fixture } from "./kernelFixture";
import type { GavelTicket } from "../src/shared/protocol";
import { setAccountRenewalOwner } from "../src/shared/renewalOwnership";
import { GatewayRoutingResponse } from "../src/shared/protocol";
import { randomUUID } from "node:crypto";
import { AuditStore } from "../src/kernel/auditStore";

const machine={machineId:"fixture",displayName:"fixture",hostname:"fixture",osKind:"linux" as const};
function temp() {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"syn-m57b-regression-"));
  onTestFinished(() => { fs.rmSync(dir,{recursive:true,force:true}); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  return dir;
}

it("audits sync and uses a storage-bound gavel for single migrations and rollback", async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"syn-m57b-controls-")), configHome=path.join(dir,"magpie-fixture");
  fs.mkdirSync(configHome);
  const identity={provider:"factory",accountId:"fixture@example.test"};
  fs.writeFileSync(path.join(configHome,"logins.json"),JSON.stringify({factory:[{...identity,on:true,auth:{access:"synthetic-grant-for-test",expires:Date.now()+900000}}]}),{mode:0o600});
  const gw=await startGateway({dataDir:dir,stateDir:path.join(dir,"account-gateway"),lennyHome:dir,configHome,port:0,mcpPort:0});
  onTestFinished(async () => { await gw.close(); fs.rmSync(dir,{recursive:true,force:true}); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  const base="http://127.0.0.1:"+gw.port;
  vi.stubEnv("SYN_OWN_GATEWAY_URL",base);
  vi.stubEnv("SYN_OWN_MCP_URL","http://127.0.0.1:"+gw.mcpPort);
  const gatewayService=new GatewayService({backend:"own",machine,dataDir:dir,magpieConfigDir:configHome,claudeStatusProvider:()=>({loggedIn:false})});
  const {client}=await fixture({gatewayService});
  expect(await client.gatewayVaultStatus()).toMatchObject({accountCount:0});
  const migration={...identity,disableInMagpie:true,magpieStopped:true};
  const migrate=()=>client.gatewayAccountsMigrate(migration);
  const approve=async (action:()=>Promise<unknown>)=>{
    const ticket=await action().then(()=>{throw Error("gavel bypass")}, e=>e.ticket as GavelTicket);
    expect(ticket).toMatchObject({category:"architecture_or_service_switch",status:"pending"});
    expect(ticket.summary).toContain("storageId=");
    if (ticket.capabilityId === "gateway_accounts_migrate") expect(ticket.summary).toContain("需先停 Magpie 再迁移");
    // v0.3.13 explicit two-step mode for withGavelTicket retry
    await client.confirmGavelTicket(ticket.id, { autoExecute: false });
    return client.withGavelTicket(ticket.id);
  };
  await expect(client.gatewayAccountsMigrate({provider:"claude-team",accountId:"fixture",magpieStopped:true})).rejects.toMatchObject({status:403});
  const approved=await approve(migrate);
  await expect(approved.gatewayAccountsMigrate(migration)).resolves.toMatchObject({dryRun:false,magpieDisabled:true});
  const count = (await client.listAudit()).length;
  const verify = (await client.listCapabilities()).find(c => c.id === "gateway_accounts_migrate_verify");
  expect(verify).toMatchObject({permission:"normal",mutating:false});
  await expect(client.gatewayAccountsMigrateVerify(identity)).resolves.toEqual({...identity,ok:true});
  expect((await client.listAudit()).length).toBe(count);
  const managed=await client.gatewayAccounts();
  expect(managed.accounts).toEqual(expect.arrayContaining([expect.objectContaining({agent:"factory",storage:"vault",renewalOwner:"syn-gateway"}),expect.objectContaining({agent:"claude",canManage:false})]));
  const account={agent:identity.provider,email:identity.accountId};
  const patch=await client.gatewayAccountAlias({...account,alias:"New label"});
  expect(patch.ok).toBe(true);
  await client.gatewayAccountAlias({...account,clear:true});
  const bundle=await client.gatewaySyncExport();
  if(bundle.schemaVersion!==2) throw Error("Expected v2");
  bundle.accountRoster[0].alias="Portable label";
  await expect(client.gatewaySyncApply(bundle)).resolves.toMatchObject({ok:true});
  const audit=(await client.listAudit()).find(a=>a.capabilityId==="gateway_sync_apply");
  expect(audit).toMatchObject({undoable:true});
  await client.undoAudit(audit!.auditId);
  expect((await client.gatewayAccounts()).accounts.find(a=>a.storage==="vault")?.alias).toBeNull();
  expect((await client.gatewayLeasesList()).leases).toEqual([]);
  const rollback=await approve(()=>client.gatewayAccountsMigrateRollback(identity));
  await expect(rollback.gatewayAccountsMigrateRollback(identity)).resolves.toMatchObject({ok:true,renewalOwner:"magpie"});
});

it.each(["codex", "antigravity"] as const)("uses storage-bound native %s cutover and targeted quota without Magpie CLI", async provider => {
  const dir=temp(), configHome=path.join(dir,"magpie-fixture"), accountId="fixture@example.test";
  const identity={provider,accountId}, sibling={provider,accountId:"sibling@example.test"};
  const expires=Math.floor(Date.now()/1000)+7200;
  const nativeAuth=provider==="codex" ? {expires, tokens:{access_token:"synthetic-native-access",refresh_token:"synthetic-native-renewal",
    id_token:"synthetic-native-codex-claim",account_id:"synthetic-workspace"}} : {access_token:"synthetic-native-access",
    refresh_token:"synthetic-native-renewal",expiry_date:expires*1000,project:"fixture-project"};
  fs.mkdirSync(configHome);
  fs.writeFileSync(path.join(configHome,"logins.json"),JSON.stringify([{agent:provider,user:accountId,id:"legacy-account-id",on:true,auth:nativeAuth}]),{mode:0o600});
  fs.writeFileSync(path.join(configHome,"providers.json"),JSON.stringify({providers:[{id:provider,accountOrder:[accountId,sibling.accountId]}]}));
  const execFileImpl=vi.fn(async()=>{throw Error("unexpected Magpie CLI call");});
  const vendor=vi.fn<typeof fetch>(async () => provider==="codex"
    ? Response.json({rate_limit:{primary_window:{used_percent:21,reset_at:expires}}})
    : Response.json({models:{"gemini-pro":{quotaInfo:{remainingFraction:0.75,resetTime:new Date(expires*1000).toISOString()}}}}));
  const gw=await startGateway({dataDir:dir,stateDir:path.join(dir,"account-gateway"),lennyHome:dir,configHome,port:0,mcpPort:0,fetch:vendor,
    nativeEnv:{SYN_CODEX_USAGE_URL:"http://localhost/mock-codex",SYN_AGY_QUOTA_URL:"http://localhost/mock-agy"}});
  onTestFinished(()=>gw.close());
  vi.stubEnv("SYN_OWN_GATEWAY_URL","http://127.0.0.1:"+gw.port);
  vi.stubEnv("SYN_OWN_MCP_URL","http://127.0.0.1:"+gw.mcpPort);
  const service=new GatewayService({backend:"own",machine,dataDir:dir,magpieConfigDir:configHome,lennyDir:dir,
    claudeStatusProvider:()=>({loggedIn:false}),execFileImpl});
  const {client}=await fixture({gatewayService:service});
  const ticket=async (action:()=>Promise<unknown>)=>await action().then(()=>{throw Error("gavel bypass")},e=>e.ticket as GavelTicket);
  const migration={...identity,magpieStopped:true,disableInMagpie:true};
  const migrate=await ticket(()=>client.gatewayAccountsMigrate(migration));
  await client.confirmGavelTicket(migrate.id, { autoExecute: false });
  await expect(client.withGavelTicket(migrate.id).gatewayAccountsMigrate(migration)).resolves.toMatchObject({magpieDisabled:true});
  await expect(client.gatewayAccountsMigrateVerify(identity)).resolves.toMatchObject({ok:true});
  expect((await client.gatewayAccounts()).accounts).toEqual(expect.arrayContaining([expect.objectContaining({agent:provider,email:accountId,cutoverPhase:"migrated"})]));
  await expect(client.gatewayAccountsMigrateVerify({provider:"claude-team",accountId})).rejects.toMatchObject({status:403});
  await expect(client.gatewayQuotaRefresh({provider:"claude-team",account:accountId})).rejects.toMatchObject({status:403});
  await expect(client.gatewayQuotaRefresh({provider,account:accountId})).resolves.toMatchObject({refresh:"updated"});
  expect(vendor).toHaveBeenCalledOnce();
  const noStop=await ticket(()=>client.gatewayAccountsMigrateRollback(identity));
  expect(noStop.summary).toContain("原生账号回滚前须先停 Magpie");
  await client.confirmGavelTicket(noStop.id, { autoExecute: false });
  await expect(client.withGavelTicket(noStop.id).gatewayAccountsMigrateRollback(identity)).rejects.toMatchObject({status:409});
  const rollback={...identity,magpieStopped:true};
  const confirm=await ticket(()=>client.gatewayAccountsMigrateRollback(rollback));
  expect(confirm.argsDigest).not.toBe(noStop.argsDigest);
  await client.confirmGavelTicket(confirm.id, { autoExecute: false });
  await expect(client.withGavelTicket(confirm.id).gatewayAccountsMigrateRollback(rollback)).resolves.toMatchObject({ok:true,renewalOwner:"magpie"});
  expect(execFileImpl).not.toHaveBeenCalled();
});

it("F2: Own gateway routes login, import and Syn-owned provider refresh natively without calling Magpie CLI",async()=>{
  const dir=temp();
  const gw=await startGateway({dataDir:dir,stateDir:path.join(dir,"account-gateway"),lennyHome:dir,configHome:dir,port:0,mcpPort:0,nativeEnv:{...process.env,HOME:dir}});
  onTestFinished(()=>gw.close());
  vi.stubEnv("SYN_OWN_GATEWAY_URL","http://127.0.0.1:"+gw.port);
  vi.stubEnv("SYN_OWN_MCP_URL","http://127.0.0.1:"+gw.mcpPort);
  setAccountRenewalOwner(dir,{provider:"cursor",accountId:"owned@example.test",owner:"syn-gateway"});
  const execFileImpl=vi.fn(async()=>{throw Error("unexpected CLI call");});
  const service=new GatewayService({backend:"own",machine,dataDir:dir,magpieConfigDir:dir,lennyDir:dir,execFileImpl});
  const {client}=await fixture({gatewayService:service});
  // [旧预期：cursor 无原生登录报错“插件” → 新预期：Batch 3 接通 Cursor 原生浏览器登录流，返回官方登录 URL；未知/未装插件的 warp 仍返回提示 → 依据：Delivery 2]
  await expect(client.gatewayAccountLogin({agent:"cursor"})).resolves.toMatchObject({provider:"cursor",url:expect.stringContaining("loginDeepControl")});
  await expect(client.gatewayAccountLogin({agent:"warp"})).rejects.toMatchObject({status:400,message:expect.stringContaining("插件")});
  // F-030: strictCliDirsOnly rejects non-CLI directory paths with 403, and missing files inside trusted CLI dirs with 400.
  await expect(client.gatewayAccountImport({agent:"plugin:cursor",files:[path.join(dir,"synthetic-missing-file")]})).rejects.toMatchObject({status:403,message:expect.stringContaining("受信任")});
  await expect(client.gatewayAccountImport({agent:"plugin:cursor",files:[path.join(dir,".cursor","synthetic-missing-file")]})).rejects.toMatchObject({status:400,message:expect.stringContaining("找不到凭据文件")});
  await expect(client.gatewayQuotaRefresh({provider:"cursor"})).resolves.toMatchObject({refresh:expect.stringMatching(/^(updated|no-new-quota|failed)$/)});
  expect(execFileImpl).not.toHaveBeenCalled();
});

it("F2: OwnGatewayBackend enforces renewal ownership before refreshing accounts",async()=>{
  const dir=temp();
  fs.writeFileSync(path.join(dir,"logins.json"),JSON.stringify([{provider:"cursor",accountId:"owned@example.test",on:true,auth:{access:"synthetic-grant-for-test",expires:Date.now()+900000}}]),{mode:0o600});
  const gw=await startGateway({dataDir:dir,stateDir:path.join(dir,"account-gateway"),lennyHome:dir,configHome:dir,port:0,mcpPort:0});
  onTestFinished(()=>gw.close());
  vi.stubEnv("SYN_OWN_GATEWAY_URL","http://127.0.0.1:"+gw.port);
  vi.stubEnv("SYN_OWN_MCP_URL","http://127.0.0.1:"+gw.mcpPort);
  setAccountRenewalOwner(dir,{provider:"cursor",accountId:"owned@example.test",owner:"magpie"});
  const service=new GatewayService({backend:"own",machine,dataDir:dir,magpieConfigDir:dir,lennyDir:dir});
  const {client}=await fixture({gatewayService:service});
  await expect(client.gatewayQuotaRefresh({provider:"cursor",account:"owned@example.test"})).rejects.toMatchObject({status:409});
  setAccountRenewalOwner(dir,{provider:"cursor",accountId:"owned@example.test",owner:"syn-gateway"});
  await expect(client.gatewayQuotaRefresh({provider:"cursor",account:"owned@example.test"})).resolves.toMatchObject({refresh:expect.stringMatching(/^(updated|no-new-quota|failed)$/)});
});

it("F19: targets the non-preferred account and exposes failure, no write and success",async()=>{
  const dir=temp(), url="http://127.0.0.1:15760", storageId=randomUUID();
  vi.stubEnv("SYN_OWN_GATEWAY_URL",url);
  vi.stubEnv("SYN_OWN_MCP_URL",url);
  const service=new GatewayService({backend:"own",machine,dataDir:dir,claudeStatusProvider:()=>({loggedIn:false})});
  const fetcher=globalThis.fetch, requests:unknown[]=[];
  let state: "failed" | "no-new-quota" | "updated" = "failed";
  vi.spyOn(globalThis,"fetch").mockImplementation(async (request, init)=>{
    const address=String(request);
    if (!address.startsWith(url+"/")) return fetcher(request,init);
    switch (new URL(address).pathname) {
      case "/status": return Response.json({ok:true,port:15760,storageId});
      case "/api/accounts": return Response.json({accounts:["first","backup"].map((accountId,i)=>({provider:"cursor",accountId,preferred:!i,storage:"vault",renewalOwner:"syn-gateway"}))});
      case "/api/plugins/usage/collect":
        requests.push(JSON.parse(String(init?.body)));
        return Response.json({quotaRevision: state==="updated"?2:1,results:[{source:"cursor",accountId:"backup",ok:state!=="failed",wrote:state==="updated",durationMs:1}]});
      case "/api/quotas": return Response.json({at:new Date().toISOString(),machine,sources:[]});
      default:return new Response(null,{status:404});
    }
  });
  const {client}=await fixture({gatewayService:service});
  for (state of ["failed","no-new-quota","updated"] as const)
    expect(await client.gatewayQuotaRefresh({provider:"cursor",account:"backup"})).toMatchObject({refresh:state});
  expect(requests).toEqual(Array(3).fill({sources:["cursor"],accountId:"backup"}));
});

it("F13: cold-start order undo records the resolved identity and restores the previous order",async()=>{
  const dir=temp(), url="http://127.0.0.1:15860", storageId=randomUUID();
  const gwDir = path.join(dir, "account-gateway");
  fs.mkdirSync(gwDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(gwDir, 0o700);
  fs.writeFileSync(path.join(gwDir, "storage-id.json"), JSON.stringify({ storageId }), { mode: 0o600 });
  vi.stubEnv("SYN_OWN_GATEWAY_URL",url);
  vi.stubEnv("SYN_OWN_MCP_URL",url);
  const service=new GatewayService({backend:"own",machine,dataDir:dir});
  const f=await fixture({gatewayService:service});
  const fetcher=globalThis.fetch;
  let rows=["first","backup"], revision=0;
  const routing=()=>({at:new Date().toISOString(),machine,revision:String(revision),canChange:true,canArrangeAccounts:true,claudeNote:"",
    agy:{strategy:"",accounts:[]},codex:{strategy:"",accounts:rows.map((user,pos)=>({user,name:user,pos,first:pos===0,state:"ready",left:90,bound:0,today:0,week:0}))},
    lenny:{routing:"",affinity:"",groups:0,multi:0,mixed:false,sources:[]},models:[],mcpConnections:[]});
  vi.spyOn(globalThis,"fetch").mockImplementation(async (request, init)=>{
    const address=String(request);
    if (!address.startsWith(url+"/")) return fetcher(request,init);
    switch(new URL(address).pathname){
      case "/status":return Response.json({ok:true,port:15860,storageId});
      case "/api/routing":return Response.json(GatewayRoutingResponse.parse(routing()));
      case "/api/routing/order": rows=JSON.parse(String(init?.body)).users;revision++;return Response.json(GatewayRoutingResponse.parse(routing()));
      case "/api/mcp/connections":return Response.json({connections:[]});
      default:return new Response(null,{status:404});
    }
  });
  expect(service.accountAdminTarget).toBe(url);
  const result=await f.client.invokeCapability("gateway_account_set_order",{engine:"codex",users:["backup","first"]});
  const record=new AuditStore(f.dataDir).get(result.receipt!.auditId);
  expect(record?.undoSpec).toMatchObject({accountTarget:url+" · storageId="+storageId});
  await f.client.undoAudit(result.receipt!.auditId);
  expect(rows).toEqual(["first","backup"]);
});
