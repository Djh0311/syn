// @vitest-environment happy-dom
import {test, expect, vi, afterEach} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {z} from "zod";
import {AcpEngine} from "../src/kernel/acpEngine";
import {TranscriptStore} from "../src/kernel/transcriptStore";
import {processMemory} from "../src/kernel/ops/memoryBill";
import {compactUsageRecords, UsageScanner} from "../src/kernel/usage/scan";
import {UsageService} from "../src/kernel/usage/usageService";
import type {UsageRecord} from "../src/kernel/usage/parsers";
import {terminalSession, terminalCacheSize, releaseTerminal} from "../src/renderer/store/terminalCache";
import { writeResource, readResource, clearResourceStore, pruneExpiredResources, resourceStoreSize } from "../src/renderer/store/resourceStore";
import {useWorkbench, releaseFrontendIdleMemory, BoundedMap, frontendMemoryStats, applyWorkbenchEvent} from "../src/renderer/store/workbenchStore";
import {fixture} from "./kernelFixture";

afterEach(() => {vi.useRealTimers(); vi.unstubAllEnvs();});
function isolated() {
  (window as any).happyDOM.settings.fetch.disableSameOriginPolicy = true;
  for (const [key,value] of Object.entries({
    SYN_OWN_GATEWAY_URL:"http://127.0.0.1:9", SYN_OWN_MCP_URL:"http://127.0.0.1:9",
    SYN_GATEWAY_BACKEND:"own", SYN_V2_DISABLE_AUTO_MAGPIE:"1",
    SYN_V2_DISABLE_AUTO_PROBE:"1", SYN_V2_DISABLE_DEFAULT_MCP:"1",
  })) vi.stubEnv(key,value);
}
test("timeout closes idle processes, retains session identity and transparently loads transcript", async () => {
  isolated();
  vi.stubEnv("SYN_AGENT_IDLE_TIMEOUT_MS","100");
  vi.stubEnv("SYN_AGENT_IDLE_SWEEP_MS","10");
  const f = await fixture();
  const t = await f.thread();
  await f.message(t.threadId,"first");
  const before = await f.done(t.threadId);
  await expect.poll(async () => (await f.client.request("/api/ops/memory", z.any())).liveSessions).toBe(0);
  expect((await f.client.getThreadDetail(t.threadId)).thread.acpSessionId).toBe(before.thread.acpSessionId);
  await f.message(t.threadId,"second"); const after = await f.done(t.threadId);
  expect(f.calls().filter(c => c.method === "session/load").at(-1).params.sessionId).toBe(before.thread.acpSessionId);
  expect(after.items.filter(i => i.type === "assistant").map(i => i.text)).toEqual(["answer first","answer second"]);
});
test("five idle sessions keep newest three; release endpoint preserves a running turn", async () => {
  isolated();
  const f = await fixture(), ids: string[] = [];
  for (let i=0;i<5;i++) { const t=await f.thread(); ids.push(t.threadId); await f.message(t.threadId,"hi"); await f.done(t.threadId); }
  const bill = await f.client.request("/api/ops/memory",z.any());
  expect(bill.sessions.map((s: {threadId:string}) => s.threadId)).toEqual(ids.slice(2));
  const t={threadId:ids[2]}; await f.message(t.threadId,"segments");
  await expect.poll(async () => (await f.client.getThreadDetail(t.threadId)).thread.status).toBe("running");
  const released=await f.client.request("/api/ops/memory/release-idle",z.any(),{method:"POST"});
  expect(released.releasedSessions).toBe(2);
  expect((await f.client.getThreadDetail(t.threadId)).thread.status).toBe("running");
  fs.writeFileSync(path.join(f.root,"finish"),"");
  expect((await f.done(t.threadId)).items.some(i => i.type === "assistant" && i.text.includes("最终回复"))).toBe(true);
});
test("every exclusion blocks manual and timed reclamation; only safe idle RPC closes", async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"memory-engine-"));
  const statuses = new Map<string,string>();
  const store = new TranscriptStore(root);
  const closeStreams = vi.spyOn(store, "closeStreams");
  const engine = new AcpEngine({thread:(id:string)=>({status:statuses.get(id)})} as any, store, {} as any, root, [], () => ({} as any), () => {}, undefined, undefined,
    {idleTimeoutMs:5,sweepIntervalMs:2,idleLimit:3});
  const state=engine as any;
  const closes: ReturnType<typeof vi.fn>[]=[];
  for (const [i,kind] of ["running","waiting_approval","queue","task","turn","steering","closing","approval","resume","unrestorable","no-sid","safe"].entries()) {
    const close=vi.fn(async()=>{});closes.push(close);
    statuses.set(kind,kind==="running" || kind==="waiting_approval" ? kind : "idle");
    state.sessions.set(kind,{rpc:{close,child:{pid:100+i}},sid:kind==="no-sid"?undefined:kind,restorable:kind!=="unrestorable",lastActiveAt:0,closing:kind==="closing",
      ...(kind==="task"?{task:Promise.resolve()}:{}), ...(kind==="turn"?{turn:{}}:{}),steering:kind==="steering"});
  }
  state.queues.set("queue",[{}]);
  state.approvals.set("a",{approval:{threadId:"approval"}});
  state.autoResume={pending:(id:string)=>id==="resume",dispose:()=>{}};
  await new Promise(r=>setTimeout(r,25));
  await engine.hibernateIdleSessions();
  expect(closes.slice(0,-1).every(c=>c.mock.calls.length===0)).toBe(true);
  expect(closes.at(-1)).toHaveBeenCalledTimes(1);
  expect(engine.memoryStats().liveSessions).toBe(11);
  state.sessions.clear(); state.approvals.clear(); state.queues.clear();
  expect(closeStreams).not.toHaveBeenCalled();
  await engine.dispose();
  expect(closeStreams).toHaveBeenCalledOnce();
  fs.rmSync(root,{recursive:true,force:true});
});
test("50 terminal accesses dispose exactly 44 LRU instances and never dispose mounted instance", () => {
  const disposed: ReturnType<typeof vi.fn>[]=[];
  const container=document.createElement("div"); document.body.append(container);
  for(let i=0;i<50;i++) {
    const dispose=vi.fn();disposed.push(dispose);
    terminalSession("memory",String(i),()=>({term:{} as any,container:i===0?container:document.createElement("div"),fit:()=>{},dispose}));
    expect(terminalCacheSize()).toBeLessThanOrEqual(6);
  }
  expect(disposed[0]).not.toHaveBeenCalled();
  expect(disposed.filter(d=>d.mock.calls.length===1)).toHaveLength(44);
  for(let i=0;i<50;i++) releaseTerminal("memory",String(i));
  container.remove();
});
test("resource store caps 64 and evicts expired entries on reads and writes", () => {
  clearResourceStore(); vi.useFakeTimers();
  for(let i=0;i<100;i++) {writeResource("n", String(i), 0, i); vi.advanceTimersByTime(1); expect(resourceStoreSize()).toBeLessThanOrEqual(64);}
  expect(readResource("n", "0", 0)).toBeUndefined();
  vi.advanceTimersByTime(360001);
  expect(pruneExpiredResources()).toBe(0);
  vi.advanceTimersByTime(1440000);
  expect(pruneExpiredResources()).toBe(64);
  writeResource("n", "a", 0, 1);
  vi.advanceTimersByTime(360001);
  expect(readResource("n", "a", 0)?.data).toBe(1);
  vi.advanceTimersByTime(1440000);
  expect(readResource("n", "a", 0)).toBeUndefined();
});
test("bounded frontend collections and release preserve currently viewed transcript", () => {
  const map=new BoundedMap<string,number>(8,()=> "0");
  useWorkbench.setState({selected:{nodeId:"n",threadId:"0"},botItemsByThread:{"n:0":[]}});
  for(let i=0;i<2500;i++) {
    map.set(String(i),i);
    useWorkbench.setState(s=>({botItemsByThread:{...s.botItemsByThread,["n:"+i]:[]}}));
    applyWorkbenchEvent("n",{type:"gavel-resolved",ticket:{id:String(i),status:"consumed"}} as any);
    expect(frontendMemoryStats().botItems).toBeLessThanOrEqual(8);
    expect(frontendMemoryStats().gavelOutcomes).toBeLessThanOrEqual(500);
    expect(map.size).toBeLessThanOrEqual(8);
  }
  expect(frontendMemoryStats().gavelOutcomes).toBe(500);
  localStorage.setItem("syn-muted","true");
  useWorkbench.setState({nodes:{n:{snapshot:{epoch:"e",settings:{},threads:[]}} as any}});
  for (let i=0;i<2500;i++) {
    applyWorkbenchEvent("n",{type:"notification-delivery",delivery:{eventType:"thread.completed",cursor:i,
      payload:{kind:"turn_completed",threadId:"0"},title:"done",body:""}} as any);
    expect(frontendMemoryStats().seenDeliveries).toBeLessThanOrEqual(2000);
  }
  expect(frontendMemoryStats().seenDeliveries).toBe(2000);
  localStorage.removeItem("syn-muted");
  const current=useWorkbench.getState().botItemsByThread["n:0"];
  releaseFrontendIdleMemory();
  expect(useWorkbench.getState().botItemsByThread).toEqual({"n:0":current});
});
test("ps accounting counts descendants once, excludes unrelated external gateways", () => {
  expect(processMemory("1 0 10 kernel\n2 1 20 account-gateway\n3 1 30 agent\n4 3 40 child\n5 0 50 account-gateway", [3,4],1))
    .toEqual({agents:{processCount:2,rssBytes:70*1024},gateway:{processCount:1,rssBytes:20*1024}});
});
test("90-day legacy cache shrinks over 70%, range totals survive compaction and restart exactly", async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"memory-usage-"));
  try {
    const now=Date.now(), file=path.join(root,"log.jsonl");fs.writeFileSync(file,"");
    const info=fs.statSync(file), records: UsageRecord[]=[];
    for(let d=0;d<90;d++) for(let n=0;n<200;n++) records.push({provider:"lenny",model:"unknown",sessionId:"s",cwd:root,
      ts:now-d*86400000-n*1000,uncachedInputTokens:10,cachedInputTokens:2,cacheCreationTokens:1,outputTokens:3,reasoningTokens:0,reportedCostUsd:0.125});
    const cache=path.join(root,"usage-cache.json");
    const legacy=JSON.stringify({version:1,files:[[file,{mtimeMs:info.mtimeMs,size:info.size,records}]]});
    fs.writeFileSync(cache,legacy);
    const opts={dataDir:root,machine:{machineId:"m",displayName:"M",hostname:"m",osKind:"linux" as const},
      now:()=>now,priceCachePath:path.join(root,"prices.json"),logRoots:{lenny:root,claude:[],codex:[],agy:[],agyHomes:""}};
    const service=new UsageService(opts);
    // Baseline uses exact uncompressed records through the same summary path.
    (service as any).scanner={snapshot:async()=>({revision:0,rows:[records],partial:false,pendingFiles:0,filesScanned:0,cachedFiles:1})};
    const compacted=new UsageService(opts);
    for(const range of ["24h","7d","30d","90d"] as const) {
      const before=await service.getSummary(range),after=await compacted.getSummary(range);
      expect(after.overview.totals.totalTokens).toBe(before.overview.totals.totalTokens);
      expect(after.overview.totals.estimatedUsd).toBe(before.overview.totals.estimatedUsd);
    }
    expect(fs.statSync(cache).size).toBeLessThan(Buffer.byteLength(legacy)*0.3);
    expect((await new UsageService(opts).getSummary("90d")).overview.totals).toEqual((await compacted.getSummary("90d")).overview.totals);
    expect(compactUsageRecords(records,now).length).toBeLessThan(records.length*0.1);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});


test("keyed legacy rows retain dedup identities without pinning expanded arrays", async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"memory-keyed-"));
  try {
    const now=Date.now(), file=path.join(root,"a.jsonl"); fs.writeFileSync(file,"");
    const info=fs.statSync(file);
    const records: UsageRecord[]=Array.from({length:4000},(_,i)=>({
      provider:"claude",model:"unknown",sessionId:"session",cwd:root,key:"event-"+i,
      ts:now-40*86400000,uncachedInputTokens:1,cachedInputTokens:0,cacheCreationTokens:0,outputTokens:2,reasoningTokens:0,reportedCostUsd:0.125,
    }));
    const cache=path.join(root,"usage-cache.json");
    fs.writeFileSync(cache,JSON.stringify({version:1,files:[[file,{mtimeMs:info.mtimeMs,size:0,records}]]}));
    const scanner=new UsageScanner(cache,{claude:root,codex:[],lenny:[],agy:[],agyHomes:""});
    const snapshot=await scanner.snapshot(now);
    expect(snapshot.rows[0]).toEqual(records);
    const entry=(scanner as any).entries.get(file);
    expect(Object.getOwnPropertyDescriptor(entry,"records")?.get).toBeTypeOf("function");
    expect(Object.keys(entry)).not.toContain("records");
    expect((await new UsageScanner(cache,{claude:root,codex:[],lenny:[],agy:[],agyHomes:""}).snapshot(now)).rows[0]).toEqual(records);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});
test("release event and ten hidden minutes preserve selected state", () => {
  vi.useFakeTimers();
  useWorkbench.setState({selected:{nodeId:"n",threadId:"0"},botItemsByThread:{"n:0":[],"n:1":[]}});
  window.dispatchEvent(new Event("syn:release-idle-memory"));
  expect(Object.keys(useWorkbench.getState().botItemsByThread)).toEqual(["n:0"]);
  useWorkbench.setState({botItemsByThread:{"n:0":[],"n:1":[]}});
  const descriptor=Object.getOwnPropertyDescriptor(document,"visibilityState");
  Object.defineProperty(document,"visibilityState",{configurable:true,value:"hidden"});
  document.dispatchEvent(new Event("visibilitychange"));
  vi.advanceTimersByTime(599999);
  expect(Object.keys(useWorkbench.getState().botItemsByThread)).toHaveLength(2);
  vi.advanceTimersByTime(1);
  expect(Object.keys(useWorkbench.getState().botItemsByThread)).toEqual(["n:0"]);
  if (descriptor) Object.defineProperty(document,"visibilityState",descriptor);
  else delete (document as any).visibilityState;
});

test("non-restorable agent stays alive under zero timeout and manual hibernation", async () => {
  isolated();
  vi.stubEnv("SYN_AGENT_IDLE_TIMEOUT_MS", "0");
  vi.stubEnv("SYN_AGENT_IDLE_SWEEP_MS", "5");
  const f = await fixture();
  // Change only this fixture's temporary mock, before its first agent is spawned.
  const script = path.join(f.root, "mock.mjs");
  const source = fs.readFileSync(script, "utf8");
  expect(source).toContain(": {loadSession:true}");
  fs.writeFileSync(script, source.replace(": {loadSession:true}", ": {loadSession:false}"));
  const t = await f.thread();
  await f.message(t.threadId, "first");
  const before = await f.done(t.threadId);
  const initial = await f.client.request("/api/ops/memory", z.any());
  expect(initial).toMatchObject({liveSessions: 1, pinnedSessions: 1});
  expect(initial.sessions[0]).toMatchObject({threadId: t.threadId, restorable: false});
  const pid = initial.sessions[0].pid;
  expect(pid).toBeGreaterThan(0);
  // Several real timer sweeps run with idleTimeoutMs=0.
  await new Promise(resolve => setTimeout(resolve, 50));
  const released = await f.client.request("/api/ops/memory/release-idle", z.any(), {method: "POST"});
  expect(released.releasedSessions).toBe(0);
  expect(released.after).toMatchObject({liveSessions: 1, pinnedSessions: 1});
  expect(released.after.sessions[0]).toMatchObject({pid, restorable: false});
  expect(() => process.kill(pid, 0)).not.toThrow(); // Existence probe, no signal sent.
  await f.message(t.threadId, "second");
  const after = await f.done(t.threadId);
  expect(after.thread.acpSessionId).toBe(before.thread.acpSessionId);
  expect(after.items.filter(i => i.type === "assistant").map(i => i.text)).toEqual(["answer first", "answer second"]);
  expect(f.calls().filter(c => c.method === "session/new")).toHaveLength(1);
  expect(f.calls().filter(c => c.method === "session/load" || c.method === "session/resume")).toHaveLength(0);
});

test("50 small keyed files are packed, preserve every token channel and USD, and compact once per local day", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memory-small-files-"));
  try {
    const date = new Date(); date.setHours(12, 0, 0, 0);
    const now = +date;
    const files = [];
    const baseline: UsageRecord[] = [];
    for (let f = 0; f < 50; f++) {
      const file = path.join(root, f + ".jsonl"); fs.writeFileSync(file, "");
      const info = fs.statSync(file);
      const records: UsageRecord[] = Array.from({length: 300}, (_, i) => ({
        provider: "claude", model: "unknown", sessionId: "s-" + f, cwd: root, key: f + ":" + i,
        ts: now - 40 * 86400000 + i,
        uncachedInputTokens: i + 1, cachedInputTokens: f + 2, cacheCreationTokens: 3,
        outputTokens: i % 7 + 4, reasoningTokens: 5, reportedCostUsd: (i % 5 + 1) / 8,
      }));
      baseline.push(...records);
      files.push([file, {mtimeMs: info.mtimeMs, size: 0, records}]);
    }
    const cache = path.join(root, "usage-cache.json");
    fs.writeFileSync(cache, JSON.stringify({version: 1, files}));
    const scanner = new UsageScanner(cache, {claude: root, codex: [], lenny: [], agy: [], agyHomes: ""});
    const fields = ["uncachedInputTokens", "cachedInputTokens", "cacheCreationTokens", "outputTokens", "reasoningTokens", "reportedCostUsd"] as const;
    const sums = (records: UsageRecord[]) => Object.fromEntries(fields.map(k => [k, records.reduce((n, r) => n + r[k], 0)]));
    const first = await scanner.snapshot(now);
    expect(first.partial).toBe(false);
    expect(first.rows).toHaveLength(50);
    expect(first.rows.flat()).toHaveLength(15000);
    expect(scanner.residentStats()).toEqual({rawEntries: 0, packedEntries: 50, compactPasses: 1});
    expect(sums(first.rows.flat())).toEqual(sums(baseline));
    const second = await scanner.snapshot(now + 1000);
    expect(second.partial).toBe(false);
    expect(scanner.residentStats().compactPasses).toBe(1);
    expect(sums(second.rows.flat())).toEqual(sums(baseline));
    // Cross local midnight (rather than assuming every civil day lasts 24 hours).
    const tomorrow = new Date(now); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(0, 0, 0, 0);
    const third = await scanner.snapshot(+tomorrow);
    expect(scanner.residentStats()).toEqual({rawEntries: 0, packedEntries: 50, compactPasses: 2});
    expect(sums(third.rows.flat())).toEqual(sums(baseline));
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

test("packing threshold is 64 rows and does not exempt unkeyed records", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memory-pack-boundary-"));
  try {
    const now = Date.now();
    const files = [64, 65].map(count => {
      const file = path.join(root, count + ".jsonl"); fs.writeFileSync(file, "");
      const info = fs.statSync(file);
      const records: UsageRecord[] = Array.from({length: count}, () => ({
        provider: "lenny", model: "unknown", sessionId: "s", cwd: root, ts: now,
        uncachedInputTokens: 1, cachedInputTokens: 2, cacheCreationTokens: 3,
        outputTokens: 4, reasoningTokens: 0, reportedCostUsd: 0.125,
      }));
      return [file, {mtimeMs: info.mtimeMs, size: 0, records}];
    });
    const cache = path.join(root, "usage-cache.json");
    fs.writeFileSync(cache, JSON.stringify({version: 1, files}));
    const scanner = new UsageScanner(cache, {claude: [], codex: [], lenny: root, agy: [], agyHomes: ""});
    const snapshot = await scanner.snapshot(now);
    expect(snapshot.rows.map(r => r.length).sort((a, b) => a - b)).toEqual([64, 65]);
    expect(scanner.residentStats()).toEqual({rawEntries: 1, packedEntries: 1, compactPasses: 1});
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});
