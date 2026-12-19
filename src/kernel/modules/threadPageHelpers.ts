import { randomUUID } from "node:crypto";
import * as P from "../../shared/protocol";
import { sanitizeMaintenanceTranscriptItems } from "../agent/replayMaintenanceFilter";
import { classifyUserTranscriptItem, isHumanDirectTranscriptItem } from "../agent/userOriginPolicy";
import { httpError, now } from "../db";
import { yieldToEventLoop } from "../eventLoopYield";
import type { KernelContext } from "./context";

type ThreadOriginContext = Pick<P.ThreadRecord, "originKind"> &
  Partial<Pick<P.ThreadRecord, "parentThreadId" | "botId">>;

function clipTextWithNotice(text: string, maxChars: number, itemId: string): string {
  if (text.length <= maxChars) return text;
  const notice = `\n…[已截断：原文共 ${text.length} 字，可传 itemId="${itemId}" 或调大 maxChars 读取完整内容]`;
  if (maxChars > notice.length + 12) {
    return text.slice(0, maxChars - notice.length) + notice;
  }
  if (maxChars > 12) {
    return text.slice(0, maxChars - 8) + "…[已截断]";
  }
  return text.slice(0, maxChars);
}

function clipJsonField(value: unknown, maxChars: number): unknown {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    if (value.length <= maxChars) return value;
    const notice = `…[已截断：原文共 ${value.length} 字，调大 maxChars 可读全]`;
    return maxChars > notice.length + 8
      ? value.slice(0, maxChars - notice.length) + notice
      : value.slice(0, maxChars);
  }
  const serialized = JSON.stringify(value);
  if (serialized.length <= maxChars) return value;
  return {
    truncated: true,
    chars: serialized.length,
    preview: serialized.slice(0, maxChars),
    note: `工具内容已按 maxChars=${maxChars} 截断，调大 maxChars 可读全`,
  };
}

export function applyMaxCharsToItems(
  items: readonly P.TranscriptItem[],
  maxChars: number | undefined,
): P.TranscriptItem[] {
  if (maxChars === undefined) return [...items];
  return items.map((item) => {
    if (item.type === "user" || item.type === "thought") {
      if (item.text.length <= maxChars) return item;
      return { ...item, text: clipTextWithNotice(item.text, maxChars, item.itemId) };
    }
    if (item.type === "assistant") {
      const textTruncated = item.text.length > maxChars;
      let blocksChanged = false;
      const nextBlocks = item.contentBlocks?.map((block) => {
        if (block.type !== "text" || block.text.length <= maxChars) return block;
        blocksChanged = true;
        return { ...block, text: clipTextWithNotice(block.text, maxChars, item.itemId) };
      });
      if (!textTruncated && !blocksChanged) return item;
      return {
        ...item,
        ...(textTruncated ? { text: clipTextWithNotice(item.text, maxChars, item.itemId) } : {}),
        ...(nextBlocks && blocksChanged ? { contentBlocks: nextBlocks } : {}),
      };
    }
    if (item.type === "tool_call") {
      const nextInput = clipJsonField(item.rawInput, maxChars);
      const nextOutput = clipJsonField(item.rawOutput, maxChars);
      if (nextInput === item.rawInput && nextOutput === item.rawOutput) return item;
      return {
        ...item,
        ...(nextInput !== undefined ? { rawInput: nextInput as typeof item.rawInput } : {}),
        ...(nextOutput !== undefined ? { rawOutput: nextOutput as typeof item.rawOutput } : {}),
      };
    }
    if (item.type === "system_error" && item.message.length > maxChars) {
      return { ...item, message: clipTextWithNotice(item.message, maxChars, item.itemId) };
    }
    if (item.type === "subagent_notice" && item.previewText && item.previewText.length > maxChars) {
      return { ...item, previewText: clipTextWithNotice(item.previewText, maxChars, item.itemId) };
    }
    return item;
  });
}

function summarizeUserPromptForIndex(item: Extract<P.TranscriptItem, { type: "user" }>): P.UserPromptSummary {
  const folded = P.foldUserAttachmentMarkers(item.text, item.attachments, {
    userTextAuthoritative: item.userTextAuthoritative,
    createdBy: item.createdBy,
  }).trim();
  if (folded) {
    const totalChars = folded.length;
    const truncated = totalChars > 500;
    return {
      itemId: item.itemId,
      text: truncated ? folded.slice(0, 500) : folded,
      createdAt: item.createdAt,
      truncated,
      totalChars,
    };
  }
  const structured = item.attachments ?? [];
  const legacy =
    structured.length === 0 && item.userTextAuthoritative !== true
      ? P.extractLegacyAttachmentRefs(item.text)
      : [];
  const atts = structured.length > 0 ? structured : legacy;
  if (!atts.length) return { itemId: item.itemId, text: "", createdAt: item.createdAt, truncated: false, totalChars: 0 };
  const images = atts.filter(P.isImageAttachment);
  const text =
    images.length === atts.length
      ? `[图片 ×${images.length}]`
      : atts.length > 1
        ? `[附件：${P.attachmentDisplayName(atts[0])} 等 ${atts.length} 个]`
        : `[附件：${P.attachmentDisplayName(atts[0])}]`;
  return { itemId: item.itemId, text, createdAt: item.createdAt, truncated: false, totalChars: text.length };
}

export async function summarizeAllUserPromptsAsync(
  allItems: readonly P.TranscriptItem[],
  thread?: ThreadOriginContext,
): Promise<P.UserPromptSummary[]> {
  const sanitized = sanitizeMaintenanceTranscriptItems(allItems);
  const out: P.UserPromptSummary[] = [];
  let sliceStart = performance.now();
  for (let i = 0; i < sanitized.length; i++) {
    if (i > 0 && (i & 15) === 0 && performance.now() - sliceStart >= 4) {
      await yieldToEventLoop();
      sliceStart = performance.now();
    }
    const item = sanitized[i]!;
    if (
      isHumanDirectTranscriptItem(item, {
        thread,
        prevItem: i > 0 ? sanitized[i - 1] ?? null : null,
        itemIndex: i,
      })
    ) {
      out.push(summarizeUserPromptForIndex(item));
    }
  }
  return out;
}

export async function computePrefixDigestAsync(
  all: readonly P.TranscriptItem[],
  start: number,
  checkpoints: Map<number, string>,
): Promise<string> {
  if (start <= 0) return P.computeTranscriptDigest([]);
  const existing = checkpoints.get(start);
  if (existing) return existing;
  let pos = 0;
  let acc = checkpoints.get(0);
  if (!acc) {
    acc = P.computeTranscriptDigest([]);
    checkpoints.set(0, acc);
  }
  for (let cand = start - (start % 4); cand > 0; cand -= 4) {
    const hit = checkpoints.get(cand);
    if (hit) {
      pos = cand;
      acc = hit;
      break;
    }
  }
  let sliceStart = performance.now();
  while (pos < start) {
    const stepEnd = Math.min(start, pos + 4);
    acc = P.extendTranscriptDigest(acc, all.slice(pos, stepEnd));
    pos = stepEnd;
    if (pos % 4 === 0 || pos === start) checkpoints.set(pos, acc);
    if (pos < start && performance.now() - sliceStart >= 4) {
      await yieldToEventLoop();
      sliceStart = performance.now();
    }
  }
  return acc;
}

export function threadPage(
  all: P.TranscriptItem[],
  params: URLSearchParams,
  prefixDigestCache?: Map<string, string>,
  thread?: ThreadOriginContext,
) {
  const itemId = params.get("itemId");
  const aroundRaw = params.get("around");
  const userOnlyRaw = params.get("userOnly");
  const anchorItemId = params.get("anchorItemId");
  const maxCharsRaw = params.get("maxChars");
  if (
    (itemId !== null && !itemId.trim()) ||
    (aroundRaw !== null && (!/^\d+$/.test(aroundRaw) || Number(aroundRaw) > 30)) ||
    (userOnlyRaw !== null && !["0", "1", "true", "false"].includes(userOnlyRaw)) ||
    (maxCharsRaw !== null && (!/^[1-9]\d*$/.test(maxCharsRaw) || !Number.isSafeInteger(Number(maxCharsRaw))))
  ) {
    throw httpError(400, "Invalid thread page");
  }
  const userOnly = userOnlyRaw === "1" || userOnlyRaw === "true";
  const around = aroundRaw !== null ? Number(aroundRaw) : 2;
  const maxChars = maxCharsRaw !== null ? Number(maxCharsRaw) : undefined;
  const classifyAt = (item: P.TranscriptItem, itemIndex: number) =>
    classifyUserTranscriptItem(item, {
      thread,
      prevItem: itemIndex > 0 ? all[itemIndex - 1] ?? null : null,
      itemIndex,
      isLiveInboundTurn: false,
    });
  const shouldProjectUserOrigin = thread !== undefined;
  const projectSlice = (slice: readonly P.TranscriptItem[], baseIndex: number): P.TranscriptItem[] =>
    slice.map((item, offset) => {
      if (item.type !== "user") return item;
      const userOrigin = classifyAt(item, baseIndex + offset) ?? undefined;
      return userOrigin ? { ...item, userOrigin } : item;
    });

  if (itemId !== null) {
    if (!userOnly) {
      const idx = all.findIndex((item) => item.itemId === itemId);
      if (idx < 0) {
        return {
          items: [] as P.TranscriptItem[],
          totalItems: all.length,
          hasMoreBefore: false,
          anchorPresent: false,
        };
      }
      const start = Math.max(0, idx - around);
      const end = Math.min(all.length, idx + around + 1);
      const slice = all.slice(start, end);
      const items = applyMaxCharsToItems(
        shouldProjectUserOrigin ? projectSlice(slice, start) : slice,
        maxChars,
      );
      return {
        items,
        totalItems: all.length,
        hasMoreBefore: start > 0,
        ...(items[0] ? { oldestItemId: items[0].itemId } : {}),
        anchorPresent: true,
      };
    }

    const humanItems: P.TranscriptItem[] = [];
    const humanAndRelayed: P.TranscriptItem[] = [];
    for (let i = 0; i < all.length; i++) {
      const item = all[i]!;
      if (item.type !== "user") continue;
      const origin = classifyAt(item, i);
      if (origin?.kind === "human_direct") {
        const projected = { ...item, userOrigin: origin };
        humanItems.push(projected);
        humanAndRelayed.push(projected);
      } else if (origin?.kind === "relayed") {
        humanAndRelayed.push({ ...item, userOrigin: origin });
      }
    }
    const humanIdx = humanItems.findIndex((item) => item.itemId === itemId);
    const source = humanIdx >= 0 ? humanItems : humanAndRelayed;
    const idx = humanIdx >= 0 ? humanIdx : humanAndRelayed.findIndex((item) => item.itemId === itemId);
    if (idx < 0) {
      return {
        items: [] as P.TranscriptItem[],
        totalItems: all.length,
        hasMoreBefore: false,
        anchorPresent: false,
      };
    }
    const start = Math.max(0, idx - around);
    const end = Math.min(source.length, idx + around + 1);
    const items = applyMaxCharsToItems(source.slice(start, end), maxChars);
    return {
      items,
      totalItems: all.length,
      hasMoreBefore: start > 0,
      ...(items[0] ? { oldestItemId: items[0].itemId } : {}),
      anchorPresent: true,
    };
  }
  if (userOnly) {
    const humanRaw: P.TranscriptItem[] = [];
    const relayedRaw: P.TranscriptItem[] = [];
    for (let i = 0; i < all.length; i++) {
      const item = all[i]!;
      if (item.type !== "user") continue;
      const origin = classifyAt(item, i);
      if (origin?.kind === "human_direct") {
        humanRaw.push({ ...item, userOrigin: origin });
      } else if (origin?.kind === "relayed") {
        relayedRaw.push({ ...item, userOrigin: origin });
      }
    }
    const items = applyMaxCharsToItems(humanRaw, maxChars);
    const relayedItems = applyMaxCharsToItems(relayedRaw, maxChars);
    const anchorPresent = anchorItemId ? all.some((item) => item.itemId === anchorItemId) : undefined;
    return {
      items,
      relayedItems,
      totalItems: all.length,
      hasMoreBefore: false,
      ...(items[0] ? { oldestItemId: items[0].itemId } : {}),
      ...(anchorPresent !== undefined ? { anchorPresent } : {}),
    };
  }
  const tail = params.get("tail");
  const before = params.get("beforeItemId");
  if (
    (before !== null && tail === null) ||
    (tail !== null && (!/^[1-9]\d*$/.test(tail) || !Number.isSafeInteger(Number(tail))))
  ) {
    throw httpError(400, "Invalid thread page");
  }
  const end = before === null ? all.length : all.findIndex((item) => item.itemId === before);
  if (end < 0) throw httpError(409, "消息游标已失效");
  const start = tail === null ? 0 : Math.max(0, end - Number(tail));
  const rawItems = tail === null ? all : all.slice(start, end);
  const items = applyMaxCharsToItems(
    shouldProjectUserOrigin ? projectSlice(rawItems, start) : rawItems,
    maxChars,
  );
  const anchorPresent = anchorItemId ? all.some((item) => item.itemId === anchorItemId) : undefined;
  let prefixDigest: string | undefined;
  if (tail !== null) {
    const digestKey = `${all.length}:${start}`;
    prefixDigest = prefixDigestCache?.get(digestKey);
    if (!prefixDigest) {
      prefixDigest = P.computeTranscriptDigest(all.slice(0, start));
      prefixDigestCache?.set(digestKey, prefixDigest);
    }
  }
  return tail === null
    ? { items }
    : {
        items,
        totalItems: all.length,
        hasMoreBefore: start > 0,
        oldestItemId: items[0]?.itemId,
        prefixDigest: prefixDigest!,
        ...(anchorPresent !== undefined ? { anchorPresent } : {}),
      };
}

export function emitSubagentDrawerNotice(
  ctx: KernelContext,
  targetThreadId: string,
  parsed: Pick<P.SendMessageRequest, "text" | "drawerRootThreadId">,
): void {
  const latestChild = ctx.db.thread(targetThreadId);
  const metaThreads = ctx.engine.meta.read().threads ?? {};
  const chain: string[] = [];
  const visited = new Set<string>([targetThreadId]);
  let cur: string | undefined | null = metaThreads[targetThreadId]?.parentThreadId ?? latestChild.parentThreadId;
  while (cur && !visited.has(cur) && chain.length < 16) {
    visited.add(cur);
    chain.push(cur);
    cur = metaThreads[cur]?.parentThreadId;
  }
  if (!chain.length) return;

  const selectThreadOrigin = ctx.db.sql.prepare("SELECT origin_kind FROM threads WHERE thread_id=?");
  const isEligibleNoticeTarget = (candidateId: string): boolean => {
    const row = selectThreadOrigin.get(candidateId) as { origin_kind?: string } | undefined;
    return Boolean(row && row.origin_kind !== "bot");
  };

  let noticeThreadId: string | undefined;
  if (
    parsed.drawerRootThreadId &&
    chain.includes(parsed.drawerRootThreadId) &&
    isEligibleNoticeTarget(parsed.drawerRootThreadId)
  ) {
    noticeThreadId = parsed.drawerRootThreadId;
  } else {
    for (let i = chain.length - 1; i >= 0; i--) {
      const candidate = chain[i]!;
      if (isEligibleNoticeTarget(candidate)) {
        noticeThreadId = candidate;
        break;
      }
    }
    if (!noticeThreadId) {
      const directParent = chain[0]!;
      if (selectThreadOrigin.get(directParent)) noticeThreadId = directParent;
    }
  }
  if (!noticeThreadId) return;

  const previewText = parsed.text.trim().slice(0, 120);
  const item: P.TranscriptItem = {
    itemId: randomUUID(),
    threadId: noticeThreadId,
    createdAt: now(),
    type: "subagent_notice",
    subagentThreadId: targetThreadId,
    subagentTitle: latestChild.title || "子代理",
    ...(previewText ? { previewText } : {}),
  };
  ctx.store.append(item);
  ctx.bus.emit({ type: "transcript-item", item });
}
