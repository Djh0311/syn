import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { UsageService, type UsageServiceOptions } from "../src/kernel/usage/usageService";
import { loadPricing } from "../src/kernel/usage/pricing";
import { UsageSummaryResponse, type UsageTotals } from "../src/shared/protocol";

const day = 86400000,
  now = Date.parse("2026-10-21T12:00:00Z"),
  timestamp = new Date(now - 60000).toISOString();
let root: string, options: UsageServiceOptions;
async function file(path: string, rows: unknown[], age = 0) {
  const name = join(root, path);
  await mkdir(dirname(name), { recursive: true });
  await writeFile(name, rows.map((row) => JSON.stringify(row)).join("\n"));
  await utimes(name, (now - age) / 1000, (now - age) / 1000);
  return name;
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "m3-usage-"));
  options = {
    machine: { machineId: "m", displayName: "Linux", hostname: "host", osKind: "linux" },
    dataDir: join(root, "data"),
    priceCachePath: join(root, "prices.json"),
    now: () => now,
    logRoots: {
      agy: join(root, "brain"),
      codex: join(root, "codex"),
      claude: join(root, "claude"),
      lenny: join(root, "pi"),
      agyHomes: join(root, "homes"),
    },
  };
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const summary = () => new UsageService(options).getSummary("7d");
function claude(id: string, input: number, output: number, extra: Record<string, unknown> = {}) {
  return {
    type: "assistant",
    timestamp,
    sessionId: "session-" + id,
    requestId: "req",
    cwd: "/work",
    message: {
      id,
      model: "claude-sonnet",
      content: [{ text: "sensitive-fixture-body" }],
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 1,
      },
    },
    ...extra,
  };
}
describe("native usage", () => {
  it("keeps native totals with incomplete breakdowns, distinguishing zero from missing counters", async () => {
    const sample = (id: string, usage: Record<string, number>) => ({
      type: "message", id, timestamp, message: { role: "assistant", model: "sample", usage },
    });
    await file("pi/partial.jsonl", [
      sample("partial", { output: 100, cacheRead: 200, totalTokens: 1000 }),
      sample("zero", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }),
      sample("total-only", { totalTokens: 400 }),
    ]);
    await file("claude/partial.jsonl", [claude("one", 0, 0, {
      message: { id: "one", model: "example", usage: { output_tokens: 25, total_tokens: 200 } },
    })]);
    const result = (await summary()).overview;
    expect(result.totals).toMatchObject({ totalTokens: 1600, uncachedInputTokens: 0, outputTokens: 125, cachedInputTokens: 200 });
    expect(result.coverage).toMatchObject({ records: 4, withTotal: 4, withInput: 1, withCacheRead: 2, partialRecords: 3 });
    const reread = await summary();
    expect(reread.overview.totals).toEqual(result.totals);
    expect(reread.overview.coverage).toEqual(result.coverage);
  });

  it("rebuilds a legacy cache with a live Pi source once and preserves its reported total", async () => {
    const source = await file("pi/legacy.jsonl", [
      { type: "usage", id: "one", timestamp, usage: { output: 7, totalTokens: 72 } },
    ]);
    const { size, mtimeMs } = await stat(source);
    const cachePath = join(options.dataDir, "usage-cache.json");
    await mkdir(options.dataDir, { recursive: true });
    await writeFile(cachePath, JSON.stringify({ version: 1, files: [[source, { mtimeMs, size, records: [] }]] }));
    const result = await summary();
    expect(result.overview.totals.totalTokens).toBe(72);
    expect(result.overview.coverage?.partialRecords).toBe(1);
    expect((await summary()).scanMeta.cachedFiles).toBeGreaterThan(0);
  });

  it("uses the ledger once for direct entries and as a fallback only when the native range is empty", async () => {
    const older = new Date(now - 2 * day).toISOString();
    await file("claude/project/older.jsonl", [claude("a", 10, 12, { timestamp: older })]);
    const service = new UsageService(options);
    const receipt = {
      provider: "claude", model: "example", sessionId: "session-a", cwd: "/work", ts: now - 60000,
      uncachedInputTokens: 10, outputTokens: 2, cachedInputTokens: 0, cacheCreationTokens: 0,
      reasoningTokens: 0, reportedCostUsd: 0, key: "ledger:one",
    };
    const direct = { ...receipt, provider: "omp", key: "ledger:two" };
    const input = [receipt, receipt, direct, direct];
    expect((await service.getSummary("24h", input)).overview.totals.totalTokens).toBe(24);
    expect((await service.getSummary("7d", input)).overview.totals.totalTokens).toBe(27 + 12);
  });

  it("merges Claude content blocks across files by channel and excludes local placeholders", async () => {
    await file("claude/project/a.jsonl", [
      claude("a", 10, 1, { costUSD: 2 }),
      claude("b", 5, 5, { message: { model: "<synthetic>", usage: { input_tokens: 99 } } }),
    ]);
    await file("claude/project/subagents/b.jsonl", [claude("a", 3, 12)]);
    const result = await summary();
    expect(result.overview.totals).toMatchObject({
      totalTokens: 27,
      uncachedInputTokens: 10,
      cachedInputTokens: 4,
      cacheCreationTokens: 1,
      outputTokens: 12,
      estimatedUsd: 2,
      conversations: 1,
    });
    expect(await readFile(join(options.dataDir, "usage-cache.json"), "utf8")).not.toContain(
      "sensitive-fixture-body",
    );
  });
  it("reconciles Codex snapshots, replay, inherited totals, legacy deltas and ledger entries", async () => {
    const u = (n: number) => ({
      input_tokens: 10 * n,
      cached_input_tokens: 4 * n,
      cache_write_input_tokens: n,
      output_tokens: 2 * n,
      reasoning_output_tokens: n,
    });
    const event = (last?: number, total?: number) => ({
      type: "event_msg",
      timestamp,
      payload: {
        type: "token_count",
        info: {
          last_token_usage: last === undefined ? undefined : u(last),
          total_token_usage: total === undefined ? undefined : u(total),
        },
      },
    });
    const ledger = {
      type: "token_usage_record",
      timestamp,
      payload: { response_id: "r1", usage: u(2) },
    };
    await file("codex/year/session.jsonl", [
      { type: "session_meta", payload: { id: "s", cwd: "/work" } },
      { type: "turn_context", payload: { model: "gpt-5" } },
      event(1, 5),
      event(1, 5),
      event(2, 7),
      event(1),
      event(1),
      event(1, 8),
      event(undefined, 20),
      event(1, 21),
      ledger,
      ledger,
      event(2, 23),
    ]);
    expect((await summary()).overview.totals).toMatchObject({
      totalTokens: 84,
      uncachedInputTokens: 35,
      cachedInputTokens: 28,
      cacheCreationTokens: 7,
      outputTokens: 14,
      reasoningTokens: 7,
      conversations: 1,
    });
  });
  it("counts Pi message, summary and usage rows once and ignores routing metadata", async () => {
    const usage = {
      input: 2,
      output: 5,
      cacheRead: 3,
      cacheWrite: 1,
      reasoning: 7,
      cost: { total: 0.5 },
    };
    const msg = {
      type: "message",
      id: "r",
      timestamp,
      message: {
        role: "assistant",
        model: "old",
        responseModel: "gpt-6",
        provider: "openai",
        usage,
      },
    };
    await file("pi/s.jsonl", [
      { type: "session", id: "s", cwd: "/work" },
      msg,
      msg,
      { id: "a", type: "compaction", timestamp, usage },
      { id: "b", type: "usage", timestamp, usage, provider: "test", model: "m" },
      { id: "c", type: "route", timestamp, usage },
    ]);
    await file("routing/retries.jsonl", [msg]);
    const block = (await summary()).overview;
    expect(block.totals).toMatchObject({
      totalTokens: 33,
      estimatedUsd: 1.5,
      reasoningTokens: 15,
      outputTokens: 15,
    });
    expect(block.byModel.map((row) => row.model).sort()).toEqual([
      "Tools/summaries",
      "openai/gpt-6",
      "test/m",
    ]);
  });
  it("reads AGY metadata via read-only SQL, rejects ambiguous protobuf and counts conflicting steps once", async () => {
    const metaDir = join(root, "conversations");
    await mkdir(metaDir);
    const dbPath = join(metaDir, "sid.db"),
      db = new DatabaseSync(dbPath);
    const field = (tag: number[], bytes: Buffer) =>
      Buffer.concat([Buffer.from([...tag, bytes.length]), bytes]);
    const proto = (a: string, b: string) =>
      field(
        [194, 1],
        Buffer.concat([field([66], Buffer.from(a)), field([162, 1], Buffer.from(b))]),
      );
    db.exec("CREATE TABLE steps(idx INTEGER,metadata BLOB)");
    const insert = db.prepare("INSERT INTO steps VALUES(?,?)");
    insert.run(1, proto("gemini-4-pro", "gemini-4-pro"));
    insert.run(2, proto("gemini-3", "gemini-4"));
    insert.run(3, Buffer.from([194, 1, 255]));
    db.close();
    const before = await stat(dbPath);
    const row = {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: timestamp,
      step_index: 1,
      input_tokens: 8,
      cache_read_tokens: 3,
      output_tokens: 2,
    };
    await file("brain/sid/.system_generated/logs/transcript.jsonl", [
      row,
      row,
      { ...row, input_tokens: 800 },
      { ...row, type: "CHECKPOINT", step_index: 2, model: "gemini-3-fallback" },
      { ...row, step_index: 3 },
      { ...row, status: "RUNNING", step_index: 4 },
      { ...row, step_index: 4, input_tokens: true },
      { ...row, step_index: 4.5 },
      { ...row, step_index: 4, output_tokens: -1 },
    ]);
    await file("homes/h/.gemini/antigravity-cli/brain/sid/transcript.jsonl", [
      { ...row, step_index: 3 },
    ]);
    const result = await summary();
    expect(result.scanMeta.agySkippedConflicts).toBe(1);
    expect(result.overview.totals).toMatchObject({
      totalTokens: 39,
      uncachedInputTokens: 24,
      cachedInputTokens: 9,
      outputTokens: 6,
    });
    expect(result.overview.byModel.map((m) => m.model).sort()).toEqual([
      "gemini-3-fallback",
      "gemini-4-pro",
      "unknown-agy-model",
    ]);
    expect((await stat(dbPath)).mtimeMs).toBe(before.mtimeMs);
  });
});
it("attributes before aggregation and conserves every total across both views", async () => {
  options.projectsProvider = () => [
    { projectId: "a", name: "A", cwd: "/work/" },
    { projectId: "b", name: "B", cwd: "/work/sub" },
  ];
  options.threadSessionMapProvider = () => new Map([["override", "a"]]);
  await file("claude/s.jsonl", [
    claude("1", 10, 2, { cwd: "/work/sub/code/", costUSD: 0.2 }),
    claude("2", 8, 3, { cwd: "/work/sub", sessionId: "override", costUSD: 0.1 }),
    claude("3", 12, 3, { cwd: "/workshop", costUSD: 100 }),
    claude("4", 99, 9, { timestamp: new Date(now - 91 * day).toISOString() }),
  ]);
  const service = new UsageService(options);
  for (const [range, len] of [
    ["24h", 24],
    ["7d", 7],
    ["30d", 30],
    ["90d", 90],
  ] as const) {
    const r = UsageSummaryResponse.parse(await service.getSummary(range));
    expect(r.projects.map((p) => p.projectId)).toEqual(["b", "a", "__unassigned__"]);
    expect(r.projects.map((p) => p.detail.totals.estimatedUsd)).toEqual([0.2, 0.1, 100]);
    expect(r.projects.at(-1)?.unassigned).toBe(true);
    for (const key of Object.keys(r.overview.totals) as (keyof UsageTotals)[])
      expect(r.overview.totals[key]).toBe(
        r.projects.reduce((sum, p) => sum + p.detail.totals[key], 0),
      );
    expect(r.overview.series).toHaveLength(len);
    expect(r.overview.series.reduce((sum, b) => sum + b.totalTokens, 0)).toBe(
      r.overview.totals.totalTokens,
    );
    expect(r.projects.every((p) => p.sparkline.length <= 12)).toBe(true);
  }
});
it("reuses persisted file entries, rescans edits, removes deletions and skips old mtimes", async () => {
  const path = await file("claude/s.jsonl", [claude("a", 1, 2)]);
  await file("claude/old.jsonl", [claude("b", 100, 100)], 96 * day);
  const service = new UsageService(options);
  expect((await service.getSummary("7d")).scanMeta.filesScanned).toBe(1);
  expect((await service.getSummary("7d")).scanMeta).toMatchObject({
    filesScanned: 0,
    cachedFiles: 1,
  });
  expect((await summary()).scanMeta).toMatchObject({ filesScanned: 0, cachedFiles: 1 });
  await file("claude/s.jsonl", [claude("a", 100, 2)]);
  expect((await service.getSummary("7d")).overview.totals.totalTokens).toBe(107);
  await rm(path);
  expect((await service.getSummary("7d")).overview.totals.totalTokens).toBe(0);
});
it("uses public prices, reported cost and fallback cache rates", async () => {
  await writeFile(
    options.priceCachePath!,
    JSON.stringify({ vendor: { models: { test: { cost: { input: 10, output: 20 } } } } }),
  );
  const price = loadPricing(options.priceCachePath);
  const totals = {
    uncachedInputTokens: 1e6,
    cachedInputTokens: 1e6,
    cacheCreationTokens: 1e6,
    outputTokens: 1e6,
    reasoningTokens: 1e6,
  };
  expect(price("vendor/test", totals, 0)).toEqual({ estimatedUsd: 43.5, cacheSavingsUsd: 9, priceMissing: false });
  expect(price("vendor/test", totals, 2)).toEqual({ estimatedUsd: 2, cacheSavingsUsd: 9, priceMissing: false });
  expect(price("deepseek-chat", totals).estimatedUsd).toBeGreaterThan(0);
});

it("prices Claude advisor calls independently and keeps their streaming maxima", async () => {
  const row = (output_tokens: number) =>
    claude("chief", 0, 0, {
      message: {
        model: "claude-sonnet",
        id: "m",
        usage: {
          input_tokens: 1,
          iterations: [
            { type: "advisor_message", model: "claude-opus", input_tokens: 5, output_tokens },
            { type: "advisor_message", model: "<synthetic>", input_tokens: 400 },
          ],
        },
      },
    });
  await file("claude/advisor.jsonl", [row(1), row(3)]);
  const result = await summary();
  expect(result.overview.totals.totalTokens).toBe(9);
  expect(result.overview.byModel.find((row) => row.model === "claude-opus")?.totalTokens).toBe(8);
});

it("uses a copied Codex fork snapshot only as baseline and recovers reconciled requests", async () => {
  const time = (sec: number) => new Date(now - 60000 + sec * 1000).toISOString();
  const u = (n: number) => ({ input_tokens: n, output_tokens: 0 });
  const snap = (sec: number, last: number, total: number) => ({
    timestamp: time(sec),
    payload: {
      type: "token_count",
      info: { last_token_usage: u(last), total_token_usage: u(total) },
    },
  });
  const request = (sec: number, n: number) => ({
    type: "token_usage_record",
    timestamp: time(sec),
    payload: { usage: u(n) },
  });
  await file("codex/fork.jsonl", [
    {
      type: "session_meta",
      timestamp: time(0),
      payload: { id: "child", forked_from_id: "parent" },
    },
    { type: "turn_context", payload: { model: "gpt-6" } },
    snap(0, 10, 100),
    request(5, 3),
    request(6, 4),
    snap(6, 4, 107),
    snap(6, 4, 107),
  ]);
  expect((await summary()).overview.totals.totalTokens).toBe(7);
});

it("applies local calendar boundaries and keeps future records outside every view", async () => {
  const event = (id: string, age: number) =>
    claude(id, 1, 1, { timestamp: new Date(now - age).toISOString() });
  await file("claude/dates.jsonl", [
    event("future", -1),
    event("at-cutoff", 0),
    event("today", 1),
    event("yesterday", day),
    event("older", day + 1),
    event("week", 7 * day),
    event("month", 30 * day),
    event("quarter", 90 * day),
    event("expired", 90 * day + 1),
  ]);
  const service = new UsageService(options);
  for (const [range, n] of [
    ["24h", 2],
    ["7d", 3],
    ["30d", 4],
    ["90d", 5],
  ] as const) {
    const result = await service.getSummary(range);
    expect(result.overview.totals.conversations).toBe(n);
    expect(result.projects[0].detail.totals).toEqual(result.overview.totals);
    expect(result.overview.series.at(-1)?.totalTokens).toBeGreaterThan(0);
  }
});
it("reports partial snapshots and completes background scanning beyond the batch limit",async()=>{
  await Promise.all(Array.from({length:150},(_,i)=>file(`claude/many-${i}.jsonl`,[claude(String(i),1,1)])));
  const {UsageScanner}=await import('../src/kernel/usage/scan');
  const parser=await import('../src/kernel/usage/parsers');
  const parse=parser.parseTranscript;
  const spy=vi.spyOn(parser,'parseTranscript').mockImplementation(async file=>{await new Promise(r=>setTimeout(r,15));return parse(file);});
  const scanner=new UsageScanner(join(root,'scan.json'),options.logRoots);
  let snap=await scanner.snapshot(now);
  expect(snap.partial).toBe(true);
  for(let i=0;i<100 && snap.partial;i++){await new Promise(r=>setTimeout(r,20));snap=await scanner.snapshot(now);}
  expect(snap.partial).toBe(false);expect(snap.pendingFiles).toBe(0);expect(snap.rows).toHaveLength(150);spy.mockRestore();
});
it("counts logs written by the Syn Pi ACP session directory",async()=>{
  const {Rpc}=await import('../src/kernel/acpRpc');
  const {writeFileSync}=await import('node:fs');
  const candidate=join(root,'mock-pi-acp.cjs'),dataDir=options.dataDir;
  writeFileSync(candidate,`const fs=require('fs'),path=require('path');require('readline').createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_SESSION_DIR,'syn.jsonl'),[JSON.stringify({type:'session',id:'pi-syn'}),JSON.stringify({type:'message',id:'pi-message',timestamp:${JSON.stringify(timestamp)},message:{role:'assistant',model:'fixture',provider:'test',usage:{input:7,output:3,cacheRead:0,cacheWrite:0,totalTokens:10}}})].join('\\n'));console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1}}));});`);
  const rpc=new Rpc({id:'lenny',label:'Pi',command:process.execPath,args:[candidate],installed:true,models:[],capabilities:{mcp:false,loadSession:false,cancel:true,nativeCompact:false}},root,dataDir,()=>{},()=>{});
  try { await rpc.init(); } finally {await rpc.close();}
  const service=new UsageService({...options,logRoots:{...options.logRoots,lenny:[join(root,'pi'),join(dataDir,'pi-sessions')]}});
  expect((await service.getSummary('7d')).overview.totals.totalTokens).toBe(10);
});
