import { afterEach, beforeEach, expect, it } from "vitest";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { agyMetering } from "../src/kernel/usage/agyMetering";
import { ledgerReport, observedRounds, recordTurn } from "../src/kernel/usage/turnLedger";
import { readRequestLedger } from "../src/kernel/usage/requestLedger";
import { ledgerRowsToExtraUsageRecords } from "../src/kernel/usage/readLocalUsage";
import { mergeUsageSources } from "../src/kernel/usage/mergeSources";
import { tokens } from "../src/kernel/usage/parsers";
import { lookupModelRate } from "../src/shared/modelRules";
import { turnTokenCount } from "../src/shared/usageTokens";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "syn-037-receipts-"));
  mkdirSync(join(dir, "account-gateway"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const context = {
  id: "record-acp-exact", turnId: "turn-1", threadId: "T", projectId: "P", entryId: "lenny",
  model: "lenny/fixture", effort: null, status: "ok" as const, durationMs: 450, retryCount: 0,
};
const receipt = { inputTokens: 90, outputTokens: 10, cachedTokens: 30, totalTokens: 100 };
function report(callId: string, extra: Record<string, unknown> = {}) {
  appendFileSync(join(dir, "account-gateway", "usage.jsonl"), JSON.stringify({
    callId, turnId: context.turnId, provider: "cursor", upstreamModel: "gpt-5-mini",
    t: new Date().toISOString(), status: 200, usage: receipt, ...extra,
  }) + "\n");
}

const readRows = (d: string) => readRequestLedger(d, Date.now() + 1000).rows;
it("同回合的空记录不能消掉实测的 100 Token，重复读取也不改变原账", () => {
  report("via-acp");
  // [旧预期：ledgerRows(dir) → 新预期：readRequestLedger(dir, now + 1000).rows（网关与空回合合并为同一 requestSource=gateway 实测行） → 依据：波次 2 包 2B 物理删旧]
  const [before] = readRows(dir);
  expect(before.totalTokens).toBe(100);
  recordTurn(dir, context, undefined, {});
  const rows = readRows(dir);
  expect(rows.map(r => r.totalTokens)).toEqual([100]);
  expect(rows[0]).toMatchObject({
    threadId: "T", projectId: "P", inputTokens: 60, outputTokens: 10,
    cacheReadTokens: 30, estimatedUsd: before.estimatedUsd, unitPrice: { inputPerM: 0.25 },
  });
  const extra = ledgerRowsToExtraUsageRecords(rows, [{ threadId: "T", acpSessionId: "S" }]);
  expect(extra.map(tokens)).toEqual([100]);
  expect(extra[0].receiptIds).toContain("via-acp");
  expect(readRows(dir).map(turnTokenCount)).toEqual([100]);
});

it("重放同一调用只算一次，同轮不同调用和实际重试分开算", () => {
  recordTurn(dir, { ...context, status: "error" }, undefined, {});
  recordTurn(dir, { ...context, id: "retry", retryCount: 1 }, undefined, {});
  report("one", { runId: context.id, status: 503 });
  report("one", { runId: context.id, usage: null });
  report("two", { runId: "retry" });
  report("three", { runId: "retry" });
  report("three", { runId: "retry" });
  // [旧预期：ledgerRows(dir) → 新预期：readRequestLedger(dir, now + 1000).rows（全按独立网关回执行输出，不含重复 turn 聚合行） → 依据：波次 2 包 2B 物理删旧]
  const rows = readRows(dir);
  expect(rows.find(r => r.callId === "one")?.totalTokens).toBe(100);
  expect(rows.filter(r => r.callId === "two" || r.callId === "three").reduce((s, r) => s + (r.totalTokens ?? 0), 0)).toBe(200);
  expect(rows).toHaveLength(3);
  expect(ledgerReport(rows).ledger.tokens?.totalTokens).toBe(300);
  expect(ledgerRowsToExtraUsageRecords(rows).map(tokens).sort()).toEqual([100, 100, 100]);
});

it("按明确调用号补空，仍优先保留已有完整回合和实测零", () => {
  recordTurn(dir, { ...context, callIds: ["actual"] }, undefined, {});
  report("actual", { turnId: undefined });
  recordTurn(dir, { ...context, id: "valid", turnId: "valid" }, undefined, { inputTokens: 51, outputTokens: 2 });
  report("ignored", { turnId: "valid" });
  recordTurn(dir, { ...context, id: "zero", turnId: "zero" }, undefined, { totalTokens: 0 });
  report("also-ignored", { turnId: "zero" });
  // [旧预期：ledgerRows(dir) → 新预期：readRequestLedger(dir, now + 1000)（rows 保网关回执，turns 保完整回合 valid=53 与实测零 zero=0） → 依据：波次 2 包 2B 物理删旧]
  const ledger = readRequestLedger(dir, Date.now() + 1000);
  expect(ledger.rows.some(r => r.callId === "actual" && turnTokenCount(r) === 100)).toBe(true);
  expect(ledger.turns.some(r => r.id === "valid" && turnTokenCount(r) === 53)).toBe(true);
  expect(ledger.turns.some(r => r.id === "zero" && turnTokenCount(r) === 0)).toBe(true);
});

it("仅靠会话和邻近时刻匹配的旧入口也不能把实测值清空", () => {
  recordTurn(dir, { ...context, turnId: undefined }, { source: "cursor", account: null, alias: null, why: null }, { sessionId: "same" });
  report("legacy", { sessionId: "same", upstreamModel: "fixture", turnId: undefined });
  // [旧预期：ledgerRows(dir) 靠 session+时间窗吞单 → 新预期：readRequestLedger(dir, now + 1000).rows 保留独立回执并含 100 Token → 依据：波次 2 包 2B 物理删旧]
  expect(readRows(dir).map(turnTokenCount)).toContain(100);
});

it("真实回合已有账单时保留不同 runId 的独立计费重试", () => {
  recordTurn(dir, context, undefined, { totalTokens: 80 });
  report("new-attempt", { runId: "other-run" });
  // [旧预期：ledgerRows(dir) → 新预期：readRequestLedger(dir, now + 1000).rows → 依据：波次 2 包 2B 物理删旧]
  expect(readRows(dir).map(turnTokenCount).sort((a, b) => a! - b!)).toEqual([80, 100]);
});

it("同版本日期后缀不改变内置估价，其他版本和目录原价仍生效", () => {
  const original = lookupModelRate("claude-opus-4");
  expect(original).toMatchObject({ inputPerM: 15, outputPerM: 75 });
  expect(lookupModelRate("claude-opus-4-20250514")).toEqual(original);
  expect(lookupModelRate("anthropic/claude-opus-4-1-20250805")).toEqual(original);
  expect(lookupModelRate("claude-opus-4-5-20251101")).toMatchObject({ inputPerM: 5, outputPerM: 25 });
  expect(lookupModelRate("claude-opus-4-20250514", new Map([["claude-opus-4-20250514", { input: 7, output: 11 }]])))
    .toMatchObject({ inputPerM: 7, outputPerM: 11 });
  const turn = recordTurn(dir, { ...context, model: "claude-opus-4-20250514" }, undefined, { inputTokens: 100, outputTokens: 20 });
  expect(turn.estimatedUsd).toBeCloseTo(0.003, 10);
});

it.each([
  { total: 90, expected: 30, counted: 90 },
  { total: 140, expected: 80, counted: 140 },
  { total: null, expected: 30, counted: 90 },
])("旧账没标口径，总数 $total，缓存不得加两次", ({ total, expected, counted }) => {
  const original = recordTurn(dir, context, undefined, {});
  const file = join(dir, "modules", "usage", "turns-" + original.recordedAt.slice(0, 7) + ".jsonl");
  const snapshot = JSON.stringify({ ...original, inputScope: undefined, inputTokens: 80, outputTokens: 10, cacheReadTokens: 45,
    cacheWriteTokens: 5, totalTokens: total }) + "\n";
  writeFileSync(file, snapshot);
  // [旧预期：ledgerRows(dir) → 新预期：readRequestLedger(dir).rows → 依据：波次 2 包 2B 物理删旧]
  const rows = readRequestLedger(dir).rows;
  const [extra] = ledgerRowsToExtraUsageRecords(rows);
  expect(turnTokenCount(rows[0])).toBe(counted);
  expect(extra.uncachedInputTokens).toBe(expected);
  expect(extra.uncachedInputTokens + extra.cachedInputTokens + extra.cacheCreationTokens + extra.outputTokens).toBe(counted);
  expect(ledgerReport(rows).ledger.tokens).toMatchObject({ inputTokens: expected, totalTokens: counted });
  expect(readFileSync(file, "utf8")).toEqual(snapshot);
});

it("失败或取消未报用量仍留在明细，不会抹掉其他 AGY 估价", () => {
  const agy = { ...context, entryId: "agy", model: "gemini-4-carbon" };
  const valid = recordTurn(dir, agy, undefined, { inputTokens: 90, outputTokens: 10, totalTokens: 100 });
  const before = agyMetering(dir, [valid]).rolling7d;
  expect(before.estimate).toBeGreaterThan(0);
  const cancelled = recordTurn(dir, { ...agy, id: "cancelled", status: "cancelled" }, undefined, {});
  const failure = recordTurn(dir, { ...agy, id: "failure", status: "error" }, undefined, {});
  // [旧预期：ledgerRows(dir) → 新预期：readRequestLedger(dir, now + 1000).rows（避开同毫秒 time < now 边界） → 依据：波次 2 包 2B 物理删旧]
  expect(ledgerReport(readRows(dir)).ledger.tokens?.missingTurns).toBe(2);
  expect(agyMetering(dir, [valid, cancelled, failure]).rolling7d).toEqual(before);
  expect(agyMetering(dir, [cancelled, failure]).rolling7d).toMatchObject({ events: 0, estimate: null });
});

it("成功缺数和实际只报部分仍保留未知，明确零按零，取消但有消耗正常计入", () => {
  const agy = { ...context, entryId: "agy", model: "gemini-4-carbon" };
  const missing = recordTurn(dir, agy, undefined, {});
  const partial = recordTurn(dir, { ...agy, id: "partial", status: "error" }, undefined, { outputTokens: 10 });
  const zero = recordTurn(dir, { ...agy, id: "zero", status: "cancelled" }, undefined, { totalTokens: 0 });
  const billed = recordTurn(dir, { ...agy, id: "billed", status: "cancelled" }, undefined, { inputTokens: 90, outputTokens: 10, totalTokens: 100 });
  expect(agyMetering(dir, [missing, partial]).rolling7d).toMatchObject({ events: 2, unknown: 2, estimate: null });
  expect(agyMetering(dir, [billed]).rolling7d.estimate).toBeGreaterThan(0);
  expect(agyMetering(dir, [zero]).rolling7d).toMatchObject({ events: 1, unknown: 0, estimate: 0 });
});

it("旧 Claude 没写总量，普通输入与独立的缓存读写都保留", () => {
  const original = recordTurn(dir, { ...context, entryId: "claude" }, undefined, {});
  const file = join(dir, "modules", "usage", "turns-" + original.recordedAt.slice(0, 7) + ".jsonl");
  writeFileSync(file, JSON.stringify({ ...original, inputScope: undefined, inputTokens: 88, outputTokens: 32_585,
    cacheReadTokens: 5_084_927, cacheWriteTokens: 146_890, totalTokens: null }) + "\n");
  // [旧预期：ledgerRows(dir) → 新预期：readRequestLedger(dir).rows → 依据：波次 2 包 2B 物理删旧]
  const rows = readRequestLedger(dir).rows;
  const [extra] = ledgerRowsToExtraUsageRecords(rows);
  expect(extra.uncachedInputTokens).toBe(88);
  expect(tokens(extra)).toBe(5_264_490);
  expect(ledgerReport(rows).ledger.tokens?.totalTokens).toBe(tokens(extra));
});

it("账号排行与用量明细沿用一样的缓存口径", async () => {
  const { top24hThreadsForAccount } = await import("../src/renderer/store/accountDisplay");
  const row = recordTurn(dir, { ...context, entryId: "claude" }, undefined, {
    input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40,
  });
  const account = "isolated@example.test";
  const top = top24hThreadsForAccount({ agent: "claude", email: account, recentTurns: [{ ...row, account }], threads: [] });
  expect(top[0].tokens).toBe(100);
});

it("跨来源有同一会话却没有同一调用号时单列，不能靠同样的 5,102 Token 猜重复", () => {
  report("gateway-id", { runId: context.id, usage: { inputTokens: 5097, outputTokens: 5, cachedTokens: 0, totalTokens: 5102 } });
  recordTurn(dir, context, undefined, {});
  // [旧预期：ledgerRows(dir) → 新预期：readRequestLedger(dir, now + 1000).rows → 依据：波次 2 包 2B 物理删旧]
  const [bill] = ledgerRowsToExtraUsageRecords(readRows(dir), [{ threadId: "T", acpSessionId: "session" }]);
  const scan = { ...bill, provider: "lenny", key: JSON.stringify(["local-id", bill.ts, bill.model]) };
  const merge = (record: typeof bill) => mergeUsageSources([scan], [record], bill.ts, bill.ts + 1);
  const unknown = merge(bill);
  expect(unknown.records.map(tokens)).toEqual([5102]);
  // [旧预期：pending.provider = "lenny" → 新预期：readRequestLedger 保留上游 provider = "cursor"，native scan 用 scanProvider="lenny" 按明确 receiptIds 精确匹配消 pending → 依据：波次 2 包 2B 物理删旧]
  expect(unknown.pending).toEqual([{ provider: "cursor", records: 1, tokens: 5102 }]);
  const same = merge({ ...bill, scanProvider: "lenny", reconciliation: undefined, receiptIds: ["local-id"] });
  expect(same.records.map(tokens)).toEqual([5102]);
  expect(same.pending).toEqual([]);
  const another = merge({ ...bill, sessionId: "independent" });
  expect(another.records.map(tokens)).toEqual([5102, 5102]);
});

it("同一机器不同原生来源可以复用编号，不能跨厂商按相同金额或时间合并", () => {
  recordTurn(dir, { ...context, entryId: "codex", callIds: ["id-a"] }, undefined, { inputTokens: 8, outputTokens: 2, totalTokens: 10 });
  // [旧预期：ledgerRows(dir) → 新预期：readRequestLedger(dir).rows → 依据：波次 2 包 2B 物理删旧]
  const [bill] = ledgerRowsToExtraUsageRecords(readRequestLedger(dir).rows, [{ threadId: "T", acpSessionId: "s" }]);
  const scan = { ...bill, provider: "claude", key: JSON.stringify(["id-a", "request"]) };
  expect(mergeUsageSources([scan], [bill], bill.ts, bill.ts + 1).records.map(tokens)).toEqual([10, 10]);
});

it("网关回执补齐 Claude 写缓存（含 SSE）与 Gemini 思考/工具明细，OpenAI 与旧账口径不变", async () => {
  const { startGateway } = await import("../src/account-gateway/server");
  const prevStore = process.env.SYN_SECRET_STORE;
  process.env.SYN_SECRET_STORE = "file";
  const root = mkdtempSync(join(tmpdir(), "syn-gw-usage-replay-"));
  const dataDir = join(root, "data");
  const stateDir = join(dataDir, "account-gateway");
  const configHome = join(root, "config");
  const lennyHome = join(root, "lenny");
  for (const d of [dataDir, stateDir, configHome, lennyHome]) mkdirSync(d, { recursive: true });
  writeFileSync(join(configHome, "providers.json"), JSON.stringify({ providers: [{ id: "factory", routing: "order" }], groups: [] }));
  let claudeCalls = 0;
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/messages")) {
      claudeCalls += 1;
      if (claudeCalls === 1) {
        return Response.json({
          id: "msg_1",
          type: "message",
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 12, output_tokens: 8, cache_read_input_tokens: 11, cache_creation_input_tokens: 23 },
        });
      }
      const sse = [
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_2","usage":{"input_tokens":15,"output_tokens":1,"cache_read_input_tokens":9,"cache_creation_input_tokens":17}}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":14}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ].join("");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (url.endsWith("/responses")) {
      const sse = 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":100,"output_tokens":25,"input_tokens_details":{"cached_tokens":20},"total_tokens":125}}}\n\n';
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (url.includes(":streamGenerateContent")) {
      const sse = 'data: {"candidates":[{"content":{"parts":[{"text":"hi"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":40,"candidatesTokenCount":15,"thoughtsTokenCount":5,"toolUsePromptTokenCount":7,"cachedContentTokenCount":10,"totalTokenCount":67}}\n\n';
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ ok: true });
  };
  const gw = await startGateway({
    dataDir,
    stateDir,
    configHome,
    lennyHome,
    port: 0,
    mcpPort: 0,
    refreshMs: 0,
    isolate: false,
    fetch: mockFetch,
    plugins: {
      factory: async () => ({
        provider: {
          models: async () => ({
            "claude-opus-4-6": { id: "claude-opus-4-6", name: "Claude Opus 4.6", context_length: 200_000, max_output_tokens: 16_000 },
            "gpt-5": { id: "gpt-5", name: "GPT-5", context_length: 200_000, max_output_tokens: 16_000 },
            "gemini-2.5-pro": { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", context_length: 1_000_000, max_output_tokens: 16_000 },
          }),
        },
        auth: {
          loader: async () => ({
            baseURL: "https://mock-factory.invalid/v1",
            apiKey: "factory-key",
            fetch: mockFetch,
          }),
        },
      }),
    },
  });
  try {
    writeFileSync(join(configHome, "plugin-auth.json"), JSON.stringify({ "factory#fac-1": { accountId: "fac-1", access: "fac-tok", expires: Date.now() + 3600_000 } }));
    const r1 = await fetch(`http://127.0.0.1:${gw.port}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "lenny/claude-opus-4-6", max_tokens: 128, messages: [{ role: "user", content: "hi" }] }),
    });
    await r1.text();
    expect(r1.status).toBe(200);
    const r2 = await fetch(`http://127.0.0.1:${gw.port}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "lenny/claude-opus-4-6", stream: true, max_tokens: 128, messages: [{ role: "user", content: "hi sse" }] }),
    });
    await r2.text();
    expect(r2.status).toBe(200);
    const r3 = await fetch(`http://127.0.0.1:${gw.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/gpt-5", stream: true, input: "hello" }),
    });
    await r3.text();
    expect(r3.status).toBe(200);
    const r4 = await fetch(`http://127.0.0.1:${gw.port}/v1beta/models/gemini-2.5-pro:streamGenerateContent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
    });
    await r4.text();
    expect(r4.status).toBe(200);

    const usageFile = join(stateDir, "usage.jsonl");
    for (let i = 0; i < 40; i++) {
      if (existsSync(usageFile) && readFileSync(usageFile, "utf8").trim().split("\n").length >= 4) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const usageLines = readFileSync(usageFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>);
    expect(usageLines.find((u) => String(u.model).includes("gpt-5"))?.usage).toEqual({
      inputTokens: 100, outputTokens: 25, cachedTokens: 20, totalTokens: 125,
    });
    // [旧预期：ledgerRows(dataDir) → 新预期：readRequestLedger(dataDir).rows → 依据：波次 2 包 2B 物理删旧]
    const rows = readRequestLedger(dataDir).rows;
    expect(rows.find((r) => r.model?.includes("gpt-5"))).toMatchObject({
      inputTokens: 80, cacheReadTokens: 20, outputTokens: 25, totalTokens: 125,
    });
    expect(rows.find((r) => r.model?.includes("gemini"))).toMatchObject({
      inputTokens: 37, outputTokens: 20, cacheReadTokens: 10, reasoningTokens: 5, totalTokens: 67,
    });
    const claudeRows = rows.filter((r) => r.model?.includes("claude"));
    expect(claudeRows).toEqual(expect.arrayContaining([
      expect.objectContaining({ inputTokens: 12, outputTokens: 8, cacheReadTokens: 11, cacheWriteTokens: 23, totalTokens: 54 }),
      expect.objectContaining({ inputTokens: 15, outputTokens: 14, cacheReadTokens: 9, cacheWriteTokens: 17, totalTokens: 55 }),
    ]));
  } finally {
    await gw.close();
    if (prevStore === undefined) delete process.env.SYN_SECRET_STORE;
    else process.env.SYN_SECRET_STORE = prevStore;
    rmSync(root, { recursive: true, force: true });
  }
});
