import { expect, it } from "vitest";
import { fixture } from "./kernelFixture";
import { ledgerReport, recordTurn } from "../src/kernel/usage/turnLedger";
import { readRequestLedger } from "../src/kernel/usage/requestLedger";
import { captureTurnUsage, type Turn } from "../src/kernel/agent/types";
import { cacheReadShare, turnCoverage, turnTokenCount, usageInputSummary } from "../src/shared/usageTokens";
import { sumTurnTokens } from "../src/kernel/usage/ledgerTokens";
import { identityForModel } from "../src/kernel/agent/officialAccounts";

const base = {
  threadId: "T", projectId: "P", entryId: "opencode", model: "google/example", effort: null,
  status: "ok" as const, durationMs: 10, retryCount: 0,
};
const empty = { inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, totalTokens: null };

it("distinguishes real zero, missing and partial observations, retaining authoritative totals", async () => {
  const { dataDir, client } = await fixture();
  const row = (id:string, usage:Record<string,number>) => recordTurn(dataDir, { ...base, id }, undefined, usage);
  const zero = row("zero", { inputTokens:0, outputTokens:0, totalTokens:0 });
  const missing = row("missing", {});
  const total = row("total", { totalTokens:1000 });
  const partial = row("partial", { outputTokens:10, cachedReadTokens:40, totalTokens:100 });
  expect([zero, missing, total, partial].map(turnCoverage)).toEqual(["complete","missing","partial","partial"]);
  expect([zero, missing, total, partial].map(turnTokenCount)).toEqual([0, null, 1000, 100]);
  expect(sumTurnTokens([missing])).toMatchObject({totalTokens:null,inputTokens:null,missingTurns:1,cacheHitPct:null});
  const response = await client.usage("7d");
  expect(response.ledger?.tokens).toMatchObject({totalTokens:1100,outputTokens:10,partialTurns:2,missingTurns:1,cacheHitPct:null});
  expect(response.ledger?.entryAccounts).toEqual([expect.objectContaining({entryId:"opencode", account:null, turns:4})]);
  const {totals,coverage}=response.overview;
  expect(coverage).toMatchObject({records:4,partialRecords:2,missingRecords:1,withTotal:3,withInput:1,withOutput:2,withCacheRead:2,withCacheWrite:1});
  expect(totals.totalTokens).toBe(1100);
  expect(usageInputSummary(totals,coverage).cacheHitPct).toBeNull();
  expect(response.overview.series.reduce((s,r) => s+r.totalTokens,0)).toBe(1100);
  expect(response.overview.byModel[0].totalTokens).toBe(1100);
});

it("deduplicates a re-delivered receipt while preserving separate runs, independent turns and retries", async () => {
  const { dataDir, client } = await fixture();
  const usage={inputTokens:40,outputTokens:10,totalTokens:100,cachedReadTokens:50};
  const original={...base,id:"receipt", turnId:"turn-1"};
  recordTurn(dataDir,original,undefined,{totalTokens:100});
  recordTurn(dataDir,original,undefined,usage);
  recordTurn(dataDir,original,undefined,usage);
  recordTurn(dataDir,{...original,turnId:"turn-2"},undefined,usage);
  recordTurn(dataDir,{...original,retryCount:1},undefined,usage);
  recordTurn(dataDir,{...original,id:"independent"},undefined,usage);
  // [旧预期：ledgerRows(dataDir) → 新预期：readRequestLedger(dataDir, Date.now() + 1000).rows（避开同毫秒半开区间 time < now） → 依据：波次 2 包 2B 物理删旧]
  const rows=readRequestLedger(dataDir, Date.now() + 1000).rows;
  expect(rows).toHaveLength(4);
  expect(ledgerReport(rows).ledger.tokens).toMatchObject({ totalTokens:400, cacheReadTokens:200, cacheHitPct:55.6, partialTurns:0 });
  const { overview, ledger }=await client.usage("24h");
  expect(ledger?.totalTurns).toBe(4);
  expect(overview.totals.totalTokens).toBe(400);
  expect(usageInputSummary(overview.totals,overview.coverage)).toMatchObject({cacheHitPct:55.6, inputTotal:360});
});

it("combines partial updates and uses the native channel semantics once across different entries",async()=>{
  const { dataDir,client }=await fixture();
  const turn={} as Turn;
  captureTurnUsage(turn,{cachedReadTokens:90,outputTokens:5});
  captureTurnUsage(turn,{outputTokens:15,totalTokens:120},{usage:{inputTokens:10,thoughtTokens:5}});
  const oc=recordTurn(dataDir,{...base,id:"one"},undefined,turn.usage);
  expect(oc).toMatchObject({inputTokens:10,cacheReadTokens:90,cacheWriteTokens:0,outputTokens:20,reasoningTokens:5,totalTokens:120});
  const omp=recordTurn(dataDir,{...base,id:"two",entryId:"omp"},undefined,{inputTokens:10,outputTokens:30,cachedReadTokens:10,cachedWriteTokens:80,totalTokens:130});
  expect(sumTurnTokens([oc,omp])).toMatchObject({totalTokens:250,cacheHitPct:50});
  const claude=recordTurn(dataDir,{...base,id:"three",entryId:"claude"},undefined,{input_tokens:10,output_tokens:5,cache_read_input_tokens:20,cache_creation_input_tokens:25});
  expect(turnTokenCount(claude)).toBe(60);
  const result=await client.usage("7d");
  expect(result.overview.totals.totalTokens).toBe(310);
  expect(result.overview.providers.find(p=>p.provider==="claude")?.totalTokens).toBe(60);
  expect(result.ledger?.entryAccounts).toHaveLength(3);
  expect(usageInputSummary(result.overview.totals,result.overview.coverage).cacheHitPct).toBe(47.1);
});

it("does not re-add legacy cached input, invent a ratio or guess a profile's rotating member",()=>{
  expect(turnTokenCount({...empty,inputTokens:80,outputTokens:10,cacheReadTokens:50})).toBe(90);
  expect(turnTokenCount({...empty,inputScope:"uncached",inputTokens:80,outputTokens:10,cacheReadTokens:50})).toBe(140);
  expect(cacheReadShare(0,0,0)).toBeNull();
  expect(cacheReadShare(null,30,0)).toBeNull();
  expect(cacheReadShare(0,30,0)).toBe(100);
  const candidates=["a","b"].map(name=>({account:name,alias:name,provider:"google"}));
  expect(identityForModel(candidates,"google/demo")).toBeUndefined();
  expect(identityForModel(candidates.slice(0,1),"other/demo")).toBeUndefined();
});

it("serves the same snapshot, cutoff, ledger-only entries and coverage through both usage routes", async () => {
  const { dataDir, client } = await fixture();
  recordTurn(dataDir, { ...base, id: "copied" }, undefined, { inputTokens: 5938, outputTokens: 1014, cacheReadTokens: 44674, cacheWriteTokens: 0, totalTokens: 51626 });
  const first = await client.usage("24h");
  const second = (await client.invokeCapability("gateway.usage", {range:"24h"})).result as typeof first;
  const only = (r: typeof first) => r.overview.providers.find(p => p.provider === "opencode");
  expect(only(first)).toMatchObject({ totalTokens: 51626, conversations: 1 });
  expect(only(second)).toEqual(only(first));
  expect(second.generatedAt).toBe(first.generatedAt);
  expect(second.overview).toEqual(first.overview);
  expect(second.projects).toEqual(first.projects);
});

it("matches receipt identities only within a source, supplements independent sessions, and flags unproven overlaps", async () => {
  const { mergeUsageSources } = await import("../src/kernel/usage/mergeSources");
  const usage = { provider:"codex", sessionId:"a", ts:1000, model:"test", cwd:"", uncachedInputTokens:9,
    cachedInputTokens:2, cacheCreationTokens:0, outputTokens:1, reasoningTokens:0, reportedCostUsd:0 };
  const scan = { ...usage, key:JSON.stringify(["a","r1"]) };
  const repeat = { ...usage, key:"ledger:r1", receiptIds:["r1"], sessionLinked:true };
  const independent = { ...repeat, sessionId:"b", receiptIds:["r2"], key:"ledger:r2" };
  const ledger = [repeat, repeat, independent, independent, { ...independent, key:"ledger:r2-retry", receiptIds:["r2-retry"] },
    {...independent, ts:2000, key:"ledger:end"}, {...repeat, provider:"omp"}, {...repeat, key:"ledger:unclear", receiptIds:[]}];
  const { records, supplemented, pending } = mergeUsageSources([scan],ledger,1000,2000);
  expect(records.map(r=>r.key)).toEqual([scan.key,"ledger:r2","ledger:r2-retry","ledger:r1"]);
  expect(supplemented).toBe(3);
  expect(pending).toEqual([{provider:"codex",records:1,tokens:12}]);
});

it("counts a retried user turn once and keeps its independent usage receipts", async () => {
  const { dataDir, client } = await fixture();
  const bill = {inputTokens:6, outputTokens:4, totalTokens:10};
  recordTurn(dataDir, { ...base, id:"runA", turnId:"original" }, undefined, bill);
  recordTurn(dataDir, { ...base, id:"runB", turnId:"original", retryCount:1 }, undefined, bill);
  recordTurn(dataDir, { ...base, id:"runC", threadId:"other", turnId:"original" }, undefined, bill);
  const summary = await client.usage("7d");
  expect(summary.overview.totals).toMatchObject({ totalTokens:30, conversations:2 });
  expect(summary.overview.coverage?.records).toBe(3);
  expect(summary.overview.turns).toBe(2);
});

it("never serves the previous hour from the one-second memo after crossing a bucket boundary", async () => {
  const { UsageService } = await import("../src/kernel/usage/usageService");
  const { dataDir } = await fixture();
  const cutoff = new Date(2026, 11, 12, 16, 0, 0).getTime();
  const service = new UsageService({dataDir, machine:{machineId:"isolated", displayName:"Test", osKind:"wsl",hostname:"Test"}});
  const first = await service.getSummary("24h", [], cutoff);
  const next = await service.getSummary("24h", [], cutoff+1);
  expect(first.overview.series.at(-1)?.label).toBe("15:00");
  expect(next.overview.series.at(-1)?.label).toBe("16:00");
});

it("counts a late ledger receipt only once even across a cutoff and does not drop another session's equal ID", async () => {
  const { mergeUsageSources } = await import("../src/kernel/usage/mergeSources");
  const scan = {provider:"codex", sessionId:"a", ts:999, model:"test", cwd:"", uncachedInputTokens:10, cachedInputTokens:0,
      cacheCreationTokens:0, outputTokens:0, reasoningTokens:0, reportedCostUsd:0, key: JSON.stringify(["a","id-1"])};
  const receipt = {...scan, ts:1001, key:"ledger:key", sessionLinked:true, receiptIds:["id-1"]};
  const result = mergeUsageSources([scan], [receipt, {...receipt,sessionId:"b"}],1000,2000);
  expect(result.records.map(r=>r.sessionId)).toEqual(["b"]);
  expect(mergeUsageSources([{...scan,ts:1000}], [{...receipt,sessionId:"b"}],1000,2000).supplemented).toBe(1);
});

it("retains actual charges from failed attempts, never assumes a partial zero is free", async () => {
  const { dataDir, client } = await fixture();
  recordTurn(dataDir, {...base,id:"billed-attempt",status:"failed"}, undefined,
    {inputTokens:11,outputTokens:10,cacheReadTokens:0,cacheWriteTokens:0,totalTokens:21});
  recordTurn(dataDir, {...base,id:"partial-zero"}, undefined,
    {inputTokens:0,outputTokens:0,totalTokens:30},undefined,
    {inputPerM:1,outputPerM:1,cacheReadPerM:0,cacheWritePerM:0,source:"test",capturedAt:new Date().toISOString()});
  const response=await client.usage("24h");
  expect(response.overview.totals.totalTokens).toBe(51);
  expect(response.overview.coverage?.missingPrices).toBe(2);
});
