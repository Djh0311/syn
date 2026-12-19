import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ledgerRows, ledgerReport, recordTurn } from "./turnLedger";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-ledger-test-"));
  fs.mkdirSync(path.join(dir, "account-gateway"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const price = { inputPerM: 1, outputPerM: 2, cacheReadPerM: 0.5, cacheWritePerM: 0, source: "fixture", capturedAt: new Date().toISOString() };
const ctx = { threadId: "thread", projectId: "project", entryId: "lenny", model: "fixture-model", effort: null,
  status: "ok" as const, durationMs: 30000, retryCount: 0 };
const route = { source: "warp", account: null, alias: null, why: null };
function gateway(callId: string, extra: Record<string, unknown> = {}) {
  fs.appendFileSync(path.join(dir, "account-gateway/usage.jsonl"), JSON.stringify({
    t: new Date().toISOString(), model: ctx.model, provider: route.source, status: 200,
    unitPrice: price, callId, sessionId: "session", usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 3, totalTokens: 15 },
    ...extra,
  }) + "\n");
}

it.each([
  [15, 3, 7], [18, 3, 10], [16, 3, null], [14, 0, null], [42, null, null], [15, 11, null],
])("validates gateway total %s with cached count %s", (totalTokens, cachedTokens, inputTokens) => {
  gateway("direct", { usage: { inputTokens: 10, outputTokens: 5, cachedTokens, totalTokens } });
  expect(ledgerRows(dir)).toEqual([expect.objectContaining({ inputTokens, totalTokens, outputTokens: 5,
    usageStatus: inputTokens === null ? "unknown" : "measured",
    estimatedUsd: inputTokens === null ? null : (inputTokens + 10 + cachedTokens! / 2) / 1e6,
  })]);
});

it("cannot measure a malformed total as if it had been omitted", () => {
  gateway("direct", { usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, totalTokens: -1 } });
  expect(ledgerRows(dir)[0]).toMatchObject({ inputTokens: null, estimatedUsd: null, usageStatus: "unknown" });
});

it("retains the ACP aggregate once across turn IDs, explicit call IDs, and the legacy exact ID", () => {
  const turn = recordTurn(dir, { ...ctx, id: "acp-aggregate", turnId: "turn-id", callIds: ["first", "first", "second"] }, route,
    { inputTokens: 30, outputTokens: 5 }, undefined, price);
  const t = new Date(Date.parse(turn.recordedAt) - 10000).toISOString();
  gateway("first", { t });
  gateway("second", { t, turnId: "unmatched-turn" });
  gateway("acp-aggregate");
  gateway("third", { t, turnId: "turn-id" });
  gateway("fourth", { turnId: "turn-id" });
  gateway("fourth", { usage: null });
  gateway("unrelated", { turnId: "other-turn" });
  const rows = ledgerRows(dir);
  expect(rows).toHaveLength(2);
  expect(rows.find(row => row.id === "acp-aggregate")).toMatchObject({ turnId: "turn-id", callIds: ["first", "second"] });
  expect(rows.find(row => row.callId === "unrelated")).toMatchObject({ turnId: "other-turn" });
  expect(ledgerReport(rows).ledger.estimatedUsd).toBeCloseTo(turn.estimatedUsd! + 18.5 / 1e6, 12);
});

it("pairs the nearest same-session call at most once even when IDs are missing on one side", () => {
  const old = recordTurn(dir, { ...ctx, id: "legacy" }, route, { sessionId: "session" });
  recordTurn(dir, { ...ctx, id: "modern", turnId: "new-turn" }, route, { sessionId: "modern-session" });
  recordTurn(dir, { ...ctx, id: "with-call-ids", callIds: ["different-call"] }, route, { sessionId: "calls-session" });
  const at = (ms: number) => new Date(Date.parse(old.recordedAt) - ms).toISOString();
  gateway("nearest", { t: at(10) });
  gateway("same-session", { t: at(4000) });
  gateway("too-old", { t: at(5500) });
  gateway("identified", { turnId: "no-match", t: at(1500) });
  gateway("same-modern-session", { sessionId: "modern-session" });
  gateway("same-calls-session", { sessionId: "calls-session" });
  expect(ledgerRows(dir).filter(row => row.source === "account-gateway").map(row => row.callId).sort()).toEqual([
    "identified", "same-session", "too-old",
  ]);
});

it("deduplicates Pi's untagged request once without dropping a separate gateway call", () => {
  const turn = recordTurn(dir, { ...ctx, id: "pi-aggregate", turnId: "pi-turn" }, route, { sessionId: "session" });
  const at = (ms: number) => new Date(Date.parse(turn.recordedAt) - ms).toISOString();
  gateway("pi-call", { t: at(100) });
  expect(ledgerRows(dir).map(row => row.id)).toEqual([turn.id]);
  gateway("independent-call", { t: at(2000), turnId: "gateway-only-turn" });
  expect(ledgerRows(dir).map(row => row.id)).toEqual([turn.id, "independent-call"]);
});

it("allows an unmatched gateway turn ID to fall back by session", () => {
  const turn = recordTurn(dir, { ...ctx, id: "pi-aggregate", turnId: "pi-turn" }, route, { sessionId: "session" });
  gateway("pi-call", { turnId: "adapter-generated", t: turn.recordedAt });
  expect(ledgerRows(dir).map(row => row.id)).toEqual([turn.id]);
});
