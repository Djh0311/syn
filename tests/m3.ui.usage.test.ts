import { probeFixture } from "./helpers/nodeProbe";
import { buildUsageBlock } from "../src/kernel/usage/aggregate";
import { expect, test, it } from "vitest";
import { UsageSummaryResponse, UsageTotals, UsageBucket } from "../src/shared/protocol";
import { mergeUsageSummaries, selectUsageSummaries, providers } from "../src/renderer/features/usage/UsageCharts";
function fixture(machineId:string, scale:number):UsageSummaryResponse {
  const totals=UsageTotals.parse({totalTokens:1000*scale,cachedInputTokens:200*scale,uncachedInputTokens:500*scale,cacheCreationTokens:50*scale,outputTokens:200*scale,reasoningTokens:50*scale,cacheSavingsUsd:2*scale,estimatedUsd:10*scale,conversations:4*scale});
  const bucket=UsageBucket.parse({key:"2026-11-20",label:"11/20",codexUsd:4*scale,agyUsd:3*scale,lennyUsd:2*scale,claudeUsd:scale,codexTokens:400*scale,agyTokens:300*scale,lennyTokens:200*scale,claudeTokens:100*scale,totalUsd:10*scale,totalTokens:1000*scale});
  const overview={totals,providers:providers.map((provider,i)=>({provider,name:provider,conversations:scale,estimatedUsd:(4-i)*scale,totalTokens:(4-i)*100*scale,pct:999})),series:[bucket],byModel:providers.map((provider,i)=>({provider,model:"shared-model",estimatedUsd:(4-i)*scale,totalTokens:(4-i)*100*scale,pct:999})),byDate:[{label:"11/20",estimatedUsd:10*scale,totalTokens:1000*scale,pct:999}]};
  return UsageSummaryResponse.parse({range:"7d",generatedAt:"2026-11-21T00:00:00Z",machine:{machineId,displayName:machineId==="mac"?"Mac":"台式机 · WSL",hostname:machineId,osKind:machineId==="mac"?"mac":"wsl"},pricingNote:"estimate",overview,projects:[{projectId:"same-project",name:"Syn",machineId,machineLabel:"stale",detail:overview,sparkline:[{label:"11/20",usd:totals.estimatedUsd,tokens:totals.totalTokens}]}],scanMeta:{filesScanned:5*scale,cachedFiles:scale,agySkippedConflicts:scale,elapsedMs:10*scale}});
}
test("a missing legacy summary keeps valid totals and cannot provide a complete turn count",()=>{
  const mac = fixture("mac", 1), wsl = fixture("wsl", 2);
  const partial = mergeUsageSummaries([{ ...mac, overview: { ...mac.overview, turns: 2 } },
    { ...wsl, overview: undefined } as unknown as UsageSummaryResponse], "7d");
  expect(partial.overview.totals.totalTokens).toBe(mac.overview.totals.totalTokens);
  expect(partial.overview.turns).toBeUndefined();
  expect(partial.scanMeta.partial).toBe(true);
});
test("Mac + WSL conserve every total, provider, time bucket and model without mutating inputs",()=>{
  const a=fixture("mac",1),b=fixture("wsl",2),before=JSON.stringify([a,b]);
  const r=mergeUsageSummaries([a,b],"7d");
  for(const k of Object.keys(a.overview.totals) as (keyof UsageTotals)[]) expect(r.overview.totals[k]).toBe(a.overview.totals[k]+b.overview.totals[k]);
  expect(r.overview.providers.map(p=>p.pct)).toEqual([40,30,20,10]);
  expect(r.overview.providers.map(p=>p.conversations)).toEqual([3,3,3,3]);
  expect(r.overview.providers.reduce((n,p)=>n+p.totalTokens,0)).toBe(3000);
  expect(r.overview.series).toHaveLength(1);
  expect(r.overview.series[0]).toMatchObject({totalUsd:30,totalTokens:3000,codexUsd:12,agyUsd:9,lennyUsd:6,claudeUsd:3,codexTokens:1200,agyTokens:900,lennyTokens:600,claudeTokens:300});
  expect(r.overview.byModel).toHaveLength(4);
  expect(r.overview.byModel.map(m=>m.pct)).toEqual([40,30,20,10]);
  expect(r.overview.byDate).toEqual([{label:"11/20",estimatedUsd:30,totalTokens:3000,pct:100}]);
  expect(r.projects.map(p=>[p.machineId,p.machineLabel,p.projectId])).toEqual([["wsl","台式机 · WSL","same-project"],["mac","Mac","same-project"]]);
  expect(r.scanMeta).toEqual({partial:false,pendingFiles:0,filesScanned:15,cachedFiles:3,agySkippedConflicts:3,elapsedMs:30});
  expect(JSON.stringify([a,b])).toBe(before);
});
test("single machine filtering keeps the original actual response and excludes other machine",()=>{
  const a=fixture("mac",1), b=fixture("wsl",2);
  expect(selectUsageSummaries([a,b],"mac")).toEqual([a]);
  expect(selectUsageSummaries([a,b],"mac")[0]).toBe(a);
  expect(selectUsageSummaries([a,b],"all")).toEqual([a,b]);
  expect(selectUsageSummaries([a,b],"missing")).toEqual([]);
});
test("empty, zero cost, mismatched ranges and sparse buckets are deterministic",()=>{
  const zero=mergeUsageSummaries([],"24h");
  expect(zero.overview.totals.totalTokens).toBe(0);
  expect(zero.overview.providers.map(p=>p.pct)).toEqual([0,0,0,0]);
  expect(zero.projects).toEqual([]);
  expect(mergeUsageSummaries([fixture("mac",1)],"90d").overview.totals.estimatedUsd).toBe(0);
  const a=fixture("mac",1), b=fixture("wsl",2);
  b.overview.series[0].key="2026-11-19";
  b.overview.series[0].label="11/19";
  b.overview.byDate[0].label="11/19";
  const r=mergeUsageSummaries([a,b],"7d");
  expect(r.overview.series.map(b=>b.key)).toEqual(["2026-11-19","2026-11-20"]);
  expect(r.overview.series.reduce((n,b)=>n+b.totalUsd,0)).toBe(r.overview.totals.estimatedUsd);
  expect(r.overview.byDate.map(d=>d.label)).toEqual(["11/20","11/19"]);
});

test("Claude login and resume publish node/project/terminal focus with increasing sequence",async()=>{
  const { vi }=await import("vitest");
  const P=await import("../src/shared/protocol");
  const { RemoteKernelClient, RemoteSocketCoordinator }=await import("../src/shared/remoteClient");
  const {addNode,useWorkbench,openClaudeLoginTerminal,openClaudeTerminalResume}=await import("../src/renderer/store/workbenchStore");
  const machine=fixture("mac",1).machine;
  const at="2026-11-21T00:00:00Z";
  const snapshot=P.KernelSnapshot.parse({machine,epoch:"test",seq:1,entries:[],projects:[],threads:[],pendingApprovals:[],touchedFilesByThread:{}});
  const terminal=P.TerminalDescriptor.parse({terminalId:"login",projectId:"project",cwd:"/tmp",shell:"bash",title:"Claude",cols:80,rows:24,status:"running",createdAt:at,lastActivityAt:at});
  vi.stubGlobal("window",{});
  vi.spyOn(RemoteKernelClient.prototype,"health").mockResolvedValue({ok:true,machine,epoch:"test",seq:1,uptimeMs:0,protocolVersion:1});
  vi.spyOn(RemoteKernelClient.prototype,"snapshot").mockResolvedValue(snapshot);
  vi.spyOn(RemoteKernelClient.prototype,"probeConnectionWithSnapshot").mockImplementation(probeFixture);
  vi.spyOn(RemoteSocketCoordinator.prototype,"start").mockImplementation(()=>{});
  const login=vi.spyOn(RemoteKernelClient.prototype,"claudeLoginTerminal").mockResolvedValue(terminal);
  const resume=vi.spyOn(RemoteKernelClient.prototype,"claudeTerminalResume").mockResolvedValue({...terminal,terminalId:"resume"});
  try {
    await addNode({nodeId:"terminal-test",label:"Mac",baseUrl:"http://terminal-test",token:"test",isLocal:false});
    await openClaudeLoginTerminal("terminal-test",{projectId:"project"});
    const first=useWorkbench.getState().pendingTerminalId!;
    expect(login).toHaveBeenCalledWith({projectId:"project"});
    expect(first).toMatchObject({nodeId:"terminal-test",projectId:"project",terminalId:"login"});
    await openClaudeTerminalResume("terminal-test",{projectId:"project",threadId:"thread",sessionId:"existing"});
    expect(resume).toHaveBeenCalledWith({projectId:"project",threadId:"thread",sessionId:"existing"});
    expect(useWorkbench.getState().pendingTerminalId).toEqual({...first,terminalId:"resume",seq:first.seq+1});
    expect(useWorkbench.getState().nodes["terminal-test"].snapshot?.terminals.map(t=>t.terminalId).sort()).toEqual(["login","resume"]);
    resume.mockRejectedValueOnce(new Error("offline"));
    await expect(openClaudeTerminalResume("terminal-test",{projectId:"project"})).rejects.toThrow("offline");
    expect(useWorkbench.getState().pendingTerminalId?.seq).toBe(first.seq+1);
  } finally {vi.restoreAllMocks();vi.unstubAllGlobals();}
});

it.each(["24h","7d"] as const)("aligns %s buckets across independently timed machine requests",range=>{
 const first=fixture("mac",1), second=fixture("wsl",1);
 first.range=range;second.range=range;
 first.overview=buildUsageBlock([],range,Date.parse("2026-11-21T10:20:00Z"));second.overview=buildUsageBlock([],range,Date.parse("2026-11-21T10:20:42Z"));
 const merged=mergeUsageSummaries([first,second],range);expect(merged.overview.series).toHaveLength(range==="24h"?24:7);expect(merged.overview.byDate).toHaveLength(range==="24h"?24:7);
 expect(merged.overview.series.map(b=>b.key)).toEqual(first.overview.series.map(b=>b.key));
});

it("retains per-model time buckets across both machines without modifying either response", async () => {

 const t = +new Date("2026-11-21T10:20:00Z");
 const row = { provider:"agy", sessionId:"a", model:"m", ts:t-5000, projectId:"p", cwd:"", reportedCostUsd:1,
   cacheSavingsUsd:0, estimatedUsd:1, uncachedInputTokens:10, cachedInputTokens:0, cacheCreationTokens:0, outputTokens:0, reasoningTokens:0 };
 const overview = buildUsageBlock([row,{...row,ts:t-3600000}], "24h", t);
 const second = buildUsageBlock([row], "24h", t);
 const response = (o:typeof overview,n:string) => ({...fixture(n,1), range:"24h" as const, overview:o});
 const merged = mergeUsageSummaries([response(overview,"a"),response(second,"b")],"24h")!;
 const key = overview.series.at(-1)!.key;
 expect(merged.overview.byModel[0].buckets?.[key]).toEqual({estimatedUsd:2,totalTokens:20});
 expect(overview.byModel[0].buckets?.[key]).toEqual({estimatedUsd:1,totalTokens:10});
 expect(merged.overview.byModel[0].totalTokens).toBe(30);
});

test("distinguishes a real sub-cent charge, a missing price, free usage and a peer with partial pricing",async()=>{
 const {formatUsage}=await import("../src/renderer/features/usage/UsageCharts");
 expect(formatUsage(0,"usd")).toBe("$0.00");
 expect(formatUsage(0.0019,"usd")).toBe("<$0.01");
 const a=fixture("mac",1),b=fixture("wsl",1);
 a.overview.providers[0].pricing="unknown";
 a.overview.providers[0].estimatedUsd=0;
 b.overview.providers[0].pricing="known";
 const both=mergeUsageSummaries([a,b],"7d");
 expect(both.overview.providers.find(p=>p.provider===a.overview.providers[0].provider)?.pricing).toBe("partial");
 expect(a.overview.providers[0].pricing).toBe("unknown");
});
