import { createHash } from "node:crypto";
import fs from "node:fs";
import type { BotMemoryDoc } from "../../shared/contracts/botMemory";
import type { BotRecord, ThreadRecord, TranscriptItem } from "../../shared/protocol";
import { httpError, now, type IndexDb } from "../db";
import type { EventBus } from "../eventBus";
import type { TranscriptStore } from "../transcriptStore";
import { matchesBindingEpoch } from "./botBindingEpoch";
import {
  excerpt,
  lastTurns,
  readBoundedBotMemorySummary,
  sanitizeRecipeForBootstrap,
} from "./botContextBuilder";

export type SideChatHandoffKind = "change" | "stop" | "memory_proposal";

export type SideChatMainThreadStatus =
  | "idle"
  | "running"
  | "waiting_approval"
  | "maintaining"
  | "error"
  | "offline"
  | "unknown";

export type SideChatHandoffStatus =
  | "deferred_for_approval"
  | "queued"
  | "delivered"
  | "already_executed"
  | "undelivered";

export interface StoredSideChatHandoff {
  handoffKey: string;
  botId: string;
  bindingEpoch: string | null;
  projectId: string | null;
  targetThreadId: string | null;
  sourceMessageId: string;
  kind: SideChatHandoffKind;
  deliveryRequestId: string;
  handoffText: string;
  status: SideChatHandoffStatus;
  reason?: string;
  runId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DelegationClaimRecord {
  state: "claimed" | "thread_created" | "dispatched" | "failed_cleaned" | "uncertain";
  payloadHash: string;
  ownerBotId: string;
  bindingEpoch: string | null;
  projectId: string;
  mainThreadId: string | null;
  childThreadId: string | null;
  runId: string | null;
  error?: string | null;
  updatedAt: string;
}

const LIVE_VIEW_BEGIN = "<!-- syn:sidechat-live-view:begin -->";
const LIVE_VIEW_END = "<!-- syn:sidechat-live-view:end -->";
const RECIPE_HASH_RE = /<!-- syn:sidechat-recipe-hash:([a-f0-9]{16}) -->/;
export const DELEGATE_SCOPE_PREFIX = "bot-delegate:";
export const HANDOFF_SCOPE_PREFIX = "sidechat-handoff:";

export function extractSideChatUserText(raw: string): string {
  if (!raw.startsWith(LIVE_VIEW_BEGIN)) return raw;
  const endIdx = raw.indexOf(LIVE_VIEW_END);
  if (endIdx < 0) return raw;
  return raw.slice(endIdx + LIVE_VIEW_END.length).replace(/^\r?\n\r?\n?/, "");
}

function sanitizeLiveViewBody(text: string): string {
  return text.replace(/<!--/g, "< !--").replace(/-->/g, "—>");
}

export function delegationClaimScope(botId: string, bindingEpoch?: string | null): string {
  return `${DELEGATE_SCOPE_PREFIX}${botId}:${bindingEpoch ?? ""}`;
}

export function expertDelegationClaimScope(
  parentBotId: string,
  bindingEpoch: string | null | undefined,
  expertBotId: string,
): string {
  return `${DELEGATE_SCOPE_PREFIX}${parentBotId}:${bindingEpoch ?? ""}:expert:${expertBotId}`;
}

export function handoffScope(botId: string, bindingEpoch?: string | null): string {
  return `${HANDOFF_SCOPE_PREFIX}${botId}:${bindingEpoch ?? ""}`;
}

export function readSanitizedRecipeWithHash(recipeFile: string): { content: string; hash: string } {
  const raw = fs.existsSync(recipeFile)
    ? sanitizeRecipeForBootstrap(fs.readFileSync(recipeFile, "utf8"))
    : "";
  const content = raw ? excerpt(raw, 6000, 0.5) : "";
  const hash = createHash("sha256").update(content).digest("hex").slice(0, 16);
  return { content, hash };
}

export function extractBootstrapRecipeHash(bootstrap: string | null | undefined): string | null {
  if (!bootstrap) return null;
  const match = RECIPE_HASH_RE.exec(bootstrap);
  return match?.[1] ?? null;
}

export function hashDelegationPayload(input: {
  title: string;
  task: string;
  projectId?: string | null;
  entryId?: string | null;
  modelId?: string | null;
  expertBotId?: string | null;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        title: input.title.trim(),
        task: input.task.trim(),
        projectId: input.projectId?.trim() || null,
        entryId: input.entryId?.trim() || null,
        modelId: input.modelId ?? null,
        expertBotId: input.expertBotId?.trim() || null,
      }),
    )
    .digest("hex");
}

export function appendMainDispatchReceipt(opts: {
  store: TranscriptStore;
  bus: Pick<EventBus, "emit">;
  bot: BotRecord;
  mainThread: ThreadRecord | undefined;
  childThread: ThreadRecord;
  requestId: string;
}): void {
  const { store, bus, bot, mainThread, childThread, requestId } = opts;
  if (!mainThread || mainThread.archived) return;
  if (!matchesBindingEpoch(bot.bindingEpoch, mainThread.bindingEpoch)) return;
  const receiptItemId = `sidechat-dispatch-receipt:${requestId}`;
  if (store.read(mainThread.threadId).some((i) => i.itemId === receiptItemId)) return;
  const receiptItem: TranscriptItem = {
    itemId: receiptItemId,
    threadId: mainThread.threadId,
    createdAt: now(),
    type: "assistant",
    status: "completed",
    text: `[侧边对话派工回执] 已顺手派出子代理「${childThread.title}」（threadId=${childThread.threadId}），完工后将自动回传并唤醒本助手收口。`,
  };
  store.append(receiptItem);
  bus.emit({ type: "transcript-item", item: receiptItem });
}

export function buildSideChatStaticBootstrap(opts: {
  bot: BotRecord;
  recipeFile: string;
  projectName: string | null;
}): string {
  const { content: recipe, hash } = readSanitizedRecipeWithHash(opts.recipeFile);
  return [
    `<!-- syn:sidechat-recipe-hash:${hash} -->`,
    `# 侧边并行对话（所属主助手纯只读影子：${opts.bot.name} / botId=${opts.bot.botId}）`,
    "",
    ...(opts.projectName ? [`- 当前绑定项目：${opts.projectName}（projectId=${opts.bot.projectId ?? "system"}）`] : []),
    "- **职责定位**：右边只保留对话与实时只读视图；所有有后果的动作统一归口所属主助手受理，严禁绕过主助手直接落盘或越权审批。",
    "- **四类分流纪律**：",
    "  1. **问答 / 查状态**：依据每轮附带的实时主窗只读视图作答，不打断主线，右侧私聊原文不会整段灌入主窗。",
    "  2. **顺手派新活 / 请常驻专家**：调用 `sidechat_delegate_subagent`（或 `delegate_to_expert`），由所属主助手统一派工并承接完工回传。",
    "  3. **中途改口 / 叫停**：调用 `sidechat_handoff_change`（`kind: \"change\" | \"stop\"`），带上本人原话与来源交主助手在下个安全点接手；保留原审批卡不动。",
    "  4. **长期记忆建议**：严禁直接写入或覆写 `memory.md`！请调用 `sidechat_handoff_change`（`kind: \"memory_proposal\"`）将建议交主助手审定后作为唯一写手合并写入。",
    ...(recipe ? ["", "## 主助手固定配方（同源清理版只读参考）", "", recipe] : []),
  ].join("\n");
}

export function buildLiveSideChatReadOnlyView(opts: {
  bot: BotRecord;
  projectName: string | null;
  mainThread: ThreadRecord | undefined;
  mainThreadStatus: SideChatMainThreadStatus;
  mainThreadError: string | null;
  db: IndexDb;
  store: TranscriptStore;
  recipeFile?: string;
  bootstrapContext?: string | null;
  readBotMemory?: (botId: string) => BotMemoryDoc;
  listBots?: () => BotRecord[];
  getParentThreadId?: (threadId: string) => string | null | undefined;
}): string {
  const {
    bot,
    projectName,
    mainThread,
    mainThreadStatus,
    mainThreadError,
    db,
    store,
    recipeFile,
    bootstrapContext,
    readBotMemory,
    listBots,
    getParentThreadId,
  } = opts;
  const timestamp = now();
  const statusLabelMap: Record<SideChatMainThreadStatus, string> = {
    idle: "空闲待命",
    running: "正在执行主线任务",
    waiting_approval: "等待本人审批/确认（保留原审批，严禁代批）",
    maintaining: "正在维护/换窗交接中",
    error: "最近执行出错",
    offline: "离线",
    unknown: "状态未知",
  };
  const memSummary = readBoundedBotMemorySummary(readBotMemory, bot.botId);
  const memMetaLine = memSummary.readError
    ? `- 记忆本状态：读取失败（${memSummary.readError}）；严禁把空白当成无记忆`
    : `- 记忆本版本：${memSummary.updatedAt ?? "尚无记忆"}`;
  const recipeUpdateLines: string[] = [];
  if (recipeFile) {
    const currentRecipe = readSanitizedRecipeWithHash(recipeFile);
    const bootHash = extractBootstrapRecipeHash(bootstrapContext);
    const recipeChanged = bootHash !== null
      ? currentRecipe.hash !== bootHash
      : Boolean(currentRecipe.content && !(bootstrapContext ?? "").includes(currentRecipe.content));
    if (recipeChanged) {
      recipeUpdateLines.push(
        "",
        "### 主助手固定配方已更新（最新清理版只读参考）",
        currentRecipe.content || "（主助手固定配方已清空）",
      );
    }
  }
  const recentTurns = mainThread ? lastTurns(store.read(mainThread.threadId)).slice(-4).join("\n\n") : "";
  const experts = (listBots?.() ?? db.bots())
    .filter(
      (b) =>
        !b.archived &&
        b.parentBotId === bot.botId &&
        (b.projectId ?? null) === (bot.projectId ?? null) &&
        matchesBindingEpoch(bot.bindingEpoch, b.bindingEpoch),
    )
    .slice(0, 8)
    .map((e) => `  - 常驻专家「${e.name}」(${e.botId})：status=${e.status}${e.lastError ? ` error=${e.lastError}` : ""}`);
  const botThreadIds = new Set(
    db
      .threads()
      .filter((t) => t.originKind === "bot" && t.botId === bot.botId && matchesBindingEpoch(bot.bindingEpoch, t.bindingEpoch))
      .map((t) => t.threadId),
  );
  const subagents = db
    .threads()
    .filter((t) => {
      if (t.originKind !== "user" || t.archived) return false;
      const pid = t.parentThreadId ?? getParentThreadId?.(t.threadId);
      return Boolean(pid && botThreadIds.has(pid));
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 6)
    .map((t) => `  - 子代理「${t.title}」(${t.threadId})：status=${t.status}${t.errorMessage ? ` error=${t.errorMessage}` : ""}`);

  const body = [
    `## 主窗实时只读摘要`,
    `- 更新时间：${timestamp}`,
    `- 来源：主助手「${bot.name}」(${bot.botId}) / 项目「${projectName ?? "未绑定"}」 / 绑定届次 ${bot.bindingEpoch ?? "default"}`,
    `- 主窗状态：${statusLabelMap[mainThreadStatus]}（mainThreadStatus=${mainThreadStatus}）`,
    ...(mainThreadError ? [`- 主窗最近报错：${excerpt(mainThreadError, 300, 0.5)}`] : []),
    memMetaLine,
    ...(memSummary.block ? [excerpt(memSummary.block.trim(), 2400, 0.5)] : []),
    ...recipeUpdateLines,
    ...(experts.length ? ["", "### 下属常驻专家状态", ...experts] : []),
    ...(subagents.length ? ["", "### 近期子代理进展", ...subagents] : []),
    ...(recentTurns ? ["", "### 主窗近期实态（只读）", excerpt(recentTurns, 3200, 0.4)] : []),
  ].join("\n");

  return `${LIVE_VIEW_BEGIN}\n${sanitizeLiveViewBody(body)}\n${LIVE_VIEW_END}`;
}

export function readDelegationClaim(db: IndexDb, scope: string, requestId: string): DelegationClaimRecord | undefined {
  const row = db.sql
    .prepare("SELECT response_json FROM idempotency_requests WHERE thread_id=? AND request_id=?")
    .get(scope, requestId) as { response_json?: unknown } | undefined;
  if (!row?.response_json) return undefined;
  try {
    return JSON.parse(String(row.response_json)) as DelegationClaimRecord;
  } catch (err) {
    console.warn("[BotSideChat] readDelegationClaim malformed record:", scope, requestId, err);
    return undefined;
  }
}

export function upsertDelegationClaim(db: IndexDb, scope: string, requestId: string, claim: DelegationClaimRecord): void {
  db.sql
    .prepare(
      `INSERT INTO idempotency_requests(thread_id, request_id, run_id, response_json, created_at)
       VALUES(?,?,?,?,?)
       ON CONFLICT(thread_id, request_id) DO UPDATE SET
         run_id=excluded.run_id,
         response_json=excluded.response_json,
         created_at=excluded.created_at`,
    )
    .run(scope, requestId, claim.runId ?? claim.childThreadId ?? requestId, JSON.stringify(claim), claim.updatedAt);
}

export function readHandoffRecord(db: IndexDb, scope: string, sourceMessageId: string): StoredSideChatHandoff | undefined {
  const row = db.sql
    .prepare("SELECT response_json FROM idempotency_requests WHERE thread_id=? AND request_id=?")
    .get(scope, sourceMessageId) as { response_json?: unknown } | undefined;
  if (!row?.response_json) return undefined;
  try {
    return JSON.parse(String(row.response_json)) as StoredSideChatHandoff;
  } catch (err) {
    console.warn("[BotSideChat] readHandoffRecord malformed record:", scope, sourceMessageId, err);
    return undefined;
  }
}

export function saveHandoffRecord(db: IndexDb, scope: string, record: StoredSideChatHandoff): void {
  db.sql
    .prepare(
      `INSERT INTO idempotency_requests(thread_id, request_id, run_id, response_json, created_at)
       VALUES(?,?,?,?,?)
       ON CONFLICT(thread_id, request_id) DO UPDATE SET
         run_id=excluded.run_id,
         response_json=excluded.response_json,
         created_at=excluded.created_at`,
    )
    .run(scope, record.sourceMessageId, record.deliveryRequestId, JSON.stringify(record), record.updatedAt);
}

export function listHandoffRecordsForScope(db: IndexDb, scope: string): StoredSideChatHandoff[] {
  const rows = db.sql
    .prepare("SELECT response_json FROM idempotency_requests WHERE thread_id=? ORDER BY created_at ASC")
    .all(scope) as Array<{ response_json?: unknown }>;
  const out: StoredSideChatHandoff[] = [];
  for (const r of rows) {
    if (!r.response_json) continue;
    try {
      out.push(JSON.parse(String(r.response_json)) as StoredSideChatHandoff);
    } catch (err) {
      console.warn("[BotSideChat] listHandoffRecordsForScope malformed record skipped:", scope, err);
    }
  }
  return out;
}

export function confirmChildDispatched(
  db: IndexDb,
  store: TranscriptStore,
  childThreadId: string,
  requestId: string,
): { dispatched: boolean; runId?: string } {
  const row = db.sql
    .prepare("SELECT run_id, response_json FROM idempotency_requests WHERE thread_id=? AND request_id=?")
    .get(childThreadId, requestId) as { run_id?: unknown; response_json?: unknown } | undefined;
  if (row) {
    try {
      const parsed: unknown = JSON.parse(String(row.response_json ?? ""));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { dispatched: false };
      }
      const obj = parsed as { discardedOnFailure?: unknown; runId?: unknown };
      if (obj.discardedOnFailure === true) return { dispatched: false };
      const validRunId = typeof obj.runId === "string" ? obj.runId.trim() : "";
      if (!validRunId) return { dispatched: false };
      return { dispatched: true, runId: validRunId };
    } catch {
      return { dispatched: false };
    }
  }
  try {
    const matched = store.read(childThreadId).some((i) => i.type === "user" && i.itemId === requestId);
    return { dispatched: matched };
  } catch (err) {
    console.warn("[BotSideChat] confirmChildDispatched transcript read failed:", childThreadId, err);
    return { dispatched: false };
  }
}

export function resolveThreadDelegationOwner(
  db: IndexDb,
  projectId: string,
  parentThreadId?: string | null,
): {
  scope: string;
  ownerBotId: string;
  bindingEpoch: string | null;
  mainThreadId: string | null;
} {
  if (parentThreadId) {
    const parent = db.threads().find((th) => th.threadId === parentThreadId);
    if (parent?.originKind === "bot" && parent.botId) {
      const ownerBot = db.bots().find((b) => b.botId === parent.botId);
      const bindingEpoch = parent.bindingEpoch ?? ownerBot?.bindingEpoch ?? null;
      return {
        scope: delegationClaimScope(parent.botId, bindingEpoch),
        ownerBotId: parent.botId,
        bindingEpoch,
        mainThreadId: parent.threadId,
      };
    }
    const bindingEpoch = parent?.bindingEpoch ?? null;
    return {
      scope: delegationClaimScope(`thread:${parentThreadId}`, bindingEpoch),
      ownerBotId: `thread:${parentThreadId}`,
      bindingEpoch,
      mainThreadId: parentThreadId,
    };
  }
  return {
    scope: delegationClaimScope(`project:${projectId}`, null),
    ownerBotId: `project:${projectId}`,
    bindingEpoch: null,
    mainThreadId: null,
  };
}

interface InFlightDelegationEntry {
  payloadHash: string;
  promise: Promise<{ thread: ThreadRecord; runId: string; extra?: unknown }>;
}
const inFlightDelegationsByDb = new WeakMap<object, Map<string, InFlightDelegationEntry>>();

function getInFlightDelegationMap(db: IndexDb): Map<string, InFlightDelegationEntry> {
  let map = inFlightDelegationsByDb.get(db);
  if (!map) {
    map = new Map();
    inFlightDelegationsByDb.set(db, map);
  }
  return map;
}

export async function runClaimedDelegation<TExtra = undefined>(opts: {
  db: IndexDb;
  store: TranscriptStore;
  findThread: (id?: string | null) => ThreadRecord | undefined;
  scope: string;
  requestId: string;
  payloadHash: string;
  ownerBotId: string;
  bindingEpoch: string | null;
  projectId: string;
  mainThreadId: string | null;
  execute: (hooks: {
    onThreadCreated: (thread: ThreadRecord, effectiveMainThreadId?: string | null) => void;
  }) => Promise<{ thread: ThreadRecord; runId: string; mainThreadId?: string | null; extra?: TExtra }>;
  onReplayOrPromoted?: (thread: ThreadRecord, runId: string, wasPromoted: boolean, claim: DelegationClaimRecord) => void;
}): Promise<{ thread: ThreadRecord; runId: string; deduplicated: boolean; extra?: TExtra }> {
  const { db, store, findThread, scope, requestId, payloadHash, ownerBotId, bindingEpoch, projectId } = opts;
  const inFlightMap = getInFlightDelegationMap(db);
  const inFlightKey = `${scope}\0${requestId}`;

  const existingInFlight = inFlightMap.get(inFlightKey);
  if (existingInFlight) {
    if (existingInFlight.payloadHash !== payloadHash) {
      throw httpError(409, "同一 requestId 携带了不同的派工内容，已拒绝重复派发", {
        code: "DELEGATION_PAYLOAD_MISMATCH",
      });
    }
    const res = await existingInFlight.promise;
    return {
      thread: findThread(res.thread.threadId) ?? res.thread,
      runId: res.runId,
      deduplicated: true,
      extra: res.extra as TExtra | undefined,
    };
  }

  let earlyReplay: { thread: ThreadRecord; runId: string; wasPromoted: boolean; claim: DelegationClaimRecord } | undefined;
  db.transaction(() => {
    const prior = readDelegationClaim(db, scope, requestId);
    if (prior) {
      if (prior.payloadHash !== payloadHash || prior.projectId !== projectId) {
        throw httpError(409, "同一 requestId 携带了不同的派工内容，已拒绝重复派发", {
          code: "DELEGATION_PAYLOAD_MISMATCH",
        });
      }
      if (prior.state === "dispatched" && prior.childThreadId) {
        const priorThread = findThread(prior.childThreadId);
        if (priorThread && !priorThread.archived) {
          earlyReplay = { thread: priorThread, runId: prior.runId ?? requestId, wasPromoted: false, claim: prior };
          return;
        }
        if (priorThread && priorThread.archived && !confirmChildDispatched(db, store, priorThread.threadId, requestId).dispatched) {
          upsertDelegationClaim(db, scope, requestId, {
            ...prior,
            state: "claimed",
            childThreadId: null,
            runId: null,
            error: null,
            updatedAt: now(),
          });
          return;
        }
        if (priorThread) {
          earlyReplay = { thread: priorThread, runId: prior.runId ?? requestId, wasPromoted: false, claim: prior };
          return;
        }
        throw httpError(409, "原派工记录对应子会话已不存在，状态待核，禁止盲目重建", {
          code: "DELEGATION_PENDING_VERIFICATION",
        });
      }
      if (prior.state === "failed_cleaned") {
        upsertDelegationClaim(db, scope, requestId, {
          ...prior,
          state: "claimed",
          childThreadId: null,
          runId: null,
          error: null,
          updatedAt: now(),
        });
        return;
      }
      if (prior.childThreadId) {
        const priorThread = findThread(prior.childThreadId);
        const verified = priorThread ? confirmChildDispatched(db, store, priorThread.threadId, requestId) : { dispatched: false };
        if (priorThread && !priorThread.archived && verified.dispatched) {
          const promoted: DelegationClaimRecord = {
            ...prior,
            state: "dispatched",
            runId: prior.runId ?? verified.runId ?? requestId,
            updatedAt: now(),
          };
          upsertDelegationClaim(db, scope, requestId, promoted);
          earlyReplay = { thread: priorThread, runId: promoted.runId!, wasPromoted: true, claim: promoted };
          return;
        }
        if (priorThread && priorThread.archived && !verified.dispatched) {
          upsertDelegationClaim(db, scope, requestId, {
            ...prior,
            state: "claimed",
            childThreadId: null,
            runId: null,
            error: null,
            updatedAt: now(),
          });
          return;
        }
        throw httpError(409, "该派工请求上次建窗后中断，首投状态待核，禁止盲目重建；请先核对子会话", {
          code: "DELEGATION_PENDING_VERIFICATION",
          threadId: prior.childThreadId,
        });
      }
      throw httpError(409, "该派工请求上次中断，状态待核，请核对或换新请求号重试", {
        code: "DELEGATION_PENDING_VERIFICATION",
      });
    }
    upsertDelegationClaim(db, scope, requestId, {
      state: "claimed",
      payloadHash,
      ownerBotId,
      bindingEpoch,
      projectId,
      mainThreadId: opts.mainThreadId,
      childThreadId: null,
      runId: null,
      updatedAt: now(),
    });
  });

  if (earlyReplay) {
    opts.onReplayOrPromoted?.(earlyReplay.thread, earlyReplay.runId, earlyReplay.wasPromoted, earlyReplay.claim);
    return { thread: earlyReplay.thread, runId: earlyReplay.runId, deduplicated: true };
  }

  let createdChildId: string | null = null;
  let effectiveMainId: string | null = opts.mainThreadId;
  const taskPromise = (async () => {
    try {
      const spawned = await opts.execute({
        onThreadCreated: (createdThread, mainTid) => {
          createdChildId = createdThread.threadId;
          if (mainTid !== undefined) effectiveMainId = mainTid;
          db.transaction(() => {
            if (bindingEpoch && createdThread.bindingEpoch !== bindingEpoch) {
              db.update(createdThread.threadId, { bindingEpoch });
            }
            upsertDelegationClaim(db, scope, requestId, {
              state: "thread_created",
              payloadHash,
              ownerBotId,
              bindingEpoch,
              projectId,
              mainThreadId: effectiveMainId,
              childThreadId: createdThread.threadId,
              runId: null,
              updatedAt: now(),
            });
          });
        },
      });
      createdChildId = spawned.thread.threadId;
      if (spawned.mainThreadId !== undefined) effectiveMainId = spawned.mainThreadId;
      db.transaction(() => {
        if (bindingEpoch && spawned.thread.bindingEpoch !== bindingEpoch) {
          db.update(spawned.thread.threadId, { bindingEpoch });
        }
        upsertDelegationClaim(db, scope, requestId, {
          state: "dispatched",
          payloadHash,
          ownerBotId,
          bindingEpoch,
          projectId,
          mainThreadId: effectiveMainId,
          childThreadId: spawned.thread.threadId,
          runId: spawned.runId,
          updatedAt: now(),
        });
      });
      return {
        thread: findThread(spawned.thread.threadId) ?? spawned.thread,
        runId: spawned.runId,
        extra: spawned.extra,
      };
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err);
      const child = createdChildId ? findThread(createdChildId) : undefined;
      const cleaned = !createdChildId || !child || child.archived;
      db.transaction(() => {
        upsertDelegationClaim(db, scope, requestId, {
          state: cleaned ? "failed_cleaned" : "uncertain",
          payloadHash,
          ownerBotId,
          bindingEpoch,
          projectId,
          mainThreadId: effectiveMainId,
          childThreadId: createdChildId,
          runId: null,
          error: errText,
          updatedAt: now(),
        });
      });
      throw err;
    }
  })();

  inFlightMap.set(inFlightKey, { payloadHash, promise: taskPromise });
  try {
    const out = await taskPromise;
    return {
      thread: out.thread,
      runId: out.runId,
      deduplicated: false,
      extra: out.extra as TExtra | undefined,
    };
  } finally {
    if (inFlightMap.get(inFlightKey)?.promise === taskPromise) {
      inFlightMap.delete(inFlightKey);
    }
  }
}
