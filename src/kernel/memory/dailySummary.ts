import { evaluateResolvedProjectSensitivity } from "../gateway/modelEnablementGuard";
import path from "node:path";
import { z } from "zod";
import { readModuleJson, writeModuleJson } from "../../infra/gateway/moduleStorage";
import type { BotDoneEntry, BotMemoryStoreApi } from "../../shared/contracts/botMemory";
import {
  DistillResult,
  type DistillMaterialItem,
  type ProjectRecord,
  type ThreadRecord,
  type TouchedFile,
  type TranscriptItem,
} from "../../shared/protocol";
import { clipDistillText, DistillationPipeline, type DistillModelRunner, materialReceipt, runFresh } from "./distiller";
import { classifyUserTranscriptItem, isHumanDirectTranscriptItem } from "../agent/userOriginPolicy";
import { localDay } from "./ledger";
import { hashContent } from "./markdownStore";

export const DEFAULT_MAX_DETECTIVE_CALLS_PER_DAY = 6;
export const DEFAULT_DETECTIVE_CHAR_THRESHOLD = 12_000;
export const DEFAULT_DETECTIVE_TURN_THRESHOLD = 16;
const LONG_CLIP_MIN_CHARS = 4_000;
const DETECTIVE_EXCERPT_MAX_CHARS = 12_000;
const DETECTIVE_RETENTION_DAYS = 14;
const DETECTIVE_STATE_FILE = "daily-detective-state.json";
const RETIRED_PLACEHOLDER_PREFIX = "已停用后台机械切片盲抽";

const DetectiveDayStateSchema = z.object({
  usedCalls: z.number().int().nonnegative(),
  cache: z.record(z.string(), z.string()),
});
type DetectiveDayState = z.infer<typeof DetectiveDayStateSchema>;
const DetectiveStateFileSchema = z.record(z.string().regex(/^\d{4}-\d{2}-\d{2}$/), DetectiveDayStateSchema);

type MaybePromise<T> = T | Promise<T>;

export interface DailySummaryOptions {
  dataDir?: string;
  botMemoryStore?: BotMemoryStoreApi;
  detectiveRunner?: DistillModelRunner;
  maxDetectiveCallsPerDay?: number;
  detectiveCharThreshold?: number;
  detectiveTurnThreshold?: number;
}

export interface DailyInput {
  threads: ThreadRecord[];
  projects: ProjectRecord[];
  isSubagent?: (threadId: string) => boolean;
  readTranscript: (threadId: string) => MaybePromise<TranscriptItem[] | { items: TranscriptItem[]; complete: boolean }>;
  readTouchedFiles: (threadId: string) => MaybePromise<TouchedFile[]>;
  nowDate?: Date;
  day?: string;
  dataDir?: string;
  botMemoryStore?: BotMemoryStoreApi;
  detectiveRunner?: DistillModelRunner;
  maxDetectiveCallsPerDay?: number;
  detectiveCharThreshold?: number;
  detectiveTurnThreshold?: number;
}

type DailyReportRow = {
  time: string;
  text: string;
  unknown: boolean;
  schemaVersion?: number;
  items?: DistillMaterialItem[];
};

interface DailyMergeMeta {
  doneReused: number;
  subagentDoneReused: number;
  zeroTokenMerged: number;
  detectiveCalls: number;
  detectiveFallback: number;
  botMemories: Array<{ botId: string; content: string; bytes: number }>;
}

const KIND_LABELS: Record<DistillMaterialItem["kind"], string> = {
  kb: "知识库沉淀",
  workflow: "工作流沉淀",
  tool_or_service: "工具与远端服务候选",
};

const STATUS_LABELS: Record<DistillMaterialItem["resolution"]["status"], string> = {
  auto_applied: "已自动沉淀",
  confirmed: "已确认",
  pending_confirmation: "待确认",
  ignored: "已忽略",
  legacy: "旧格式",
};

function hasCompleteEvidence(record: DistillResult): boolean {
  if (!record.items?.length) return true;
  return record.items.every((item) => item.evidence.anchors.length > 0 && item.evidence.sourceItemIds.length > 0);
}

function extractSummaryLine(rawText: string): string {
  if (!rawText.includes("\n")) return rawText.trim();
  const titleMatch = /^#\s+对话沉淀\s+(\S+)/m.exec(rawText);
  const summarySection = rawText.split(/^##\s+摘要\s*$/m)[1];
  const summaryLine = summarySection
    ? summarySection
        .split(/^##\s+/m)[0]
        .trim()
        .split(/\r?\n/)[0]
        ?.trim()
    : undefined;
  if (titleMatch && summaryLine) return `${titleMatch[1]}：${summaryLine}`;
  return rawText.trim().split(/\r?\n/)[0]?.trim() || rawText.trim();
}

function formatBotMemoryHighlights(botMemories: DailyMergeMeta["botMemories"]): string[] {
  if (!botMemories.length) return [];
  return [
    "",
    "## 助手薄记忆要点",
    ...botMemories.map((m) => `- **${m.botId}**（${m.bytes} B）：${clipDistillText(m.content, 240)}`),
  ];
}

function buildDeterministicV2Summary(rows: DailyReportRow[], meta: DailyMergeMeta): string {
  const seenItems = new Map<string, DistillMaterialItem>();
  for (const row of rows) {
    for (const item of row.items ?? []) {
      const prev = seenItems.get(item.itemId);
      const prevTs = prev ? Date.parse(prev.resolution.updatedAt) || 0 : -1;
      const nextTs = Date.parse(item.resolution.updatedAt) || 0;
      if (!prev || nextTs > prevTs) seenItems.set(item.itemId, item);
    }
  }
  const allItems = [...seenItems.values()];
  const progressLines = rows.map(
    (r) => `- ${r.time} ${r.unknown ? "[UNKNOWN] " : ""}${extractSummaryLine(r.text)}`,
  );
  const subagentNote = meta.subagentDoneReused > 0 ? `（含子代理完工 ${meta.subagentDoneReused} 条）` : "";
  const fallbackNote = meta.detectiveFallback > 0 ? `（上限或异常降级 ${meta.detectiveFallback} 条）` : "";
  const parts: string[] = [
    `今日共整理 ${rows.length} 个对话，沉淀 ${allItems.length} 条结构化素材（已自动沉淀 ${allItems.filter((i) => i.resolution.status === "auto_applied").length} / 待确认 ${allItems.filter((i) => i.resolution.status === "pending_confirmation").length} / 已确认 ${allItems.filter((i) => i.resolution.status === "confirmed").length} / 已忽略 ${allItems.filter((i) => i.resolution.status === "ignored").length}）。`,
    `归并统计：done.md 复用 ${meta.doneReused} 条${subagentNote} / 0 Token 确定性归并 ${meta.zeroTokenMerged} 条 / 只读侦探调用 ${meta.detectiveCalls} 次${fallbackNote}。`,
    "",
    "### 按时间进展",
    ...progressLines,
    ...formatBotMemoryHighlights(meta.botMemories),
  ];
  if (allItems.length > 0) {
    parts.push("", "## 三类归档素材");
    for (const kind of ["kb", "workflow", "tool_or_service"] as const) {
      const group = allItems.filter((item) => item.kind === kind);
      if (!group.length) continue;
      parts.push("", `### ${KIND_LABELS[kind]}`);
      for (const item of group) {
        parts.push(`- [${STATUS_LABELS[item.resolution.status]}] **${item.title}**：${item.detail}`);
      }
    }
  }
  return parts.join("\n").trim();
}

function itemTextLength(item: TranscriptItem): number {
  if ("text" in item && typeof item.text === "string") return item.text.length;
  if ("message" in item && typeof item.message === "string") return item.message.length;
  return 0;
}

function measureTranscript(items: TranscriptItem[], charThreshold: number): {
  charCount: number;
  turnCount: number;
  longClip: boolean;
} {
  let charCount = 0;
  let turnCount = 0;
  let longClip = false;
  const clipFloor = Math.min(LONG_CLIP_MIN_CHARS, charThreshold);
  for (const item of items) {
    const len = itemTextLength(item);
    charCount += len;
    if (item.type === "user" || turnCount === 0) turnCount++;
    if (
      item.type === "user" &&
      len >= clipFloor &&
      /剪藏|web[\s_-]?clip|正文摘录|全文剪藏/i.test(item.text)
    ) {
      longClip = true;
    }
  }
  return { charCount, turnCount, longClip };
}

function extractLastSentence(text: string, maxChars = 140): string {
  const normalized = text.trim();
  if (!normalized) return "";
  if (Array.from(normalized).length <= maxChars) return clipDistillText(normalized, maxChars);
  const segments = normalized
    .split(/[\r\n]+|(?<=[。！？.!?])\s*/u)
    .map((s) => s.trim())
    .filter(Boolean);
  const tail = segments.at(-1) ?? normalized;
  return clipDistillText(tail, maxChars);
}

function buildDeterministicTranscriptSummary(
  thread: ThreadRecord,
  items: TranscriptItem[],
  touchedFiles: TouchedFile[],
): string {
  const uniqueFiles = new Set(touchedFiles.map((f) => f.relPath)).size;
  if (!items.length) {
    return `${thread.title}：空对话（0 条消息，改动 ${uniqueFiles} 个文件）`;
  }
  const userItems = items.filter(
    (i, idx): i is Extract<TranscriptItem, { type: "user" }> =>
      isHumanDirectTranscriptItem(i, {
        thread,
        prevItem: idx > 0 ? items[idx - 1] ?? null : null,
        itemIndex: idx,
      }) && Boolean(i.text.trim()),
  );
  const firstUser = userItems[0] ? clipDistillText(userItems[0].text, 80) : "";
  const lastUser = userItems.length > 1 ? clipDistillText(userItems[userItems.length - 1].text, 60) : "";
  const lastAssistantItem = [...items]
    .reverse()
    .find((i): i is Extract<TranscriptItem, { type: "assistant" }> => i.type === "assistant" && Boolean(i.text.trim()));
  const lastConclusion = lastAssistantItem ? extractLastSentence(lastAssistantItem.text, 140) : "";

  const segments: string[] = [];
  if (firstUser) {
    segments.push(
      lastUser && lastUser !== firstUser ? `意图：${firstUser} → ${lastUser}` : `意图：${firstUser}`,
    );
  }
  if (lastConclusion) {
    segments.push(`结论：${lastConclusion}`);
  } else if (!firstUser) {
    segments.push("仅包含系统/工具记录");
  }
  if (uniqueFiles > 0) {
    segments.push(`改动 ${uniqueFiles} 个文件`);
  }
  return `${thread.title}：${segments.join("；")}`;
}

function formatDoneEntrySummary(doneEntry: BotDoneEntry, fallbackTitle: string): string {
  const statusLabel =
    doneEntry.status === "ok" ? "已完成" : doneEntry.status === "error" ? "出错" : "已取消";
  const sourceTag = doneEntry.source === "subagent" ? "[子代理完工]" : "[助手完工]";
  const title = (doneEntry.title || fallbackTitle).trim();
  const conclusion = doneEntry.conclusion.trim() || statusLabel;
  const filesPart = doneEntry.touchedFilesCount > 0 ? `（改动 ${doneEntry.touchedFilesCount} 个文件）` : "";
  return `${title}：${sourceTag}[${statusLabel}] ${conclusion}${filesPart}`;
}

function buildDetectivePrompt(
  thread: ThreadRecord,
  project: ProjectRecord,
  items: TranscriptItem[],
  touchedFiles: TouchedFile[],
  metrics: { charCount: number; turnCount: number },
): string {
  const lines: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.type === "user") {
      const origin = classifyUserTranscriptItem(item, {
        thread,
        prevItem: i > 0 ? items[i - 1] ?? null : null,
        itemIndex: i,
      });
      if (origin?.kind === "human_direct") {
        lines.push(`[用户] ${clipDistillText(item.text, 600)}`);
      } else if (origin?.kind === "relayed") {
        lines.push(`[代转] ${clipDistillText(item.text, 600)}`);
      }
    } else if (item.type === "assistant") {
      lines.push(`[助手] ${clipDistillText(item.text, 800)}`);
    } else if (item.type === "system_error") {
      lines.push(`[错误] ${clipDistillText(item.message, 300)}`);
    }
  }
  const joined = lines.join("\n");
  const excerpt =
    joined.length <= DETECTIVE_EXCERPT_MAX_CHARS
      ? joined
      : `${joined.slice(0, DETECTIVE_EXCERPT_MAX_CHARS / 2)}\n...(中间略)...\n${joined.slice(-(DETECTIVE_EXCERPT_MAX_CHARS / 2))}`;
  const uniqueFiles = [...new Set(touchedFiles.map((f) => f.relPath))];
  return [
    "你是只读对话侦探，只提炼客观进展，禁止编造或修改任何文件。",
    `项目：${project.name}｜标题：${thread.title}｜轮次：${metrics.turnCount}｜字符数：${metrics.charCount}｜改动文件：${uniqueFiles.length}`,
    uniqueFiles.length ? `涉及文件（前10）：${uniqueFiles.slice(0, 10).join(", ")}` : "",
    "请用 1–3 句简洁中文总结：核心诉求、关键结论/决定、遗留事项或报错（仅输出纯文本摘要）。",
    "--- 对话节选 ---",
    excerpt,
  ]
    .filter(Boolean)
    .join("\n");
}

function pruneDetectiveState(
  stateMap: Record<string, DetectiveDayState>,
  keepDay: string,
): Record<string, DetectiveDayState> {
  const days = Object.keys(stateMap).sort();
  if (days.length <= DETECTIVE_RETENTION_DAYS) return stateMap;
  const kept = new Set(days.slice(-DETECTIVE_RETENTION_DAYS));
  kept.add(keepDay);
  if (kept.size > DETECTIVE_RETENTION_DAYS) {
    for (const d of days) {
      if (d !== keepDay) {
        kept.delete(d);
        if (kept.size <= DETECTIVE_RETENTION_DAYS) break;
      }
    }
  }
  const next: Record<string, DetectiveDayState> = {};
  for (const d of [...kept].sort()) next[d] = stateMap[d];
  return next;
}

const detectiveQuotaLocks = new Map<string, Promise<void>>();

async function withDetectiveQuotaLock<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
  const prev = detectiveQuotaLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const chain = prev.then(() => current);
  detectiveQuotaLocks.set(key, chain);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (detectiveQuotaLocks.get(key) === chain) detectiveQuotaLocks.delete(key);
  }
}

export class DailySummaryService {
  private readonly inMemoryDetectiveState = new Map<string, DetectiveDayState>();

  constructor(
    readonly pipeline: DistillationPipeline,
    readonly opts?: DailySummaryOptions,
  ) {}

  private quotaLockKey(dataDir: string | undefined): string {
    return dataDir ? path.resolve(dataDir) : "__memory__";
  }

  private readLedgerFresh(
    dataDir: string | undefined,
  ): { ok: true; stateMap: Record<string, DetectiveDayState> } | { ok: false } {
    if (dataDir) {
      try {
        const stateMap = readModuleJson(dataDir, "memory", DETECTIVE_STATE_FILE, DetectiveStateFileSchema) ?? {};
        return { ok: true, stateMap };
      } catch (err) {
        if (err instanceof Error && err.message.includes("符号链接")) throw err;
        console.warn("读取每日侦探配额账本失败，已按安全降级跳过侦探调用:", err);
        return { ok: false };
      }
    }
    const stateMap: Record<string, DetectiveDayState> = {};
    for (const [k, v] of this.inMemoryDetectiveState.entries()) {
      stateMap[k] = { usedCalls: v.usedCalls, cache: { ...v.cache } };
    }
    return { ok: true, stateMap };
  }

  private writeLedger(
    dataDir: string | undefined,
    quotaDay: string,
    stateMap: Record<string, DetectiveDayState>,
  ): void {
    const pruned = pruneDetectiveState(stateMap, quotaDay);
    if (dataDir) {
      writeModuleJson(dataDir, "memory", DETECTIVE_STATE_FILE, pruned);
    } else {
      this.inMemoryDetectiveState.clear();
      for (const [k, v] of Object.entries(pruned)) {
        this.inMemoryDetectiveState.set(k, v);
      }
    }
  }

  private async reserveDetectiveSlot(
    dataDir: string | undefined,
    quotaDay: string,
    cacheKey: string,
    maxDetectiveCalls: number,
  ): Promise<{ kind: "cached"; text: string } | { kind: "reserved" } | { kind: "exhausted" } | { kind: "corrupt" }> {
    return withDetectiveQuotaLock(this.quotaLockKey(dataDir), () => {
      const ledger = this.readLedgerFresh(dataDir);
      if (!ledger.ok) return { kind: "corrupt" as const };
      const { stateMap } = ledger;
      for (const bucket of Object.values(stateMap)) {
        if (bucket.cache[cacheKey]) return { kind: "cached" as const, text: bucket.cache[cacheKey] };
      }
      const existing = stateMap[quotaDay];
      const dayState: DetectiveDayState = existing
        ? { usedCalls: existing.usedCalls, cache: { ...existing.cache } }
        : { usedCalls: 0, cache: {} };
      if (dayState.usedCalls >= maxDetectiveCalls) return { kind: "exhausted" as const };
      dayState.usedCalls += 1;
      stateMap[quotaDay] = dayState;
      this.writeLedger(dataDir, quotaDay, stateMap);
      return { kind: "reserved" as const };
    });
  }

  private async recordDetectiveCache(
    dataDir: string | undefined,
    quotaDay: string,
    cacheKey: string,
    detectiveText: string,
  ): Promise<void> {
    await withDetectiveQuotaLock(this.quotaLockKey(dataDir), () => {
      const ledger = this.readLedgerFresh(dataDir);
      if (!ledger.ok) return;
      const { stateMap } = ledger;
      const existing = stateMap[quotaDay];
      const dayState: DetectiveDayState = existing
        ? { usedCalls: existing.usedCalls, cache: { ...existing.cache } }
        : { usedCalls: 0, cache: {} };
      dayState.cache[cacheKey] = detectiveText;
      stateMap[quotaDay] = dayState;
      this.writeLedger(dataDir, quotaDay, stateMap);
    });
  }

  async runDailySummary({
    threads,
    projects,
    isSubagent,
    readTranscript,
    readTouchedFiles,
    nowDate,
    day: explicitDay,
    dataDir: explicitDataDir,
    botMemoryStore: explicitStore,
    detectiveRunner: explicitRunner,
    maxDetectiveCallsPerDay,
    detectiveCharThreshold,
    detectiveTurnThreshold,
  }: DailyInput) {
    const baseNow = nowDate ?? new Date();
    const yesterday = new Date(baseNow.getFullYear(), baseNow.getMonth(), baseNow.getDate() - 1);
    const day = explicitDay ?? localDay(yesterday);
    const getQuotaDay = () => localDay(nowDate ?? new Date());
    const { store, runner } = this.pipeline;
    const dataDir = explicitDataDir ?? this.opts?.dataDir;
    const detectiveRunner = explicitRunner ?? this.opts?.detectiveRunner ?? runner;
    const memoryStore = explicitStore ?? this.opts?.botMemoryStore;
    const maxDetectiveCalls = Math.max(
      0,
      maxDetectiveCallsPerDay ?? this.opts?.maxDetectiveCallsPerDay ?? DEFAULT_MAX_DETECTIVE_CALLS_PER_DAY,
    );
    const charThreshold = Math.max(
      1,
      detectiveCharThreshold ?? this.opts?.detectiveCharThreshold ?? DEFAULT_DETECTIVE_CHAR_THRESHOLD,
    );
    const turnThreshold = Math.max(
      1,
      detectiveTurnThreshold ?? this.opts?.detectiveTurnThreshold ?? DEFAULT_DETECTIVE_TURN_THRESHOLD,
    );

    const reports = new Map<string, DailyReportRow>();
    const archived = new Map<string, DistillResult>();
    const coveredThreadIds = new Set<string>();
    const threadTitleMap = new Map(threads.map((t) => [t.threadId, t.title]));
    const botMemories: DailyMergeMeta["botMemories"] = [];
    const meta: DailyMergeMeta = {
      doneReused: 0,
      subagentDoneReused: 0,
      zeroTokenMerged: 0,
      detectiveCalls: 0,
      detectiveFallback: 0,
      botMemories,
    };

    if (memoryStore) {
      for (const botId of memoryStore.listBotIds()) {
        const doneLog = memoryStore.readDoneLog(botId, { day });
        doneLog.entries.forEach((entry, index) => {
          coveredThreadIds.add(entry.threadId);
          const fallbackTitle = threadTitleMap.get(entry.threadId) ?? entry.threadId;
          reports.set(`done:${botId}:${entry.threadId}:${entry.timestamp}:${index}`, {
            time: entry.timestamp || baseNow.toISOString(),
            text: formatDoneEntrySummary(entry, fallbackTitle),
            unknown: false,
            schemaVersion: 2,
          });
          meta.doneReused++;
          if (entry.source === "subagent") meta.subagentDoneReused++;
        });
        const memDoc = memoryStore.readMemory(botId);
        if (memDoc.content.trim()) {
          botMemories.push({
            botId,
            content: memDoc.content.trim(),
            bytes: memDoc.bytes,
          });
        }
      }
    }

    const isTodayDistillDoc = (p: string) =>
      p.startsWith("本机沉淀/" + day + "-") ||
      p.startsWith("本机沉淀-本机/" + day + "-") ||
      p.startsWith("沉淀/" + day + "-");

    for (const doc of store.listDistillDocs()) {
      const record = materialReceipt(doc.content);
      if (record && !archived.has(record.threadId)) {
        archived.set(record.threadId, record);
      }
      if (isTodayDistillDoc(doc.relPath)) {
        const key = record?.threadId ?? doc.relPath;
        if (record && coveredThreadIds.has(record.threadId) && !(record.items?.length)) continue;
        if (!reports.has(key)) {
          reports.set(key, {
            time: record?.facts.endedAt ?? doc.updatedAt,
            text: doc.content.split("覆盖清单与程序事实")[0].trim(),
            unknown: !record || record.coverageStatus === "UNKNOWN",
            schemaVersion: record?.schemaVersion,
            items: record?.items,
          });
        }
      }
    }

    const sorted = threads
      .filter(
        (t) =>
          t.originKind !== "room" &&
          t.botId !== "archive-distiller" &&
          t.botId !== "daily-summarizer" &&
          !isSubagent?.(t.threadId) &&
          !(t as { parentThreadId?: string | null }).parentThreadId,
      )
      .sort((a, b) => Date.parse(a.lastActivityAt) - Date.parse(b.lastActivityAt));

    for (const mode of ["archive", "active"] as const) {
      for (const thread of sorted) {
        if (localDay(new Date(thread.lastActivityAt)) !== day) continue;
        if (mode === "archive" ? !thread.archived : thread.archived) continue;
        if (coveredThreadIds.has(thread.threadId)) continue;

        const saved = archived.get(thread.threadId);
        const savedTs = saved ? Date.parse(saved.facts.lastActivityAt ?? saved.facts.endedAt) : NaN;
        const threadTs = Date.parse(thread.lastActivityAt);
        const upToDate = !!saved && Number.isFinite(savedTs) && Number.isFinite(threadTs) && savedTs >= threadTs;
        const reusable =
          !!saved &&
          upToDate &&
          saved.coverageStatus !== "UNKNOWN" &&
          (saved.coverage.failedSegments?.length ?? 0) === 0 &&
          hasCompleteEvidence(saved) &&
          (thread.archived || saved.schemaVersion === 2);
        if (reusable) continue;

        try {
          const project = projects.find((p) => p.projectId === thread.projectId);
          if (!project) throw Error("Missing project");
          const transcript = await readTranscript(thread.threadId);
          const items = Array.isArray(transcript) ? transcript : transcript.items;
          const touchedFiles = await readTouchedFiles(thread.threadId);
          const result = await this.pipeline.distillThread(
            {
              project,
              thread,
              items,
              transcriptComplete:
                (Array.isArray(transcript) || transcript.complete) &&
                items.filter((i) => i.type === "assistant").at(-1)?.status !== "streaming",
              touchedFiles,
              nowDate,
            },
            mode,
            { readOnly: true },
          );

          const hasSavedReceiptSummary =
            (result.items?.length ?? 0) > 0 ||
            (Boolean(result.summary.trim()) && !result.summary.startsWith(RETIRED_PLACEHOLDER_PREFIX));
          if (hasSavedReceiptSummary) {
            reports.set(thread.threadId, {
              time: result.facts.endedAt,
              text: thread.title + "：" + result.summary,
              unknown: result.coverageStatus === "UNKNOWN",
              schemaVersion: result.schemaVersion,
              items: result.items,
            });
            continue;
          }

          const metrics = measureTranscript(items, charThreshold);
          const needsDetective =
            items.length > 0 &&
            (metrics.charCount >= charThreshold || metrics.turnCount >= turnThreshold || metrics.longClip);

          let rowText = buildDeterministicTranscriptSummary(thread, items, touchedFiles);
          if (!needsDetective) {
            meta.zeroTokenMerged++;
          } else {
            const materialHash = `${day}:${thread.threadId}:${hashContent(
              JSON.stringify({
                projectName: project.name,
                title: thread.title,
                items,
                touchedFiles,
              }),
            )}`;
            const quotaDay = getQuotaDay();
            const slot = await this.reserveDetectiveSlot(dataDir, quotaDay, materialHash, maxDetectiveCalls);
            if (slot.kind === "cached") {
              meta.zeroTokenMerged++;
              rowText = `${thread.title}：${clipDistillText(slot.text, 400)}`;
            } else if (slot.kind === "reserved") {
              meta.detectiveCalls++;
              try {
                const prompt = buildDetectivePrompt(thread, project, items, touchedFiles, metrics);
                const { sensitive } = evaluateResolvedProjectSensitivity({
                  projectName: project.name, projectCwd: project.cwd, kbDir: store.kbDir,
                });
                const detectiveText = (await runFresh({
                  runPrompt(input) {
                    const request = { ...input, sensitiveProject: sensitive };
                    return detectiveRunner.runPrompt(request);
                  },
                }, prompt, "archive-distiller")).trim();
                if (!detectiveText) throw Error("Empty detective summary");
                await this.recordDetectiveCache(dataDir, quotaDay, materialHash, detectiveText);
                rowText = `${thread.title}：${clipDistillText(detectiveText, 400)}`;
              } catch (detectiveErr) {
                console.warn("只读侦探提炼失败，降级确定性摘要:", detectiveErr);
                meta.detectiveFallback++;
                rowText = `${rowText} [侦探提炼失败，已降级确定性摘要]`;
              }
            } else if (slot.kind === "corrupt") {
              meta.detectiveFallback++;
              rowText = `${rowText} [侦探配额账本不可读，已降级确定性摘要]`;
            } else {
              meta.detectiveFallback++;
              rowText = `${rowText} [已达今日侦探上限，已降级确定性摘要]`;
            }
          }

          reports.set(thread.threadId, {
            time: result.facts.endedAt,
            text: rowText,
            unknown: result.coverageStatus === "UNKNOWN",
            schemaVersion: 2,
            items: result.items,
          });
        } catch (error) {
          reports.set(thread.threadId, {
            time: thread.lastActivityAt,
            text: thread.title + " · UNKNOWN · " + String(error),
            unknown: true,
            schemaVersion: 2,
          });
        }
      }
    }

    const rows = [...reports.values()].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    const evidence = rows.map((r) => "- " + r.time + " " + (r.unknown ? "UNKNOWN · " : "") + r.text).join("\n");
    let unknown = rows.some((r) => r.unknown);
    let summary = ["当天没有待总结的对话。", ...formatBotMemoryHighlights(botMemories)].join("\n").trim();
    const hasLegacyRows = rows.some((r) => r.schemaVersion !== 2);
    if (rows.length) {
      if (!hasLegacyRows) {
        summary = buildDeterministicV2Summary(rows, meta);
      } else {
        try {
          summary = (
            await runFresh(
              runner,
              "按时间总结今日进展、后续改口、未决问题和待人工验收事项，保留 UNKNOWN。以下是材料：\n" + evidence,
              "daily-summarizer",
            )
          ).trim();
          if (!summary) throw Error("Empty daily summary");
          const highlights = formatBotMemoryHighlights(botMemories);
          if (highlights.length) summary = [summary, ...highlights].join("\n").trim();
        } catch (error) {
          unknown = true;
          summary = "UNKNOWN · 每日汇总未完成：" + String(error);
        }
      }
    }

    const reminders: string[] = [];
    if (unknown) reminders.push(day + " 存在 UNKNOWN，请核查原始对话。");
    const relPath = "每日总结/" + day + ".md";
    const state = {
      date: day,
      updatedAt: baseNow.toISOString(),
      coverageStatus: unknown ? ("UNKNOWN" as const) : ("full" as const),
      relPath,
    };
    const remindersText = (reminders.length ? reminders : ["本次未发现待验收或覆盖缺口。"])
      .map((r) => "- " + r)
      .join("\n");
    const localRelPath = store.saveDailySummaryDoc(
      day,
      `# 每日总结 ${day}\n\n${summary}\n\n## 今日提醒\n\n${remindersText}\n\n## 对话依据\n\n${evidence}\n`,
    );
    state.relPath = localRelPath;
    store.saveDailyState(state);
    return state;
  }
}
