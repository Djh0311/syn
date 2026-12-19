// @vitest-environment happy-dom
import { probeFixture } from "./helpers/nodeProbe";
import { vaultBackendLabel } from "../src/renderer/store/gatewayLabels";
import { SettingsPanel } from "../src/renderer/features/settings/SettingsPanel";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import * as P from "../src/shared/protocol";
import * as wb from "../src/renderer/store/workbenchStore";
import { RemoteKernelClient, RemoteHttpError } from "../src/shared/remoteClient";
import { AccountManagerPanel, importPaths, isGatewaySource, safeLoginUrl } from "../src/renderer/features/usage/AccountManagerPanel";
import { usdLabel, tokensLabel, UsageLedgerPanels } from "../src/renderer/features/usage/UsageLedgerPanels";
import { RouteMetadata, routeLabel } from "../src/renderer/widgets/ChatCore/RouteMetadata";
import { GavelModal } from "../src/renderer/widgets/GavelModal";
import { LiveRoutingFeed } from "../src/renderer/features/usage/LiveRoutingFeed";
const transport = vi.hoisted(() => ({ status: (_status: import("../src/shared/remoteClient").SocketConnectionState) => {} }));
vi.mock("../src/shared/remoteClient",async load=>({...await load<typeof import("../src/shared/remoteClient")>(),RemoteSocketCoordinator:class {
  constructor(_remote:unknown, handlers: {onStatusChange:typeof transport.status}) {transport.status=handlers.onStatusChange;}
  start() {}
  dispose() {}
}}));
const config={nodeId:"a",label:"测试",baseUrl:"http://fixture.test",token:"",isLocal:false};
const snapshot=P.KernelSnapshot.parse({epoch:"fixture",seq:1,machine:{machineId:"a",displayName:"测试",hostname:"test",osKind:"linux"},entries:[],projects:[],threads:[],pendingApprovals:[],touchedFilesByThread:{}});
let root:ReturnType<typeof createRoot>;
beforeEach(async()=>{localStorage.clear();vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);window.synDesktop={getBootstrap:async()=>({nodes:[config]})} as unknown as typeof window.synDesktop;await wb.bootstrap();delete window.synDesktop;wb.useWorkbench.setState({nodes:{a:{config,status:"online",snapshot}},gavelOutcomes:{},focusedGavel:undefined,activeLoginSessions:{}});clearResourceStore();vi.spyOn(RemoteKernelClient.prototype,"gatewayLoginStatus").mockImplementation(async(sessionId,cancel)=>({sessionId,state:cancel ? "cancelled" : "running"}));vi.spyOn(RemoteKernelClient.prototype,"usage").mockResolvedValue({machine:snapshot.machine,ledger:{totalTurns:0,measuredTurns:0,unknownTurns:0,estimatedUsd:null,recentTurns:[]}} as unknown as P.UsageSummaryResponse);vi.spyOn(RemoteKernelClient.prototype,"getRenewals").mockResolvedValue({items:[]} as unknown as Awaited<ReturnType<RemoteKernelClient["getRenewals"]>>);vi.spyOn(RemoteKernelClient.prototype,"gatewayRouting").mockResolvedValue({at:new Date().toISOString(),machine:snapshot.machine,canChange:true,canArrangeAccounts:true,claudeNote:"",agy:{strategy:"",accounts:[]},codex:{strategy:"",accounts:[]},lenny:{routing:"",affinity:"",groups:0,multi:0,mixed:false,sources:[]},models:[],mcpConnections:[]} as P.GatewayRoutingResponse);root=createRoot(document.body.appendChild(document.createElement("div")));});
afterEach(()=>{act(()=>root.unmount());document.body.replaceChildren();vi.restoreAllMocks();vi.unstubAllGlobals();vi.useRealTimers();});
async function click(label:string){const b=[...document.querySelectorAll("button")].find(b=>b.textContent===label);expect(b?.disabled).toBe(false);await act(async()=>b!.click());}
const account={agent:"codex",email:"fixture@example.test",alias:null,preferred:false,poolRemoved:true,renewalOwner:null,canManage:true};
const sources=[{id:"claude",name:"Claude Team"},{id:"codex",name:"Codex"}];
it("binds legacy quotas to the matching connection even if its first snapshot arrives late", async () => {
  const legacy = {at:new Date().toISOString(), sources:[]} as unknown as P.GatewayQuotasResponse;
  const next = (connectionGeneration:number, snap?:P.KernelSnapshot) =>
    wb.useWorkbench.setState({nodes:{a:{config, status:"online", snapshot:snap, connectionGeneration}}});
  let release!: (quota:P.GatewayQuotasResponse) => void;
  const read = vi.spyOn(RemoteKernelClient.prototype, "gatewayQuotas")
    .mockImplementation(() => new Promise(resolve => { release = resolve; }));
  next(1);
  const first = wb.loadGatewayQuotas("a");
  next(1, snapshot);
  release(legacy);
  expect((await first).machine).toEqual(snapshot.machine);
  const old = wb.loadGatewayQuotas("a");
  const finishOld = release;
  next(2, {...snapshot, machine:{...snapshot.machine, machineId:"new"}});
  const fresh = wb.loadGatewayQuotas("a");
  expect(read).toHaveBeenCalledTimes(3);
  release(legacy);
  expect((await fresh).machine.machineId).toBe("new");
  finishOld(legacy);
  await expect(old).rejects.toMatchObject({name:"AbortError"});
  expect(legacy).not.toHaveProperty("machine");
});
it("F26: labels the macOS protected-file fallback",()=>{
  expect(vaultBackendLabel("macos-protected-file")).toBe("macOS 受保护文件");
});
it.each([["failed","额度刷新失败","alert"],["no-new-quota","未取得新额度","status"]] as const)("F19: displays the selected account's %s result",async(state,message,role)=>{
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[{...account,preferred:true},{...account,email:"backup@example.test",poolRemoved:false}],error:null});
  const refresh=vi.spyOn(RemoteKernelClient.prototype,"gatewayQuotaRefresh").mockResolvedValue({at:new Date().toISOString(),machine:snapshot.machine,sources:[],refresh:state});
  await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));
  await click("已停用账号 (1)");
  const cards=[...document.querySelectorAll('[data-testid="gateway-account-card"]')];
  const backupCard = cards.find(c => c.textContent?.includes("backup@example.test"))!;
  const otherCard = cards.find(c => !c.textContent?.includes("backup@example.test"))!;
  const moreBtn = backupCard.querySelector<HTMLButtonElement>('[data-testid="account-more-menu"]')!;
  await act(async () => moreBtn.click());
  const btn = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="account-more-popover"] [role="menuitem"]')].find(b => b.textContent === "刷新")!;
  await act(async()=>btn.click());
  expect(refresh).toHaveBeenCalledWith({provider:"codex",account:"backup@example.test"});
  expect(backupCard.querySelector('[role="'+role+'"]')?.textContent).toBe(message);
  expect(otherCard.textContent).not.toContain(message);
});
it("retains unknown amounts and rejects unsafe login links",()=>{expect(usdLabel(null)).toBe("未知");expect(usdLabel(undefined)).toBe("未知");expect(usdLabel(0)).toBe("$0.00");expect(importPaths(" /a\n/b, /c ")).toEqual(["/a","/b","/c"]);for(const s of ["claude","claude-team","plugin:claude"])expect(isGatewaySource(s)).toBe(false);for(const u of ["javascript:alert(1)","http://example.test","https://user:password@example.test"])expect(safeLoginUrl(u)).toBeUndefined();expect(safeLoginUrl("https://example.test/login")).toBeUndefined();});
it("renders unknown ledger and renewal estimates without substituting zero, and no AGY estimate",()=>{const data={machine:snapshot.machine,ledger:{totalTurns:2,measuredTurns:0,unknownTurns:2,estimatedUsd:null,recentTurns:[]},renewalComparison:{monthlyFixedUsd:12,monthlyFixedCny:80,monthlyEquivalentUsd:null,estimatedUsd:null,items:[]},agyMetering:{rolling7d:{method:"composition-unknown",estimate:null,events:0},previousWeek:{method:"composition-unknown",estimate:null,events:0},byAccount:{},devices:[],note:"覆盖未知"}} as unknown as P.UsageSummaryResponse;const html=renderToStaticMarkup(h(UsageLedgerPanels,{data}));expect(html).toContain("逐轮用量明细");expect(html).toContain("人民币 ¥80");expect(html).not.toContain("AGY 费用估算");expect(html).toContain("无法计算");expect(html).not.toContain("$0");});
it("renders attribution, official direct source, failover and unknown usage",()=>{expect(routeLabel({source:"claude",account:null,alias:null,why:null})).toBe("Claude Team · 官方直连");const html=renderToStaticMarkup(h(RouteMetadata,{createdAt:"2026-11-29T03:50:00Z",route:{source:"codex",alias:"主力号",account:null,why:"额度耗尽",failoverFrom:"备用号"},usage:{usageStatus:"unknown",estimatedUsd:null,totalTokens:null} as P.TurnUsageRecord}));expect(html).toContain("已从 备用号 自动切换至 主力号");expect(html).not.toContain("用量未知");expect(html).not.toContain("成本未知");expect(html).toContain("暂时无法统计");expect(html).not.toContain("$0");});
it("excludes Claude Team actions and refreshes account state on gateway event",async()=>{const read=vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[account,{...account,agent:"claude"}],error:null});await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));expect(document.body.textContent).not.toContain("Claude Team");await click("已停用账号 (1)");expect(document.body.textContent).toContain("已停用");const count=read.mock.calls.length;await act(async()=>wb.applyWorkbenchEvent("a",{type:"gateway-updated",at:new Date().toISOString()}));expect(read.mock.calls.length).toBeGreaterThan(count);});
it("starts URL-optional login and cancels the exact session",async()=>{vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[],error:null});const sessionId=crypto.randomUUID();const login=vi.spyOn(RemoteKernelClient.prototype,"gatewayAccountLogin").mockResolvedValue({sessionId,state:"running"});const cancel=vi.spyOn(RemoteKernelClient.prototype,"gatewayLoginStatus").mockImplementation(async(id,cancel)=>({sessionId:id,state:cancel ? "cancelled" : "running"}));await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));await click("添加账号");await click("确认登录");expect(login).toHaveBeenCalledWith({agent:"codex"});expect(document.querySelector("a")).toBeNull();await click("取消登录");expect(cancel).toHaveBeenCalledWith(sessionId,true);expect(document.body.textContent).toContain("已取消");});
it("filters live feed by entry without exposing additional fields",async()=>{vi.spyOn(RemoteKernelClient.prototype,"gatewayLiveFeed").mockResolvedValue({events:[{at:new Date().toISOString(),entryId:"agy",provider:"agy",model:"Gemini",account:"A",status:"ok",durationMs:20,why:"首选"},{at:new Date().toISOString(),entryId:"codex",provider:"codex",model:"GPT",account:"B",status:"ok",durationMs:null,why:null}]});await act(async()=>root.render(h(LiveRoutingFeed,{nodeId:"a"})));await click("AGY");const log=()=>document.querySelector('[data-testid="routing-log"] ol')?.textContent;expect(log()).toContain("Gemini");expect(log()).not.toContain("GPT");});
it("delete 428 opens GavelModal and retries once with the bound ticket",async()=>{const ticket:P.GavelTicket={id:"m54-ticket",capabilityId:"gateway_account_delete",category:"destructive_delete",caller:"desktop",argsDigest:"fixture",summary:"删除账号测试账号",argsPreview:'{"agent":"codex"}',createdAt:Date.now(),expiresAt:Date.now()+600000,status:"pending"};const deletes:{body:unknown;ticket:string|null}[]=[];vi.stubGlobal("fetch",async(url:URL,init:RequestInit)=>{const path=String(url);if(path.endsWith("/delete")){const id=new Headers(init.headers).get("X-Gavel-Ticket");deletes.push({body:init.body,ticket:id});return id ? Response.json({ok:true}):Response.json({code:"GAVEL_REQUIRED",ticket},{status:428});}if(path.endsWith("/confirm"))return Response.json({...ticket,status:"confirmed"});return Response.json({accounts:[account],error:null});});await act(async()=>root.render(h("div",null,h(AccountManagerPanel,{nodeId:"a",sources}),h(GavelModal))));await click("已停用账号 (1)");await act(async()=>document.querySelector<HTMLButtonElement>('[data-testid="account-more-menu"]')!.click());await click("删除账号");expect(deletes).toHaveLength(1);expect(document.body.textContent).toContain("删除账号测试账号");await click("确认执行");expect(deletes).toEqual([{body:JSON.stringify({agent:account.agent,email:account.email}),ticket:null},{body:JSON.stringify({agent:account.agent,email:account.email}),ticket:ticket.id}]);});
it.each(["codex", "antigravity"])("hides legacy %s migration, verification and rollback controls",async provider=>{
  const fixtureAccount={...account,agent:provider,storage:"magpie" as "magpie"|"vault",renewalOwner:"magpie",canManage:false};
  vi.spyOn(RemoteKernelClient.prototype,"gatewayStatus").mockResolvedValue({backendMode:"hybrid",machine:snapshot.machine,
    vault:{backend:"file",accountCount:0,synOwnedCount:0,activeLeaseCount:0,quotaRevision:0}} as unknown as P.GatewayStatus);
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[fixtureAccount],error:null});
  await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));
  await click("已停用账号 (1)");
  expect(document.querySelectorAll('[data-testid="gateway-account-card"]')).toHaveLength(1);
  expect(document.body.textContent).toContain("Syn 自建网关");
  expect(document.body.textContent).not.toContain("迁移至 Syn");
  expect(document.body.textContent).not.toContain("校验迁移");
  expect(document.body.textContent).not.toContain("回滚至 Magpie");
  expect(document.body.textContent).not.toContain("Magpie 保存");
});
it("D19: legacy cutover accounts no longer expose continued rollback actions",async()=>{
  vi.spyOn(RemoteKernelClient.prototype,"gatewayStatus").mockResolvedValue({vault:{backend:"file",accountCount:1}} as P.GatewayStatus);
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({error:null,accounts:[
    {...account,storage:"magpie",renewalOwner:"magpie",cutoverPhase:"auth-restored"},
    {...account,email:"imported@example.test",storage:"vault",renewalOwner:"syn-gateway"},
  ]});
  await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));
  await click("已停用账号 (2)");
  const labels=[...document.querySelectorAll('[data-testid="gateway-account-card"]')].map(card=>[...card.querySelectorAll('button')].map(b=>b.textContent));
  expect(labels.flat()).not.toContain("校验迁移");
  expect(labels.flat()).not.toContain("继续回滚");
  expect(labels.flat()).not.toContain("回滚至 Magpie");
});
it("renderer has no native selection or raw HTML injection",()=>{for(const f of readdirSync("src/renderer",{recursive:true,withFileTypes:true}).filter(f=>f.isFile())){const path=join(f.parentPath,f.name);expect(readFileSync(path,"utf8"),path).not.toMatch(/<\s*(?:select|datalist)\b|\b(?:innerHTML|dangerouslySetInnerHTML)\b/i);}});
it("opens a safe OAuth URL using the desktop external-browser bridge",async()=>{vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[],error:null});vi.spyOn(RemoteKernelClient.prototype,"gatewayAccountLogin").mockResolvedValue({sessionId:crypto.randomUUID(),state:"running",url:"https://github.com/login/device"});await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));await click("添加账号");await click("确认登录");const openExternal=vi.fn().mockResolvedValue(undefined);window.synDesktop={openExternal} as unknown as typeof window.synDesktop;try{await act(async()=>document.querySelector("a")!.click());expect(openExternal).toHaveBeenCalledWith("https://github.com/login/device");}finally{delete window.synDesktop;}});

it("restores node login polling after unmount, retaining its safe URL when status omits it",async()=>{
  vi.useFakeTimers();
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[],error:null});
  const sessionId=crypto.randomUUID();
  const status=vi.mocked(RemoteKernelClient.prototype.gatewayLoginStatus);
  wb.saveGatewayLoginSession("a","copilot",{sessionId,state:"running",url:"https://github.com/login/device"});
  wb.saveGatewayLoginSession("b","codex",{sessionId:crypto.randomUUID(),state:"running"});
  await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));
  expect(status).toHaveBeenCalledWith(sessionId);
  expect(document.querySelector("a")?.href).toBe("https://github.com/login/device");
  await act(async()=>root.render(null));
  const calls=status.mock.calls.length;
  await act(async()=>vi.advanceTimersByTimeAsync(10000));
  expect(status).toHaveBeenCalledTimes(calls);
  await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));
  expect(status).toHaveBeenCalledTimes(calls+1);
  expect(document.querySelector("a")?.href).toBe("https://github.com/login/device");
  expect(wb.useWorkbench.getState().activeLoginSessions.a.agent).toBe("copilot");
  expect(wb.useWorkbench.getState().activeLoginSessions.b).toBeDefined();
});
it("retries login status on network failure, resumes after reconnect and clears only the missing 404 session",async()=>{
  vi.useFakeTimers();
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[],error:null});
  const sessionId=crypto.randomUUID();
  wb.saveGatewayLoginSession("a","copilot",{sessionId,state:"running",url:"https://microsoft.com/devicelogin"});
  const status=vi.mocked(RemoteKernelClient.prototype.gatewayLoginStatus).mockRejectedValueOnce(new Error("offline"));
  await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));
  expect(document.body.textContent).toContain("自动重试");
  await act(async()=>vi.advanceTimersByTimeAsync(3000));
  expect(status).toHaveBeenCalledTimes(2);
  await act(async()=>wb.useWorkbench.setState({nodes:{a:{config,snapshot,status:"offline"}}}));
  await act(async()=>vi.advanceTimersByTimeAsync(10000));
  expect(status).toHaveBeenCalledTimes(2);
  status.mockRejectedValueOnce(new RemoteHttpError(404));
  await act(async()=>wb.useWorkbench.setState({nodes:{a:{config,snapshot,status:"online"}}}));
  expect(wb.useWorkbench.getState().activeLoginSessions.a).toBeUndefined();
  expect(document.body.textContent).toContain("登录会话已失效");
  await act(async()=>vi.advanceTimersByTimeAsync(60000));
  expect(status).toHaveBeenCalledTimes(3);
});
it("shows the cause of a failed login after polling and hides the obsolete login instructions",async()=>{
  const sessionId=crypto.randomUUID();
  const error="登录返回的账号与所选账号不同，原账号未修改。请使用原账号重新登录";
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[],error:null});
  wb.saveGatewayLoginSession("a","antigravity",{sessionId,state:"running"});
  vi.mocked(RemoteKernelClient.prototype.gatewayLoginStatus).mockResolvedValueOnce({
    sessionId,state:"failed",error,instructions:"请在浏览器完成授权",userCode:"past-code",
  });
  await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));
  const banner=document.querySelector('[data-testid="account-login-banner"]')!;
  expect(banner.textContent).toContain(error);
  expect(banner.textContent).not.toContain("请在浏览器完成授权");
  expect(banner.textContent).not.toContain("past-code");
  expect(banner.querySelector("a")).toBeNull();
});

it.each([
  ["Antigravity OAuth client configuration is incomplete", "这台机器的 AGY 登录配置不完整"],
  ["登录返回的账号与所选账号不同，原账号未修改。请使用原账号重新登录", "登录返回的账号与所选账号不同"],
  ["Account operation in progress", "此账号有操作正在进行"],
  ["Codex OAuth 未返回可识别账号邮箱", "Codex OAuth 未返回可识别账号邮箱", 502],
  ["Antigravity OAuth client configuration is incomplete", "这台机器的 AGY 登录配置不完整", 503],
  ["OAuth token expired", "这台机器的连接凭证已失效", 401],
  ["OAuth token expired", "登录已过期，需要重新授权"],
  ["OAuth token revoked", "登录已过期，需要重新授权"],
  ["OAuth 回调 state 校验未通过", "OAuth 回调 state 校验未通过"],
  ["登录已失效，请重新登录", "登录已过期，需要重新授权"],
])("explains a failed relogin without inventing a conflicting login: %s", async (detail, message, status=409) => {
  const testAccount={...account,agent:"antigravity",poolRemoved:false};
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[testAccount],error:null});
  const login=vi.spyOn(RemoteKernelClient.prototype,"gatewayAccountLogin").mockRejectedValue(new RemoteHttpError(status,detail));
  await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources:[{id:"antigravity",name:"AGY"}]})));
  await act(async()=>document.querySelector<HTMLButtonElement>('[data-testid="account-more-menu"]')!.click());
  await click("重新登录");
  expect(login).toHaveBeenCalledExactlyOnceWith({agent:testAccount.agent,email:testAccount.email});
  const headline=document.querySelector("[data-testid=account-manager] p.font-medium.text-destructive");
  expect(headline?.textContent).toContain(message);
  expect(headline?.textContent).not.toContain("正在进行的登录要先完成");
});
it("enables direct deletion inside the pool, uses one gavel flow, and explains a stale-state 409",async()=>{
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[{...account,poolRemoved:false}],error:null});
  const del=vi.spyOn(RemoteKernelClient.prototype,"gatewayAccountDelete").mockRejectedValue(new RemoteHttpError(409));
  await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));
  await act(async()=>document.querySelector<HTMLButtonElement>('[data-testid="account-more-menu"]')!.click());
  const deleteButton=document.querySelector<HTMLButtonElement>('[data-testid="account-delete-btn"]');
  expect(deleteButton?.disabled).toBe(false);
  await click("删除账号");
  expect(del).toHaveBeenCalledWith({agent:account.agent,email:account.email});
  expect(document.body.textContent).toContain("账号状态冲突");
  expect(wb.useWorkbench.getState().focusedGavel).toBeUndefined();
});
it("displays action warnings and account scope without reporting successful operations as failed",async()=>{
  vi.spyOn(RemoteKernelClient.prototype,"gatewayRouting").mockResolvedValue({at:new Date().toISOString(),machine:snapshot.machine,canChange:true,canArrangeAccounts:true,claudeNote:"",agy:{strategy:"",accounts:[]},codex:{strategy:"",accounts:[]},lenny:{routing:"",affinity:"",groups:0,multi:0,mixed:false,sources:[]},models:[],mcpConnections:[]} as P.GatewayRoutingResponse);
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[{...account,scopeNote:"仅 Syn 展示生效"}],error:null});
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccountPreferred").mockResolvedValue({ok:true,warning:"首选顺序已保存，外部网关未确认切换"});
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccountPool").mockResolvedValue({ok:true,warning:"号池显示已更新"});
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccountDelete").mockResolvedValue({ok:true,warning:"删除已完成，清理失败"});
  await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));
  await click("已停用账号 (1)");
  expect(document.body.textContent).toContain("仅 Syn 展示生效");
  for(const [button,warning] of [["设首选","首选顺序已保存，外部网关未确认切换"],["重新启用","号池显示已更新"]] as const){
    if (button === "重新启用") {
      const toggle = document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="重新启用"]')!;
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      await act(async () => toggle.click());
    } else await click(button);
    expect(document.body.textContent).toContain(warning);
    expect(document.querySelector('[role="alert"]')).toBeNull();
  }
  await act(async()=>document.querySelector<HTMLButtonElement>('[data-testid="account-more-menu"]')!.click());
  await click("删除账号");
  expect(document.body.textContent).toContain("删除已完成，清理失败");
  expect(document.querySelector('[role="alert"]')).toBeNull();
});
it("keeps 删除账号 reachable inside Portal 更多 menu for needsReauth accounts and deduplicates rapid double-click deletes",async()=>{
  const deadAccount={...account,poolRemoved:false,needsReauth:true,email:"dead@example.test"};
  let resolveDelete!: () => void;
  const del=vi.spyOn(RemoteKernelClient.prototype,"gatewayAccountDelete").mockImplementation(()=>new Promise((r)=>{resolveDelete=()=>r({ok:true});}));
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[deadAccount],error:null});
  await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));
  const card=document.querySelector('[data-testid="gateway-account-card"]')!;
  const actions=card.querySelector('[data-testid="account-card-actions"]')!;
  expect([...actions.children].filter(el=>el.tagName==="BUTTON")).toHaveLength(3);
  expect(actions.textContent).toContain("重新登录");
  await act(async()=>card.querySelector<HTMLButtonElement>('[data-testid="account-more-menu"]')!.click());
  const deleteMenuItem=[...document.querySelectorAll('[data-testid="account-more-popover"] [role="menuitem"]')].find(b=>b.textContent==="删除账号") as HTMLButtonElement | undefined;
  expect(deleteMenuItem).toBeDefined();
  await act(async()=>{ deleteMenuItem!.click(); deleteMenuItem!.click(); });
  expect(del).toHaveBeenCalledTimes(1);
  expect(del).toHaveBeenCalledWith({agent:deadAccount.agent,email:deadAccount.email});
  resolveDelete();
});
it("keeps completed login warnings visible and refreshes accounts",async()=>{
  const read=vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[],error:null});
  const sessionId=crypto.randomUUID();
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccountLogin").mockResolvedValue({sessionId,state:"running"});
  vi.mocked(RemoteKernelClient.prototype.gatewayLoginStatus).mockResolvedValue({sessionId,state:"completed",ok:true,warning:"登录已完成，刷新额度失败，可点立即刷新重试"});
  await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));
  await click("添加账号");await click("确认登录");
  expect(document.body.textContent).toContain("登录已完成，刷新额度失败");
  expect(read.mock.calls.length).toBeGreaterThan(1);
  expect(document.querySelector('[role="alert"]')).toBeNull();
});
it("polls live feed every 60 seconds only while visible and mounted",async()=>{
  vi.useFakeTimers();
  const visibility=vi.spyOn(document,"visibilityState","get").mockReturnValue("visible");
  const read=vi.spyOn(RemoteKernelClient.prototype,"gatewayLiveFeed").mockResolvedValue({events:[]});
  await act(async()=>root.render(h(LiveRoutingFeed,{nodeId:"a"})));
  await act(async()=>vi.advanceTimersByTimeAsync(59999));expect(read).toHaveBeenCalledTimes(1);
  await act(async()=>vi.advanceTimersByTimeAsync(1));expect(read).toHaveBeenCalledTimes(2);
  visibility.mockReturnValue("hidden");await act(async()=>document.dispatchEvent(new Event("visibilitychange")));
  await act(async()=>vi.advanceTimersByTimeAsync(60000));expect(read).toHaveBeenCalledTimes(2);
  visibility.mockReturnValue("visible");await act(async()=>document.dispatchEvent(new Event("visibilitychange")));
  expect(read).toHaveBeenCalledTimes(3);await click("立即刷新");expect(read).toHaveBeenCalledTimes(4);
  await act(async()=>root.render(null));await act(async()=>vi.advanceTimersByTimeAsync(60000));expect(read).toHaveBeenCalledTimes(4);
});
it("uses shared enabled/3/wait defaults in settings and preserves explicit overrides",async()=>{
  const read=vi.spyOn(RemoteKernelClient.prototype,"getSettings").mockResolvedValue({});
  await act(async()=>root.render(h(SettingsPanel,{nodeId:"a",section:"智能体与默认值"})));
  const checks=()=>[
    document.querySelector<HTMLButtonElement>('[data-testid="auto-switch-master"]')?.getAttribute("aria-checked")==="true",
    document.querySelector<HTMLButtonElement>('[data-testid="auto-switch-rate-guard"]')?.getAttribute("aria-checked")==="true",
  ];
  expect(checks()).toEqual([P.DEFAULT_LENNY_AUTO_RESUME.enabled,P.DEFAULT_LENNY_AUTO_RESUME.allowWaitForReset]);
  expect(document.querySelector('[aria-label="单轮上限"]')?.textContent).toContain(String(P.DEFAULT_LENNY_AUTO_RESUME.maxSwitchesPerTurn));
  await act(async()=>root.render(null));read.mockResolvedValue({lennyAutoResume:{enabled:false,maxSwitchesPerTurn:0,allowWaitForReset:false}});
  await act(async()=>root.render(h(SettingsPanel,{nodeId:"a",section:"智能体与默认值"})));
  expect(checks()).toEqual([false,false]);expect(document.querySelector('[aria-label="单轮上限"]')?.textContent).toContain("0");
  expect(document.querySelector('[data-testid="auto-switch-subcontrols"]')?.getAttribute("data-disabled")).toBe("true");
});
it("preserves tiny positive costs and known token channels even with an unknown composition",()=>{
  expect(usdLabel(0.0004)).toBe("$0.0004");expect(usdLabel(0.00001)).toBe("< $0.0001");expect(usdLabel(0.01)).toBe("$0.01");
  const u={usageStatus:"unknown",totalTokens:null,inputTokens:80,outputTokens:20,estimatedUsd:null} as P.TurnUsageRecord;
  expect(tokensLabel(u)).toBe("100 Token（输入 + 输出）");expect(tokensLabel({...u,outputTokens:null})).toContain("输入 80 Token · 输出未知");expect(tokensLabel({...u,inputTokens:null})).toContain("输出 20 Token");
  expect(renderToStaticMarkup(h(RouteMetadata,{usage:{...u,usageStatus:"measured",estimatedUsd:0.0004}}))).toContain("$0.0004");
});
it("allows only the same two official device-login URLs as backend",()=>{
  for(const url of ["https://github.com/login/device","https://microsoft.com/devicelogin"])expect(safeLoginUrl(url)).toBe(url);
  for(const url of ["https://evil.test","https://github.com.evil.test/login/device","https://github.com/other","https://github.com/login/device?redirect=evil","https://github.com:444/login/device","https://u:p@github.com/login/device","http://microsoft.com/devicelogin"])expect(safeLoginUrl(url)).toBeUndefined();
});
it("shows ambiguous renewals and same-period fixed fees without the removed AGY estimate",()=>{
  const data={machine:snapshot.machine,renewalComparison:{monthlyFixedUsd:12,monthlyFixedCny:0,monthlyEquivalentUsd:12,estimatedUsd:null,ambiguous:{totalTurns:4,measuredTurns:1,unknownTurns:3,estimatedUsd:0.0004},items:[{name:"A",costRaw:"$12",periodFixedUsd:36,periodStart:"2026-01-01",periodEnd:"2026-04-01",estimatedUsd:null}]},agyMetering:{rolling7d:{method:"composition-unknown",estimate:null,events:3,unknown:2,conflicts:1,coverageGaps:4},previousWeek:{method:"direct-meter",estimate:0.0004,events:1,unknown:0,conflicts:0,coverageGaps:0},byAccount:{Ultra:{method:"composition-unknown",estimate:null,events:3,unknown:2,conflicts:1,coverageGaps:4}},devices:[],note:"覆盖不完整"}} as unknown as P.UsageSummaryResponse;
  const html=renderToStaticMarkup(h(UsageLedgerPanels,{data}));expect(html).toContain("未能唯一归属的调用：4 轮");expect(html).toContain("实付 $36.00");expect(html).not.toContain("覆盖缺口");expect(html).toContain("$0.0004");
});
it("disables account ordering without a selector patch",async()=>{
  const row={user:"a",name:"A",pos:0,state:"exhausted",left:0,first:false,today:0,week:0,bound:0};
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[{id:"acc-a",agent:"agy",email:"a@test.com",label:"A"},{id:"acc-b",agent:"agy",email:"b@test.com",label:"B"}],error:null} as never);
  vi.spyOn(RemoteKernelClient.prototype,"gatewayQuotas").mockResolvedValue({machine:snapshot.machine,at:new Date().toISOString(),sources:[{id:"agy",name:"AGY",kind:"agent",health:"exhausted",remainingPct:0,pools:[],accounts:[{id:"a@test.com",label:"A",state:"exhausted",available:false},{id:"b@test.com",label:"B",state:"exhausted",available:false}]}],error:null} as never);
  vi.spyOn(RemoteKernelClient.prototype,"gatewayRouting").mockResolvedValue({at:new Date().toISOString(),machine:snapshot.machine,canChange:true,canArrangeAccounts:false,claudeNote:"",agy:{strategy:"",accounts:[row,{...row,user:"b",name:"B",pos:1}]},codex:{strategy:"",accounts:[]},lenny:{routing:"",affinity:"",groups:0,multi:0,mixed:false,sources:[]},models:[],mcpConnections:[],entriesSummary:[{entryId:"agy",health:"warn",account:null,modelCount:1,lastRoutedAt:null,why:"全耗尽"}]} as P.GatewayRoutingResponse);
  vi.spyOn(RemoteKernelClient.prototype,"gatewayLiveFeed").mockResolvedValue({events:[]});
  const save=vi.spyOn(RemoteKernelClient.prototype,"setAccountOrder");
  await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources:[{id:"agy",name:"AGY"}],showDiagnostics:true})));
  expect(document.querySelector('[title="这台机器还没装好账号排序功能"]')).toBeTruthy();
  const buttons=[...document.querySelectorAll("button")].filter(b=>["置顶","上移","下移"].includes(b.textContent ?? ""));expect(buttons.length).toBeGreaterThanOrEqual(4);expect(buttons.every(b=>b.disabled)).toBe(true);expect(save).not.toHaveBeenCalled();
});
it("closes the successful import dialog but retains its refresh warning",async()=>{
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[],error:null});
  const imported=vi.spyOn(RemoteKernelClient.prototype,"gatewayAccountImport").mockResolvedValue({ok:true,warning:"导入已完成，刷新额度失败，可点立即刷新重试"});
  await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));
  await click("添加账号");
  await click("导入账号");
  await act(async()=>{
    const field=document.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")!.set!.call(field,"/fixture/account.json");
    field.dispatchEvent(new Event("input",{bubbles:true}));
  });
  await click("确认导入");
  expect(imported).toHaveBeenCalledWith({agent:"codex",files:["/fixture/account.json"],accessOnly:true});
  expect(document.querySelector("textarea")).toBeNull();
  expect(document.body.textContent).toContain("导入已完成，刷新额度失败，可点立即刷新重试");
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

it("shows cached threads immediately, replaces them with tail=50, and evicts by both count and size",async()=>{
  type Detail=Awaited<ReturnType<RemoteKernelClient["getThreadDetail"]>>;
  let body="v1";
  const page=(threadId:string)=>({epoch:"fixture",seq:2,items:[{type:"user",threadId,itemId:"message",text:body}]} as Detail);
  const fetch=vi.spyOn(RemoteKernelClient.prototype,"getThreadDetail").mockImplementation(async id=>page(id));
  const select=(id:string)=>wb.selectThread("a",id);
  for (let i=0;i<13;i++) await select("thread-"+i);
  body="v2";
  const cached=select("thread-1");
  expect(wb.useWorkbench.getState().items[0]).toMatchObject({text:"v1"});
  expect(fetch).toHaveBeenLastCalledWith("thread-1",expect.any(AbortSignal),{tail:50});
  const selectedSignal=fetch.mock.calls.at(-1)![1]!;
  await cached;
  expect(wb.useWorkbench.getState().items[0]).toMatchObject({text:"v2"});
  const evicted=select("thread-0");
  expect(selectedSignal.aborted).toBe(true);
  expect(wb.useWorkbench.getState().items).toEqual([]);
  await evicted;
  body="x".repeat(9*1024*1024);
  await select("large-1");
  await select("large-2");
  body="small";
  const byBytes=select("large-1");
  expect(wb.useWorkbench.getState().items).toEqual([]);
  await byBytes;
});

it("folds AGY retry lines, redacts their details and offers retry only for a terminal network interruption",async()=>{
  const {ChatTranscript}=await import("../src/renderer/widgets/ChatCore/ChatTranscript");
  const raw="answer\n⚠ API error (attempt 1): Authorization: Bearer abcdefghijklmnop\n⚠ There was a network issue connecting to the server";
  const item=P.TranscriptItem.parse({type:"assistant",text:raw,itemId:"assistant",threadId:"thread",createdAt:new Date().toISOString(),status:"completed"});
  const view=(text:string)=>renderToStaticMarkup(h(ChatTranscript,{items:[{...item,text} as P.TranscriptItem],agy:true,onRetryInterrupted:()=>{}}));
  const html=view(raw);
  expect(html).toContain("上游连接波动，已自动重试");
  expect(html).toContain("网络连接中断");
  expect(html).not.toContain("abcdefghijklmnop");
  for (const end of ["\n","\n\n"]) expect(view(raw+end)).toContain(">重试</button>");
  expect(view(raw+"\ncontinued")).not.toContain("网络连接中断");
  expect(item).toMatchObject({text:raw});
});

type Page = Awaited<ReturnType<RemoteKernelClient["getThreadDetail"]>>;
const page = (items:P.TranscriptItem[], cursor?:string) => ({
  epoch:"fixture",seq:2,items,hasMoreBefore:!!cursor,oldestItemId:cursor,
} as Page);
it("C4 orders overlapping history by page and keeps the newest tool frame",async()=>{
  const stamp = {threadId:"merge",createdAt:new Date().toISOString()};
  const tool = {...stamp,itemId:"A",type:"tool_call" as const,toolCallId:"tool",status:"pending",title:"first"};
  const users = ["B","C"].map(itemId=>({...stamp,itemId,type:"user" as const,text:itemId}));
  vi.spyOn(RemoteKernelClient.prototype,"getThreadDetail")
    .mockResolvedValueOnce(page(users,"B")).mockResolvedValueOnce(page([tool,users[0]]));
  await wb.selectThread("a","merge");
  wb.applyWorkbenchEvent("a",{type:"tool-call-update",item:{...tool,status:"completed"}},{epoch:"fixture",seq:3});
  await wb.loadEarlierMessages(()=>{});
  const items = wb.useWorkbench.getState().items;
  expect(items.map(i=>i.itemId)).toEqual(["A","B","C"]);
  expect(items[0]).toMatchObject({status:"completed"});
});
it("C4 reloads the selected tail and replaces a 409 cursor",async()=>{
  const get = vi.spyOn(RemoteKernelClient.prototype,"getThreadDetail")
    .mockResolvedValueOnce(page([],"before")).mockRejectedValueOnce(new RemoteHttpError(409)).mockResolvedValueOnce(page([],"fresh"));
  await wb.selectThread("a","stale");
  await wb.loadEarlierMessages(()=>{throw Error("stale page applied");});
  expect(get.mock.calls.map(call=>call[2])).toEqual([{tail:50},{tail:50,beforeItemId:"before"},{tail:50}]);
  expect(wb.useWorkbench.getState().oldestPageCursor).toBe("fresh");
});
it.each(["offline","unauthorized","new token"])("C4 applies the node cache boundary on %s",async mode=>{
  vi.stubGlobal("fetch",async()=>Response.json({}));
  vi.spyOn(RemoteKernelClient.prototype,"getThreadDetail").mockImplementation(async id=>page([{
    itemId:"saved",threadId:id,type:"user",text:"prior",createdAt:new Date().toISOString(),
  }]));
  await wb.selectThread("a","remember");
  await wb.selectThread("a","other");
  if (mode === "new token") {
    vi.spyOn(RemoteKernelClient.prototype,"health").mockResolvedValue({ok:true} as P.KernelHealth);
    vi.spyOn(RemoteKernelClient.prototype,"snapshot").mockResolvedValue(snapshot);
    vi.spyOn(RemoteKernelClient.prototype,"probeConnectionWithSnapshot").mockImplementation(probeFixture);
    await wb.addNode({...config,token:"replacement"},"a");
  } else transport.status(mode === "offline" ? "offline" : "unauthorized");
  const pending = wb.selectThread("a","remember");
  expect(wb.useWorkbench.getState().items.length).toBe(mode === "offline" ? 1 : 0);
  await pending;
});
