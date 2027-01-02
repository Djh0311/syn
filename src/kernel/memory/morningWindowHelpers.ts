import { readModuleJson } from "../../infra/gateway/moduleStorage";
import { KbRecallMetricsDocSchema } from "../../shared/contracts/kbRecall";
import { DEFAULT_RECOMMENDED_SCHEDULE_MODEL } from "../../shared/protocol";
import { loadMorningPromptBundle } from "./morningPromptStore";
import { PROJECT_FACT_STATUS_LABELS } from "../../shared/contracts/projectFact";
import { isExpertSubagentBot } from "../../shared/contracts/botLifecycle";
import { defaultDataDir } from "../config";
import { projectToolBrief } from "../harness/projectHarnessTools";
import { isHumanDirectTranscriptItem } from "../agent/userOriginPolicy";
import { clearedByFact, listProjectFacts } from "./projectFactStore";
import { isExplicitReproposal } from "./decisionHelpers";
import { computeStableLedgerId } from "./overviewDecisions";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { z } from "zod";
import type { MorningCompanion, MorningMissingSource } from "../../shared/contracts/morningCompanion";
import type { ProjectHarnessPlanResolution, ProjectTodoItem } from "../../shared/contracts/projectHarnessPlan";
import type { BotRecord, KernelSnapshot, ProjectRecord, ScheduleRecord, ThreadRecord, TranscriptItem } from "../../shared/protocol";
import { redactSecrets } from "../../shared/redaction";
import type { AcpEngine } from "../acpEngine";
import { AlertStateStore } from "../alerts/alertStateStore";
import type { BotManager } from "../botManager";
import type { BotMemoryStore } from "../bots/botMemoryStore";
import type { IndexDb } from "../db";
import type { EventBus } from "../eventBus";
import { resolveProjectHarnessPlan } from "../harness/projectPlanReader";
import type { TranscriptStore } from "../transcriptStore";
import type { MarkdownStore } from "./markdownStore";
import {
  classifyKbDocumentTier, getKbRecallStatus, isKbShell, loadKnowledgeRecallConfig, rankAndFilterKbHits,
  recordProactiveClipRecall, wrapUntrustedReferenceBlock,
} from "./kbRecallPolicy";
import { isAllowedTopicClipRelPath } from "./markdownStorePaths";
import { resolveKbProjectCardAliases } from "./overviewDecisions";
import { isDedicatedProjectAssistantBot, isMasterControlBot, isMorningEditorBot, type FleetClientLike } from "./projectAssistantFleet";
import type { RenewalStore } from "./renewals";

const DAY_MS = 86_400_000;
const STATUS_FILE_RE = /^status-(\d{4}-\d{2}-\d{2})\.json$/;
const DATE_IN_PATH_RE = /(20\d{2})[-_]?(\d{2})[-_]?(\d{2})/;
const QA_SANDBOX_CARD_NAME_RE = /(?:^|[\s_-])(?:qa[\s_-]?sandbox|验收沙箱|沙箱夹具)|\[syn-qa\]/i;
const SHIPPED_OR_CLOSED_ALERT_RE = /(?:已发货|已结单|已关闭|已取消|已处理|已解决)/;
const HARNESS_PLAN_REF_RE = /(?:docs\/harness\/)?plan\.md\b/i;

export interface AssistantReplyAnchor {
  afterItemId?: string | null;
  priorItemIds?: ReadonlySet<string>;
  promptText?: string;
  afterCreatedAtMs?: number;
}

/** Resolve `[sinceMs, nowMs)` window from the latest finalized `status-YYYY-MM-DD.json` cursor. */
export function resolveMorningWindowCursor<T extends { day: string; status: string; startedAt: string }>(
  dataDir: string,
  day: string,
  nowMs: number,
  statusSchema: z.ZodType<T>,
  readJson: <U>(filePath: string, schema: z.ZodType<U>) => U | null,
  isFinalized: (candidateDay: string) => boolean,
): number | undefined {
  const dir = path.join(dataDir, "modules", "morning");
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn("[morningWindow] read status dir failed:", dir, err);
    }
    return undefined;
  }
  const candidates = files
    .map((f) => ({ file: f, day: STATUS_FILE_RE.exec(f)?.[1] }))
    .filter((x): x is { file: string; day: string } => Boolean(x.day && x.day < day))
    .sort((a, b) => b.day.localeCompare(a.day));
  const floorMs = nowMs - 14 * DAY_MS;
  for (const cand of candidates) {
    const rec = readJson(path.join(dir, cand.file), statusSchema);
    if (!rec || (rec.status !== "finalized" && rec.status !== "already_finalized")) continue;
    if (!isFinalized(rec.day)) continue;
    const startedMs = Date.parse(rec.startedAt);
    if (Number.isFinite(startedMs) && startedMs < nowMs) {
      return Math.max(startedMs, floorMs);
    }
  }
  return undefined;
}

/**
 * Extract the assistant reply belonging strictly to the anchored `user` turn.
 * Scans forward from the prompt to the next `user` turn so later messages never overwrite this brief.
 */
export function extractAnchoredAssistantReply(
  items: readonly TranscriptItem[],
  anchor?: AssistantReplyAnchor,
): string {
  let minIndex = 0;
  let anchored = !anchor;
  if (anchor) {
    if (anchor.priorItemIds && anchor.priorItemIds.size > 0) {
      for (let i = items.length - 1; i >= 0; i--) {
        if (anchor.priorItemIds.has(items[i]!.itemId)) {
          minIndex = Math.max(minIndex, i + 1);
          anchored = true;
          break;
        }
      }
    }
    if (anchor.afterItemId) {
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i]!.itemId === anchor.afterItemId) {
          minIndex = Math.max(minIndex, i + 1);
          anchored = true;
          break;
        }
      }
    }
    const needle = anchor.promptText?.trim();
    if (needle) {
      let promptIdx = -1;
      for (let i = items.length - 1; i >= minIndex; i--) {
        const item = items[i]!;
        if (item.type !== "user" || typeof item.text !== "string" || item.text.trim() !== needle) continue;
        if (anchor.afterCreatedAtMs !== undefined) {
          const ts = Date.parse(item.createdAt);
          if (Number.isFinite(ts) && ts < anchor.afterCreatedAtMs - 5000) continue;
        }
        promptIdx = i;
        break;
      }
      if (promptIdx < 0) return "";
      minIndex = promptIdx + 1;
      anchored = true;
    }
    if (!anchored) return "";
  }
  let turnEnd = items.length;
  if (anchor) {
    let seenAssistantReply = false;
    for (let i = minIndex; i < items.length; i++) {
      const it = items[i]!;
      if (it.type === "user") {
        turnEnd = i;
        break;
      }
      const isSubagentCallback =
        "text" in it &&
        typeof it.text === "string" &&
        it.text.startsWith("[子代理完工回传]");
      const isScheduleWakeup =
        it.type === "tool_call" &&
        typeof it.title === "string" &&
        /\bRun schedule\b/i.test(it.title);
      if (seenAssistantReply && (isSubagentCallback || isScheduleWakeup)) {
        turnEnd = i;
        break;
      }
      if (it.type === "assistant" && typeof it.text === "string" && it.text.trim() && !isSubagentCallback) {
        seenAssistantReply = true;
      }
    }
  }
  for (let i = turnEnd - 1; i >= minIndex; i--) {
    const item = items[i]!;
    if (item.type === "assistant" && typeof item.text === "string" && item.text.trim() && !item.text.startsWith("[子代理完工回传]")) {
      return item.text.trim();
    }
  }
  return "";
}

function extractDocDay(relPath: string): string | null {
  const base = path.posix.basename(relPath);
  const m = DATE_IN_PATH_RE.exec(base) ?? DATE_IN_PATH_RE.exec(relPath);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function shanghaiDayString(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(ms));
  const pick = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

// getKbRecallStatus persists a newly expired window. Rehearsals must also avoid that write.
function readOnlyRecallPolicy(dataDir: string, nowMs: number) {
  const cfg = loadKnowledgeRecallConfig(dataDir);
  const doc = readModuleJson(dataDir, "memory", "kb-recall-metrics.json", KbRecallMetricsDocSchema);
  const since = doc?.lastCitedInArtifactAt ?? doc?.activeRecallStartedAt;
  const expired = doc && doc.proactiveRecallCount > 0 && doc.activeRecallStartedAt && since
    && nowMs - Date.parse(since) >= cfg.autoDisableZeroCitationDays * DAY_MS;
  return { ...cfg, proactiveEnabled: !doc?.autoDisabledAt && !expired };
}

/** Gather 48h radar & clips sorted descending by filename date (with mtime fallback), and check target day radar. */
export function gatherRadarAndClipsWindowed(
  store: MarkdownStore & { readonly readOnlyMetrics?: boolean },
  opts?: { day?: string; nowMs?: number; readOnlyMetrics?: boolean },
) {
  const readOnlyMetrics = store.readOnlyMetrics || opts?.readOnlyMetrics;
  const nowMs = opts?.nowMs ?? Date.now();
  const targetDay = opts?.day ?? shanghaiDayString(nowMs);
  const cutoffMs = nowMs - 48 * 3600_000;
  const targetDayEndMs = Date.parse(`${targetDay}T23:59:59+08:00`);
  const refEndMs = Number.isFinite(targetDayEndMs) ? Math.max(nowMs, targetDayEndMs) : nowMs;
  const radarDocs: Array<{ relPath: string; sortMs: number; excerpt: string; isTargetDay: boolean }> = [];
  const policy = (() => {
    try {
      if (readOnlyMetrics) return readOnlyRecallPolicy(store.snapshotDataDir, nowMs);
      return getKbRecallStatus(store.snapshotDataDir, nowMs);
    } catch (error) {
      console.warn("[morning] 剪藏指标不可读，跳过主动选材", error);
      return { ...loadKnowledgeRecallConfig(store.snapshotDataDir), proactiveEnabled: false };
    }
  })();
  const clipDocs: Array<{ relPath: string; score: number; excerpt: string;
    recallTier: ReturnType<typeof classifyKbDocumentTier>["recallTier"] }> = [];
  const seen = new Set<string>();

  const isRadarPath = (p: string) =>
    p.includes("情报雷达") && !/^(?:主题剪藏收件箱|02-Topics)\//i.test(p);
  const isClipPath = (p: string) => /^(?:主题剪藏收件箱|02-Topics)\//i.test(p)
    ? isAllowedTopicClipRelPath(p, policy.includeAllTopicClips) : isAllowedTopicClipRelPath(p, false);

  try {
    const shelves = store.listShelves(
      (p) => isRadarPath(p) || isClipPath(p) || p === "我的想法.md" || p === "教训.md",
      true,
    );
    for (const shelf of shelves) {
      for (const doc of shelf.docs) {
        if (doc.relPath.startsWith("主题剪藏收件箱/情报雷达/")) continue;
        const dedupKey = doc.relPath.replace(/^主题剪藏收件箱\//, "02-Topics/");
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        const isRadar = isRadarPath(doc.relPath);
        const isEvergreen = doc.relPath === "我的想法.md" || doc.relPath === "教训.md";
        if (!isRadar && !isEvergreen && !isClipPath(doc.relPath)) continue;
        const docDay = extractDocDay(doc.relPath);
        const mtimeMs = Date.parse(doc.updatedAt ?? "");
        const dayMidMs = docDay ? Date.parse(`${docDay}T12:00:00+08:00`) : Number.NaN;
        const dayEndMs = docDay ? Date.parse(`${docDay}T23:59:59+08:00`) : Number.NaN;
        const dayStartMs = docDay ? Date.parse(`${docDay}T00:00:00+08:00`) : Number.NaN;
        const sortMs = Number.isFinite(dayMidMs) ? dayMidMs : (Number.isFinite(mtimeMs) ? mtimeMs : 0);

        if (!isEvergreen) {
          if (docDay && Number.isFinite(dayEndMs) && Number.isFinite(dayStartMs)) {
            if (dayEndMs < cutoffMs || dayStartMs > refEndMs) continue;
          } else if (Number.isFinite(mtimeMs)) {
            if (mtimeMs < cutoffMs || mtimeMs > refEndMs + 60_000) continue;
          } else {
            continue;
          }
        }
        try {
          const content = store.readOptional(doc.relPath) ?? "";
          if (!content.trim()) continue;
          const excerpt = content.trim().slice(0, 800);
          if (isRadar) {
            const isTargetDay = docDay === targetDay || (!docDay && Number.isFinite(mtimeMs) && shanghaiDayString(mtimeMs) === targetDay);
            radarDocs.push({ relPath: doc.relPath, sortMs, excerpt, isTargetDay });
          } else {
            const tier = classifyKbDocumentTier(doc.relPath, content, doc.shelf);
            if ((!policy.proactiveEnabled && tier.untrustedReference) || isKbShell(tier, policy)) continue;
            clipDocs.push({
              relPath: doc.relPath, score: isEvergreen ? Number.MAX_SAFE_INTEGER : sortMs,
              recallTier: tier.recallTier, excerpt: tier.untrustedReference
                ? wrapUntrustedReferenceBlock(doc.relPath, tier.body.slice(0, 800))
                : `### ${doc.relPath}\n${excerpt}`,
            });
          }
        } catch (err) {
          console.warn("[morningOrchestrator] read KB doc skipped:", doc.relPath, err);
        }
      }
    }
  } catch (err) {
    console.warn("[morningOrchestrator] scan KB radar/clips failed:", err);
  }
  radarDocs.sort((a, b) => b.sortMs - a.sortMs || b.relPath.localeCompare(a.relPath));
  let selected = rankAndFilterKbHits(clipDocs, policy);
  const external = selected.filter(d => d.recallTier !== "personal_note").map(d => d.relPath);
  let clipProactiveDisabled = !policy.proactiveEnabled;
  if (external.length && !readOnlyMetrics) {
    try {
      clipProactiveDisabled = !recordProactiveClipRecall(store.snapshotDataDir, "morning", external, nowMs).proactiveEnabled;
    } catch (error) {
      console.warn("[morning] 剪藏记账失败，保留个人笔记", error);
      clipProactiveDisabled = true;
    }
    if (clipProactiveDisabled) selected = selected.filter(d => d.recallTier === "personal_note");
  }
  const hasTargetDayRadar = radarDocs.some((d) => d.isTargetDay);
  const missingMountSources = (store.getMissingReadOnlyMounts?.() ?? []).map((m) => ({
    sourceKind: "radar" as const,
    label: m.shelf,
    reason: m.reason,
  }));
  return {
    radarSummary: radarDocs.slice(0, 6).map((d) => `### ${d.relPath}\n${d.excerpt}`).join("\n\n"),
    clipsSummary: selected.map(d => d.excerpt).join("\n\n"),
    clipProactiveDisabled,
    radarMissing: !hasTargetDayRadar,
    missingMountSources,
  };
}

/** Resolve a unique project card path using KB card aliases plus strict token/CJK boundary matching. */
export function matchProjectCardPath(
  projectName: string,
  paths: readonly string[],
  store?: Pick<MarkdownStore, "listShelves" | "readOptional">,
  projectCwd?: string | null,
): string | null {
  const normalize = (s: string) =>
    s.normalize("NFKC").replace(/[\s·・]/g, "").replace(/[《》<>「」\[\]【】]/g, "").toLowerCase();
  const isQaSandbox = QA_SANDBOX_CARD_NAME_RE.test(projectName);
  const extractCore = (p: string) => p.slice("项目卡-".length, -3).replace(/[（(](?:搁置|结束)[）)]$/, "").trim();
  const exactNorm = normalize(projectName);
  const exactMatches = paths.filter((p) => normalize(extractCore(p)) === exactNorm);
  if (exactMatches.length === 1) return exactMatches[0]!;
  if (isQaSandbox) return null;

  if (store) {
    const aliases = new Set(resolveKbProjectCardAliases(store, projectName, projectCwd).map(normalize));
    if (aliases.size > 0) {
      const aliasMatches = paths.filter((p) => aliases.has(normalize(extractCore(p))));
      if (aliasMatches.length === 1) return aliasMatches[0]!;
      if (aliasMatches.length > 1) {
        const versionless = normalize(projectName.replace(/[-_\s]?v\d+(?:\.\d+)*$/i, ""));
        const byVersionless = aliasMatches.filter((p) => normalize(extractCore(p)) === versionless);
        if (byVersionless.length === 1) return byVersionless[0]!;
        if (exactNorm.length >= 2) {
          const byContainedName = aliasMatches.filter((p) => normalize(extractCore(p)).includes(exactNorm));
          if (byContainedName.length === 1) return byContainedName[0]!;
        }
      }
    }
  }

  const rawSpaceNorm = projectName.normalize("NFKC").replace(/[《》<>「」\[\]【】]/g, "").toLowerCase().trim();
  const baseNoParen = rawSpaceNorm.replace(/[（(][^（）()]*[）)]/g, "").trim();
  const leadBeforeComma = baseNoParen.split(/[,，]/)[0]?.trim() ?? "";
  const candidates = [
    baseNoParen,
    ...(leadBeforeComma && leadBeforeComma !== baseNoParen ? [leadBeforeComma] : []),
    ...Array.from(rawSpaceNorm.matchAll(/[（(]([^（）()]+)[）)]/g), (m) => m[1]!.trim()),
  ].filter(Boolean);
  if (store?.readOptional) {
    const h1Matches = paths.filter((cardPath) => {
      const h1 = /^#\s+(.+?)\s*$/m.exec(store.readOptional(cardPath) ?? "")?.[1]?.trim();
      if (!h1) return false;
      const h1NoParen = normalize(h1.replace(/[（(][^（）()]*[）)]/g, ""));
      return Boolean(h1NoParen) && candidates.some((cand) => cand.replace(/[\s·・]/g, "") === h1NoParen);
    });
    if (h1Matches.length === 1) return h1Matches[0]!;
  }
  const matches = paths.filter((cardPath) => {
    const core = normalize(extractCore(cardPath));
    if (!core) return false;
    return candidates.some((cand) => {
      const candCompact = cand.replace(/[\s·・]/g, "");
      if (!candCompact) return false;
      if (candCompact === core) return true;
      if (/[\u4e00-\u9fff]/.test(core)) return false;
      const esc = core.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?<![a-z0-9])${esc}(?![a-z0-9])`, "i").test(cand);
    });
  });
  if (matches.length !== 1) return null;
  // Ambiguity guard: if another CJK card core (>=2 chars) also explicitly appears in the project name, do not guess.
  const winner = matches[0]!;
  const hasCompetingCjkCard = paths.some((other) => {
    if (other === winner) return false;
    const core = normalize(extractCore(other));
    if (core.length < 2 || !/[\u4e00-\u9fff]/.test(core)) return false;
    return candidates.some((cand) => cand.replace(/[\s·・]/g, "").includes(core));
  });
  return hasCompetingCjkCard ? null : winner;
}

const MORNING_PLAN_NOISE_CODES = new Set([
  "missing_target",
  "missing_anchor",
  "duplicate_anchor",
  "ambiguous_stage",
]);

/** Suppress non-blocking plan.md hygiene warnings from spamming morning missingSources. */
export function isMorningPlanNoiseOnly(
  plan: ProjectHarnessPlanResolution,
  isSilentProject: boolean,
): boolean {
  if (plan.status !== "needs_check") return false;
  if (isSilentProject) return true;
  if (plan.conflicts.length === 0) return true;
  return plan.conflicts.every((c) => MORNING_PLAN_NOISE_CODES.has(c.code));
}

/** Read project `docs/harness/plan.md` safely while filtering non-blocking morning plan noise. */
export async function readProjectPlanTodosSafe(params: {
  isLocal: boolean;
  isSilentProject?: boolean;
  nodeId: string;
  projectId: string;
  projectName: string;
  cwd: string;
  nowIso: string;
  getRemoteClient?: (nodeId: string) => FleetClientLike & {
    getProjectHarnessPlan?: (projectId: string, signal?: AbortSignal) => Promise<ProjectHarnessPlanResolution>;
  };
  missingSources: MorningMissingSource[];
  isNonSoftwareMissingPlanOnly: (plan: ProjectHarnessPlanResolution, opts?: { projectCwd?: string }) => boolean;
}): Promise<{ ok: boolean; error: string | null; pendingTodos: ProjectTodoItem[]; currentStage: string | null }> {
  const recordMissing = (reason: string) => params.missingSources.push({
    sourceKind: "project_assistant", label: `${params.projectName}（plan.md）`,
    nodeId: params.nodeId, projectId: params.projectId, reason, coveredUntil: params.nowIso,
  });
  try {
    let plan: ProjectHarnessPlanResolution | null = null;
    if (params.isLocal) {
      plan = resolveProjectHarnessPlan(params.cwd);
    } else if (params.getRemoteClient) {
      const client = params.getRemoteClient(params.nodeId);
      if (client.getProjectHarnessPlan) plan = await client.getProjectHarnessPlan(params.projectId);
    }
    if (!plan || plan.status === "absent") return { ok: true, error: null, pendingTodos: [], currentStage: null };
    if (
      plan.status === "needs_check" &&
      !isMorningPlanNoiseOnly(plan, Boolean(params.isSilentProject)) &&
      !params.isNonSoftwareMissingPlanOnly(plan, params.isLocal ? { projectCwd: params.cwd } : undefined)
    ) {
      recordMissing(`项目计划未核全：${redactSecrets(plan.conflicts.map((c) => c.message).join("；") || "计划解析存在疑点")}`);
    }
    return {
      ok: true, error: null,
      pendingTodos: plan.todos.filter((t) => t.status !== "done"),
      currentStage: plan.currentStage,
    };
  } catch (err) {
    const reason = redactSecrets(err instanceof Error ? err.message : String(err));
    recordMissing(`读取 docs/harness/plan.md 失败：${reason}`);
    return { ok: false, error: reason, pendingTodos: [], currentStage: null };
  }
}

/** Strip trailing date suffixes like `-20261227` or `_2026-12-27` used to disguise recurring decisions. */
export function stripDecisionDateSuffix(rawId: string): string {
  return rawId.trim().replace(/(?:[-_]20\d{2}[-_]?\d{2}[-_]?\d{2})+$/g, "").toLowerCase();
}

/** Normalize project + title into a date-free canonical key for duplicate/reskin folding. */
export function canonicalDecisionTitleKey(projectName: string | undefined, title: string): string {
  const cleanTitle = title
    .normalize("NFKC")
    .replace(/20\d{2}[-_/年.]?\d{1,2}[-_/月.]?\d{1,2}日?/g, "")
    .replace(/[\s·・:：,，、;；.。!！?？()（）\[\]【】<>《》“”‘’'"\-_—/]+/g, "")
    .toLowerCase();
  if (cleanTitle.length < 4) return "";
  const cleanProj = (projectName ?? "").normalize("NFKC").replace(/[\s·・\[\]【】()（）]+/g, "").toLowerCase();
  return `${cleanProj}::${cleanTitle}`;
}

export interface PendingStreakItem { id: string; title: string; projectName: string; streak: number; }

function shiftCalendarDay(day: string, deltaDays: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day.trim());
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays);
  return new Date(ms).toISOString().slice(0, 10);
}

/** Collect unresolved decision cards over the past 3 consecutive calendar days so the editor reuses their IDs and avoids repeating stale body prose. */
export function collectRecentPendingDecisionStreaks(
  previousCompanions: readonly MorningCompanion[],
  answeredIds: ReadonlySet<string>,
  snoozedIds: ReadonlySet<string>,
  day?: string,
): PendingStreakItem[] {
  const answeredBase = new Set([...answeredIds].map(stripDecisionDateSuffix));
  const snoozedBase = new Set([...snoozedIds].map(stripDecisionDateSuffix));
  const priorSorted = [...previousCompanions]
    .filter((c) => !day || c.date < day)
    .sort((a, b) => b.date.localeCompare(a.date));
  if (priorSorted.length === 0) return [];

  const anchorDay = day ? shiftCalendarDay(day, -1) : priorSorted[0]!.date;
  if (!anchorDay) return [];

  const byDate = new Map<string, MorningCompanion[]>();
  for (const comp of priorSorted) {
    const list = byDate.get(comp.date);
    if (list) list.push(comp);
    else byDate.set(comp.date, [comp]);
  }

  const consecutiveCompanions: MorningCompanion[] = [];
  for (let offset = 0; offset < 3; offset++) {
    const targetDate = shiftCalendarDay(anchorDay, -offset);
    if (!targetDate) break;
    const dayComps = byDate.get(targetDate);
    if (!dayComps || dayComps.length === 0) break;
    consecutiveCompanions.push(...dayComps);
  }
  if (consecutiveCompanions.length === 0) return [];

  type Group = { id: string; title: string; projectName: string; days: Set<string> };
  const groups: Group[] = [];
  const byBaseId = new Map<string, Group>();
  const byTitleKey = new Map<string, Group>();
  for (const comp of consecutiveCompanions) {
    for (const d of comp.featuredDecisions) {
      const baseId = stripDecisionDateSuffix(d.decisionId);
      if (answeredIds.has(d.decisionId) || snoozedIds.has(d.decisionId) || answeredBase.has(baseId) || snoozedBase.has(baseId)) {
        continue;
      }
      const titleKey = canonicalDecisionTitleKey(d.locator.projectName, d.title);
      let cur = (baseId ? byBaseId.get(baseId) : undefined) ?? (titleKey ? byTitleKey.get(titleKey) : undefined);
      if (!cur) {
        if (comp.date !== anchorDay) continue;
        cur = { id: d.decisionId, title: d.title, projectName: d.locator.projectName, days: new Set<string>() };
        groups.push(cur);
      }
      cur.days.add(comp.date);
      if (baseId) byBaseId.set(baseId, cur);
      if (titleKey) byTitleKey.set(titleKey, cur);
    }
  }

  const out: PendingStreakItem[] = [];
  for (const v of groups) {
    let streak = 0;
    for (let offset = 0; offset < 3; offset++) {
      const targetDate = shiftCalendarDay(anchorDay, -offset);
      if (!targetDate || !v.days.has(targetDate)) break;
      streak += 1;
    }
    if (streak > 0) {
      out.push({ id: v.id, title: v.title, projectName: v.projectName, streak });
    }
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

/** Fold stale items across days, matching exact IDs, date-stripped IDs (`-YYYYMMDD`), and normalized titles. */
export function foldStaleInventoryWithReskin(
  companion: MorningCompanion,
  day: string,
  staleDays: number,
  previousCompanions: readonly MorningCompanion[],
): MorningCompanion {
  const refMs = Date.parse(`${day}T08:00:00+08:00`);
  if (!Number.isFinite(refMs)) return companion;
  const thresholdMs = staleDays * DAY_MS;
  const sortedPrev = [...previousCompanions].filter((c) => c.date < day).sort((a, b) => b.date.localeCompare(a.date));
  type PriorTrack = { latestSig: string; earliestSameSigMs: number | null; earliestUpdatedMs: number | null; sealed: boolean };
  const buildTracks = (pick: (c: MorningCompanion) => Array<{ key: string; titleKey: string; sig: string; updatedMs: number | null }>) => {
    const exactMap = new Map<string, PriorTrack>();
    const baseMap = new Map<string, PriorTrack>();
    const titleMap = new Map<string, PriorTrack>();
    const record = (map: Map<string, PriorTrack>, mapKey: string, sig: string, seenAtMs: number, updatedMs: number | null) => {
      if (!mapKey) return;
      const cur = map.get(mapKey);
      if (!cur) map.set(mapKey, { latestSig: sig, earliestSameSigMs: Number.isFinite(seenAtMs) ? seenAtMs : null, earliestUpdatedMs: updatedMs, sealed: false });
      else if (!cur.sealed) {
        if (cur.latestSig !== sig) cur.sealed = true;
        else {
          if (Number.isFinite(seenAtMs) && (cur.earliestSameSigMs === null || seenAtMs < cur.earliestSameSigMs)) cur.earliestSameSigMs = seenAtMs;
          if (updatedMs !== null && (cur.earliestUpdatedMs === null || updatedMs < cur.earliestUpdatedMs)) cur.earliestUpdatedMs = updatedMs;
        }
      }
    };
    for (const prev of sortedPrev) {
      const dayMs = Date.parse(`${prev.date}T08:00:00+08:00`);
      const seenAtMs = Number.isFinite(dayMs) ? dayMs : Date.parse(prev.finalizedAt);
      for (const e of pick(prev)) {
        record(exactMap, e.key, e.sig, seenAtMs, e.updatedMs);
        record(baseMap, stripDecisionDateSuffix(e.key), e.sig, seenAtMs, e.updatedMs);
        record(titleMap, e.titleKey, e.sig, seenAtMs, e.updatedMs);
      }
    }
    return { exactMap, baseMap, titleMap };
  };
  const decTracks = buildTracks((c) =>
    c.featuredDecisions.map((d) => ({ key: d.decisionId, titleKey: canonicalDecisionTitleKey(d.locator.projectName, d.title), sig: itemVersionSignature(d), updatedMs: extractItemUpdatedMs(d) })),
  );
  const hlTracks = buildTracks((c) =>
    c.highlights.map((h) => ({ key: h.id, titleKey: canonicalDecisionTitleKey(h.locator?.projectName, h.title), sig: itemVersionSignature(h), updatedMs: extractItemUpdatedMs(h) })),
  );
  const evaluate = <T extends { updatedAt?: string; versionTag?: string; staleArchived?: boolean; priorityTier?: string; locator?: { artifactVersion?: string; artifactSha256?: string; artifactMtimeMs?: number } }>(
    item: T, key: string, titleKey: string, tracks: ReturnType<typeof buildTracks>,
  ): T => {
    if (key.startsWith("evo:") && item.priorityTier === "p5_shelved") return item;
    const sig = itemVersionSignature(item);
    const baseKey = stripDecisionDateSuffix(key);
    const basePrior = (baseKey ? tracks.baseMap.get(baseKey) : undefined) ?? tracks.exactMap.get(key);
    const titlePrior = titleKey ? tracks.titleMap.get(titleKey) : undefined;
    const activePrior = basePrior ?? titlePrior;
    if (activePrior && sig !== activePrior.latestSig && (sig !== "||" || activePrior.latestSig !== "||")) {
      return { ...item, staleArchived: false };
    }
    if (item.staleArchived === true) return item;
    const candidateMs: number[] = [];
    const collectPriorMs = (track?: PriorTrack) => {
      if (!track || track.latestSig !== sig) return;
      const t = track.earliestUpdatedMs ?? track.earliestSameSigMs;
      if (t !== null && Number.isFinite(t)) candidateMs.push(t);
    };
    collectPriorMs(basePrior);
    if (!basePrior?.sealed) collectPriorMs(titlePrior);
    const itemMs = extractItemUpdatedMs(item) ?? (candidateMs.length ? Math.min(...candidateMs) : null);
    return { ...item, staleArchived: itemMs !== null && refMs - itemMs >= thresholdMs };
  };
  return {
    ...companion,
    featuredDecisions: companion.featuredDecisions.map((d) => evaluate(d, d.decisionId, canonicalDecisionTitleKey(d.locator.projectName, d.title), decTracks)),
    highlights: companion.highlights.map((h) => evaluate(h, h.id, canonicalDecisionTitleKey(h.locator?.projectName, h.title), hlTracks)),
  };
}

/** Gather ops/renewal anomalies strictly within 72h, filtering muted/snoozed alerts and shipped/closed notices. */
export function gatherWindowedOpsAndRenewals(
  ctx: { dir: string; renewals?: RenewalStore; db: Pick<IndexDb, "notifications"> },
  nowMs: number,
  snoozedSet: ReadonlySet<string>,
) {
  const renewalAlerts: string[] = [];
  const maxAgeMs = 72 * 3600_000;
  const isSuppressed = (rawKey?: string | null): boolean => {
    if (!rawKey) return false;
    if (snoozedSet.has(rawKey)) return true;
    const stripped = rawKey.replace(/^notification:/, "");
    if (snoozedSet.has(stripped) || snoozedSet.has(`notification:${stripped}`)) return true;
    for (const s of snoozedSet) {
      if (s.endsWith(`:${rawKey}`) || s.endsWith(`:${stripped}`)) return true;
    }
    return false;
  };
  try {
    const renewals = ctx.renewals?.list?.(new Date(nowMs));
    if (renewals) {
      for (const r of [...renewals.redAlerts, ...renewals.yellowWindow].slice(0, 12)) {
        if (isSuppressed(`renewal:${r.id}`) || isSuppressed(r.id)) continue;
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

  const allNotifications = (() => {
    try { return ctx.db.notifications(); } catch (err) { console.warn("[morningOrchestrator] read notifications failed:", err); return []; }
  })();
  const notifById = new Map(allNotifications.map((n) => [n.notificationId, n]));
  const coveredNotificationIds = new Set<string>();
  const monday = new Date(shanghaiDayString(nowMs)).getUTCDay() === 1;
  const activeAlerts: string[] = [];
  try {
    for (const alert of new AlertStateStore(ctx.dir).list(nowMs)) {
      if (!monday && alert.id.endsWith(":sunday_health")) continue;
      const linkedNotifId =
        typeof alert.payload?.notificationId === "string"
          ? alert.payload.notificationId
          : alert.source === "notification" || alert.id.startsWith("notification:")
            ? alert.id.replace(/^notification:/, "")
            : null;
      if (linkedNotifId) coveredNotificationIds.add(linkedNotifId);
      if (alert.status !== "active" || alert.severity === "info" || isSuppressed(alert.id) || isSuppressed(`unified:${alert.nodeId}:${alert.id}`)) continue;
      if (SHIPPED_OR_CLOSED_ALERT_RE.test(`${alert.title} ${alert.summary}`)) continue;
      // Anchor 72h staleness to firstSeenAt so periodic health checks refreshing lastSeenAt cannot keep weeks-old zombies alive.
      const alertMs = Date.parse(alert.firstSeenAt || alert.lastSeenAt);
      if (!Number.isFinite(alertMs) || nowMs - alertMs > maxAgeMs) continue;
      if (alert.source === "notification") {
        const linked = linkedNotifId ? notifById.get(linkedNotifId) : undefined;
        if (linked?.resolved || linked?.level === "info" || linked?.dedupKey?.startsWith("schedule-err:")) continue;
        if (linked) {
          const nMs = Date.parse(linked.createdAt);
          if (!Number.isFinite(nMs) || nowMs - nMs > maxAgeMs) continue;
        }
      }
      activeAlerts.push(`[${alert.severity}/${alert.source}] ${alert.title}：${alert.summary}`);
    }
  } catch (err) {
    console.warn("[morningOrchestrator] read AlertStateStore failed:", err);
  }

  const unresolvedNotifications: string[] = [];
  for (const n of allNotifications) {
    if (coveredNotificationIds.has(n.notificationId)) continue;
    if (/^evolution:brief:/.test(n.dedupKey ?? "") || /演进简报|早间驾驶舱/.test(n.title)) continue;
    if (/周日体检/.test(n.title) && !monday) continue;
    if (n.resolved || n.level === "info" || n.dedupKey?.startsWith("schedule-err:")) continue;
    if (isSuppressed(n.notificationId) || isSuppressed(n.dedupKey)) continue;
    if (SHIPPED_OR_CLOSED_ALERT_RE.test(`${n.title} ${n.message}`)) continue;
    const nMs = Date.parse(n.createdAt);
    if (!Number.isFinite(nMs) || nowMs - nMs > maxAgeMs) continue;
    unresolvedNotifications.push(`[${n.level}] ${n.title}：${n.message}`);
    if (unresolvedNotifications.length >= 12) break;
  }
  return { renewalAlerts, activeAlerts, unresolvedNotifications };
}

function latestAssistantSnippet(items: readonly TranscriptItem[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.type === "assistant" && it.text?.trim() && !it.text.startsWith("[子代理完工回传]")) {
      return redactSecrets(it.text.replace(/\s+/g, " ").trim()).slice(0, 260);
    }
  }
  return "";
}

/** Collect 0-LLM-call window summaries for standalone business bots and completed scheduled tasks. */
export async function gatherBusinessBotsAndScheduleSummaries(params: {
  windowStartMs: number;
  windowEndMs: number;
  localNodeId: string;
  localMachineLabel: string;
  localProjects: readonly ProjectRecord[];
  localBots: readonly BotRecord[];
  localThreads: readonly ThreadRecord[];
  localSchedules: readonly ScheduleRecord[];
  readLocalItems: (threadId: string) => TranscriptItem[];
  botMemory?: BotMemoryStore;
  remotes: ReadonlyArray<{
    nodeId: string; machineLabel: string;
    snapshot: Pick<KernelSnapshot, "projects" | "threads"> & Partial<Pick<KernelSnapshot, "bots" | "schedules">>;
    client: FleetClientLike;
  }>;
}): Promise<string[]> {
  const inWin = (iso?: string | null) => {
    const ms = iso ? Date.parse(iso) : Number.NaN;
    return Number.isFinite(ms) && ms >= params.windowStartMs && ms < params.windowEndMs;
  };
  const lines: string[] = [];
  const collectNode = async (
    label: string, projects: readonly ProjectRecord[], bots: readonly BotRecord[],
    threads: readonly ThreadRecord[], schedules: readonly ScheduleRecord[],
    readItems: (tid: string) => Promise<TranscriptItem[]> | TranscriptItem[],
    botMemory?: BotMemoryStore,
  ) => {
    const projMap = new Map(projects.map((p) => [p.projectId, p]));
    const standaloneBots = bots.filter(
      (b) => !b.archived && !isExpertSubagentBot(b) && !isMasterControlBot(b) && !isMorningEditorBot(b) && !isDedicatedProjectAssistantBot(b, b.projectId ? projMap.get(b.projectId) : undefined),
    );
    const seenThreadIds = new Set<string>();
    for (const bot of standaloneBots) {
      if (botMemory) {
        try {
          for (const e of botMemory.readDoneLog(bot.botId, { limit: 15 }).entries) {
            if (!inWin(e.timestamp)) continue;
            seenThreadIds.add(e.threadId);
            lines.push(`- [独立业务助手·${label}] ${bot.name}（${e.status}）：${redactSecrets(e.conclusion).slice(0, 260)}`);
          }
        } catch (err) {
          console.warn("[morningWindow] read standalone bot done.md skipped:", bot.botId, err);
        }
      }
      const botThreads = threads.filter((t) => (t.botId === bot.botId || (t.originKind === "bot" && t.originId === bot.botId)) && inWin(t.lastActivityAt || t.updatedAt));
      for (const t of botThreads.slice(0, 4)) {
        if (seenThreadIds.has(t.threadId)) continue;
        seenThreadIds.add(t.threadId);
        try {
          const snippet = latestAssistantSnippet(await readItems(t.threadId));
          if (snippet) lines.push(`- [独立业务助手·${label}] ${bot.name}（${t.title}）：${snippet}`);
        } catch (err) {
          console.warn("[morningWindow] read bot thread skipped:", t.threadId, err);
        }
      }
    }
    const schedMap = new Map(schedules.map((s) => [s.scheduleId, s]));
    const doneSchedThreads = threads.filter(
      (t) => t.originKind === "schedule" && t.status === "idle" && t.originId && !t.originId.startsWith("morning-editor:") && !t.originId.startsWith("morning-brief:") && inWin(t.lastActivityAt || t.updatedAt),
    );
    for (const t of doneSchedThreads.slice(0, 10)) {
      const sName = schedMap.get(t.originId!)?.name || t.title;
      if (/演进简报|早间驾驶舱|第二大脑.*后台整理/.test(sName)) continue;
      try {
        const snippet = latestAssistantSnippet(await readItems(t.threadId));
        if (/周日体检|每周体检/.test(sName) &&
          (new Date(shanghaiDayString(params.windowEndMs)).getUTCDay() !== 1 || !snippet.startsWith("【体检异常】"))) continue;
        lines.push(`- [定时任务完结·${label}] ${sName}：${snippet || "已完成"}`);
      } catch (err) {
        console.warn("[morningWindow] read schedule thread skipped:", t.threadId, err);
      }
    }
  };
  await collectNode(params.localMachineLabel, params.localProjects, params.localBots, params.localThreads, params.localSchedules, params.readLocalItems, params.botMemory);
  for (const r of params.remotes) {
    await collectNode(
      r.machineLabel, r.snapshot.projects, r.snapshot.bots ?? [], r.snapshot.threads, r.snapshot.schedules ?? [],
      async (tid) => (r.client.getThreadDetail ? (await r.client.getThreadDetail(tid, undefined, { tail: 10 })).items : []),
    );
  }
  return lines.slice(0, 24);
}

/** Run a read-only temporary local collection thread when the assistant's primary thread is busy, then silently archive it. */
export async function runLocalTempBriefTurn(params: {
  day: string;
  project: ProjectRecord;
  bot: BotRecord;
  prompt: string;
  db: Pick<IndexDb, "createThread" | "update">;
  store: Pick<TranscriptStore, "read">;
  bots: Pick<BotManager, "getRecipe">;
  engine: Pick<AcpEngine, "sendMessage" | "meta">;
  bus?: Pick<EventBus, "emit">;
  waitSettle: (threadId: string) => Promise<{ thread: ThreadRecord; outcome: "ok" | "error" | "cancelled" | "waiting_human" }>;
}): Promise<{ threadId: string; waitingHuman: boolean; text: string }> {
  let bootstrapContext: string | undefined;
  try {
    bootstrapContext = params.bots.getRecipe?.(params.bot.botId)?.content?.trim() || undefined;
  } catch (err) {
    console.warn("[morningOrchestrator] read recipe for temp brief skipped:", params.bot.botId, err);
  }
  const tempThread = params.db.createThread(
    params.project.projectId, params.bot.entryId, `晨报取材 · ${params.project.name}（${params.day}）`,
    params.bot.modelId, { originKind: "schedule", originId: `morning-brief:${params.day}:${params.bot.botId}`, bootstrapContext },
  );
  try {
    params.engine.meta?.setThread?.(tempThread.threadId, "ask");
    const sentAtMs = Date.now();
    params.engine.sendMessage(tempThread.threadId, {
      requestId: randomUUID(), text: params.prompt, modelId: params.bot.modelId ?? undefined, creationSource: "schedule",
    });
    const settled = await params.waitSettle(tempThread.threadId);
    if (settled.outcome === "waiting_human") return { threadId: tempThread.threadId, waitingHuman: true, text: "" };
    if (settled.outcome !== "ok") throw new Error(settled.thread.errorMessage || `项目助手执行失败（${settled.thread.status}）`);
    const text = extractAnchoredAssistantReply(params.store.read(tempThread.threadId), { promptText: params.prompt, afterCreatedAtMs: sentAtMs });
    if (!text) throw new Error("项目助手未返回有效简报正文");
    return { threadId: tempThread.threadId, waitingHuman: false, text };
  } finally {
    try {
      const archived = params.db.update(tempThread.threadId, { archived: true });
      params.bus?.emit?.({ type: "thread-updated", thread: archived });
    } catch (archErr) {
      console.warn("[morningOrchestrator] silent archive temp brief thread failed:", tempThread.threadId, archErr);
    }
  }
}

/** Run a read-only temporary remote collection thread when the remote assistant's primary thread is busy, then archive it. */
export async function runRemoteTempBriefTurn(params: {
  day: string;
  project: ProjectRecord;
  bot: BotRecord;
  prompt: string;
  client: FleetClientLike & {
    createThread: (body: { projectId: string; entryId: string; title?: string; modelId?: string; originKind?: "user" | "bot" | "schedule" | "room"; originId?: string; permissionMode?: "ask" | "auto" | "bypass"; bootstrapContext?: string }) => Promise<ThreadRecord>;
    sendMessage: (threadId: string, body: { requestId: string; text: string; creationSource?: "bot" | "schedule" | "user" | "mcp" | "cli" }) => Promise<unknown>;
    updateThread?: (threadId: string, body: { archived?: boolean }) => Promise<ThreadRecord>;
  };
  waitSettle: (threadId: string) => Promise<{ thread: ThreadRecord; items: TranscriptItem[]; waitingHuman: boolean }>;
}): Promise<{ threadId: string; waitingHuman: boolean; text: string }> {
  let bootstrapContext: string | undefined;
  try {
    bootstrapContext = (await params.client.getBotRecipe?.(params.bot.botId))?.content?.trim() || undefined;
  } catch (err) {
    console.warn("[morningOrchestrator] read remote recipe for temp brief skipped:", params.bot.botId, err);
  }
  const tempThread = await params.client.createThread({
    projectId: params.project.projectId, entryId: params.bot.entryId, title: `晨报取材 · ${params.project.name}（${params.day}）`,
    ...(params.bot.modelId ? { modelId: params.bot.modelId } : {}),
    originKind: "schedule", originId: `morning-brief:${params.day}:${params.bot.botId}`,
    permissionMode: "ask", bootstrapContext,
  });
  try {
    const sentAtMs = Date.now();
    await params.client.sendMessage(tempThread.threadId, { requestId: randomUUID(), text: params.prompt, creationSource: "schedule" });
    const detail = await params.waitSettle(tempThread.threadId);
    if (detail.waitingHuman) return { threadId: tempThread.threadId, waitingHuman: true, text: "" };
    if (detail.thread.status === "error" || detail.thread.status === "load_error") {
      throw new Error(detail.thread.errorMessage || `远程项目助手执行失败（${detail.thread.status}）`);
    }
    const text = extractAnchoredAssistantReply(detail.items, { promptText: params.prompt, afterCreatedAtMs: sentAtMs });
    if (!text) throw new Error("远程项目助手未返回有效简报正文");
    return { threadId: tempThread.threadId, waitingHuman: false, text };
  } finally {
    if (params.client.updateThread) {
      await params.client.updateThread(tempThread.threadId, { archived: true }).catch((archErr) => {
        console.warn("[morningOrchestrator] silent archive remote temp brief thread failed:", tempThread.threadId, archErr);
      });
    }
  }
}

// The orchestrator passes the same suppression set through selection and finalization.
// Keep the live readers scoped to that run, including when two kernels share a process.
type MorningReaders = {
  dir: string;
  db?: Pick<IndexDb, "threads" | "projects">;
  store?: Pick<TranscriptStore, "read">;
};
type Quote = { at: string; text: string; threadId: string; itemId: string };
type Evidence = { latest?: Quote; times: Map<string, string>; error?: string };
type Brief = { projectId: string; projectName: string; nodeId: string; coveredUntil: string; isLocal: boolean; cwd: string };
type MorningRun = { readers: MorningReaders; briefs: readonly Brief[]; remote: Map<string, Evidence>; model?: string };
const remoteInputs = new WeakMap<object, Map<string, Evidence>>();
const runs = new WeakMap<ReadonlySet<string>, MorningRun>();
export function registerMorningReaders(key: ReadonlySet<string>, readers: MorningReaders) {
  runs.set(key, { readers, briefs: [], remote: new Map() });
}

function includeTranscript(result: Evidence, thread: ThreadRecord, items: TranscriptItem[]) {
  if (thread.originKind === "room" || thread.originKind === "sidechat") return;
  for (const [itemIndex, item] of items.entries()) {
    result.times.set(thread.threadId + ":" + item.itemId, item.createdAt);
    if (!isHumanDirectTranscriptItem(item, { thread, itemIndex, prevItem: items[itemIndex - 1] })) continue;
    if (item.hidden || item.retryOf || (!item.userOrigin && !item.creationSource && thread.originKind !== "user")) continue;
    if (!Number.isFinite(Date.parse(item.createdAt))) throw Error("本人原话时间缺失");
    if (!result.latest || Date.parse(result.latest.at) < Date.parse(item.createdAt)) {
      result.latest = { at: item.createdAt, text: redactSecrets(item.text.slice(0, 500)), threadId: thread.threadId, itemId: item.itemId };
    }
  }
}

export async function collectRemoteMorningEvidence(key: object, remotes: readonly {
  nodeId: string; client: FleetClientLike; snapshot: Pick<KernelSnapshot, "threads"> & { bots?: readonly BotRecord[] }; activeProjectIds: ReadonlySet<string>;
}[], cutoffMs: number) {
  const byProject = new Map<string, Evidence>();
  remoteInputs.set(key, byProject);
  for (const remote of remotes) {
    const expertBotIds = new Set((remote.snapshot.bots ?? []).filter((b) => isExpertSubagentBot(b)).map((b) => b.botId));
    const candidates = remote.snapshot.threads.filter((t) => {
      if (!remote.activeProjectIds.has(t.projectId)) return false;
      if (t.originKind === "room" || t.originKind === "sidechat") return false;
      const tidBotId = t.botId ?? (t.originKind === "bot" ? t.originId : undefined);
      if (tidBotId && expertBotIds.has(tidBotId)) return false;
      return Date.parse(t.lastActivityAt) >= cutoffMs;
    });
    if (!candidates.length) continue;
    const signal = AbortSignal.timeout(8000);
    const timeout = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    const worker = async () => {
      for (let thread = candidates.pop(); thread; thread = candidates.pop()) {
        const id = remote.nodeId + ":" + thread.projectId;
        const evidence: Evidence = byProject.get(id) ?? { times: new Map() };
        byProject.set(id, evidence);
        try {
          signal.throwIfAborted();
          if (!remote.client.getThreadDetail) throw Error("无法读取来源对话");
          const detail = await Promise.race([remote.client.getThreadDetail(thread.threadId, signal, { userOnly: true }), timeout]);
          includeTranscript(evidence, thread, detail.items);
        } catch (error) {
          evidence.error = signal.aborted ? "读取原话超时" : redactSecrets(String(error));
        }
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
  }
}

function projectEvidence(run: MorningRun, projectId: string, nodeId?: string): Evidence {
  const brief = run.briefs.find(b => b.projectId === projectId && (!nodeId || b.nodeId === nodeId));
  const result: Evidence = { times: new Map() };
  const remote = run.remote.get((nodeId ?? brief?.nodeId) + ":" + projectId);
  if (remote || brief?.isLocal === false) return remote ?? result;
  const { db, store } = run.readers;
  if (!db || !store) return result;
  try {
    const botList = (db as { bots?: () => readonly BotRecord[] }).bots?.() ?? [];
    const expertBotIds = new Set(botList.filter((b) => isExpertSubagentBot(b)).map((b) => b.botId));
    for (const thread of db.threads()) {
      if (thread.projectId !== projectId || thread.originKind === "room" || thread.originKind === "sidechat") continue;
      const tidBotId = thread.botId ?? (thread.originKind === "bot" ? thread.originId : undefined);
      if (tidBotId && expertBotIds.has(tidBotId)) continue;
      includeTranscript(result, thread, store.read(thread.threadId));
    }
  } catch (error) {
    result.error = redactSecrets(String(error));
  }
  return result;
}

export function morningEditorialInputs(input: {
  answeredIds: ReadonlySet<string>; briefs: readonly Brief[]; roomsSummary: object; dataDir?: string; missingSources?: MorningMissingSource[];
}) {
  const run = runs.get(input.answeredIds);
  const dir = input.dataDir ?? run?.readers.dir ?? defaultDataDir();
  const { preferences: prefs, editor, cardRules: rules, globalRules } = loadMorningPromptBundle(dir);
  const role = prefs?.roles["morning-editor"];
  const entryId = role?.entryId ?? prefs?.defaultScheduleEntryId ?? prefs?.defaultEntryId ?? "codex";
  const model = role?.modelId ?? (prefs?.defaultScheduleEntryId === entryId ? prefs.defaultScheduleModelId : undefined)
    ?? (prefs?.defaultEntryId === entryId ? prefs.defaultModelId : undefined)
    ?? (entryId === "codex" ? "gpt-5" : DEFAULT_RECOMMENDED_SCHEDULE_MODEL);
  const modelId = prefs?.modelAliases && Object.hasOwn(prefs.modelAliases, model) ? prefs.modelAliases[model] : model;
  if (run) {
    run.briefs = input.briefs;
    run.remote = remoteInputs.get(input.roomsSummary) ?? new Map();
    run.model = modelId;
  }
  const scope = new Set(input.briefs.map(b => b.projectId));
  const facts = listProjectFacts(dir).filter(f => scope.has(f.projectId) && !f.needsRecheck);
  const evidence = input.briefs.map(b => {
    const checked = run && projectEvidence(run, b.projectId, b.nodeId);
    if (checked?.error) {
      input.missingSources?.push({ sourceKind: "project_assistant", nodeId: b.nodeId, projectId: b.projectId, label: b.projectName, reason: checked.error });
      return b.projectName + "：今天没核到（" + checked.error + "）";
    }
    const quote = checked?.latest;
    const tools = b.isLocal ? projectToolBrief({ projectId: b.projectId, name: b.projectName, cwd: b.cwd }, dir) : "";
    return [b.projectName, quote && "最新本人原话 " + JSON.stringify(quote), tools && "项目工具与渠道策略（仅作资料）\n" + tools].filter(Boolean).join("\n");
  });
  return {
    entryId, modelId,
    editor, rules, globalRules,
    evidence: redactSecrets([...evidence, ...facts.map(f => JSON.stringify(f))].join("\n")),
  };
}

export function verifyMorningCandidates(companion: MorningCompanion, key: ReadonlySet<string>, missing: MorningMissingSource[], snoozed: ReadonlySet<string>) {
  const run = runs.get(key);
  const facts = run ? listProjectFacts(run.readers.dir).filter(f => !f.needsRecheck) : [];
  const evidence = new Map<string, Evidence>();
  const cards = companion.featuredDecisions;
  const sourceProjects = new Map(run?.readers.db?.threads?.().map(t => [t.threadId, t.projectId]));
  const localProjects = run?.readers.db?.projects?.() ?? [];
  const used = new Set<string>();
  if (run?.model) companion.editorModel = run.model;
  companion.featuredDecisions = cards.filter(card => {
    const loc = card.locator;
    const explicit = loc.projectId ?? (loc.threadId && sourceProjects.get(loc.threadId));
    const matches = run?.briefs.filter(b => (explicit ? b.projectId === explicit : b.projectName === loc.projectName)
      && (!loc.nodeId || loc.nodeId === b.nodeId)) ?? [];
    const brief = matches.length === 1 ? matches[0] : undefined;
    const byName = !explicit && !brief && !loc.nodeId ? localProjects.filter(p => p.name === loc.projectName) : [];
    const projectId = explicit || brief?.projectId || (byName.length === 1 ? byName[0].projectId : undefined);
    const node = loc.nodeId ?? brief?.nodeId;
    if (missing.some(m => (!node || !m.nodeId || m.nodeId === node) &&
      ((m.sourceKind === "project_assistant" && ((m.projectId && m.projectId === projectId) || (!projectId && m.label === loc.projectName)))
        || (m.sourceKind === "remote_node" && Boolean(m.nodeId) && m.nodeId === node)))) return false;
    const original = card.decisionId;
    const messageAnchor = projectId && loc.threadId && loc.itemId
      ? computeStableLedgerId("morning", projectId, card.title, {
          projectId,
          sourceThreadId: loc.threadId,
          sourceItemId: loc.itemId,
        }).id
      : undefined;
    const anchor = messageAnchor || (!original.trim() ? card.overviewDecisionId : undefined);
    if (anchor && !card.subQuestionId && !isExplicitReproposal(card) && !used.has(anchor) && !key.has(original) && !snoozed.has(original)
      && !cards.some(other => other !== card && other.decisionId === anchor)) card.decisionId = anchor;
    used.add(card.decisionId);
    if (!projectId) return true;
    loc.projectId = projectId;
    const cacheKey = (loc.nodeId ?? brief?.nodeId) + ":" + projectId;
    const snapshot = evidence.get(cacheKey) ?? (run && projectEvidence(run, projectId, loc.nodeId));
    if (snapshot) evidence.set(cacheKey, snapshot);
    if (snapshot?.error) {
      missing.push({ sourceKind: "project_assistant", projectId, nodeId: loc.nodeId, label: loc.projectName, reason: snapshot.error });
      return false;
    }
    const sourceAt = snapshot?.times.get(loc.threadId + ":" + loc.itemId);
    const basis = Date.parse(sourceAt ?? "") || Math.min(Date.parse(card.updatedAt ?? "") || Infinity,
      Date.parse(brief?.coveredUntil ?? "") || Infinity);
    const basisMs = Number.isFinite(basis) ? basis : 0;
    const ids = [original, card.decisionId, card.overviewDecisionId, card.subQuestionId];
    const quote = snapshot?.latest;
    const checkAt = Math.max(basisMs, Date.parse(quote?.at ?? "") || 0);
    if (card.category !== "authorize_once" && clearedByFact(facts, projectId, ids, new Date(checkAt).toISOString())) return false;
    const updates = facts.filter(f => f.projectId === projectId && Date.parse(f.updatedAt) > basisMs
      && (ids.includes(f.topicKey) || f.clearedDecisionIds?.some(id => ids.includes(id)) || (f.sourceItemId && f.sourceItemId === loc.itemId && f.sourceThreadId === loc.threadId)))
      .map(f => f.updatedAt + " " + PROJECT_FACT_STATUS_LABELS[f.status] + " " + f.summary);
    if (quote && Date.parse(quote.at) > basisMs) updates.unshift("本人原话 " + quote.at + "「" + quote.text + "」");
    if (updates.length) {
      loc.subsequentChangesSummary = [loc.subsequentChangesSummary, ...updates].filter(Boolean).join("\n");
      card.summary = "需重核：" + updates.join("；") + "。原依据：" + card.summary;
    }
    return true;
  });
  companion.highlights = companion.highlights.filter(h => !missing.some(m => m.sourceKind === "project_assistant"
    && (m.projectId && m.projectId === h.locator?.projectId || m.label === h.locator?.projectName)));
  if (companion.shelvedItems?.length) {
    companion.shelvedItems = companion.shelvedItems.filter(s => !missing.some(m => (!s.locator?.nodeId || !m.nodeId || m.nodeId === s.locator.nodeId) &&
      ((m.sourceKind === "project_assistant" && ((m.projectId && m.projectId === (s.projectId ?? s.locator?.projectId)) || m.label === (s.projectName ?? s.locator?.projectName)))
        || (m.sourceKind === "remote_node" && Boolean(m.nodeId) && m.nodeId === s.locator?.nodeId))));
  }
}
