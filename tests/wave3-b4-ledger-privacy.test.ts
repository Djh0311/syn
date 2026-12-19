import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Window } from "happy-dom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readLocalUsage } from "../src/kernel/usage/readLocalUsage";
import { readRequestLedger, type UsageThread } from "../src/kernel/usage/requestLedger";
import { UsageService } from "../src/kernel/usage/usageService";
import { UsageLedgerPanels } from "../src/renderer/features/usage/UsageLedgerPanels";
import type { RenewalItem, TurnUsageRecord } from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";

const cutoff = Date.parse("2026-12-18T10:00:00.000Z");
const at = (offsetMs: number) => new Date(cutoff + offsetMs).toISOString();
const session = "fixture-private-session-sentinel";
const sessionKey = createHash("sha256").update(session).digest("hex");
const privatePrompt = "fixture-private-shop-message-sentinel";
const secret = "fixture-private-access-key-sentinel";
const turn: TurnUsageRecord & { turnId: string; callIds: string[]; sessionKey: string } = {
  id: "shop-run",
  turnId: "shop-turn",
  callIds: ["shop-request"],
  threadId: "shop-thread",
  projectId: "shop-project",
  entryId: "codex",
  provider: "codex",
  model: "gpt-5-mini",
  effort: "high",
  account: "fixture-owner@example.test",
  accountAlias: "fixture-subscription",
  accountWhy: null,
  routeSource: "codex",
  failoverFrom: null,
  recordedAt: at(-500),
  status: "ok",
  durationMs: 450,
  retryCount: 0,
  usageStatus: "unknown",
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  reasoningTokens: null,
  totalTokens: null,
  unitPrice: null,
  estimatedUsd: null,
  sessionKey,
};

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "syn-w3b4-ledger-privacy-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function writeRows(file: string, rows: object[]) {
  const target = join(dir, file);
  const data = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, data, { mode: 0o600 });
  return { target, data };
}

function receipt(callId: string, extra: Record<string, unknown> = {}) {
  return {
    callId,
    t: at(-250),
    provider: "codex",
    upstreamModel: "gpt-5-mini",
    status: 200,
    requestObserved: true,
    complete: true,
    usage: { inputTokens: 16, outputTokens: 4, cachedTokens: 2, totalTokens: 20 },
    ...extra,
  };
}

function readFixtureUsage(entryId: "lenny" | "codex", subscriptions: RenewalItem[] = []) {
  const threads: UsageThread[] = [{
    threadId: turn.threadId, projectId: turn.projectId, acpSessionId: session, entryId,
  }];
  const usage = new UsageService({
    dataDir: dir,
    machine: { machineId: "fixture", displayName: "Fixture", hostname: "fixture", osKind: "linux" },
    logRoots: {
      codex: join(dir, "codex"), claude: [], lenny: join(dir, "pi"), agy: join(dir, "agy"), agyHomes: join(dir, "unused"),
    },
    projectsProvider: () => [{ projectId: turn.projectId, cwd: join(dir, "shop"), name: "Synthetic shop" }],
  });
  const ctx = {
    dir, usage, control: { routeMetadataPaths: { config: join(dir, "config") } }, db: { threads: () => threads },
    renewals: { list: () => ({ items: subscriptions }) },
  } as unknown as Parameters<typeof readLocalUsage>[0];
  const clock = vi.spyOn(Date, "now").mockReturnValue(cutoff);
  return readLocalUsage(ctx, "24h").finally(() => clock.mockRestore());
}

const measuredTurn = { ...turn, inputTokens: 5097, outputTokens: 5, totalTokens: 5102 };
const exactUsage = { inputTokens: 5097, outputTokens: 5, cachedTokens: 0, totalTokens: 5102 };
const subscription: RenewalItem = {
  id: "fixture-renewal", name: "fixture-subscription", category: "AI订阅额度", purpose: "synthetic",
  cycle: "月付", costRaw: "$10", nextDueDate: "2027-01-01", method: "自动扣款", risk: "P2", notes: "",
  daysUntil: 14, alertLevel: "green", alertReason: null, missingDate: false, lowBalance: false,
  canQuickRenew: false, monthlyCostCny: null, monthlyCostUsd: 10, creditAmountCny: null, creditAmountUsd: null,
};

it.each([
  { scenario: "same session, different receipts", nativeSession: session, upstreamReceiptId: undefined, confirmed: 5102, pending: 5102, requests: 1 },
  { scenario: "same upstream receipt", nativeSession: session, upstreamReceiptId: "local-id", confirmed: 5102, pending: 0, requests: 1 },
  { scenario: "independent native session", nativeSession: "fixture-independent-session", upstreamReceiptId: undefined, confirmed: 10204, pending: 0, requests: 2 },
])("reconciles Pi and a Cursor gateway receipt for $scenario", async ({ nativeSession, upstreamReceiptId, confirmed, pending, requests }) => {
  writeRows("pi/session.jsonl", [
    { type: "session", id: nativeSession, cwd: join(dir, "shop") },
    { type: "usage", id: "local-id", timestamp: at(-250), provider: "cursor", model: "gpt-5-mini",
      usage: { input: 5097, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 5102 } },
  ]);
  writeRows("modules/usage/turns-2026-12.jsonl", [{
    ...turn, entryId: "lenny", provider: "lenny", callIds: ["gateway-id"],
  }]);
  writeRows("account-gateway/usage.jsonl", [
    receipt("gateway-id", {
      provider: "cursor", runId: turn.id, sessionId: session, upstreamReceiptId, usage: exactUsage,
      account: subscription.name, billingMode: "subscription",
      unitPrice: { inputPerM: 1, outputPerM: 2, cacheReadPerM: 0, cacheWritePerM: 0, source: "fixture", capturedAt: at(-500) },
    }),
  ]);
  const result = await readFixtureUsage("lenny", [subscription]);
  expect.soft(result.overview.totals.totalTokens).toBe(confirmed);
  expect.soft(result.ledger).toMatchObject({ totalTurns: requests, tokens: { totalTokens: confirmed, missingTurns: 0 } });
  expect.soft(result.scanMeta.pendingLedger).toEqual(pending ? [{ provider: "cursor", records: 1, tokens: pending }] : []);
  expect.soft(result.renewalComparison?.items).toEqual([
    expect.objectContaining({ name: subscription.name, estimatedUsd: pending ? null : 0.005107, unknownTurns: 0 }),
  ]);
});

it("counts a measured failed gateway attempt separately when only its successful retry has an exact Pi mirror", async () => {
  writeRows("pi/session.jsonl", [
    { type: "session", id: session, cwd: join(dir, "shop") },
    { type: "usage", id: "native-success", timestamp: at(-250), provider: "cursor", model: "gpt-5-mini",
      usage: { input: 16, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 20 } },
  ]);
  writeRows("modules/usage/turns-2026-12.jsonl", [{
    ...turn, entryId: "lenny", provider: "lenny", callIds: ["cursor-call"],
  }]);
  const request = receipt("cursor-call", {
    requestId: "cursor-retry-request", runId: turn.id, turnId: turn.turnId, sessionId: session,
    provider: "cursor", account: "Synthetic retry account", accountKey: "cursor:retry",
    billingMode: "subscription", upstreamReceiptId: "native-success", upstreamAttempt: 2,
    upstreamAttempts: [{
      t: at(-350), provider: "cursor", upstreamModel: "gpt-5-mini",
      account: "Synthetic first account", accountKey: "cursor:first", status: 503,
      billingMode: "subscription", usage: { inputTokens: 82, outputTokens: 20, cachedTokens: 0, totalTokens: 102 },
    }],
  });
  writeRows("account-gateway/usage.jsonl", [request]);
  writeRows("account-gateway/routing/2026-12-18.jsonl", [request]);

  const result = await readFixtureUsage("lenny");
  expect.soft(result.overview.totals.totalTokens).toBe(122);
  expect.soft(result.ledger).toMatchObject({
    totalTurns: 2, detailCount: 2, tokens: { totalTokens: 122, missingTurns: 0 },
    byAccount: { "cursor:first": { tokens: { totalTokens: 102 } }, "cursor:retry": { tokens: { totalTokens: 20 } } },
  });
  expect.soft(result.ledger?.recentTurns).toEqual([
    expect.objectContaining({ id: "cursor-retry-request", account: "cursor:retry", status: "ok", totalTokens: 20 }),
    expect.objectContaining({ id: "cursor-retry-request:attempt:1", account: "cursor:first", status: "error", totalTokens: 102 }),
  ]);
  expect.soft(result.scanMeta.pendingLedger).toEqual([]);
});

it("keeps measured zero in identified native requests and ignores cumulative heartbeats", async () => {
  const codexUsage = (total: number) => ({ input_tokens: total, output_tokens: 0, total_tokens: total });
  const heartbeat = (offset: number, total: number) => ({
    type: "event_msg", timestamp: at(offset),
    payload: { type: "token_count", info: { last_token_usage: codexUsage(0), total_token_usage: codexUsage(total) } },
  });
  writeRows("codex/session.jsonl", [
    { type: "session_meta", payload: { id: "fixture-codex-session" } },
    { type: "turn_context", payload: { model: "gpt-5-mini" } },
    heartbeat(-600, 0),
    ...[0, 5].map((total, i) => ({
      type: "token_usage_record", timestamp: at(-500 + i * 50),
      payload: { response_id: `codex-receipt-${i}`, usage: codexUsage(total) },
    })),
    heartbeat(-350, 5),
  ]);
  writeRows("agy/fixture-agy-session/transcript.jsonl", [0, 5].map((total, i) => ({
    type: "PLANNER_RESPONSE", status: "DONE", step_index: i + 1, created_at: at(-500 + i * 50),
    model: "gemini-2.5-pro", input_tokens: total, cache_read_tokens: 0, output_tokens: 0,
  })));
  writeRows("pi/session.jsonl", [
    { type: "session", id: "fixture-pi-session" },
    ...[0, 5].map((total, i) => ({
      type: "usage", id: `pi-receipt-${i}`, timestamp: at(-500 + i * 50), model: "gpt-5-mini",
      usage: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: total },
    })),
  ]);
  writeRows("account-gateway/usage.jsonl", [receipt("fixture-missing", { usage: null })]);

  const result = await readFixtureUsage("codex");
  const rows = result.ledger?.recentTurns ?? [];
  for (const provider of ["codex", "agy", "lenny"]) {
    const native = rows.filter(row => row.requestSource === "native" && row.provider === provider);
    expect.soft(native.map(row => row.totalTokens), provider).toEqual([5, 0]);
  }
  expect.soft(rows.find(row => row.id === "fixture-missing")).toMatchObject({ requestSource: "gateway", totalTokens: null });
  expect.soft(result.ledger).toMatchObject({ totalTurns: 7, tokens: { totalTokens: 15, missingTurns: 1 } });
  expect.soft(result.scanMeta.pendingLedger).toEqual([]);
});

it("preserves execution context and actual gateway effort in the public request ledger", async () => {
  const roomContext = {
    roomId: "fixture-room", roundId: "fixture-round", memberId: "fixture-member", machineId: "fixture-machine",
    retryRelation: "fixture-previous-attempt", retryCount: 2, cliVersion: "1.2.3", accessMode: "gateway" as const,
  };
  writeRows("modules/usage/turns-2026-12.jsonl", [{ ...measuredTurn, ...roomContext, callIds: [] }]);
  writeRows("account-gateway/usage.jsonl", [
    receipt("gateway-effort", { threadId: turn.threadId, effort: "medium" }),
  ]);
  const result = await readFixtureUsage("codex");
  const rows = result.ledger?.recentTurns;
  expect.soft(rows?.find(row => row.id === turn.id)).toMatchObject({ ...roomContext, effort: turn.effort, totalTokens: 5102 });
  expect.soft(rows?.find(row => row.id === "gateway-effort")).toMatchObject({
    effort: "medium", requestSource: "gateway", totalTokens: 20,
  });
});

it("fills a single known request with its exact turn receipt without adding another request", async () => {
  writeRows("modules/usage/turns-2026-12.jsonl", [measuredTurn]);
  writeRows("account-gateway/usage.jsonl", [receipt("shop-request", { runId: turn.id, usage: null })]);
  const result = await readFixtureUsage("codex");
  expect.soft(result.overview.totals.totalTokens).toBe(5102);
  expect.soft(result.ledger).toMatchObject({ totalTurns: 1, tokens: { totalTokens: 5102, missingTurns: 0 } });
  expect.soft(result.ledger?.recentTurns).toEqual([
    expect.objectContaining({ id: "shop-request", requestSource: "gateway", totalTokens: 5102 }),
  ]);
  expect.soft(result.scanMeta.pendingLedger).toEqual([]);
});

it.each([
  { scenario: "a failed zero-token attempt", firstTokens: 0, firstStatus: 503 },
  { scenario: "a measured 102-token first request", firstTokens: 102, firstStatus: 200 },
])("keeps a turn with $scenario and a missing receipt pending at its full reported value", async ({ firstTokens, firstStatus }) => {
  writeRows("modules/usage/turns-2026-12.jsonl", [{
    ...measuredTurn, callIds: ["first-call", "last-call"],
  }]);
  writeRows("account-gateway/usage.jsonl", [
    receipt("first-call", { runId: turn.id, t: at(-350), status: firstStatus,
      usage: { inputTokens: firstTokens, outputTokens: 0, cachedTokens: 0, totalTokens: firstTokens } }),
    receipt("last-call", { runId: turn.id, usage: null }),
  ]);
  const result = await readFixtureUsage("codex");
  expect.soft(result.overview.totals.totalTokens).toBe(firstTokens);
  expect.soft(result.ledger).toMatchObject({
    totalTurns: 2, detailCount: 2, tokens: { totalTokens: firstTokens, missingTurns: 1 },
    pendingTurns: [{
      id: turn.id, requestSource: "turn", reconciliation: "turn-coverage", totalTokens: 5102,
    }],
  });
  expect.soft(result.ledger?.recentTurns).toEqual([
    expect.objectContaining({ id: "last-call", requestSource: "gateway", totalTokens: null, status: "ok" }),
    expect.objectContaining({ id: "first-call", requestSource: "gateway", totalTokens: firstTokens,
      status: firstStatus === 503 ? "error" : "ok" }),
  ]);
  expect.soft(result.scanMeta.pendingLedger).toEqual([{ provider: "codex", records: 1, tokens: 5102 }]);
});

it("reads the same private billing period twice without leaking payloads or adding mirror receipts", () => {
  const receipts = [
    receipt("shop-request", {
      billingMode: "subscription",
      account: turn.account,
      sessionId: session,
      sessionKey,
      headers: { authorization: secret },
      body: { input: privatePrompt },
    }),
    receipt("shop-retry", { turnId: turn.turnId, runId: turn.id, billingMode: "subscription", status: 503 }),
    receipt("shop-step", { turnId: turn.turnId, billingMode: "metered", chargedUsd: 0.04 }),
    receipt("other-project", {
      requestId: "other-request",
      billingMode: "free",
      chargedUsd: 0,
      threadId: "ordinary-thread",
    }),
    receipt("other-project", {
      requestId: "other-request-retry",
      billingMode: "free",
      chargedUsd: 0,
      threadId: "ordinary-thread",
    }),
    receipt("blocked-before-upstream", { requestObserved: false, status: 403 }),
  ];
  const sources = [
    writeRows("modules/usage/turns-2026-12.jsonl", [turn]),
    writeRows("account-gateway/usage.jsonl", receipts),
    writeRows("account-gateway/routing/2026-12-18.jsonl", receipts),
  ];
  const threads = [
    { threadId: "ordinary-thread", projectId: "ordinary-project", acpSessionId: "ordinary-session", parentThreadId: null },
  ];
  const result = readRequestLedger(dir, cutoff, 1, threads);
  expect(result.rows).toHaveLength(5);
  const byId = new Map(result.rows.map(row => [row.id, row]));
  expect([...byId.keys()].sort()).toEqual(["other-request", "other-request-retry", "shop-request", "shop-retry", "shop-step"]);
  expect(byId.get("shop-request")).toMatchObject({
    projectId: turn.projectId, threadId: turn.threadId, account: turn.account,
    totalTokens: 20, billingMode: "subscription", chargedUsd: null,
  });
  expect(byId.get("shop-retry")).toMatchObject({ projectId: turn.projectId, totalTokens: 20 });
  expect(byId.get("shop-step")).toMatchObject({ projectId: turn.projectId, billingMode: "metered", chargedUsd: 0.04 });
  expect(byId.get("other-request")).toMatchObject({
    projectId: "ordinary-project", threadId: "ordinary-thread", billingMode: "free", chargedUsd: 0,
  });
  expect(result.rows.reduce((sum, row) => sum + (row.totalTokens ?? 0), 0)).toBe(100);
  expect(readRequestLedger(dir, cutoff, 1, threads)).toEqual(result);
  const output = JSON.stringify(result);
  for (const forbidden of [session, sessionKey, secret, privatePrompt]) {
    expect(output).not.toContain(forbidden);
  }
  for (const { target, data } of sources) expect(readFileSync(target, "utf8")).toBe(data);
});

it("keeps ambiguous, unattributed, and boundary receipts separate from known projects", () => {
  const conflictingTurn = {
    ...turn, id: "other-run", turnId: "same-turn", callIds: [],
    threadId: "other-thread", projectId: "other-project",
  };
  writeRows("modules/usage/turns-2026-12.jsonl", [{ ...turn, turnId: "same-turn" }, conflictingTurn]);
  writeRows("account-gateway/usage.jsonl", [
    receipt("at-start", { t: at(-86_400_000), runId: turn.id }),
    receipt("before-start", { t: at(-86_400_001), runId: turn.id }),
    receipt("at-cutoff", { t: at(0), runId: turn.id }),
    receipt("ambiguous-turn", { turnId: "same-turn" }),
    receipt("ambiguous-session", { sessionId: session }),
    receipt("unknown", { title: "shop-project", projectName: "shop-project" }),
  ]);
  const { rows } = readRequestLedger(dir, cutoff, 1);
  expect(rows.map(row => row.id).sort()).toEqual(["ambiguous-session", "ambiguous-turn", "at-start", "other-run", "unknown"]);
  expect(rows.find(row => row.id === "at-start")).toMatchObject({ projectId: turn.projectId, threadId: turn.threadId });
  expect(rows.find(row => row.id === "other-run")).toMatchObject({
    projectId: "other-project", threadId: "other-thread", totalTokens: null, requestSource: "turn",
  });
  for (const id of ["ambiguous-session", "ambiguous-turn", "unknown"]) {
    expect(rows.find(row => row.id === id)).toMatchObject({
      projectId: "__unassigned__", threadId: "__unassigned__", totalTokens: 20,
    });
  }
});

it("retains a measured zero, a missing report, and a real charge without a unit price", () => {
  writeRows("account-gateway/usage.jsonl", [
    receipt("zero", {
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 },
      billingMode: "free",
      chargedUsd: 0,
    }),
    receipt("missing", { usage: null, complete: false, billingMode: "subscription" }),
    receipt("charged", {
      upstreamModel: "fixture-unknown-price-model",
      unitPrice: null,
      billingMode: "metered",
      chargedUsd: 0.17,
    }),
  ]);
  const { rows } = readRequestLedger(dir, cutoff, 1);
  expect(rows).toHaveLength(3);
  expect(rows.find(row => row.id === "zero")).toMatchObject({
    totalTokens: 0, chargedUsd: 0, billingMode: "free",
  });
  expect(rows.find(row => row.id === "missing")).toMatchObject({
    totalTokens: null, chargedUsd: null, estimatedUsd: null, billingMode: "subscription",
  });
  expect(rows.find(row => row.id === "charged")).toMatchObject({
    totalTokens: 20, chargedUsd: 0.17, estimatedUsd: null, billingMode: "metered",
  });
});

it("keeps each observed attempt and its actual account when the gateway sends one retry manifest", () => {
  const manifest = receipt("shop-request", {
    requestId: "shop-request-group",
    provider: "codex",
    account: "fixture-retry-account",
    billingMode: "subscription",
    upstreamAttempt: 2,
    upstreamAttempts: [{
      t: at(-300), provider: "codex", account: "fixture-original-account", upstreamModel: "gpt-5-mini",
      status: 503, billingMode: "metered", chargedUsd: 0.01, usage: null,
    }],
  });
  writeRows("modules/usage/turns-2026-12.jsonl", [turn]);
  writeRows("account-gateway/usage.jsonl", [manifest]);
  writeRows("account-gateway/routing/2026-12-18.jsonl", [manifest]);
  const { rows } = readRequestLedger(dir, cutoff, 1);
  expect(rows).toHaveLength(2);
  expect(rows.find(row => row.id === "shop-request-group:attempt:1")).toMatchObject({
    projectId: "shop-project", account: "fixture-original-account", upstreamAttempt: 1,
    status: "error", billingMode: "metered", chargedUsd: 0.01, totalTokens: null,
  });
  expect(rows.find(row => row.id === "shop-request-group")).toMatchObject({
    projectId: "shop-project", account: "fixture-retry-account", upstreamAttempt: 2,
    status: "ok", billingMode: "subscription", chargedUsd: null, totalTokens: 20,
  });
});

it("reconciles the overview and ledger over one period while keeping child totals within their project", async () => {
  const threads = [
    { threadId: "shop-thread", projectId: "shop-project", acpSessionId: session, parentThreadId: null },
    { threadId: "shop-child", projectId: "shop-project", acpSessionId: "fixture-shop-child", parentThreadId: "shop-thread" },
    { threadId: "other-thread", projectId: "other-project", acpSessionId: "fixture-other-worker", parentThreadId: "shop-thread" },
  ];
  writeRows("account-gateway/usage.jsonl", [
    receipt("shop-request", {
      billingMode: "subscription", account: turn.account, upstreamReceiptId: "native-mirror",
    }),
    receipt("child-request", { threadId: "shop-child", billingMode: "metered", chargedUsd: 0.04 }),
    receipt("other-request", { threadId: "other-thread", billingMode: "free", chargedUsd: 0 }),
    receipt("unassigned-request", { title: "shop-project", body: { input: privatePrompt } }),
    receipt("outside-period", { threadId: "shop-thread", t: at(0) }),
  ]);
  writeRows("codex/synthetic.jsonl", [
    { type: "session_meta", payload: { id: session, cwd: join(dir, "shop") } },
    { type: "turn_context", payload: { model: "gpt-5-mini" } },
    {
      type: "token_usage_record", timestamp: at(-250),
      payload: { response_id: "native-mirror", usage: { input_tokens: 16, output_tokens: 4, total_tokens: 20 } },
    },
    {
      type: "token_usage_record", timestamp: at(-200),
      payload: { response_id: "native-independent", usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } },
    },
  ]);
  const usage = new UsageService({
    dataDir: dir,
    machine: { machineId: "fixture", displayName: "Fixture", hostname: "fixture", osKind: "linux" },
    logRoots: { codex: join(dir, "codex"), claude: [], lenny: [], agy: [], agyHomes: join(dir, "unused") },
    projectsProvider: () => [
      { projectId: "shop-project", cwd: join(dir, "shop"), name: "Synthetic shop" },
      { projectId: "other-project", cwd: join(dir, "other"), name: "Synthetic ordinary project" },
    ],
  });
  const ctx = {
    dir, usage,
    control: { routeMetadataPaths: { config: join(dir, "config") } },
    db: { threads: () => threads },
  } as unknown as Parameters<typeof readLocalUsage>[0];
  const clock = vi.spyOn(Date, "now").mockReturnValue(cutoff);
  try {
    const overview = await readLocalUsage(ctx, "24h");
    const detail = await readLocalUsage(ctx, "24h", "ledger");
    expect(overview.overview.totals.totalTokens).toBe(85);
    expect(Object.fromEntries(overview.projects.map(project => [project.projectId, project.detail.totals.totalTokens])))
      .toEqual({ "shop-project": 45, "other-project": 20, "__unassigned__": 20 });
    expect(detail).toHaveProperty("ledger", overview.ledger);
    expect(overview.ledger).toMatchObject({
      totalTurns: 5,
      tokens: { totalTokens: 85 },
      billing: { chargedUsd: 0.04, byMode: { free: 1, subscription: 1, metered: 1, unknown: 2 } },
    });
    expect(overview.ledger?.recentTurns.find(row => row.id === "shop-request")).toMatchObject({
      projectId: "shop-project", threadId: "shop-thread", requestSource: "gateway", account: turn.account,
    });
    const work = new Map(overview.ledger?.work?.map(row => [row.threadId, row]));
    expect(work.get("shop-thread")).toMatchObject({
      own: { requests: 2, totalTokens: 25 }, inclusive: { requests: 3, totalTokens: 45 },
    });
    expect(work.get("shop-child")).toMatchObject({
      parentThreadId: "shop-thread", own: { requests: 1, totalTokens: 20 }, inclusive: { requests: 1, totalTokens: 20 },
    });
    expect(work.get("other-thread")).toMatchObject({
      parentThreadId: null, own: { requests: 1, totalTokens: 20 }, inclusive: { requests: 1, totalTokens: 20 },
    });
    for (const forbidden of [session, privatePrompt]) expect(JSON.stringify(detail)).not.toContain(forbidden);
  } finally {
    clock.mockRestore();
  }
});

it("serves authenticated request pages and renders the same measured, free, and unknown values", async () => {
  const workspace = join(dir, "shop");
  const kb = join(dir, "kb");
  mkdirSync(workspace);
  mkdirSync(kb);
  const clock = vi.spyOn(Date, "now").mockReturnValue(cutoff);
  for (const name of ["SYN_OWN_GATEWAY_URL", "SYN_GATEWAY_URL", "SYN_OWN_MCP_URL"]) {
    vi.stubEnv(name, "http://127.0.0.1:1");
  }
  let stop: (() => Promise<void>) | undefined;
  try {
    const { startKernel } = await import("../src/kernel/server");
    const authToken = "fixture-usage-http-token";
    const kernel = await startKernel({
      dataDir: dir, kbDir: kb, host: "127.0.0.1", port: 0, authToken, disableAutoMagpie: true,
      opsDeps: { disableDailyFleetScan: true },
      entries: [{
        id: "codex", label: "Fixture Codex", command: "/nonexistent/synthetic-codex", installed: true,
        capabilities: { loadSession: false, nativeCompact: false, cancel: true, mcp: false }, models: [],
      }],
    });
    stop = () => kernel.dispose();
    const client = new RemoteKernelClient(kernel.baseUrl, { token: authToken });
    const anonymous = new RemoteKernelClient(kernel.baseUrl);
    await expect(anonymous.usage("24h")).rejects.toMatchObject({ status: 401 });
    const project = await client.createProject({ name: "Fixture Shop", cwd: workspace, enableProjectAssistant: false });
    const parent = await client.createThread({ projectId: project.projectId, entryId: "codex", title: "Fixture supervisor" });
    const child = await client.createThread({
      projectId: project.projectId, entryId: "codex", title: "Fixture worker", parentThreadId: parent.threadId,
    });
    const important = [
      receipt("subscribed", { threadId: parent.threadId, billingMode: "subscription", account: turn.account }),
      receipt("metered", { threadId: child.threadId, billingMode: "metered", chargedUsd: 0.04 }),
      receipt("zero", {
        billingMode: "free", chargedUsd: 0,
        usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 },
      }),
      receipt("missing", {
        usage: null, complete: false, upstreamModel: "fixture-no-price", authorization: secret, body: { input: privatePrompt },
      }),
    ];
    const filler = Array.from({ length: 48 }, (_, i) => receipt(`filler-${i}`, {
      t: at(-3000 - i), billingMode: "subscription",
    }));
    writeRows("account-gateway/usage.jsonl", [...important, ...filler]);
    writeRows("account-gateway/routing/2026-12-18.jsonl", important);

    const overview = await client.usage("24h");
    const detail = await client.usageLedger();
    expect(overview.overview.totals.totalTokens).toBe(1000);
    expect(detail.ledger.totalTurns).toBe(52);
    const first = await client.usageRequestPage("24h", overview.generatedAt, 0);
    const next = await client.usageRequestPage("24h", overview.generatedAt, 50);
    expect(first).toEqual({ rows: overview.ledger!.recentTurns, total: 52 });
    expect(next).toMatchObject({ total: 52, rows: [{ id: "filler-46" }, { id: "filler-47" }] });
    expect(new Set([...first.rows, ...next.rows].map(row => row.id)).size).toBe(52);
    await expect(anonymous.usageRequestPage("24h", overview.generatedAt, 0)).rejects.toMatchObject({ status: 401 });
    await expect(client.usageRequestPage("24h", at(1), 0)).rejects.toMatchObject({ status: 400 });

    const html = renderToStaticMarkup(createElement(UsageLedgerPanels, { data: overview }));
    const window = new Window();
    try {
      window.document.body.innerHTML = html;
      const panel = window.document.querySelector('[data-testid="usage-request-details"]');
      expect(panel?.querySelector("summary")?.textContent).toBe("逐请求明细 · 52 条");
      for (const value of [
        "实扣 $0.04", "按量估算 < $0.0001", "免费 1", "订阅已含 49", "实扣未报 1", "单价未知 1", "用量缺报 1",
      ]) {
        expect(panel?.textContent).toContain(value);
      }
      const tableRows = [...panel!.querySelectorAll("tbody tr")].map(row =>
        [...row.querySelectorAll("td")].map(cell => cell.textContent));
      expect(tableRows).toContainEqual(["Fixture supervisor", "Fixture Shop", "1 / 20", "2 / 40"]);
      expect(tableRows).toContainEqual(["Fixture worker", "Fixture Shop", "1 / 20", "1 / 20"]);
      expect(tableRows.some(row => row.includes("0 Token") && row.includes("$0.00"))).toBe(true);
      expect(tableRows.some(row => row.includes("用量未知") && row.includes("费用类型与实扣未知"))).toBe(true);
      const serialized = JSON.stringify([overview, detail, first, next]);
      for (const forbidden of [secret, privatePrompt]) {
        expect(serialized).not.toContain(forbidden);
        expect(html).not.toContain(forbidden);
      }
    } finally {
      await window.happyDOM.close();
    }
  } finally {
    await stop?.();
    clock.mockRestore();
    vi.unstubAllEnvs();
  }
});
