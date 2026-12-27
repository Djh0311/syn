import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { MorningCompanion, type MorningMissingSource } from "../../shared/contracts/morningCompanion";
import type { ProjectHarnessPlanResolution, ProjectTodoItem } from "../../shared/contracts/projectHarnessPlan";
import type { DiscussionRoom } from "../../shared/contracts/rooms";
import type { KernelSnapshot, MorningDecisionReceipt, ProjectRecord, ThreadRecord, TranscriptItem } from "../../shared/protocol";
import { checkSecrets, redactSecrets, redactValue } from "../../shared/redaction";
import { AlertStateStore } from "../alerts/alertStateStore";
import { isHumanDirectTranscriptItem } from "../agent/userOriginPolicy";
import { defaultDataDir } from "../config";
import { isUnifiedConfigInitialized, readCommittedUnifiedConfig } from "../../infra/config/unifiedConfigStore";
import { httpError, type IndexDb } from "../db";
import { isProjectRecordArchived } from "../projectLifecycle";
import type { EventBus } from "../eventBus";
import { createRoomService } from "../rooms/roomService";
import type { TranscriptStore } from "../transcriptStore";
import type { MarkdownStore } from "./markdownStore";
import { findArtifactDecisionReceipt, hasConflictingArtifactDecisionReceipt } from "./artifactDecisionReceipts";
import { compareArtifactVersions, isExplicitReproposal, parseMorningDecisionsLedgerRaw, parseMorningDeferredLedgerRaw } from "./decisionHelpers";
import { computeStableLedgerId, parseOverviewAwaitingEntries } from "./overviewDecisions";
import { radarMounts } from "./markdownStorePaths";
import { hasDirectUserTurnInItems, readRemoteRoomsFromClient, type ActiveBusinessProject, type ProvisionedProjectAssistant, type FleetClientLike } from "./projectAssistantFleet";
import type { RenewalStore } from "./renewals";

export const MORNING_ORCHESTRATE_CRON = "50 7 * * *";
export const MORNING_ORCHESTRATE_TIMEZONE = "Asia/Shanghai";
export const MORNING_EDITOR_ENTRY_ID = "codex";
export const MORNING_EDITOR_MODEL_ID = "gpt-6.3-astra[high]";
export const MORNING_REPORT_DIR = "晨报";
export const CURRENT_BOOT_ID = randomUUID();
export const MORNING_LEASE_TTL_MS = 15 * 60_000;
export const DEFAULT_STALE_INVENTORY_DAYS = 3;

const LONG_USER_MESSAGE_THRESHOLD = 500;
const MORNING_MARKDOWN_START = "<<<MORNING_MARKDOWN>>>";
const MORNING_MARKDOWN_END = "<<<END_MORNING_MARKDOWN>>>";
const MORNING_COMPANION_START = "<<<MORNING_COMPANION_JSON>>>";
const MORNING_COMPANION_END = "<<<END_MORNING_COMPANION_JSON>>>";

export const ProjectBriefCheckpointSchema = z.object({
  version: z.literal(1).default(1), day: z.iso.date(), nodeId: z.string(), machineLabel: z.string(), isLocal: z.boolean(),
  projectId: z.string(), projectName: z.string(), cwd: z.string(), botId: z.string(), threadId: z.string(),
  status: z.enum(["ok", "no_change", "busy_user_fallback"]), briefMarkdown: z.string(), coveredUntil: z.string(), generatedAt: z.string(),
  activityReasons: z.array(z.string()).default([]),
  longUserMessages: z.array(z.object({ threadId: z.string(), itemId: z.string(), chars: z.number().int().nonnegative(), preview: z.string() })).default([]),
  recentFilePaths: z.array(z.string()).default([]),
});
export type ProjectBriefCheckpoint = z.infer<typeof ProjectBriefCheckpointSchema>;

export const MorningOrchestrateStatusRecordSchema = z.object({
  day: z.iso.date(), status: z.enum(["running", "finalized", "already_finalized", "failed"]),
  startedAt: z.string(), finishedAt: z.string(), attemptCount: z.number().int().nonnegative().optional(),
  autoRetryCount: z.number().int().nonnegative().optional(),
  bootId: z.string().optional(), leaseUntil: z.string().optional(), heartbeatAt: z.string().optional(),
  relPath: z.string().nullable(), companionRelPath: z.string().nullable(),
  projectBriefsGenerated: z.number().int().nonnegative(), projectBriefsReused: z.number().int().nonnegative(),
  missingSources: z.array(z.object({ sourceKind: z.string(), label: z.string(), nodeId: z.string().optional(), projectId: z.string().optional(), reason: z.string() })),
  editorModel: z.string(), error: z.string().optional(),
});
export type MorningOrchestrateStatusRecord = z.infer<typeof MorningOrchestrateStatusRecordSchema>;

export const MorningOrchestrateRequestSchema = z
  .object({ day: z.iso.date().optional(), nowIso: z.string().optional(), activeWindowDays: z.number().int().min(1).max(60).optional() })
  .optional();

/** Return Asia/Shanghai wall clock components for morning briefing scheduling decisions. */
export function morningWallClock(date: Date = new Date()): { day: string; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: MORNING_ORCHESTRATE_TIMEZONE, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(date);
  const pick = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value;
  const year = pick("year"), month = pick("month"), day = pick("day");
  const hour = Number(pick("hour")), minute = Number(pick("minute"));
  if (!year || !month || !day || !Number.isFinite(hour) || !Number.isFinite(minute)) throw new Error("无法计算晨报业务日期与时刻");
  return { day: `${year}-${month}-${day}`, hour, minute };
}

/** Return the Asia/Shanghai morning business calendar day `YYYY-MM-DD`. */
export function morningLocalDay(date: Date = new Date()): string {
  return morningWallClock(date).day;
}

export const morningReportRelPath = (day: string) => `${MORNING_REPORT_DIR}/${day}.md`;
export const morningCompanionRelPath = (day: string) => `${MORNING_REPORT_DIR}/${day}.companion.json`;
const safeFilePart = (raw: string) => raw.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "item";
export const morningBriefsDir = (dataDir: string, day: string) => path.join(dataDir, "modules", "morning", "briefs", day);
export const morningBriefCheckpointPath = (dataDir: string, day: string, nodeId: string, projectId: string) =>
  path.join(morningBriefsDir(dataDir, day), `${safeFilePart(nodeId)}__${safeFilePart(projectId)}.json`);
export const morningStatusPath = (dataDir: string, day: string) =>
  path.join(dataDir, "modules", "morning", `status-${day}.json`);

export function writeJsonAtomic(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp.${randomUUID()}`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(payload, null, 2), { flag: "wx", mode: 0o600 });
    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

export function readJsonSafe<T>(filePath: string, schema: z.ZodType<T>): T | null {
  try {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
    return schema.parse(JSON.parse(fs.readFileSync(filePath, "utf8")));
  } catch (err) {
    console.warn("[morningOrchestrator] read JSON state failed:", filePath, err);
    return null;
  }
}

export function readCheckpointedBriefs(dataDir: string, day: string): ProjectBriefCheckpoint[] {
  const dir = morningBriefsDir(dataDir, day);
  if (!fs.existsSync(dir)) return [];
  const briefs: ProjectBriefCheckpoint[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith(".json") || name.includes(".tmp.")) continue;
    const parsed = readJsonSafe(path.join(dir, name), ProjectBriefCheckpointSchema);
    if (parsed && parsed.day === day) briefs.push(parsed);
  }
  return briefs;
}

/**
 * Read an already-finalized morning report and companion JSON from the KB with 0 model calls.
 * Used for reopening, device switching, mark-read, decision handling, or Feishu resend.
 */
export function readFinalizedMorningBriefing(store: Pick<MarkdownStore, "readOptional">, day: string) {
  const relPath = morningReportRelPath(day);
  const compPath = morningCompanionRelPath(day);
  const markdown = store.readOptional(relPath);
  if (!markdown || !markdown.trim()) {
    return { exists: false as const, complete: false, relPath, companionRelPath: null, markdown: null, companion: null };
  }
  const compRaw = store.readOptional(compPath);
  let companion: MorningCompanion | null = null;
  if (compRaw && compRaw.trim()) {
    try {
      const parsed = MorningCompanion.safeParse(JSON.parse(compRaw));
      if (parsed.success) companion = parsed.data;
    } catch (err) {
      console.warn("[morningOrchestrator] parse companion JSON failed:", compPath, err);
    }
  }
  return { exists: true as const, complete: companion !== null, relPath, companionRelPath: companion ? compPath : null, markdown, companion };
}

/** Format a finalized morning report and companion into a concise Feishu digest string (0 model calls). */
export function formatFeishuMorningDigestText(day: string, markdown: string, companion: MorningCompanion | null): string {
  const lines = markdown.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim().length > 0).slice(0, 28);
  const decisionCount = companion?.featuredDecisions.length ?? 0;
  const header = `【Syn 每日晨报 · ${day}】${decisionCount > 0 ? `（含 ${decisionCount} 项待定）` : ""}`;
  return [header, ...lines].join("\n").slice(0, 3500);
}

/** Build a concise Feishu morning digest directly from the finalized KB report with 0 model calls. */
export function buildFeishuMorningDigestFromFinalized(
  store: Pick<MarkdownStore, "readOptional">,
  day: string,
): { ok: true; day: string; relPath: string; text: string; modelCalls: 0 } | { ok: false; reason: string } {
  const finalized = readFinalizedMorningBriefing(store, day);
  if (!finalized.exists || !finalized.markdown) return { ok: false, reason: `当日晨报（${day}）尚未定稿` };
  return { ok: true, day, relPath: finalized.relPath, text: formatFeishuMorningDigestText(day, finalized.markdown, finalized.companion), modelCalls: 0 };
}

export interface AssistantReplyAnchor {
  afterItemId?: string | null;
  priorItemIds?: ReadonlySet<string>;
  promptText?: string;
}

/** Extract the latest non-empty assistant reply; when `anchor` is given, strictly ignore pre-turn items. */
export function extractLatestAssistantReply(
  items: readonly TranscriptItem[],
  anchor?: AssistantReplyAnchor,
): string {
  let startIndex = 0;
  if (anchor) {
    let anchored = false;
    if (anchor.priorItemIds && anchor.priorItemIds.size > 0) {
      for (let i = items.length - 1; i >= 0; i--) {
        if (anchor.priorItemIds.has(items[i]!.itemId)) {
          startIndex = Math.max(startIndex, i + 1);
          anchored = true;
          break;
        }
      }
    }
    if (anchor.afterItemId) {
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i]!.itemId === anchor.afterItemId) {
          startIndex = Math.max(startIndex, i + 1);
          anchored = true;
          break;
        }
      }
    }
    const needle = anchor.promptText?.trim();
    if (needle) {
      for (let i = items.length - 1; i >= startIndex; i--) {
        const item = items[i]!;
        if (item.type === "user" && typeof item.text === "string" && item.text.trim() === needle) {
          startIndex = Math.max(startIndex, i + 1);
          anchored = true;
          break;
        }
      }
    }
    if (!anchored) return "";
  }
  for (let i = items.length - 1; i >= startIndex; i--) {
    const item = items[i]!;
    if (item.type === "assistant" && typeof item.text === "string" && item.text.trim() && !item.text.startsWith("[子代理完工回传]")) {
      return item.text.trim();
    }
  }
  return "";
}

export function collectLongUserMessages(
  threads: readonly ThreadRecord[],
  readItems: (threadId: string) => TranscriptItem[],
  cutoffMs: number,
): ProjectBriefCheckpoint["longUserMessages"] {
  const out: ProjectBriefCheckpoint["longUserMessages"] = [];
  for (const thread of threads) {
    const ts = Math.max(Date.parse(thread.lastActivityAt) || 0, Date.parse(thread.updatedAt) || 0);
    if (ts < cutoffMs) continue;
    let items: TranscriptItem[];
    try {
      items = readItems(thread.threadId);
    } catch (err) {
      console.warn("[morningOrchestrator] read transcript for long quotes skipped:", thread.threadId, err);
      continue;
    }
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      if (
        isHumanDirectTranscriptItem(item, {
          thread,
          prevItem: i > 0 ? items[i - 1] ?? null : null,
          itemIndex: i,
        }) &&
        typeof item.text === "string" &&
        item.text.length > LONG_USER_MESSAGE_THRESHOLD
      ) {
        out.push({ threadId: thread.threadId, itemId: item.itemId, chars: item.text.length, preview: item.text.slice(0, 500) });
      }
    }
  }
  return out.slice(-20);
}

/** Collect non-briefing threads and >500-char user prompts for a remote project via `userOnly` detail calls. */
export async function collectRemoteProjectBriefInputs(params: {
  projectId: string;
  botId: string;
  threads: readonly ThreadRecord[];
  cutoffMs: number;
  getThreadDetail: (threadId: string) => Promise<{ items: TranscriptItem[] }>;
}): Promise<{ projectThreads: ThreadRecord[]; longUserMessages: ProjectBriefCheckpoint["longUserMessages"] }> {
  const candidates = params.threads
    .filter((t) => t.projectId === params.projectId && t.originKind !== "room")
    .sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt));
  const recent = candidates
    .filter((t) => Math.max(Date.parse(t.lastActivityAt) || 0, Date.parse(t.updatedAt) || 0) >= params.cutoffMs)
    .slice(0, 12);

  const itemsByThread = new Map<string, TranscriptItem[]>();
  await Promise.all(
    recent.map(async (t) => {
      try {
        const detail = await params.getThreadDetail(t.threadId);
        itemsByThread.set(t.threadId, detail.items);
      } catch (err) {
        console.warn("[morningOrchestrator] remote getThreadDetail skipped:", t.threadId, err);
      }
    }),
  );

  const projectThreads = candidates.filter((t) => {
    const tBot = t.botId ?? (t.originKind === "bot" ? t.originId : undefined);
    const isBriefing = t.originKind === "schedule" || tBot === params.botId;
    if (!isBriefing) return true;
    const items = itemsByThread.get(t.threadId);
    return items ? hasDirectUserTurnInItems(items, params.cutoffMs) : false;
  });
  const longUserMessages = collectLongUserMessages(
    projectThreads,
    (tid) => itemsByThread.get(tid) ?? [],
    params.cutoffMs,
  );
  return { projectThreads, longUserMessages };
}

export interface SilentProjectTodoSummary {
  nodeId: string;
  machineLabel: string;
  projectId: string;
  projectName: string;
  cwd: string;
  currentStage: string | null;
  pendingTodos: ProjectTodoItem[];
}

const TODO_STATUS_LABELS: Record<ProjectTodoItem["status"], string> = {
  todo: "[待办]",
  in_progress: "[在做]",
  pending_verify: "[待验]",
  done: "[完成]",
};

export function formatPendingPlanTodos(todos: readonly ProjectTodoItem[], limit = 15): string[] {
  return todos
    .filter((t) => t.status !== "done")
    .slice(0, limit)
    .map((t) => {
      const parts = [
        `${TODO_STATUS_LABELS[t.status]} ${t.title}`,
        t.date ? `日期=${t.date}` : "",
        t.waitingLabel ? `等待=${t.waitingLabel}` : "",
        t.source?.href ? `出处=${t.source.href}` : "",
      ].filter(Boolean);
      return `- ${parts.join(" | ")}`;
    });
}

export function buildProjectBriefPrompt(input: {
  day: string;
  cutoffIso: string;
  nowIso: string;
  activity: ActiveBusinessProject;
  threads: readonly ThreadRecord[];
  longUserMessages: ProjectBriefCheckpoint["longUserMessages"];
  planTodos?: readonly ProjectTodoItem[];
  planCurrentStage?: string | null;
  planReadError?: string | null;
}): string {
  const { day, cutoffIso, nowIso, activity, threads, longUserMessages, planTodos, planCurrentStage, planReadError } = input;
  const recentThreads = threads
    .filter((t) => t.projectId === activity.project.projectId)
    .sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt))
    .slice(0, 12);
  const threadLines = recentThreads.map(
    (t) => `- threadId=${t.threadId} | ${t.archived ? "[已归档]" : "[普通]"} | 状态=${t.status} | 活动=${t.lastActivityAt} | 标题=${t.title}`,
  );
  const longLines = longUserMessages.map(
    (m) => `- threadId=${m.threadId}, itemId=${m.itemId} (${m.chars} 字，已截断前500字，请调用 read_thread 读取完整原话与改口)`,
  );
  const fileLines = activity.recentFilePaths.map((p) => `- ${p}`);
  const pendingTodoLines = planTodos ? formatPendingPlanTodos(planTodos) : [];
  const planSection = planReadError
    ? `\n### 项目 docs/harness/plan.md 读取异常\n- 读取失败（${planReadError}），请勿假定没有未完成待办。`
    : pendingTodoLines.length
      ? `\n### 项目 docs/harness/plan.md 未完成待办清单（催单排查依据${planCurrentStage ? ` · 当前阶段：${planCurrentStage}` : ""}）\n` + pendingTodoLines.join("\n")
      : "";
  return [
    `你是「${activity.project.name}」的持久化项目助手（晨报取材模式 · ${day}）。`,
    `覆盖窗口：${cutoffIso} 至 ${nowIso}。项目根目录：${activity.project.cwd}（nodeId=${activity.nodeId}，projectId=${activity.project.projectId}）。`,
    "",
    "## 待查线索",
    activity.decisionIds?.length ? "昨天更新的决定，核对执行结果：" + activity.decisionIds.join("、") : "",
    threadLines.length ? threadLines.join("\n") : "- （无近期对话，主要依据项目文件/测试/Harness 变化）",
    longLines.length ? "\n### 超 500 字用户发言（务必按 itemId 读全文）\n" + longLines.join("\n") : "",
    fileLines.length ? "\n### 近期文件/Harness/测试变动\n" + fileLines.join("\n") : "",
    planSection,
    "",
    "## 输出要求",
    "1. 严格区分：已实际交付并验证的成果 / 仅文件或代码变动 / 用户的最新原话诉求与改口 / 失败教训与被否决方案 / 仍在等待拍板或授权的事项。",
    "2. **plan.md 催单排查**：逐条核对上面未完成待办，重点查卡住事项（做完久未验收、已定久未开工、停滞的在做项）——先查真实原因，**仅允许在已有明确授权范围内推进（待办状态本身不产生新施工授权）**，确需本人拍板或出手的才上报进晨报。",
    "3. **双向比对复盘**：新情况碰到旧决定时，须顺着出处回读当时理由——理由仍成立则照旧不打扰；若被新硬证据推翻且影响大，带上**原话、变化、建议与代价**上报主编生成重提项。",
    "4. 若无实质变化且无卡住待办需上报，请只输出一行简洁回执（包含覆盖时间段与“无实质变化”）。",
    "5. 不准擅自开新任务，授权内可合理推进/分工；严禁代写或拍板《总览.md》《项目卡-*.md》《最近动态.md》中的正式决定。",
    "6. 只取有价值的变化、证据、阻塞、下一步、需要本人决定及经验；按项目写清之前怎样、现在怎样、卡在哪里、建议与代价。昨天拍板的事项汇报执行结果与验证证据，未验证须明说；被否决方案只有新硬证据推翻原理由才可重提。每条发现附同一来源的 threadId / itemId。待验收的制品逐件核实并带回项目内相对路径 artifactRelPath、真实版本 artifactVersion 和已有 decisionId，注明本人还需做什么。缺证据明确写出，不猜路径。",
    "7. 不设事项数量上限，不按相似度或相近文案合并、删除；相似但独立的事项、方案与成品版本分别保留，交由主编讲清关系。",
  ]
    .filter(Boolean)
    .join("\n");
}

export interface RemoteNodeRoomAndThreadSource {
  nodeId: string;
  machineLabel: string;
  client: FleetClientLike;
  snapshot: Pick<KernelSnapshot, "projects" | "threads">;
  activeProjectIds: ReadonlySet<string>;
}

function collectRecentRoomsSummary(
  rooms: readonly DiscussionRoom[],
  cutoffMs: number,
  machineLabel?: string,
) {
  const out: Array<{
    roomId: string;
    title: string;
    updatedAt: string;
    recentMessages: Array<{ kind: string; content: string; createdAt: string }>;
  }> = [];
  for (const room of rooms) {
    if (Date.parse(room.updatedAt) < cutoffMs) continue;
    const recent = room.messages
      .filter((m) => Date.parse(m.createdAt) >= cutoffMs)
      .slice(-8)
      .map((m) => ({ kind: m.kind, content: m.content.slice(0, 600), createdAt: m.createdAt }));
    if (recent.length > 0) {
      const title = machineLabel && !room.title.includes(machineLabel) ? `[${machineLabel}] ${room.title}` : room.title;
      out.push({ roomId: room.roomId, title, updatedAt: room.updatedAt, recentMessages: recent });
    }
  }
  return out;
}

export function filterOrphanThreads(
  threads: readonly ThreadRecord[],
  projects: readonly ProjectRecord[],
  activeProjectIds: ReadonlySet<string>,
  cutoffMs: number,
): ThreadRecord[] {
  const projectsById = new Map(projects.map((p) => [p.projectId, p]));
  return threads.filter((thread) => {
    if (thread.archived) return false;
    if (thread.originKind === "bot" || thread.originKind === "schedule" || thread.originKind === "room") return false;
    const ts = Math.max(Date.parse(thread.lastActivityAt) || 0, Date.parse(thread.updatedAt) || 0);
    if (ts < cutoffMs) return false;
    const proj = projectsById.get(thread.projectId);
    if (isProjectRecordArchived(proj)) return false;
    if (proj && !proj.isSystem && activeProjectIds.has(thread.projectId)) return false;
    return true;
  });
}

export async function gatherRoomsAndOrphanThreadsWithRemotes(params: {
  dir: string; bus: EventBus; db: Pick<IndexDb, "projects" | "threads">; store: Pick<TranscriptStore, "read">;
  localActiveProjectIds: ReadonlySet<string>; remoteNodes: readonly RemoteNodeRoomAndThreadSource[]; cutoffMs: number;
}) {
  const roomsSummary: ReturnType<typeof collectRecentRoomsSummary> = [];
  try {
    const svc = createRoomService({ dir: params.dir, bus: params.bus });
    const localRooms: DiscussionRoom[] = [];
    for (const summary of svc.listRooms(true)) {
      if (Date.parse(summary.updatedAt) < params.cutoffMs) continue;
      try { localRooms.push(svc.getRoom(summary.roomId)); }
      catch (err) { console.warn("[morningOrchestrator] read room failed:", summary.roomId, err); }
    }
    roomsSummary.push(...collectRecentRoomsSummary(localRooms, params.cutoffMs));
  } catch (err) { console.warn("[morningOrchestrator] list rooms failed:", err); }

  const orphanThreads: Array<{ threadId: string; title: string; projectId: string; archived: boolean; updatedAt: string; lastUserQuote: string }> = [];
  for (const thread of filterOrphanThreads(params.db.threads(), params.db.projects(), params.localActiveProjectIds, params.cutoffMs)) {
    let lastUserQuote = "";
    try {
      const items = params.store.read(thread.threadId);
      for (let i = items.length - 1; i >= 0; i--) {
        const candidate = items[i]!;
        if (isHumanDirectTranscriptItem(candidate, { thread, prevItem: i > 0 ? items[i - 1] ?? null : null, itemIndex: i })) {
          lastUserQuote = candidate.text.slice(0, 600);
          break;
        }
      }
    } catch (err) { console.warn("[morningOrchestrator] read orphan thread failed:", thread.threadId, err); }
    orphanThreads.push({ threadId: thread.threadId, title: thread.title, projectId: thread.projectId, archived: thread.archived, updatedAt: thread.updatedAt, lastUserQuote });
  }

  for (const remote of params.remoteNodes) {
    roomsSummary.push(...collectRecentRoomsSummary(await readRemoteRoomsFromClient(remote.client), params.cutoffMs, remote.machineLabel));
    const remoteOrphans = filterOrphanThreads(remote.snapshot.threads, remote.snapshot.projects, remote.activeProjectIds, params.cutoffMs).slice(0, 12);
    await Promise.all(
      remoteOrphans.map(async (thread) => {
        let lastUserQuote = "";
        if (remote.client.getThreadDetail) {
          try {
            const detail = await remote.client.getThreadDetail(thread.threadId, undefined, { userOnly: true });
            const lastUser = [...detail.items].reverse().find((i): i is Extract<TranscriptItem, { type: "user" }> => i.type === "user");
            if (lastUser) lastUserQuote = lastUser.text.slice(0, 600);
          } catch (err) { console.warn("[morningOrchestrator] read remote orphan thread failed:", thread.threadId, err); }
        }
        orphanThreads.push({ threadId: thread.threadId, title: `[${remote.machineLabel}] ${thread.title}`, projectId: thread.projectId, archived: thread.archived, updatedAt: thread.updatedAt, lastUserQuote });
      }),
    );
  }
  roomsSummary.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  orphanThreads.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return { roomsSummary, orphanThreads: orphanThreads.slice(0, 25) };
}

export function gatherRadarAndClipsFromKb(store: MarkdownStore) {
  const radarLines: string[] = [], clipLines: string[] = [];
  let hasRadarDoc = false;
  try {
    const shelves = store.listShelves((p) => p.includes("情报雷达") || p.startsWith("02-Topics/") || p.includes("剪藏") || p === "我的想法.md" || p === "教训.md", true);
    for (const shelf of shelves) {
      for (const doc of shelf.docs.slice(0, 12)) {
        try {
          const content = store.readOptional(doc.relPath) ?? "";
          if (!content.trim()) continue;
          const excerpt = content.trim().slice(0, 800);
          if (doc.relPath.includes("情报雷达")) { hasRadarDoc = true; radarLines.push(`### ${doc.relPath}\n${excerpt}`); }
          else clipLines.push(`### ${doc.relPath}\n${excerpt}`);
        } catch (err) { console.warn("[morningOrchestrator] read KB doc skipped:", doc.relPath, err); }
      }
    }
  } catch (err) { console.warn("[morningOrchestrator] scan KB radar/clips failed:", err); }
  const missingMountSources: MorningMissingSource[] = (store.getMissingReadOnlyMounts?.() ?? []).map((m) => ({ sourceKind: "radar", label: m.shelf, reason: m.reason }));
  const mounts = radarMounts(store.kbDir);
  return { radarSummary: radarLines.join("\n\n"), clipsSummary: clipLines.join("\n\n"), radarMissing: !hasRadarDoc && mounts.length > 0 && missingMountSources.length === 0, missingMountSources };
}

export function gatherOpsAndRenewalAnomalies(
  ctx: { dir: string; renewals?: RenewalStore; db: Pick<IndexDb, "notifications"> },
  nowMs: number,
  snoozedSet: ReadonlySet<string>,
) {
  const renewalAlerts: string[] = [];
  try {
    const renewals = ctx.renewals?.list?.(new Date(nowMs));
    if (renewals) {
      for (const r of [...renewals.redAlerts, ...renewals.yellowWindow].slice(0, 12)) {
        if (snoozedSet.has(`renewal:${r.id}`) || snoozedSet.has(r.id)) continue;
        renewalAlerts.push(`[${r.alertLevel}] ${r.name}（${r.category}）：到期=${r.nextDueDate}，原因=${r.alertReason ?? "临近/异常"}`);
      }
      for (const a of (renewals.anomalies ?? []).slice(0, 6)) {
        const msg = (a.anomalies ?? []).map((x: { message: string }) => x.message).join("；");
        renewalAlerts.push(`[账本异常:${a.name}] ${msg}`);
      }
    }
  } catch (err) {
    console.warn("[morningOrchestrator] read renewals failed:", err);
  }

  const activeAlerts: string[] = [];
  try {
    for (const alert of new AlertStateStore(ctx.dir).list(nowMs)) {
      if (alert.status === "active" && !snoozedSet.has(alert.id)) {
        activeAlerts.push(`[${alert.severity}/${alert.source}] ${alert.title}：${alert.summary}`);
      }
    }
  } catch (err) {
    console.warn("[morningOrchestrator] read AlertStateStore failed:", err);
  }

  const unresolvedNotifications: string[] = [];
  try {
    for (const n of ctx.db.notifications().filter((x) => !x.resolved && x.level !== "info" && !x.dedupKey?.startsWith("schedule-err:")).slice(0, 12)) {
      if (snoozedSet.has(n.notificationId) || (n.dedupKey && snoozedSet.has(n.dedupKey))) continue;
      unresolvedNotifications.push(`[${n.level}] ${n.title}：${n.message}`);
    }
  } catch (err) {
    console.warn("[morningOrchestrator] read notifications failed:", err);
  }
  return { renewalAlerts, activeAlerts, unresolvedNotifications };
}

export function readAnsweredAndSnoozedSets(
  ctx: { dir: string; memory: MarkdownStore }, nowMs: number, extraAnswered: readonly string[] = [], extraSnoozed: readonly string[] = [],
): { answeredIds: Set<string>; snoozedIds: Set<string>; subIdOwners: Map<string, Set<string>>; answeredArtifactVersions: Map<string, string>; decisionReceipts: Record<string, MorningDecisionReceipt> } {
  const answeredIds = new Set<string>(extraAnswered.filter(Boolean)), snoozedIds = new Set<string>(extraSnoozed.filter(Boolean));
  const revokedIds = new Set<string>(), revokedSubIds = new Set<string>(), deferredIds = new Set<string>(), partialOverviewIds = new Set<string>();
  const answeredArtifactVersions = new Map<string, string>(), subIdOwners = new Map<string, Set<string>>();
  const decisionReceipts: Record<string, MorningDecisionReceipt> = {};

  const collectCurrentOverviewHashes = (overviewText: string | null): Set<string> => {
    const hashes = new Set<string>();
    if (!overviewText) return hashes;
    for (const entry of parseOverviewAwaitingEntries(overviewText)) {
      if (entry.decisionId) hashes.add(entry.decisionId);
      if (entry.explicitDecisionId) hashes.add(entry.explicitDecisionId);
      const stable = computeStableLedgerId("overview", entry.projectName, entry.cleanText || entry.rawText);
      if (stable.id) hashes.add(stable.id);
      if (stable.legacyRawId) hashes.add(stable.legacyRawId);
    }
    return hashes;
  };

  try {
    const companionRaw = ctx.memory.readOptional("晨报/decisions.companion.json");
    const deferredRaw = ctx.memory.readOptional("晨报/decisions.deferred.json");
    const ledgerDoc = parseMorningDecisionsLedgerRaw(companionRaw).doc;
    Object.assign(decisionReceipts, ledgerDoc.receipts);
    const standaloneDeferred = parseMorningDeferredLedgerRaw(deferredRaw).deferredNotes;
    const mergedDeferred = { ...(ledgerDoc.deferredNotes ?? {}), ...standaloneDeferred };
    if (Object.keys(ledgerDoc.receipts).length > 0 || Object.keys(mergedDeferred).length > 0) {
      const entries = Object.entries(ledgerDoc.receipts);
      for (const [id, rec] of entries) {
        const subs = [...(rec.coveredSubQuestionIds ?? []), ...(rec.subQuestionId ? [rec.subQuestionId] : [])];
        if (rec.status === "revoked") {
          revokedIds.add(id);
          for (const subId of subs) revokedSubIds.add(subId);
        } else if ((rec.status as string) !== "deferred") {
          for (const subId of subs) {
            const owners = subIdOwners.get(subId) ?? new Set<string>();
            owners.add(rec.projectName ?? "");
            subIdOwners.set(subId, owners);
          }
        }
      }
      const setMaxVer = (key: string, ver: string) => {
        const prev = answeredArtifactVersions.get(key);
        if (!prev) { answeredArtifactVersions.set(key, ver); return; }
        const cmp = compareArtifactVersions(ver, prev);
        if (cmp === 1 || (cmp === null && ver !== prev)) answeredArtifactVersions.set(key, ver);
      };
      for (const [id, rec] of entries) {
        if (rec.status === "revoked" || (rec.status as string) === "deferred") continue;
        const ver = rec.artifactVersion?.trim();
        if (rec.subQuestionClause?.trim() && rec.overviewDecisionId && id === rec.overviewDecisionId) {
          partialOverviewIds.add(id);
        } else {
          answeredIds.add(id);
          if (ver) setMaxVer(id, ver);
          if (rec.overviewDecisionId && !rec.subQuestionClause && !revokedIds.has(rec.overviewDecisionId)) {
            answeredIds.add(rec.overviewDecisionId);
            if (ver) setMaxVer(rec.overviewDecisionId, ver);
          }
        }
        const subs = [...(rec.coveredSubQuestionIds ?? []), ...(rec.subQuestionId ? [rec.subQuestionId] : [])];
        for (const subId of subs) {
          if (!subId) continue;
          const projSubKey = `${rec.projectName ?? ""}::${subId}`;
          answeredIds.add(projSubKey);
          if (ver) setMaxVer(projSubKey, ver);
          if (!revokedSubIds.has(subId) && (subIdOwners.get(subId)?.size ?? 0) <= 1) {
            answeredIds.add(subId);
            if (ver) setMaxVer(subId, ver);
          }
        }
      }

      const deferredEntries = Object.entries(mergedDeferred);
      if (deferredEntries.length > 0) {
        const overviewText = ctx.memory.readOptional("总览.md");
        const currentOverviewHashes = collectCurrentOverviewHashes(overviewText);
        for (const [id, note] of deferredEntries) {
          deferredIds.add(id);
          if (!note.subQuestionClause && note.overviewDecisionId) deferredIds.add(note.overviewDecisionId);
          const snoozeUntilMs = Date.parse(note.snoozeUntil);
          if (!Number.isFinite(snoozeUntilMs) || nowMs >= snoozeUntilMs) continue;
          if (note.sourceOverviewHash && overviewText !== null && !currentOverviewHashes.has(note.sourceOverviewHash)) continue;
          snoozedIds.add(id);
          if (note.subQuestionId) snoozedIds.add(note.projectName ? `${note.projectName}::${note.subQuestionId}` : note.subQuestionId);
          if (!note.subQuestionClause && note.overviewDecisionId) snoozedIds.add(note.overviewDecisionId);
        }
      }
    }
  } catch (err) { console.warn("[morningOrchestrator] read 晨报/decisions.companion.json skipped:", err); }

  try {
    for (const id of Object.keys(ctx.memory.morningState())) {
      if (id && !revokedIds.has(id) && !deferredIds.has(id) && !partialOverviewIds.has(id)) answeredIds.add(id);
    }
  } catch (err) {
    console.warn("[morningOrchestrator] read morningState failed:", err);
  }

  try {
    const rawPath = path.join(ctx.memory.kbDir, ".syn-memory", "morning-decisions.json");
    const stat = fs.lstatSync(rawPath, { throwIfNoEntry: false });
    if (stat && !stat.isSymbolicLink() && stat.isFile()) {
      const parsed = JSON.parse(fs.readFileSync(rawPath, "utf8")) as Record<string, { status?: string; coveredSubQuestionIds?: string[] }>;
      for (const [id, rec] of Object.entries(parsed)) {
        if (
          !revokedIds.has(id) &&
          !deferredIds.has(id) &&
          !partialOverviewIds.has(id) &&
          rec?.status &&
          rec.status !== "revoked" &&
          rec.status !== "deferred"
        ) {
          answeredIds.add(id);
          for (const subId of rec.coveredSubQuestionIds ?? []) {
            if (!revokedIds.has(subId) && !revokedSubIds.has(subId) && !deferredIds.has(subId)) answeredIds.add(subId);
          }
        }
      }
    }
  } catch (err) {
    console.warn("[morningOrchestrator] read morning-decisions.json skipped:", err);
  }

  try {
    const alertStore = new AlertStateStore(ctx.dir);
    for (const id of alertStore.suppressedIds(nowMs)) snoozedIds.add(id);
    for (const entry of alertStore.listSuppressedEntries(nowMs)) snoozedIds.add(entry.key);
  } catch (err) {
    console.warn("[morningOrchestrator] read suppressed alerts failed:", err);
  }
  return { answeredIds, snoozedIds, subIdOwners, answeredArtifactVersions, decisionReceipts };
}

export function buildMorningEditorPrompt(input: {
  day: string;
  briefs: ProjectBriefCheckpoint[];
  silentProjectTodos?: readonly SilentProjectTodoSummary[];
  missingSources: MorningMissingSource[];
  roomsSummary: Awaited<ReturnType<typeof gatherRoomsAndOrphanThreadsWithRemotes>>["roomsSummary"];
  orphanThreads: Awaited<ReturnType<typeof gatherRoomsAndOrphanThreadsWithRemotes>>["orphanThreads"];
  radarSummary: string;
  clipsSummary: string;
  opsAnomalies: ReturnType<typeof gatherOpsAndRenewalAnomalies>;
  recurringIssues?: readonly string[];
  sharedFactAlerts?: readonly string[];
  recentActivityText?: string;
  answeredIds: ReadonlySet<string>;
  snoozedIds: ReadonlySet<string>;
  answeredArtifactVersions?: ReadonlyMap<string, string>;
  overviewPendingText: string;
}): string {
  const briefBlocks = input.briefs.map(
    (b) => `### 项目：${b.projectName}（nodeId=${b.nodeId} / machine=${b.machineLabel} / projectId=${b.projectId} / threadId=${b.threadId} / status=${b.status} / coveredUntil=${b.coveredUntil}）\n${b.briefMarkdown}`,
  );
  const silentTodoBlocks = (input.silentProjectTodos ?? []).map((s) =>
    `### [静默待办] ${s.projectName}（nodeId=${s.nodeId} / machine=${s.machineLabel} / projectId=${s.projectId}${s.currentStage ? ` / 阶段=${s.currentStage}` : ""}）\n` +
    formatPendingPlanTodos(s.pendingTodos, 10).join("\n"),
  );
  const missingBlocks = input.missingSources.map(
    (m) => `- [${m.sourceKind}] ${m.label}（node=${m.nodeId ?? "-"}, project=${m.projectId ?? "-"}）：${m.reason}`,
  );
  const roomBlocks = input.roomsSummary.map(
    (r) => `- 讨论组 ${r.title} (${r.roomId}) @ ${r.updatedAt}：\n` + r.recentMessages.map((m) => `  - [${m.kind}] ${m.content}`).join("\n"),
  );
  const orphanBlocks = input.orphanThreads.map(
    (t) => `- [${t.archived ? "已归档" : "普通"}] ${t.title} (threadId=${t.threadId}, projectId=${t.projectId})：${t.lastUserQuote}`,
  );
  const opsLines = [
    ...input.opsAnomalies.renewalAlerts,
    ...input.opsAnomalies.activeAlerts,
    ...input.opsAnomalies.unresolvedNotifications,
  ];
  const hardAnsweredIds = [...input.answeredIds].filter(
    (id) => !input.answeredArtifactVersions?.has(id),
  );
  const visibleSnoozedIds = [...input.snoozedIds];
  const versionedArtifacts = [...(input.answeredArtifactVersions?.entries() ?? [])]
    .filter(([k]) => !k.includes("::"))
    .map(([k, v]) => `${k}@${v}`);
  const recentRaw = input.recentActivityText?.trim() ?? "";
  const recentExcerpt = recentRaw.length > 4000 ? `${recentRaw.slice(0, 2000)}\n...\n${recentRaw.slice(-2000)}` : recentRaw;
  return [
    `你是独立晨报主编（GPT-6.3 Astra），脱离电脑总控直接编撰 ${input.day} 每日晨报定稿。`,
    "",
    "## 一、已落盘项目助手简报",
    briefBlocks.length ? briefBlocks.join("\n\n") : "（今日无活跃项目简报）",
    silentTodoBlocks.length ? "\n### 昨日无活动项目的未完成待办（只提久卡且确需本人介入的工作）\n" + silentTodoBlocks.join("\n\n") : "",
    "",
    "## 二、缺失来源清单（必须透明呈现，禁止隐瞒或脑补）",
    missingBlocks.length ? missingBlocks.join("\n") : "（无缺源）",
    "",
    "## 三、独立讨论组与无项目归属对话",
    roomBlocks.length ? roomBlocks.join("\n") : "（近期无独立讨论组新动态）",
    orphanBlocks.length ? orphanBlocks.join("\n") : "（近期无无归属独立对话）",
    "",
    "## 四、07:30 情报雷达、个人典藏/随手记/剪藏、重复毛病与运维异常",
    input.radarSummary ? `### 情报雷达\n${input.radarSummary}` : "### 情报雷达\n（今日暂无新增雷达文档）",
    input.clipsSummary ? `### 个人典藏与剪藏\n${input.clipsSummary}` : "### 个人典藏与剪藏\n（近期无新增剪藏）",
    "### 运维/续费/凭证异常",
    opsLines.join("\n") || "（无未处理告警）",
    input.recurringIssues?.length
      ? `### 重复毛病台账（未结且次数 ≥ 2，须在晨报简明写清“第几次、原因与建议”）\n${input.recurringIssues.join("\n")}`
      : "",
    input.sharedFactAlerts?.length
      ? `### 公共设施变更未同步提醒（须在晨报清晰提示 1 句“需同步更新”，防下游项目沿用旧写法）\n${input.sharedFactAlerts.join("\n")}`
      : "",
    recentExcerpt ? `### 《最近动态.md》近期变动（供顺带汇总“按最新想法改过哪几处，可一句话撤回”）\n${recentExcerpt}` : "",
    "",
    "## 五、截稿前最新状态核对（硬约束）",
    `- 已答复/已决定的 decisionId（禁止直接重选旧 decisionId；仅当新硬证据推翻当时理由且影响大时，才可新建 \`reopen-...\` 新 decisionId 发起重提）：${hardAnsweredIds.join(", ") || "无"}`,
    versionedArtifacts.length
      ? `- 已验收的特定版本成品（同版本或旧版本禁止重选；若今日产出更高版本成品如 v3 可正常选入验收）：${versionedArtifacts.join(", ")}`
      : "",
    `- 截稿时处于暂闭期（snoozed）或已确认的条目（禁止再选入 featuredDecisions）：${visibleSnoozedIds.join(", ") || "无"}`,
    input.overviewPendingText ? `- 《总览.md》现存待定片段：\n${input.overviewPendingText.slice(0, 6000)}` : "",
    "",
    "## 六、编撰范式与双形态输出格式要求",
    "1. **精炼三段正文与社交棋汇报范式**：Markdown 正文严格限定且仅使用 3 个二级标题：`## 今日真需出面`、`## 昨日实质推进`、`## 关注与背景`。严禁逐字或逐段复述 `featuredDecisions` / `highlights` 卡片正文（卡片已写清的事项正文仅做一句话导览或补充脉络），严禁新增第 4 个 `## 定时任务风险` 等额外二级分区（定时任务风险统一并入 `## 今日真需出面`）。先核用户最新原话与实际交付，优先呈现需要决定、成品验收和真实授权的事项；项目简报只取有价值的变化、证据、阻塞、下一步、需要决定及经验。",
    "2. **待决不限数量，宁缺毋滥，没事不凑数**：相似但独立的事项、方案与成品版本分别保留，讲清关联与差异；禁止按相似度或相近文案合并、删除。只有用户明确一并决定的范围才填 `coveredSubQuestionIds` 与 `scopeNote`，`locator` 准确指向各自来源。",
    "   每个候选先问：本人今天不回应，哪件真实工作就不能安全继续？只交当前确实卡住的取舍、验收、本人才能做的实操核验或授权。排期池、归档备忘、待补资料和助手可查的状态不出题。不为每件库存或历史样品另问效果，不凭空要求选代表作。",
    "   已查明的错误直接写明证据和更正进度，不能让本人投票决定是否承认或保留错误。仍需本人决定的措施或授权独立列卡。即使处置暂缓，也要报清事实，不能越权改记录。",
    "   对照原话和待办核漏。需要本人现在决定或登录核实的动作都应有卡，不能只留在关注区。实操结果用 answer_question。能分别回答的决定各自独立，不能一票捆绑；同一决定的条件和费用留在卡内。普通方向卡只定方案，不能授权实际账号操作、发布或生产放行。",
    "   有验收请求且有项目内相对路径和版本的成品逐件列 accept_artifact 卡，照录已有 SHA-256 和 mtime。缺可靠定位或前置证据的，在亮点中保留各自依据、现有结果和下一步：助手先补什么、齐了交谁核准哪件事、核准前停在哪一步。不要猜路径、代签或将取证工作转交本人。",
    "   引用只抄同一来源连续原文，转述写入 summary。threadId 和 itemId 要成对可查，不能跨来源拼接。只在明确重议已有决定时用 reopen-，保留已有 overviewDecisionId；待办首次排期和新问题各用自己的编号。",
    "3. **双向比对复盘与重提**：新情况碰到旧决定时，顺着出处回读当时理由——理由仍成立照旧不打扰；若被新硬证据推翻且影响大，带上**原话、变化、建议与代价**生成**新的重提决策项**（使用新 `decisionId` 如 `reopen-<topic>-<day>`，在 `summary`、`locator.quoteExcerpt` 与 `locator.subsequentChangesSummary` 引用原决定出处与新硬证据，不新增“重议条件”死字段，保留原决定回执并遵守暂缓规则）。",
    "4. **两条防噪音规矩**：① **充值/余额提醒过一次未充即静音，不再反复提**（仅首次新断粮、自动扣款、到期风险与真实异常才提）；② **推进中项目的顺手前置小事默认已办完，不进待拍板**。",
    "5. **重复毛病与改口汇总**：若上面有次数 `>= 2` 的未结重复毛病，在晨报中简明写清“第几次、原因与建议”；结合《最近动态.md》与简报中的最新调整，顺带汇总“按最新想法改过哪几处（可一句话撤回）”。",
    "6. **静默日话术与缺源分离**：当确无需要本人拍板或出手的事项时，在晨报正文直白说出「今天没什么要你操心」（允许 `featuredDecisions: []` 并输出合法伴生 JSON），且将“今日无事”与“缺源异常”清晰分开显示。",
    "   **自明卡片**：`title` 写具体事项，`summary` 用一句话交代核心结果或待决定的问题；`locator.projectName` 写项目，`before` / `after` 写前后变化，`blocker` 写卡点或下一步，`recommendation` 写建议，`cost` 写时间、费用、风险或取舍，`evidence` 为可核实证据字符串数组（含来源路径、链接或对话定位）。每张决定卡都须逐项写全，单独阅读能做决定。没有依据的内容填「未知」并交代原因。以上字段可用于 featuredDecisions 与 highlights。",
    "   **昨天拍板与情报**：昨天已拍板的事项在 highlights 讲执行结果、证据和未完成项，不重新提问；否决项只有新硬证据才重提。情报、收藏需交代原始来源及对当前项目的用途，保留风险与记忆变动，不把它们挤出晨报。",
    "7. **4 类 `category` 字段契约（严格遵守，避免 Schema 拒收）**：",
    "   - `direction` / `answer_question`：`options[].kind=\"decide\"`，严禁填写 `locator.approvalId`、`options[].kind=\"authorize_once\"` 或 `confirmed`/`rejected` 的 `resolution`（暂缓按钮可用 `options[].resolution=\"deferred\"`）。",
    "   - `authorize_once`：**仅允许**用于真实待审批项，必须填写非空 `locator.approvalId`；授权/拒绝/暂缓选项须为 `options[].kind=\"authorize_once\"` 且显式填写 `options[].resolution`（`\"confirmed\"`、`\"rejected\"` 或 `\"deferred\"`）。",
    "   - `accept_artifact`：用于成品验收，必须填写 `locator.artifactRelPath` 与 `locator.artifactVersion`，选项使用 `kind=\"accept_artifact\"` 或 `\"reject_artifact\"`。",
    "伴生 JSON 只需 featuredDecisions 和 highlights 两个数组。每项决定必填 decisionId（沿用原编号，独立事项各有唯一编号）、category、title、summary、locator（含 projectName）、options（每项有 optionId、label、decisionText、kind，纯记档不派工选项显式填 intent=\"record\"）。有总览或子问题编号时分别保留 overviewDecisionId、subQuestionId。每条亮点必填 id、title、summary 和 section（change、achievement、opportunity、attention、risk 或 content_topic）。",
    "8. **脱敏纪律**：禁止在正文或 JSON 中输出任何明文 API Key、Token、JWT、Webhook、私钥。",
    "9. **严格按以下分隔标记同时输出 Markdown 原稿 与 伴生 JSON**：",
    MORNING_MARKDOWN_START,
    "（此处输出完整 Markdown 晨报原稿）",
    MORNING_MARKDOWN_END,
    MORNING_COMPANION_START,
    "（此处输出符合 MorningCompanion Schema 的合法 JSON 对象）",
    MORNING_COMPANION_END,
  ]
    .filter(Boolean)
    .join("\n");
}

function extractMarkedBlock(raw: string, startMarker: string, endMarker: string): string | null {
  const startIdx = raw.indexOf(startMarker);
  if (startIdx < 0) return null;
  const contentStart = startIdx + startMarker.length;
  const endIdx = raw.indexOf(endMarker, contentStart);
  return endIdx < 0 ? null : raw.slice(contentStart, endIdx).trim();
}

export function parseMorningEditorOutput(rawText: string): { markdown: string; companionRaw: Record<string, unknown> } {
  const markedMd = extractMarkedBlock(rawText, MORNING_MARKDOWN_START, MORNING_MARKDOWN_END);
  const markedJson = extractMarkedBlock(rawText, MORNING_COMPANION_START, MORNING_COMPANION_END);
  if (markedMd && markedJson) {
    return { markdown: markedMd, companionRaw: JSON.parse(markedJson) as Record<string, unknown> };
  }
  const jsonFenceRe = /```json\s*([\s\S]*?)```/gi;
  let lastJsonMatch: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  while ((match = jsonFenceRe.exec(rawText))) lastJsonMatch = match;
  if (lastJsonMatch) {
    const md = (rawText.slice(0, lastJsonMatch.index) + rawText.slice(lastJsonMatch.index + lastJsonMatch[0].length)).trim();
    if (md) return { markdown: md, companionRaw: JSON.parse(lastJsonMatch[1]!.trim()) as Record<string, unknown> };
  }
  throw new Error("晨报主编输出缺少 Markdown 原稿或伴生 JSON 结构化段落");
}

function isSubQuestionSuppressed(
  subId: string,
  projectName: string,
  answeredIds: ReadonlySet<string>,
  snoozedIds: ReadonlySet<string>,
  subIdOwners?: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (snoozedIds.has(subId)) return true;
  if (projectName && (answeredIds.has(`${projectName}::${subId}`) || snoozedIds.has(`${projectName}::${subId}`))) {
    return true;
  }
  if (!answeredIds.has(subId)) return false;
  const owners = subIdOwners?.get(subId);
  if (!owners) return true;
  return owners.has(projectName) || owners.has("");
}

function isNewerThanReceiptVersion(cardVer: string | undefined, recVer: string | undefined): boolean {
  if (!cardVer || !recVer) return false;
  const cmp = compareArtifactVersions(cardVer, recVer);
  return cmp === 1 || (cmp === null && cardVer !== recVer);
}

function isDecisionSuppressed(
  decision: MorningCompanion["featuredDecisions"][number],
  answeredIds: ReadonlySet<string>,
  snoozedIds: ReadonlySet<string>,
  subIdOwners?: ReadonlyMap<string, ReadonlySet<string>>,
  answeredArtifactVersions?: ReadonlyMap<string, string>,
  decisionReceipts?: Record<string, MorningDecisionReceipt>,
): boolean {
  const artifactReceiptConflict = hasConflictingArtifactDecisionReceipt(decision, decisionReceipts);
  if (decisionReceipts && findArtifactDecisionReceipt(decision, decisionReceipts)) return true;
  const directKeys = [decision.decisionId, decision.overviewDecisionId, decision.locator.itemId].filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  if (directKeys.some((k) => snoozedIds.has(k))) return true;
  if (decision.subQuestionId) {
    if (decision.locator.projectName) {
      if (snoozedIds.has(`${decision.locator.projectName}::${decision.subQuestionId}`) || snoozedIds.has(decision.subQuestionId)) {
        return true;
      }
    } else if (snoozedIds.has(decision.subQuestionId)) {
      return true;
    }
  }
  if (decision.locator.projectId && snoozedIds.has(`project:${decision.locator.projectId}`)) return true;

  const cardVer = decision.locator.artifactVersion?.trim();
  if (!artifactReceiptConflict && answeredIds.has(decision.decisionId) && !isNewerThanReceiptVersion(cardVer, answeredArtifactVersions?.get(decision.decisionId))) {
    return true;
  }
  if (isExplicitReproposal(decision)) return false;

  for (const key of directKeys) {
    if (artifactReceiptConflict || key === decision.decisionId || !answeredIds.has(key)) continue;
    if (isNewerThanReceiptVersion(cardVer, answeredArtifactVersions?.get(key))) continue;
    return true;
  }
  if (!artifactReceiptConflict && decision.subQuestionId && isSubQuestionSuppressed(decision.subQuestionId, decision.locator.projectName, answeredIds, snoozedIds, subIdOwners)) {
    const projSubKey = `${decision.locator.projectName}::${decision.subQuestionId}`;
    const recVer = answeredArtifactVersions?.get(projSubKey) ?? answeredArtifactVersions?.get(decision.subQuestionId);
    if (!isNewerThanReceiptVersion(cardVer, recVer)) return true;
  }
  return false;
}

function sanitizeRawDecisionForContract(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const card = { ...(raw as Record<string, unknown>) };
  const rawLocator = card.locator && typeof card.locator === "object" && !Array.isArray(card.locator)
    ? { ...(card.locator as Record<string, unknown>) }
    : {};
  if (typeof rawLocator.approvalId === "string") {
    const trimmed = rawLocator.approvalId.trim();
    if (!trimmed) delete rawLocator.approvalId;
    else rawLocator.approvalId = trimmed;
  }

  const category = card.category;
  const decisionId = typeof card.decisionId === "string" ? card.decisionId : "(unknown)";
  const hasApprovalId = typeof rawLocator.approvalId === "string" && rawLocator.approvalId.length > 0;
  if (category !== "authorize_once" && hasApprovalId) {
    console.warn(`[morningOrchestrator] strip unexpected approvalId on category=${String(category)}: ${decisionId}`);
    delete rawLocator.approvalId;
  }

  if (Array.isArray(card.options)) {
    card.options = card.options.map((rawOpt) => {
      if (!rawOpt || typeof rawOpt !== "object" || Array.isArray(rawOpt)) return rawOpt;
      const opt = { ...(rawOpt as Record<string, unknown>) };
      if (category !== "authorize_once") {
        if (opt.kind === "authorize_once" || (opt.resolution !== undefined && opt.resolution !== "deferred")) {
          console.warn(`[morningOrchestrator] downgrade authorize_once option on category=${String(category)}: ${decisionId}`);
          if (opt.kind === "authorize_once") opt.kind = "decide";
          if (opt.resolution !== "deferred") delete opt.resolution;
        }
      } else if (
        opt.resolution !== undefined &&
        opt.resolution !== "confirmed" &&
        opt.resolution !== "rejected" &&
        opt.resolution !== "deferred"
      ) {
        delete opt.resolution;
      }
      return opt;
    });
  }
  card.locator = rawLocator;
  return card;
}

export function sanitizeAndBuildCompanion(input: {
  rawCompanion: Record<string, unknown>;
  prepareCompanion?: (companion: MorningCompanion) => void;
  day: string;
  nowIso: string;
  missingSources: MorningMissingSource[];
  briefCount: number;
  answeredIds: ReadonlySet<string>;
  snoozedIds: ReadonlySet<string>;
  subIdOwners?: ReadonlyMap<string, ReadonlySet<string>>;
  answeredArtifactVersions?: ReadonlyMap<string, string>;
  decisionReceipts?: Record<string, MorningDecisionReceipt>;
}): MorningCompanion {
  const sanitizedRawDecisions = Array.isArray(input.rawCompanion.featuredDecisions)
    ? input.rawCompanion.featuredDecisions.map(sanitizeRawDecisionForContract)
    : input.rawCompanion.featuredDecisions;
  const parsedInitial = MorningCompanion.parse({
    ...input.rawCompanion,
    ...(sanitizedRawDecisions !== undefined ? { featuredDecisions: sanitizedRawDecisions } : {}),
    schemaVersion: 1,
    date: input.day,
    finalizedAt: input.nowIso,
    editorModel: MORNING_EDITOR_MODEL_ID,
  });
  input.prepareCompanion?.(parsedInitial);
  const mergedMissing = new Map<string, MorningMissingSource>();
  for (const m of [...input.missingSources, ...parsedInitial.missingSources]) {
    const key = `${m.sourceKind}:${m.nodeId ?? ""}:${m.projectId ?? ""}:${m.label}`;
    if (!mergedMissing.has(key)) mergedMissing.set(key, m);
  }
  const filteredDecisions = parsedInitial.featuredDecisions
    .filter(
      (d) =>
        !isDecisionSuppressed(
          d,
          input.answeredIds,
          input.snoozedIds,
          input.subIdOwners,
          input.answeredArtifactVersions,
          input.decisionReceipts,
        ),
    )
    .flatMap((d) => {
      const reproposal = isExplicitReproposal(d);
      const artifactReceiptConflict = hasConflictingArtifactDecisionReceipt(d, input.decisionReceipts);
      const hadOptions = d.options.length > 0;
      const hadSubstantiveOptions = d.options.some((opt) => opt.resolution !== "deferred");
      const nextOptions = d.options.flatMap((opt) => {
        if (!opt.coveredSubQuestionIds || opt.coveredSubQuestionIds.length === 0) return [opt];
        const remainingIds = opt.coveredSubQuestionIds.filter((id) => {
          if (input.snoozedIds.has(id) || (d.locator.projectName && input.snoozedIds.has(`${d.locator.projectName}::${id}`))) {
            return false;
          }
          if (reproposal || artifactReceiptConflict) return true;
          if (!isSubQuestionSuppressed(id, d.locator.projectName, input.answeredIds, input.snoozedIds, input.subIdOwners)) {
            return true;
          }
          const cardVer = d.locator.artifactVersion?.trim();
          const projSubKey = `${d.locator.projectName}::${id}`;
          const recVer = input.answeredArtifactVersions?.get(projSubKey) ?? input.answeredArtifactVersions?.get(id);
          return isNewerThanReceiptVersion(cardVer, recVer);
        });
        return remainingIds.length > 0 ? [{ ...opt, coveredSubQuestionIds: remainingIds }] : [];
      });
      if ((hadOptions && nextOptions.length === 0) || (hadSubstantiveOptions && !nextOptions.some((opt) => opt.resolution !== "deferred"))) {
        return [];
      }
      return [{ ...d, options: nextOptions }];
    });
  return MorningCompanion.parse(
    redactValue({
      ...parsedInitial,
      featuredDecisions: filteredDecisions,
      missingSources: [...mergedMissing.values()],
      projectBriefCount: Math.max(input.briefCount, parsedInitial.projectBriefCount),
    }),
  );
}

/** Redact and strictly verify both Markdown and serialized Companion JSON with `checkSecrets()`. */
export function sanitizeAndVerifyMorningArtifacts(
  markdown: string,
  companion: MorningCompanion,
): { markdown: string; companion: MorningCompanion; companionJson: string } {
  const safeMarkdown = redactSecrets(markdown).trim();
  if (!safeMarkdown) throw httpError(400, "晨报 Markdown 原稿不能为空");
  const safeCompanion = MorningCompanion.parse(redactValue(companion));
  const companionJson = JSON.stringify(safeCompanion, null, 2);
  const mdCheck = checkSecrets(safeMarkdown);
  if (!mdCheck.ok) {
    throw Object.assign(httpError(400, `晨报原稿密文预检未通过（命中：${mdCheck.matches.join("、")}），已中止写入`), { code: "secret_detected" });
  }
  const compCheck = checkSecrets(companionJson);
  if (!compCheck.ok) {
    throw Object.assign(httpError(400, `晨报伴生 JSON 密文预检未通过（命中：${compCheck.matches.join("、")}），已中止写入`), { code: "secret_detected" });
  }
  return { markdown: safeMarkdown, companion: safeCompanion, companionJson };
}

export function buildCheckpointPayload(params: {
  day: string; assistant: ProvisionedProjectAssistant; threadId: string; status: ProjectBriefCheckpoint["status"];
  briefMarkdown: string; nowIso: string; longUserMessages: ProjectBriefCheckpoint["longUserMessages"];
}): ProjectBriefCheckpoint {
  const { day, assistant, threadId, status, briefMarkdown, nowIso, longUserMessages } = params;
  return ProjectBriefCheckpointSchema.parse({
    version: 1, day, nodeId: assistant.nodeId, machineLabel: assistant.machineLabel, isLocal: assistant.isLocal,
    projectId: assistant.project.projectId, projectName: assistant.project.name, cwd: assistant.project.cwd,
    botId: assistant.bot.botId, threadId, status, briefMarkdown, coveredUntil: nowIso, generatedAt: new Date().toISOString(),
    activityReasons: assistant.activity.reasons, longUserMessages, recentFilePaths: assistant.activity.recentFilePaths,
  });
}

export function buildMorningLeaseFields(nowMs: number, ttlMs: number = MORNING_LEASE_TTL_MS) {
  return { bootId: CURRENT_BOOT_ID, heartbeatAt: new Date(nowMs).toISOString(), leaseUntil: new Date(nowMs + ttlMs).toISOString() };
}

export function isMorningLeaseAlive(
  status: Pick<MorningOrchestrateStatusRecord, "status" | "bootId" | "leaseUntil">,
  nowMs: number, isInFlightInProcess: boolean, currentBootId: string = CURRENT_BOOT_ID,
): boolean {
  if (status.status !== "running" || !status.bootId || status.bootId !== currentBootId) return false;
  if (isInFlightInProcess) return true;
  const leaseUntilMs = status.leaseUntil ? Date.parse(status.leaseUntil) : Number.NaN;
  return Number.isFinite(leaseUntilMs) && leaseUntilMs > nowMs;
}
export function persistOrchestrateStatus(
  dataDir: string,
  input: {
    day: string; status: "running" | "finalized" | "failed"; startedAt: string; finishedAt?: string;
    attemptCount?: number; autoRetryCount?: number; bootId?: string; leaseUntil?: string; heartbeatAt?: string;
    relPath: string | null; companionRelPath: string | null;
    projectBriefsGenerated: number; projectBriefsReused: number; missingSources: MorningMissingSource[]; error?: string;
  },
): void {
  writeJsonAtomic(morningStatusPath(dataDir, input.day), MorningOrchestrateStatusRecordSchema.parse({
    day: input.day, status: input.status, startedAt: input.startedAt, finishedAt: input.finishedAt ?? input.startedAt,
    ...(input.attemptCount !== undefined ? { attemptCount: input.attemptCount } : {}),
    ...(input.autoRetryCount !== undefined ? { autoRetryCount: input.autoRetryCount } : {}),
    ...(input.bootId ? { bootId: input.bootId } : {}), ...(input.leaseUntil ? { leaseUntil: input.leaseUntil } : {}),
    ...(input.heartbeatAt ? { heartbeatAt: input.heartbeatAt } : {}),
    relPath: input.relPath, companionRelPath: input.companionRelPath,
    projectBriefsGenerated: input.projectBriefsGenerated, projectBriefsReused: input.projectBriefsReused,
    editorModel: MORNING_EDITOR_MODEL_ID,
    missingSources: input.missingSources.map((m) => ({
      sourceKind: m.sourceKind, label: m.label, ...(m.nodeId ? { nodeId: m.nodeId } : {}),
      ...(m.projectId ? { projectId: m.projectId } : {}), reason: m.reason,
    })),
    ...(input.error ? { error: input.error } : {}),
  }));
}
const SOFTWARE_MANIFEST_FILES = ["package.json", "pyproject.toml", "Cargo.toml", "go.mod"] as const;
const HARNESS_PLAN_REF_RE = /(?:docs\/harness\/)?plan\.md\b/i;
function isSoftwareOrExplicitPlanProject(projectCwd?: string): boolean {
  if (!projectCwd) return false;
  try {
    if (SOFTWARE_MANIFEST_FILES.some((f) => fs.lstatSync(path.join(projectCwd, f), { throwIfNoEntry: false })?.isFile())) return true;
    if (fs.lstatSync(path.join(projectCwd, ".harness"), { throwIfNoEntry: false })?.isDirectory()) return true;
    for (const rule of ["AGENTS.md", "CLAUDE.md"]) {
      const p = path.join(projectCwd, rule);
      const st = fs.lstatSync(p, { throwIfNoEntry: false });
      if (st?.isFile() && st.size <= 256 * 1024 && HARNESS_PLAN_REF_RE.test(fs.readFileSync(p, "utf8"))) return true;
    }
  } catch (err) { console.warn("[morningOrchestrator] inspect project software/plan markers failed:", projectCwd, err); }
  return false;
}
export function isNonSoftwareMissingPlanOnly(plan: ProjectHarnessPlanResolution, opts?: { projectCwd?: string }): boolean {
  if (plan.status !== "needs_check" || plan.entryPlanRelPath !== null || plan.conflicts.length === 0 || plan.activeLeaves.length > 0) return false;
  const onlyMissingPlan = plan.conflicts.every((c) => c.code === "missing_target" && (HARNESS_PLAN_REF_RE.test(c.message) || c.sources.some((s) => /(?:^|\/)plan\.md$/i.test(s))));
  return onlyMissingPlan && !isSoftwareOrExplicitPlanProject(opts?.projectCwd);
}

export function resolveStaleInventoryDays(explicit?: number, dataDir?: string): number {
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 1) return explicit;
  const raw = process.env.SYN_MORNING_STALE_DAYS?.trim();
  if (raw && /^\d+$/.test(raw) && Number(raw) >= 1) return Number(raw);
  const targetDir = dataDir ?? defaultDataDir();
  if (targetDir && isUnifiedConfigInitialized(targetDir)) {
    try {
      const days = readCommittedUnifiedConfig(targetDir).domains["roles-and-preferences"].preferences.morningStaleDays;
      if (typeof days === "number" && Number.isInteger(days) && days >= 1) return days;
    } catch (err) { console.warn("[morningOrchestrator] 读取统一配置 morningStaleDays 失败，回退默认值:", err); }
  }
  return DEFAULT_STALE_INVENTORY_DAYS;
}

export function readRecentFinalizedCompanions(store: Pick<MarkdownStore, "readOptional">, day: string, lookbackDays = 10): MorningCompanion[] {
  const [y, m, d] = day.split("-").map(Number);
  if (![y, m, d].every(Number.isFinite)) return [];
  const out: MorningCompanion[] = [];
  for (let i = 1; i <= lookbackDays; i++) {
    const prev = readFinalizedMorningBriefing(store, new Date(Date.UTC(y, m - 1, d - i)).toISOString().slice(0, 10)).companion;
    if (prev) out.push(prev);
  }
  return out;
}

const itemVersionSignature = (item: { versionTag?: string; locator?: { artifactVersion?: string; artifactSha256?: string } }): string =>
  [item.versionTag?.trim() ?? "", item.locator?.artifactVersion?.trim() ?? "", item.locator?.artifactSha256?.trim() ?? ""].join("|");
const extractItemUpdatedMs = (item: { updatedAt?: string; locator?: { artifactMtimeMs?: number } }): number | null => {
  const parsed = item.updatedAt ? Date.parse(item.updatedAt) : Number.NaN;
  if (Number.isFinite(parsed)) return parsed;
  const mtime = item.locator?.artifactMtimeMs;
  return typeof mtime === "number" && Number.isFinite(mtime) && mtime > 0 ? mtime : null;
};
export function foldStaleMorningInventory(
  companion: MorningCompanion,
  opts: { day: string; staleDays?: number; dataDir?: string; previousCompanions?: readonly MorningCompanion[] },
): MorningCompanion {
  const staleDays = resolveStaleInventoryDays(opts.staleDays, opts.dataDir);
  const refMs = Date.parse(`${opts.day}T08:00:00+08:00`);
  if (!Number.isFinite(refMs)) return companion;
  const thresholdMs = staleDays * 86_400_000;
  const sortedPrev = [...(opts.previousCompanions ?? [])].filter((c) => c.date < opts.day).sort((a, b) => b.date.localeCompare(a.date));
  type PriorTrack = { latestSig: string; earliestSameSigMs: number | null; earliestUpdatedMs: number | null; sealed: boolean };
  const buildTrack = (pick: (c: MorningCompanion) => Array<{ key: string; sig: string; updatedMs: number | null }>) => {
    const map = new Map<string, PriorTrack>();
    for (const prev of sortedPrev) {
      const dayMs = Date.parse(`${prev.date}T08:00:00+08:00`);
      const seenAtMs = Number.isFinite(dayMs) ? dayMs : Date.parse(prev.finalizedAt);
      for (const e of pick(prev)) {
        const cur = map.get(e.key);
        if (!cur) map.set(e.key, { latestSig: e.sig, earliestSameSigMs: Number.isFinite(seenAtMs) ? seenAtMs : null, earliestUpdatedMs: e.updatedMs, sealed: false });
        else if (!cur.sealed) {
          if (cur.latestSig !== e.sig) cur.sealed = true;
          else {
            if (Number.isFinite(seenAtMs) && (cur.earliestSameSigMs === null || seenAtMs < cur.earliestSameSigMs)) cur.earliestSameSigMs = seenAtMs;
            if (e.updatedMs !== null && (cur.earliestUpdatedMs === null || e.updatedMs < cur.earliestUpdatedMs)) cur.earliestUpdatedMs = e.updatedMs;
          }
        }
      }
    }
    return map;
  };
  const prevDecisions = buildTrack((c) => c.featuredDecisions.map((d) => ({ key: d.decisionId, sig: itemVersionSignature(d), updatedMs: extractItemUpdatedMs(d) })));
  const prevHighlights = buildTrack((c) => c.highlights.map((h) => ({ key: h.id, sig: itemVersionSignature(h), updatedMs: extractItemUpdatedMs(h) })));
  const evaluate = <T extends { updatedAt?: string; versionTag?: string; staleArchived?: boolean; locator?: { artifactVersion?: string; artifactSha256?: string; artifactMtimeMs?: number } }>(
    item: T, key: string, priorMap: Map<string, PriorTrack>,
  ): T => {
    const sig = itemVersionSignature(item);
    const prior = priorMap.get(key);
    if (prior && sig !== prior.latestSig && (sig !== "||" || prior.latestSig !== "||")) return { ...item, staleArchived: false };
    if (item.staleArchived === true) return item;
    const itemMs = extractItemUpdatedMs(item) ?? (prior && prior.latestSig === sig ? (prior.earliestUpdatedMs ?? prior.earliestSameSigMs) : null);
    return { ...item, staleArchived: itemMs !== null && refMs - itemMs >= thresholdMs };
  };
  return {
    ...companion,
    featuredDecisions: companion.featuredDecisions.map((d) => evaluate(d, d.decisionId, prevDecisions)),
    highlights: companion.highlights.map((h) => evaluate(h, h.id, prevHighlights)),
  };
}
