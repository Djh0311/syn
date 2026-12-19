import { z } from "zod";
import {
  DistillResult,
  type ThreadRecord,
  type ProjectRecord,
  type TouchedFile,
  type TranscriptItem,
} from "../../shared/protocol";
import type { ToolboxManager } from "../toolbox";
import { classifyUserTranscriptItem } from "../agent/userOriginPolicy";
import { DISTILL_RECEIPT_MARKER } from "./distillApply";
import { LedgerStore, localDay } from "./ledger";
import { hashContent, MarkdownStore } from "./markdownStore";
import type { WorkflowStore } from "./workflows";

/** Each call must launch a new context and select an automation-allowed entry before launch. */
export interface DistillModelRunner {
  /** Optional preflight used by trusted hosts to validate the exact entry before any paid prompt. */
  resolveEntry?(botId: "archive-distiller" | "daily-summarizer"): { entryId: string; automationAllowed?: boolean } | undefined;
  runPrompt(opts: {
    prompt: string;
    maxChars?: number;
    botId?: "archive-distiller" | "daily-summarizer";
  }): Promise<{ ok: boolean; text: string; entryId: string; modelId?: string; error?: string }>;
}

export async function runFresh(
  runner: DistillModelRunner,
  prompt: string,
  botId: "archive-distiller" | "daily-summarizer" = "archive-distiller",
) {
  const result = await runner.runPrompt({ prompt, botId });
  if (/^(?:devin|devin-cli)$/i.test(result.entryId)) throw Error("该入口未开放后台自动化");
  if (!result.ok) throw Object.assign(Error(result.error || "Model call failed"), { code: "model_call_failed" });
  return result.text;
}

export function resolveItemAuthor(item: TranscriptItem) {
  if (item.type === "assistant") {
    return { author: "ai" as const, originKind: "ai" as const, verified: true, note: "AI 助手消息" };
  }
  if (item.type === "user") {
    const origin = classifyUserTranscriptItem(item);
    if (origin?.kind === "human_direct") {
      if (origin.sourceReliability === "verified") {
        return {
          author: "user" as const,
          originKind: "user" as const,
          verified: true,
          note: "用户本人发送 (creationSource=user)",
        };
      }
      if (item.creationSource) {
        return {
          author: "automation" as const,
          originKind: "user" as const,
          verified: true,
          note: `用户原话（回溯通道：${origin.channel}，不构成桌面本人强授权）`,
        };
      }
      return {
        author: "UNKNOWN" as const,
        originKind: "user" as const,
        verified: false,
        note: "缺少 creationSource（回溯原话，标为 UNKNOWN，不猜作强授权用户原话）",
      };
    }
    if (origin?.kind === "relayed") {
      return {
        author: "automation" as const,
        originKind: "relayed" as const,
        verified: Boolean(item.creationSource),
        note: `代转消息（非用户本人原话，通道：${origin.channel}${origin.relaySource ? " · " + origin.relaySource : ""}）`,
      };
    }
    return {
      author: (item.creationSource ? "automation" : "UNKNOWN") as "automation" | "UNKNOWN",
      originKind: "automation" as const,
      verified: Boolean(item.creationSource),
      note: `非用户本人原话（来源：${item.creationSource ?? "automated"}${item.createdBy ? " · " + item.createdBy : ""}）`,
    };
  }
  return {
    author: "UNKNOWN" as const,
    originKind: "UNKNOWN" as const,
    verified: false,
    note: "缺少 creationSource，标为 UNKNOWN，不猜作用户原话",
  };
}

function projectMessage(i: TranscriptItem) {
  const resolved = resolveItemAuthor(i);
  return {
    itemId: i.itemId,
    type: i.type,
    actualAuthor: resolved.originKind,
    text: "text" in i ? i.text : "",
    createdAt: i.createdAt,
  };
}

export function segmentTranscript(items: TranscriptItem[], maxCharsPerSegment = 12000) {
  const turns: TranscriptItem[][] = [];
  for (const item of items) {
    if (item.type === "user" || !turns.length) turns.push([]);
    turns.at(-1)!.push(item);
  }
  const sizes = turns.map((t) => JSON.stringify(t.map(projectMessage)).length);
  const segments: TranscriptItem[][] = [],
    ranges: DistillResult["coverage"]["segments"] = [];
  let cursor = 0;
  while (cursor < turns.length) {
    const first = cursor === 0 ? 0 : cursor - 1;
    let size = first < cursor ? sizes[first] : 0;
    do {
      size += sizes[cursor++];
    } while (cursor < turns.length && size + sizes[cursor] <= maxCharsPerSegment);
    const part = turns.slice(first, cursor).flat();
    ranges.push({ index: segments.length, firstTurn: first + 1, lastTurn: cursor, itemIds: part.map((i) => i.itemId) });
    segments.push(part);
  }
  return {
    segments,
    coverage: { totalTurns: turns.length, segmentCount: segments.length, segments: ranges, failedSegments: [] as number[] },
  };
}

export function clipDistillText(text: string, maxChars: number): string {
  const chars = Array.from(text.trim().replace(/\s+/gu, " "));
  if (maxChars <= 0) return "";
  return chars.length <= maxChars ? chars.join("") : chars.slice(0, maxChars - 1).join("").trimEnd() + "…";
}

export type DistillInput = {
  thread: ThreadRecord;
  project: ProjectRecord;
  items: TranscriptItem[];
  touchedFiles: TouchedFile[];
  nowDate?: Date;
  transcriptComplete?: boolean;
};

const receiptSchema = DistillResult.extend({
  sourceHash: z.string().optional(),
  summary: z.string().optional(),
  inputs: z.array(z.unknown()).optional(),
});

export function materialReceipt(content: string) {
  const at = content.lastIndexOf(DISTILL_RECEIPT_MARKER);
  if (at < 0) return;
  const raw = content.slice(at + DISTILL_RECEIPT_MARKER.length).trimEnd().replace(/\n```$/, "");
  try {
    return receiptSchema.parse(JSON.parse(raw));
  } catch {
    /* Legacy note or incomplete receipt. */
  }
}

export class DistillationPipeline {
  constructor(
    readonly store: MarkdownStore,
    readonly ledger: LedgerStore,
    readonly runner: DistillModelRunner,
    readonly applyDeps?: { workflows?: WorkflowStore; toolbox?: ToolboxManager; localMachine?: string },
  ) {}

  async distillThread(input: DistillInput, _mode: "archive" | "active" = "archive", _options?: { readOnly?: boolean }) {
    const { thread, project, items, touchedFiles } = input,
      day = localDay(input.nowDate ?? new Date());
    if (project.projectId !== thread.projectId || [...items, ...touchedFiles].some((i) => i.threadId !== thread.threadId))
      throw Error("Transcript/thread mismatch");
    if (!/^[\w-]+$/.test(thread.threadId)) throw Error("Invalid thread ID");
    const lastItem = items.at(-1);
    const id = thread.threadId.slice(0, 8);
    const headerPrefix = "# 对话沉淀 " + thread.threadId + "\n";

    let fileName = `${day}-t${id}.md`;
    const localMount = this.store.getLocalDistillMountPrefix();
    const legacyPlain = `沉淀/${day}-${id}.md`;
    const legacyPrefixed = `沉淀/${day}-t${id}.md`;
    const localPlain = `${localMount}/${day}-${id}.md`;
    const localPrefixed = `${localMount}/${day}-t${id}.md`;

    const sourceHash = hashContent(
      JSON.stringify([thread, project.name, items, touchedFiles, input.transcriptComplete ?? true, null]),
    );

    // Preserve read-only access to existing historical distill receipts on disk.
    for (const candidate of [localPrefixed, localPlain, legacyPrefixed, legacyPlain]) {
      const prev = this.store.readOptional(candidate);
      if (!prev) continue;
      if (prev.startsWith(headerPrefix)) {
        const cached = materialReceipt(prev);
        if (
          cached &&
          cached.coverageStatus !== "UNKNOWN" &&
          (cached.sourceHash === sourceHash || (cached.items && cached.items.length > 0) || cached.summary !== undefined)
        ) {
          return { ...DistillResult.parse({ ...cached, relPath: candidate }), summary: cached.summary ?? "" };
        }
        if (candidate.startsWith(localMount + "/")) {
          fileName = candidate.slice(localMount.length + 1);
        }
      }
    }

    const relPath = `${localMount}/${fileName}`;
    const existingLocal = this.store.readOptional(relPath);
    if (existingLocal && !existingLocal.startsWith(headerPrefix)) {
      throw Error("Archive filename collision");
    }
    const existingLegacyCollision = this.store.readOptional(`沉淀/${fileName}`);
    if (existingLegacyCollision && !existingLegacyCollision.startsWith(headerPrefix)) {
      throw Error("Archive filename collision");
    }

    const facts = {
      linkedItemTitle: null,
      linkedItemNumber: null,
      openItems: [] as string[],
      projectName: project.name,
      startedAt: thread.createdAt,
      lastActivityAt: thread.lastActivityAt,
      endedAt: items.at(-1)?.createdAt ?? thread.lastActivityAt,
      entryId: thread.entryId,
      modelId: thread.modelId ?? null,
      touchedFiles: [...new Set(touchedFiles.map((f) => f.relPath))],
      endedWithError:
        thread.status === "error" ||
        thread.status === "load_error" ||
        lastItem?.type === "system_error" ||
        (lastItem?.type === "assistant" && lastItem.status === "error"),
      linkedItemId: null,
    };

    // v0.2.9 B1.4: retired 12k-char mechanical slicing & blind pendingConfirmation extraction.
    let totalTurns = 0;
    for (const item of items) {
      if (item.type === "user" || totalTurns === 0) totalTurns++;
    }
    const coverageStatus = input.transcriptComplete === false || !items.length ? "UNKNOWN" : "full";
    const result = DistillResult.parse({
      threadId: thread.threadId,
      relPath,
      coverageStatus,
      coverage: {
        totalTurns,
        segmentCount: 0,
        segments: [],
        failedSegments: [],
      },
      schemaVersion: 2,
      items: [],
      facts,
    });
    const summary =
      coverageStatus === "UNKNOWN"
        ? "已停用后台机械切片盲抽（对话未完整或为空）"
        : "已停用后台机械切片盲抽（不生成待确认条目）";

    return { ...result, summary };
  }
}
