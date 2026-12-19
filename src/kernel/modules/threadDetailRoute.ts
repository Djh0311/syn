import type * as P from "../../shared/protocol";
import { projectPendingQuestionFromTranscript } from "../agent/replayProjector";
import { classifyUserTranscriptItem } from "../agent/userOriginPolicy";
import { httpError } from "../db";
import { yieldToEventLoop } from "../eventLoopYield";
import type { KernelContext } from "./context";
import { registerPreSerializedJson } from "./core";
import {
  applyMaxCharsToItems,
  computePrefixDigestAsync,
  summarizeAllUserPromptsAsync,
  threadPage,
} from "./threadPageHelpers";

const USER_PROMPTS_CACHE_KEYS = new Map<string, object>();
function userPromptsCacheKey(originKind = "user"): object {
  let obj = USER_PROMPTS_CACHE_KEYS.get(originKind);
  if (!obj) USER_PROMPTS_CACHE_KEYS.set(originKind, (obj = {}));
  return obj;
}

const PREFIX_DIGEST_CACHE_KEY = {};
const PREFIX_CHECKPOINT_CACHE_KEY = {};
const THREAD_RESPONSE_CACHE_KEY = {};

type FastTailCacheEntry = {
  mainStamp: string;
  recoveryStamp: string;
  sig: string;
  payload: Record<string, unknown>;
};

const fastTailResponseCaches = new WeakMap<object, Map<string, FastTailCacheEntry>>();
const MAX_FAST_TAIL_CACHE_ENTRIES = 64;

function getFastTailCache(store: object): Map<string, FastTailCacheEntry> {
  let cache = fastTailResponseCaches.get(store);
  if (!cache) {
    cache = new Map();
    fastTailResponseCaches.set(store, cache);
  }
  return cache;
}

function validateThreadDetailParams(params: URLSearchParams): {
  itemId: string | null;
  userOnly: boolean;
  tail: number | null;
  beforeItemId: string | null;
  anchorItemId: string | null;
  maxChars: number | undefined;
} {
  const itemId = params.get("itemId");
  const aroundRaw = params.get("around");
  const userOnlyRaw = params.get("userOnly");
  const anchorItemId = params.get("anchorItemId");
  const maxCharsRaw = params.get("maxChars");
  const tailRaw = params.get("tail");
  const beforeItemId = params.get("beforeItemId");
  if (
    (itemId !== null && !itemId.trim()) ||
    (aroundRaw !== null && (!/^\d+$/.test(aroundRaw) || Number(aroundRaw) > 30)) ||
    (userOnlyRaw !== null && !["0", "1", "true", "false"].includes(userOnlyRaw)) ||
    (maxCharsRaw !== null && (!/^[1-9]\d*$/.test(maxCharsRaw) || !Number.isSafeInteger(Number(maxCharsRaw))))
  ) {
    throw httpError(400, "Invalid thread page");
  }
  const userOnly = userOnlyRaw === "1" || userOnlyRaw === "true";
  const isTargeted = itemId !== null || userOnly;
  if (!isTargeted) {
    if (
      (beforeItemId !== null && tailRaw === null) ||
      (tailRaw !== null && (!/^[1-9]\d*$/.test(tailRaw) || !Number.isSafeInteger(Number(tailRaw))))
    ) {
      throw httpError(400, "Invalid thread page");
    }
  }
  return {
    itemId,
    userOnly,
    tail: !isTargeted && tailRaw !== null ? Number(tailRaw) : null,
    beforeItemId,
    anchorItemId,
    maxChars: maxCharsRaw !== null ? Number(maxCharsRaw) : undefined,
  };
}

function resolveFastPendingQuestionHint(
  ctx: KernelContext,
  id: string,
  metaThread: { waitingQuestion?: boolean } | undefined,
): { resolved: boolean; card: P.PendingQuestionCard | null } {
  const live = ctx.engine.pendingQuestions?.().find((q) => q.threadId === id)?.card;
  if (live) return { resolved: true, card: live };
  if (metaThread?.waitingQuestion === false) return { resolved: true, card: null };
  // Never call synchronous engine.pendingQuestion(id): when waitingQuestion is true or unindexed
  // (undefined), inspect the asynchronously loaded tail/items window in memory instead.
  return { resolved: false, card: null };
}

async function finalizePendingQuestionAsync(
  ctx: KernelContext,
  id: string,
  thread: P.ThreadRecord,
  threadView: { waitingQuestion?: boolean },
  metaThread: { waitingQuestion?: boolean } | undefined,
  hint: { resolved: boolean; card: P.PendingQuestionCard | null },
  items: readonly P.TranscriptItem[],
  usedFastTail: boolean,
): Promise<P.PendingQuestionCard | null> {
  if (hint.resolved) return hint.card;
  const fromWindow = projectPendingQuestionFromTranscript(items, thread.status);
  if (fromWindow) {
    if (typeof ctx.engine.setQuestion === "function") {
      ctx.engine.setQuestion(id, fromWindow);
    }
    return fromWindow;
  }
  if (usedFastTail && (threadView.waitingQuestion === true || metaThread?.waitingQuestion === true)) {
    const fullItems = await ctx.engine.itemsAsync(id);
    const fromFull = projectPendingQuestionFromTranscript(fullItems, thread.status);
    if (fromFull && typeof ctx.engine.setQuestion === "function") {
      ctx.engine.setQuestion(id, fromFull);
    }
    return fromFull;
  }
  return null;
}

export async function handleGetThreadDetailRoute(args: {
  ctx: KernelContext;
  id: string;
  thread: P.ThreadRecord;
  url: URL;
  cursor: { epoch: string; seq: number };
}): Promise<Record<string, unknown>> {
  const { ctx, id, thread, url, cursor } = args;
  const { db, engine } = ctx;

  const query = validateThreadDetailParams(url.searchParams);
  const queuedMessages = engine.queuedMessages(id);
  const metaState = engine.meta.read();
  const metaThread = metaState.threads[id];
  const threadView = engine.meta.thread(thread, metaState);
  const runtime = metaThread?.runtime ?? {};
  const pendingApprovals = engine.pending(id);
  const touchedFiles = db.touched(id);
  const idle = !engine.busy(id);

  // Never call synchronous engine.pendingQuestion(id) here: it triggers fs.readFileSync on huge transcripts.
  const questionHint = resolveFastPendingQuestionHint(ctx, id, metaThread);

  const isTargetedSlice = query.itemId !== null || query.userOnly;
  const isPureTailRequest = !isTargetedSlice && query.beforeItemId === null && query.tail !== null;
  const canTryFastTail =
    idle &&
    thread.status !== "running" &&
    isPureTailRequest &&
    typeof ctx.store.readTailFastAsync === "function" &&
    !(typeof ctx.store.hasWarmReadCache === "function" && ctx.store.hasWarmReadCache(id));

  if (canTryFastTail && query.tail !== null) {
    const fastCache = getFastTailCache(ctx.store);
    const stamps = typeof ctx.store.fileStamps === "function" ? ctx.store.fileStamps(id) : undefined;
    const fastCacheKey = `${id}\0${url.search}`;
    const fastSig = JSON.stringify([
      cursor,
      threadView,
      runtime,
      queuedMessages,
      pendingApprovals,
      questionHint.resolved ? questionHint.card : "__unindexed__",
      touchedFiles,
    ]);
    if (stamps) {
      const hit = fastCache.get(fastCacheKey);
      if (
        hit &&
        hit.mainStamp === stamps.mainStamp &&
        hit.recoveryStamp === stamps.recoveryStamp &&
        hit.sig === fastSig
      ) {
        return hit.payload;
      }
    }

    const fastResult = await ctx.store.readTailFastAsync(id, query.tail);
    if (fastResult.usedFastPath) {
      const pendingQuestion = await finalizePendingQuestionAsync(
        ctx,
        id,
        thread,
        threadView,
        metaThread,
        questionHint,
        fastResult.items,
        true,
      );
      const baseIndex = fastResult.hasMoreBefore ? 1 : 0;
      const projectedItems = fastResult.items.map((item, offset) => {
        if (item.type !== "user") return item;
        const prevItem = offset > 0 ? fastResult.items[offset - 1] ?? null : (fastResult.precedingItem ?? null);
        const userOrigin =
          classifyUserTranscriptItem(item, {
            thread,
            prevItem,
            itemIndex: baseIndex + offset,
            isLiveInboundTurn: false,
          }) ?? undefined;
        return userOrigin ? { ...item, userOrigin } : item;
      });
      const items = applyMaxCharsToItems(projectedItems, query.maxChars);
      const anchorPresent =
        query.anchorItemId && items.some((item) => item.itemId === query.anchorItemId) ? true : undefined;

      const payload: Record<string, unknown> = {
        queuedMessages,
        thread: threadView,
        runtime,
        ...cursor,
        items,
        hasMoreBefore: fastResult.hasMoreBefore,
        ...(items[0] ? { oldestItemId: items[0].itemId } : {}),
        ...(anchorPresent !== undefined ? { anchorPresent } : {}),
        ...(fastResult.skippedLines > 0 ? { skippedLines: fastResult.skippedLines } : {}),
        pendingApprovals,
        pendingQuestion,
        touchedFiles,
        fastTail: true,
      };
      if (!engine.busy(id) && stamps) {
        const stampsAfter = typeof ctx.store.fileStamps === "function" ? ctx.store.fileStamps(id) : undefined;
        if (
          stampsAfter &&
          stampsAfter.mainStamp === stamps.mainStamp &&
          stampsAfter.recoveryStamp === stamps.recoveryStamp
        ) {
          registerPreSerializedJson(payload);
          const finalSig =
            fastSig ||
            JSON.stringify([cursor, threadView, runtime, queuedMessages, pendingApprovals, pendingQuestion, touchedFiles]);
          fastCache.delete(fastCacheKey);
          fastCache.set(fastCacheKey, {
            mainStamp: stamps.mainStamp,
            recoveryStamp: stamps.recoveryStamp,
            sig: finalSig,
            payload,
          });
          while (fastCache.size > MAX_FAST_TAIL_CACHE_ENTRIES) {
            const oldest = fastCache.keys().next().value;
            if (oldest === undefined) break;
            fastCache.delete(oldest);
          }
        }
      }
      return payload;
    }
  }

  // Full async path (small files <=256KB, .recovery.jsonl sidecar, beforeItemId/itemId/userOnly, or active streaming turn)
  const responseCache = idle
    ? await ctx.store.getCachedDerivationAsync(
        id,
        THREAD_RESPONSE_CACHE_KEY,
        async () => new Map<string, { sig: string; payload: Record<string, unknown> }>(),
      )
    : undefined;
  const cacheKey = url.search;
  const preSig =
    responseCache && questionHint.resolved
      ? JSON.stringify([cursor, threadView, runtime, queuedMessages, pendingApprovals, questionHint.card, touchedFiles])
      : "";
  if (responseCache && questionHint.resolved) {
    const cachedResp = responseCache.get(cacheKey);
    if (cachedResp && cachedResp.sig === preSig) {
      return cachedResp.payload;
    }
  }

  const snapshotResult =
    typeof engine.itemsWithCursorAsync === "function"
      ? await engine.itemsWithCursorAsync(id)
      : { items: await engine.itemsAsync(id), cursor };
  const allItems = snapshotResult.items;
  const effectiveCursor = snapshotResult.cursor;
  const { skippedLines } = await ctx.store.readWithMetaAsync(id);
  await yieldToEventLoop();

  const pendingQuestion = await finalizePendingQuestionAsync(
    ctx,
    id,
    thread,
    threadView,
    metaThread,
    questionHint,
    allItems,
    false,
  );
  const responseSig = responseCache
    ? preSig || JSON.stringify([cursor, threadView, runtime, queuedMessages, pendingApprovals, pendingQuestion, touchedFiles])
    : "";
  if (responseCache && !questionHint.resolved) {
    const cachedResp = responseCache.get(cacheKey);
    if (cachedResp && cachedResp.sig === responseSig) {
      return cachedResp.payload;
    }
  }

  const userPrompts =
    !url.searchParams.has("beforeItemId") && !isTargetedSlice
      ? await ctx.store.getCachedDerivationAsync(
          id,
          userPromptsCacheKey(thread.originKind),
          (items) => summarizeAllUserPromptsAsync(items, thread),
        )
      : undefined;
  await yieldToEventLoop();

  const prefixDigestCache =
    !isTargetedSlice && !engine.busy(id)
      ? await ctx.store.getCachedDerivationAsync(id, PREFIX_DIGEST_CACHE_KEY, async () => new Map<string, string>())
      : undefined;
  if (!isTargetedSlice && prefixDigestCache && query.tail !== null) {
    const end =
      query.beforeItemId === null
        ? allItems.length
        : allItems.findIndex((item) => item.itemId === query.beforeItemId);
    if (end >= 0) {
      const start = Math.max(0, end - query.tail);
      const digestKey = `${allItems.length}:${start}`;
      if (!prefixDigestCache.has(digestKey)) {
        const checkpoints = await ctx.store.getCachedDerivationAsync(
          id,
          PREFIX_CHECKPOINT_CACHE_KEY,
          async () => new Map<number, string>(),
        );
        const computed = await computePrefixDigestAsync(allItems, start, checkpoints);
        prefixDigestCache.set(digestKey, computed);
      }
    }
  }

  const payload: Record<string, unknown> = {
    queuedMessages,
    thread: threadView,
    runtime,
    ...effectiveCursor,
    ...threadPage(allItems, url.searchParams, prefixDigestCache, thread),
    ...(userPrompts ? { userPrompts } : {}),
    ...(skippedLines > 0 ? { skippedLines } : {}),
    pendingApprovals,
    pendingQuestion,
    touchedFiles,
  };
  if (responseCache && !engine.busy(id)) {
    await yieldToEventLoop();
    registerPreSerializedJson(payload);
    responseCache.set(cacheKey, { sig: responseSig, payload });
  }
  return payload;
}
