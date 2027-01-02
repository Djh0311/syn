import { resolveProjectAssistantRoleConfig } from "../../shared/contracts/unifiedConfig";
import { isUnifiedConfigInitialized, readCommittedUnifiedConfig } from "../../infra/config/unifiedConfigStore";
import { screenMorningProject, type DailyScreen } from "./morningActivity";
import { morningFailureKind } from "../../shared/morningMissingSource";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  DiscussionRoomSchema,
  DiscussionRoomSummarySchema,
  type DiscussionRoom,
  type DiscussionRoomSummary,
} from "../../shared/contracts/rooms";
import type {
  BotRecord,
  CreateBotRequest,
  KernelSnapshot,
  MachineNodeConfig,
  ProjectRecord,
  ThreadRecord,
  TranscriptItem,
} from "../../shared/protocol";
import type { RemoteKernelClient } from "../../shared/remoteClient";
import type { BotManager } from "../botManager";
import type { IndexDb } from "../db";
import { isProjectRecordArchived } from "../projectLifecycle";
import { isExpertSubagentBot } from "../../shared/contracts/botLifecycle";
import type { EventBus } from "../eventBus";
import { getPeerBridge } from "../peerBridge";
import { createRoomService } from "../rooms/roomService";
import type { TranscriptStore } from "../transcriptStore";
import { isHumanDirectTranscriptItem } from "../agent/userOriginPolicy";
import {
  PROJECT_ASSISTANT_MANAGED_BEGIN,
  PROJECT_ASSISTANT_MANAGED_END,
  PROJECT_ASSISTANT_RECIPE_MARKER,
  buildProjectAssistantManagedSection,
  buildProjectAssistantRecipe,
  mergeProjectAssistantRecipe,
  previewProjectAssistantRecipeSync,
  syncProjectAssistantRecipeIfNeeded,
  syncProjectAssistantRecipeIfNeededAsync,
  type ProjectAssistantRecipeSyncMode,
  type ProjectAssistantRecipeSyncPreview,
} from "../bots/projectAssistantRecipe";

export {
  PROJECT_ASSISTANT_MANAGED_BEGIN,
  PROJECT_ASSISTANT_MANAGED_END,
  PROJECT_ASSISTANT_RECIPE_MARKER,
  buildProjectAssistantManagedSection,
  buildProjectAssistantRecipe,
  mergeProjectAssistantRecipe,
  previewProjectAssistantRecipeSync,
  syncProjectAssistantRecipeIfNeeded,
  syncProjectAssistantRecipeIfNeededAsync,
  type ProjectAssistantRecipeSyncMode,
  type ProjectAssistantRecipeSyncPreview,
};

const execFileAsync = promisify(execFile);

export function resolveProjectAssistantDefaults(dataDir?: string): { entryId: string; modelId: string } {
  try {
    if (!dataDir || !isUnifiedConfigInitialized(dataDir)) return resolveProjectAssistantRoleConfig();
    return resolveProjectAssistantRoleConfig(readCommittedUnifiedConfig(dataDir).domains["roles-and-preferences"]);
  } catch {
    return resolveProjectAssistantRoleConfig();
  }
}

type AssistantDefaults = ReturnType<typeof resolveProjectAssistantDefaults>;
export const { entryId: PROJECT_ASSISTANT_ENTRY_ID, modelId: PROJECT_ASSISTANT_MODEL_ID } = resolveProjectAssistantDefaults();
export const PROJECT_ASSISTANT_MODE = "persistent" as const;
export const ACTIVE_PROJECT_WINDOW_DAYS = 14;
export const DAY_MS = 86_400_000;

const SKIPPED_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  ".worktrees",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".turbo",
  ".cache",
  "coverage",
]);

const MASTER_CONTROL_NAME_RE = /总控|电脑总控|主控|master[-_ ]?control|machine[-_ ]?commander/i;
const MORNING_EDITOR_NAME_RE = /晨报主编|morning[-_ ]?(?:editor|briefing[-_ ]?editor)/i;

export type ProjectActivityReason =
  | "active_thread"
  | "archived_thread"
  | "discussion_room"
  | "project_file_change"
  | "decision_change"
  | "git_commit";

export interface LocalFileActivity {
  changed: boolean;
  latestMtimeMs: number | null;
  recentPaths: string[];
  latestGitCommitMs: number | null;
}

export interface ActiveBusinessProject {
  nodeId: string;
  machineLabel: string;
  isLocal: boolean;
  project: ProjectRecord;
  reasons: ProjectActivityReason[];
  latestActivityAt: string;
  decisionIds?: string[];
  recentThreadCount: number;
  recentArchivedThreadCount: number;
  recentFilePaths: string[];
  latestFileMtimeAt: string | null;
  associatedRoomIds: string[];
}

export type ExcludedProjectReason =
  | "system_project"
  | "archived_project"
  | "assistant_disabled"
  | "sandbox_or_temp"
  | "inactive_over_14d";

export interface ExcludedProjectInfo {
  nodeId: string;
  projectId: string;
  name: string;
  cwd: string;
  reason: ExcludedProjectReason;
}

export interface ProvisionedProjectAssistant {
  nodeId: string;
  machineLabel: string;
  isLocal: boolean;
  project: ProjectRecord;
  bot: BotRecord;
  created: boolean;
  reused: boolean;
  activity: ActiveBusinessProject;
}

export interface NodeFleetFailure {
  nodeId: string;
  machineLabel: string;
  reason: string;
  failureKind?: "unreachable" | "unauthorized" | "timeout" | "partial";
  lastSuccessAt?: string | null;
}

export interface ProjectFleetProvisionResult {
  nowIso: string;
  cutoffIso: string;
  activeProjects: ActiveBusinessProject[];
  excludedProjects: ExcludedProjectInfo[];
  assistants: ProvisionedProjectAssistant[];
  offlineNodes: NodeFleetFailure[];
  excludedMasterControlBots: Array<{ nodeId: string; botId: string; name: string }>;
}

export interface FleetNodeStatus {
  nodeId: string;
  label: string;
  online: boolean;
  reachable?: boolean;
  authorized?: boolean | null;
  failureKind?: string | null;
  failureDetail?: string | null;
  lastSuccessAt?: string | null;
}

export interface FleetClientLike {
  snapshot(signal?: AbortSignal): Promise<Pick<KernelSnapshot, "projects" | "threads" | "bots" | "machine">>;
  listBots(signal?: AbortSignal): Promise<BotRecord[]>;
  createBot(body: CreateBotRequest, signal?: AbortSignal): Promise<BotRecord>;
  getBotRecipe?(botId: string, signal?: AbortSignal): Promise<{ content: string }>;
  saveBotRecipe?(botId: string, content: string, signal?: AbortSignal): Promise<unknown>;
  getProjectGitStatus?(
    projectId: string,
    signal?: AbortSignal,
  ): Promise<{ files?: Array<{ relPath?: string; path?: string }>; headCommittedAt?: string; lastCommitAt?: string }>;
  listProjectFiles?(
    projectId: string,
    dir?: string,
    signal?: AbortSignal,
  ): Promise<{ entries?: Array<{ name?: string; relPath?: string; isDir?: boolean; mtimeMs?: number }> }>;
  listRooms?(includeArchived?: boolean): Promise<DiscussionRoomSummary[] | DiscussionRoom[]>;
  getRoom?(roomId: string): Promise<DiscussionRoom>;
  getThreadDetail?: (
    threadId: string,
    signal?: AbortSignal,
    page?: { tail?: number; beforeItemId?: string; anchorItemId?: string; itemId?: string; around?: number; userOnly?: boolean },
  ) => Promise<{ thread: ThreadRecord & { autoResume?: unknown }; items: TranscriptItem[] }>;
}

export interface ProjectFleetContext {
  dir: string;
  machine: { machineId: string; displayName: string };
  db: Pick<IndexDb, "projects" | "threads">;
  bots: Pick<BotManager, "list" | "create"> & Partial<Pick<BotManager, "getRecipe" | "saveRecipe">>;
  bus: EventBus;
  store?: Pick<TranscriptStore, "read">;
  engine?: { meta: { project: (p: ProjectRecord) => ProjectRecord } };
  nodeConfigs: () => MachineNodeConfig[];
  nodeStatus: (configs: MachineNodeConfig[]) => Promise<{ localNodeId: string; nodes: FleetNodeStatus[] }>;
}

export interface SelectActiveProjectsOptions {
  dailyScreen?: DailyScreen;
  nowMs?: number;
  windowDays?: number;
  allowedBusinessRoots?: readonly string[];
  extraSandboxRoots?: readonly string[];
  rooms?: readonly DiscussionRoom[];
  inspectLocalFiles?: (project: ProjectRecord, cutoffMs: number) => Promise<LocalFileActivity>;
  hasDirectUserTurn?: (threadId: string, cutoffMs?: number) => boolean;
}

export interface EnsureProjectAssistantsOptions extends SelectActiveProjectsOptions {
  createRemoteClient?: (node: MachineNodeConfig) => FleetClientLike;
  probeNodes?: (configs: MachineNodeConfig[]) => Promise<{ localNodeId: string; nodes: FleetNodeStatus[] }>;
}

function normalizePosix(inputPath: string): string {
  return inputPath.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
}

function pathMatchesPrefix(targetPath: string, prefixPath: string): boolean {
  const normTarget = normalizePosix(targetPath);
  const normPrefix = normalizePosix(prefixPath);
  if (!normPrefix || normPrefix === "/") return false;
  return normTarget === normPrefix || normTarget.startsWith(normPrefix + "/");
}

function safeRealpath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn("[projectAssistantFleet] realpath failed:", targetPath, err);
    }
    return null;
  }
}

/** Identify computer master-control bots that must stay out of the morning briefing chain. */
export function isMasterControlBot(bot: Pick<BotRecord, "botId" | "name">): boolean {
  return MASTER_CONTROL_NAME_RE.test(bot.name) || MASTER_CONTROL_NAME_RE.test(bot.botId);
}

/** Identify dedicated morning-editor bots so they are not treated as project assistants. */
export function isMorningEditorBot(bot: Pick<BotRecord, "botId" | "name">): boolean {
  return MORNING_EDITOR_NAME_RE.test(bot.name) || MORNING_EDITOR_NAME_RE.test(bot.botId);
}

/** Check whether a bot is excluded from the project-assistant morning reporting chain. */
export function isExcludedFromMorningChain(
  bot: Pick<BotRecord, "botId" | "name" | "projectId">,
  projectsById?: ReadonlyMap<string, ProjectRecord>,
): boolean {
  if (isMasterControlBot(bot) || isMorningEditorBot(bot)) return true;
  if (!bot.projectId) return true;
  if (projectsById?.get(bot.projectId)?.isSystem) return true;
  return false;
}

/** Return only bots that are NOT computer master-control assistants. */
export function filterOutMasterControlBots<T extends Pick<BotRecord, "botId" | "name">>(bots: readonly T[]): T[] {
  return bots.filter((bot) => !isMasterControlBot(bot));
}

/** Check whether a project cwd belongs to a test sandbox, worktree, temp directory, or missing fixture dir. */
export function isSandboxOrTempProjectPath(
  cwd: string,
  opts: {
    isLocal?: boolean;
    allowedBusinessRoots?: readonly string[];
    extraSandboxRoots?: readonly string[];
  } = {},
): boolean {
  const trimmed = cwd.trim();
  if (!trimmed) return true;
  const norm = normalizePosix(trimmed);
  const lower = norm.toLowerCase();

  if (opts.allowedBusinessRoots?.some((root) => pathMatchesPrefix(norm, root))) {
    return false;
  }

  if (
    lower.includes("/.worktrees/") ||
    lower.endsWith("/.worktrees") ||
    lower.includes("/modules/conversations/worktrees/")
  ) {
    return true;
  }

  const tmpCandidates = new Set<string>([
    normalizePosix(os.tmpdir()),
    "/tmp",
    "/private/tmp",
    "/var/folders",
    "/private/var/folders",
  ]);
  const realTmp = safeRealpath(os.tmpdir());
  if (realTmp) tmpCandidates.add(normalizePosix(realTmp));
  for (const extra of opts.extraSandboxRoots ?? []) {
    if (extra.trim()) tmpCandidates.add(normalizePosix(extra));
  }

  for (const root of tmpCandidates) {
    if (pathMatchesPrefix(norm, root)) return true;
  }

  if (
    /\/appdata\/local\/temp(?:\/|$)/i.test(lower) ||
    /^[a-z]:\/windows\/temp(?:\/|$)/i.test(lower)
  ) {
    return true;
  }

  if (opts.isLocal) {
    const stat = fs.lstatSync(trimmed, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory()) return true;
  }

  return false;
}

async function readLatestGitCommitMs(cwd: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "log", "-1", "--format=%ct"], {
      timeout: 2000,
      windowsHide: true,
    });
    const sec = Number(stdout.trim());
    if (Number.isFinite(sec) && sec > 0) return sec * 1000;
    return null;
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (code !== 128 && code !== "ENOENT") {
      console.warn("[projectAssistantFleet] git log check skipped:", cwd, err);
    }
    return null;
  }
}

/** Inspect a local project directory for recent file, Harness, test, or Git commit activity. */
export async function inspectLocalProjectFileActivity(
  cwd: string,
  cutoffMs: number,
): Promise<LocalFileActivity> {
  const recentPaths: string[] = [];
  let latestMtimeMs: number | null = null;
  const maxEntries = 600;
  let scanned = 0;

  const walk = (dir: string, relBase: string, depth: number) => {
    if (depth > 4 || scanned >= maxEntries) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      console.warn("[projectAssistantFleet] readdir skipped:", dir, err);
      return;
    }
    for (const entry of entries) {
      if (scanned >= maxEntries) break;
      if (SKIPPED_SCAN_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      scanned++;
      const fullPath = path.join(dir, entry.name);
      const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(fullPath);
      } catch (err) {
        console.warn("[projectAssistantFleet] lstat skipped:", fullPath, err);
        continue;
      }
      if (stat.isFile()) {
        if (stat.mtimeMs >= cutoffMs) {
          if (latestMtimeMs === null || stat.mtimeMs > latestMtimeMs) latestMtimeMs = stat.mtimeMs;
          if (recentPaths.length < 25) recentPaths.push(relPath);
        }
      } else if (stat.isDirectory()) {
        const priorityDir =
          relPath === "docs" ||
          relPath === "docs/harness" ||
          relPath === "tests" ||
          relPath === "src" ||
          relPath === "output" ||
          relPath === "artifacts";
        if (depth < 2 || priorityDir || relPath.startsWith("docs/harness")) {
          walk(fullPath, relPath, depth + 1);
        }
      }
    }
  };

  if (fs.lstatSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    walk(cwd, "", 0);
  }
  const latestGitCommitMs = await readLatestGitCommitMs(cwd);
  const changed =
    recentPaths.length > 0 || (latestGitCommitMs !== null && latestGitCommitMs >= cutoffMs);

  return {
    changed,
    latestMtimeMs,
    recentPaths,
    latestGitCommitMs,
  };
}

function parseTs(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function roomTouchesProject(
  room: DiscussionRoom,
  project: ProjectRecord,
  projectBotIds: ReadonlySet<string>,
  cutoffMs: number,
): boolean {
  const recentMsg = room.messages.some((m) => parseTs(m.createdAt) >= cutoffMs);
  if (!recentMsg && parseTs(room.updatedAt) < cutoffMs) return false;
  if (room.members.some((m) => m.botId && projectBotIds.has(m.botId))) return true;
  const haystack = [room.title, room.topic ?? "", ...room.messages.slice(-12).map((m) => m.content)].join("\n");
  if (haystack.includes(project.projectId)) return true;
  if (project.name.trim().length >= 2 && haystack.toLowerCase().includes(project.name.trim().toLowerCase())) {
    return true;
  }
  return false;
}

function readLocalRooms(ctx: Pick<ProjectFleetContext, "dir" | "bus">): DiscussionRoom[] {
  try {
    const roomService = createRoomService({ dir: ctx.dir, bus: ctx.bus });
    const summaries = roomService.listRooms(true);
    const out: DiscussionRoom[] = [];
    for (const summary of summaries) {
      try {
        out.push(roomService.getRoom(summary.roomId));
      } catch (err) {
        console.warn("[projectAssistantFleet] read room detail failed:", summary.roomId, err);
      }
    }
    return out;
  } catch (err) {
    console.warn("[projectAssistantFleet] list local rooms skipped:", err);
    return [];
  }
}

const recipeMarkerCache = new Map<string, { mtimeMs: number; size: number; hasMarker: boolean }>();
let cachedProjectAssistantIndex: { sig: string; byProject: Map<string, BotRecord> } | null = null;

/** Clear in-memory project-assistant index and recipe marker caches. */
export function invalidateProjectAssistantCache(): void {
  cachedProjectAssistantIndex = null;
  recipeMarkerCache.clear();
}

function readBotRecipeHasMarkerSafe(bot: Pick<BotRecord, "recipeFile">): boolean | null {
  if (!bot.recipeFile) return null;
  try {
    const stat = fs.lstatSync(bot.recipeFile, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
    const cached = recipeMarkerCache.get(bot.recipeFile);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.hasMarker;
    }
    const content = fs.readFileSync(bot.recipeFile, "utf8");
    const hasMarker = content.includes(PROJECT_ASSISTANT_RECIPE_MARKER);
    if (recipeMarkerCache.size >= 512) recipeMarkerCache.clear();
    recipeMarkerCache.set(bot.recipeFile, { mtimeMs: stat.mtimeMs, size: stat.size, hasMarker });
    return hasMarker;
  } catch (err) {
    console.warn("[projectAssistantFleet] read bot recipe failed:", bot.recipeFile, err);
    return null;
  }
}

/** Identify dedicated project morning-assistant bots so generic persistent bots are never hijacked. */
export function isDedicatedProjectAssistantBot(
  bot: BotRecord & { recipeContent?: string },
  project?: ProjectRecord,
  defaults: AssistantDefaults = resolveProjectAssistantDefaults(),
): boolean {
  if (isExpertSubagentBot(bot)) return false;
  if (bot.mode !== PROJECT_ASSISTANT_MODE) return false;
  if (isMasterControlBot(bot) || isMorningEditorBot(bot)) return false;
  if (bot.isProjectAssistant === true) return true;
  if (bot.isProjectAssistant === false) return false;
  if (typeof bot.recipeContent === "string") {
    return bot.recipeContent.includes(PROJECT_ASSISTANT_RECIPE_MARKER);
  }
  const hasMarker = readBotRecipeHasMarkerSafe(bot);
  if (hasMarker !== null) {
    return hasMarker;
  }
  if (!project?.assistantBotId || bot.botId !== project.assistantBotId) return false;
  return (bot.entryId === defaults.entryId && (!bot.modelId || bot.modelId === defaults.modelId)) ||
    (bot.entryId === PROJECT_ASSISTANT_ENTRY_ID && (!bot.modelId || bot.modelId === PROJECT_ASSISTANT_MODEL_ID));
}

/**
 * Look up an enabled dedicated project assistant for `projectId` using an in-memory index
 * keyed by the bot list's mutation signature so `meta.project` avoids per-project recipe I/O.
 */
export function findCachedProjectAssistantBot(
  bots: readonly BotRecord[],
  projectId: string,
  projects?: readonly ProjectRecord[] | ReadonlyMap<string, ProjectRecord>,
  dataDir?: string,
): BotRecord | undefined {
  if (!bots.length) return undefined;
  const targetProject = projects instanceof Map
    ? projects.get(projectId)
    : (projects as readonly ProjectRecord[] | undefined)?.find(p => p.projectId === projectId);
  if (targetProject && isProjectRecordArchived(targetProject)) return undefined;
  const sig = bots
    .map(
      (b) =>
        `${b.botId}:${b.updatedAt}:${b.projectId ?? ""}:${b.parentBotId ?? ""}:${b.enabled !== false ? 1 : 0}:${b.archived ? 1 : 0}:${b.mode}:${b.entryId}:${b.isProjectAssistant ?? ""}:${b.recipeFile ?? ""}`,
    )
    .join("|");
  if (!cachedProjectAssistantIndex || cachedProjectAssistantIndex.sig !== sig) {
    const byProject = new Map<string, BotRecord>();
    for (const bot of bots) {
      if (!bot.projectId || bot.enabled === false || bot.archived || isExpertSubagentBot(bot)) continue;
      if (!byProject.has(bot.projectId) && isDedicatedProjectAssistantBot(bot)) {
        byProject.set(bot.projectId, bot);
      }
    }
    cachedProjectAssistantIndex = { sig, byProject };
  }
  const indexed = cachedProjectAssistantIndex.byProject.get(projectId);
  if (indexed || !targetProject?.assistantBotId) return indexed;
  // Legacy bindings without a readable recipe depend on the current role, outside the marker cache.
  const bound = bots.find(b => b.botId === targetProject.assistantBotId && b.projectId === projectId && b.enabled !== false && !b.archived);
  return bound && isDedicatedProjectAssistantBot(bound, targetProject, resolveProjectAssistantDefaults(dataDir)) ? bound : undefined;
}

function formatBotDisplayName(projectName: string): string {
  const clean = projectName.trim() || "未命名项目";
  const suffix = " · 项目助手";
  const maxPrefix = Math.max(8, 60 - suffix.length);
  const clipped = clean.length > maxPrefix ? clean.slice(0, maxPrefix) : clean;
  return `${clipped}${suffix}`;
}

/**
 * Filter active business projects over the recent 14-day window on a single node,
 * covering both normal/archived threads, discussion rooms, and file/Harness/Git changes.
 */
export async function selectActiveBusinessProjects(
  input: {
    nodeId: string;
    machineLabel: string;
    isLocal: boolean;
    defaults?: AssistantDefaults;
    projects: readonly ProjectRecord[];
    threads: readonly ThreadRecord[];
    bots: readonly BotRecord[];
    rooms?: readonly DiscussionRoom[];
  },
  options: SelectActiveProjectsOptions = {},
): Promise<{ activeProjects: ActiveBusinessProject[]; excludedProjects: ExcludedProjectInfo[] }> {
  const nowMs = options.nowMs ?? Date.now();
  const windowDays = options.windowDays ?? ACTIVE_PROJECT_WINDOW_DAYS;
  const cutoffMs = nowMs - windowDays * DAY_MS;

  const activeProjects: ActiveBusinessProject[] = [];
  const excludedProjects: ExcludedProjectInfo[] = [];

  const botsByProject = new Map<string, Set<string>>();
  for (const bot of input.bots) {
    if (!bot.projectId || bot.archived || isMasterControlBot(bot) || isMorningEditorBot(bot) || isExpertSubagentBot(bot)) continue;
    const set = botsByProject.get(bot.projectId) ?? new Set<string>();
    set.add(bot.botId);
    botsByProject.set(bot.projectId, set);
  }

  const pushExcluded = (project: ProjectRecord, reason: ExcludedProjectReason) => {
    excludedProjects.push({ nodeId: input.nodeId, projectId: project.projectId, name: project.name, cwd: project.cwd, reason });
  };

  for (const project of input.projects) {
    if (project.isSystem) { pushExcluded(project, "system_project"); continue; }
    if (isProjectRecordArchived(project)) { pushExcluded(project, "archived_project"); continue; }
    if (project.assistantDisabled === true) { pushExcluded(project, "assistant_disabled"); continue; }
    if (isSandboxOrTempProjectPath(project.cwd, { isLocal: input.isLocal, allowedBusinessRoots: options.allowedBusinessRoots, extraSandboxRoots: options.extraSandboxRoots })) {
      pushExcluded(project, "sandbox_or_temp");
      continue;
    }

    const dedicatedAssistantBotIds = new Set(
      input.bots
        .filter((b) => b.projectId === project.projectId && isDedicatedProjectAssistantBot(b, project, input.defaults))
        .map((b) => b.botId),
    );
    if (project.assistantBotId) {
      const boundBot = input.bots.find((b) => b.botId === project.assistantBotId);
      if (!boundBot || isDedicatedProjectAssistantBot(boundBot, project, input.defaults)) {
        dedicatedAssistantBotIds.add(project.assistantBotId);
      }
    }

    const expertBotIds = new Set(input.bots.filter((b) => isExpertSubagentBot(b)).map((b) => b.botId));
    const projectThreads = input.threads.filter((t) => {
      if (t.projectId !== project.projectId || t.originKind === "room" || t.originKind === "sidechat") return false;
      const tidBotId = t.botId ?? (t.originKind === "bot" ? t.originId : undefined);
      if (tidBotId && expertBotIds.has(tidBotId)) return false;
      return true;
    });
    const daily = options.dailyScreen
      ? await screenMorningProject(options.dailyScreen, input.nodeId, project, projectThreads)
      : undefined;
    let recentThreadCount = 0;
    let recentArchivedThreadCount = 0;
    let latestMs = Number.NEGATIVE_INFINITY;

    for (const thread of daily?.threads ?? projectThreads) {
      const threadBotId = thread.botId ?? (thread.originKind === "bot" ? thread.originId : undefined);
      const isScheduledOrBriefingThread =
        thread.originKind === "schedule" ||
        Boolean(threadBotId && dedicatedAssistantBotIds.has(threadBotId));
      if (!daily && isScheduledOrBriefingThread && !options.hasDirectUserTurn?.(thread.threadId, cutoffMs)) {
        continue;
      }
      const activityMs = Math.max(
        parseTs(thread.lastActivityAt) || Number.NEGATIVE_INFINITY,
        parseTs(thread.updatedAt) || Number.NEGATIVE_INFINITY,
        parseTs(thread.createdAt) || Number.NEGATIVE_INFINITY,
      );
      if (activityMs >= cutoffMs) {
        if (thread.archived) recentArchivedThreadCount++;
        else recentThreadCount++;
        if (activityMs > latestMs) latestMs = activityMs;
      }
    }

    const reasons: ProjectActivityReason[] = [];
    if (daily?.decisionIds.length) reasons.push("decision_change");
    if (recentThreadCount > 0) reasons.push("active_thread");
    if (recentArchivedThreadCount > 0) reasons.push("archived_thread");

    const projectBotIds = botsByProject.get(project.projectId) ?? new Set<string>();
    const associatedRooms = (input.rooms ?? []).filter((room) =>
      roomTouchesProject(room, project, projectBotIds, cutoffMs) && (!options.dailyScreen ||
        room.messages.some(m => parseTs(m.createdAt) >= options.dailyScreen!.window.startMs && parseTs(m.createdAt) < options.dailyScreen!.window.endMs)),
    );
    if (associatedRooms.length > 0) {
      reasons.push("discussion_room");
      for (const room of associatedRooms) {
        const roomMs = parseTs(room.updatedAt);
        if (roomMs > latestMs) latestMs = roomMs;
      }
    }

    let fileActivity: LocalFileActivity = {
      changed: false,
      latestMtimeMs: null,
      recentPaths: [],
      latestGitCommitMs: null,
    };
    if (daily) fileActivity = daily.files;
    else if (options.inspectLocalFiles) {
      fileActivity = await options.inspectLocalFiles(project, cutoffMs);
    } else if (input.isLocal) {
      fileActivity = await inspectLocalProjectFileActivity(project.cwd, cutoffMs);
    }

    if (fileActivity.latestMtimeMs !== null && fileActivity.latestMtimeMs >= cutoffMs) {
      reasons.push("project_file_change");
      if (fileActivity.latestMtimeMs > latestMs) latestMs = fileActivity.latestMtimeMs;
    }
    if (fileActivity.latestGitCommitMs !== null && fileActivity.latestGitCommitMs >= cutoffMs) {
      reasons.push("git_commit");
      if (fileActivity.latestGitCommitMs > latestMs) latestMs = fileActivity.latestGitCommitMs;
    }

    if (reasons.length === 0) {
      excludedProjects.push({
        nodeId: input.nodeId,
        projectId: project.projectId,
        name: project.name,
        cwd: project.cwd,
        reason: "inactive_over_14d",
      });
      continue;
    }

    const latestFileMs = Math.max(
      fileActivity.latestMtimeMs ?? Number.NEGATIVE_INFINITY,
      fileActivity.latestGitCommitMs ?? Number.NEGATIVE_INFINITY,
    );

    activeProjects.push({
      nodeId: input.nodeId,
      machineLabel: input.machineLabel,
      isLocal: input.isLocal,
      project,
      reasons,
      decisionIds: daily?.decisionIds,
      latestActivityAt: Number.isFinite(latestMs) ? new Date(latestMs).toISOString() : project.updatedAt,
      recentThreadCount,
      recentArchivedThreadCount,
      recentFilePaths: fileActivity.recentPaths,
      latestFileMtimeAt: Number.isFinite(latestFileMs) ? new Date(latestFileMs).toISOString() : null,
      associatedRoomIds: associatedRooms.map((r) => r.roomId),
    });
  }

  return { activeProjects, excludedProjects };
}

/** Read full discussion rooms from a remote fleet client, supporting both summary+getRoom and direct room lists. */
export async function readRemoteRoomsFromClient(client: FleetClientLike): Promise<DiscussionRoom[]> {
  if (!client.listRooms) return [];
  try {
    const listed = await client.listRooms(true);
    const items = Array.isArray(listed) ? listed : ((listed as { rooms?: DiscussionRoomSummary[] })?.rooms ?? []);
    const out: DiscussionRoom[] = [];
    for (const item of items) {
      if ("messages" in item && Array.isArray((item as DiscussionRoom).messages)) {
        out.push(item as DiscussionRoom);
        continue;
      }
      if (!client.getRoom) continue;
      try {
        out.push(await client.getRoom(item.roomId));
      } catch (err) {
        console.warn("[projectAssistantFleet] remote getRoom failed:", item.roomId, err);
      }
    }
    return out;
  } catch (err) {
    console.warn("[projectAssistantFleet] remote listRooms skipped:", err);
    return [];
  }
}

const PRIORITY_REMOTE_SUBDIRS = new Set(["src", "docs", "tests", "artifacts", "output"]);

async function inspectRemoteProjectActivity(
  client: FleetClientLike,
  projectId: string,
  cutoffMs: number,
): Promise<LocalFileActivity> {
  const recentPaths: string[] = [];
  const dirtyDirs = new Set<string>();
  let latestGitCommitMs: number | null = null;
  try {
    const gitStatus = await client.getProjectGitStatus?.(projectId);
    for (const f of gitStatus?.files ?? []) {
      const p = f.relPath ?? f.path;
      if (!p) continue;
      if (recentPaths.length < 25) recentPaths.push(p);
      const norm = p.replace(/\\/g, "/").replace(/^\/+/, "");
      const dir = path.posix.dirname(norm);
      dirtyDirs.add(dir === "." ? "" : dir);
    }
    const commitTs = parseTs(gitStatus?.headCommittedAt ?? gitStatus?.lastCommitAt);
    if (Number.isFinite(commitTs)) latestGitCommitMs = commitTs;
  } catch (err) {
    console.warn("[projectAssistantFleet] remote git-status skipped:", projectId, err);
  }

  let latestMtimeMs: number | null = null;
  const subdirsQueue: Array<{ rel: string; depth: number }> = [];
  const visitedDirs = new Set<string>([""]);
  const collectEntries = (
    entries: Array<{ name?: string; relPath?: string; isDir?: boolean; mtimeMs?: number }> | undefined,
    parentDir: string,
    depth: number,
  ) => {
    for (const entry of entries ?? []) {
      const name = entry.name ?? path.posix.basename(entry.relPath ?? "");
      if (!name || SKIPPED_SCAN_DIRS.has(name)) continue;
      const rel = entry.relPath ?? (parentDir ? `${parentDir}/${name}` : name);
      if (entry.isDir) {
        if (depth < 3 && !visitedDirs.has(rel)) {
          visitedDirs.add(rel);
          subdirsQueue.push({ rel, depth: depth + 1 });
        }
        continue;
      }
      if (typeof entry.mtimeMs === "number" && entry.mtimeMs >= cutoffMs) {
        if (latestMtimeMs === null || entry.mtimeMs > latestMtimeMs) latestMtimeMs = entry.mtimeMs;
        if (recentPaths.length < 25 && !recentPaths.includes(rel)) recentPaths.push(rel);
      }
    }
  };

  try {
    const sortQueue = () => {
      subdirsQueue.sort((a, b) => {
        const rank = (rel: string) => {
          if (rel === "docs/harness" || rel.startsWith("docs/harness/")) return -1;
          return PRIORITY_REMOTE_SUBDIRS.has(rel.split("/")[0] ?? "") ? 0 : 1;
        };
        return rank(a.rel) - rank(b.rel) || a.depth - b.depth;
      });
    };
    const rootRes = await client.listProjectFiles?.(projectId, "");
    collectEntries(rootRes?.entries, "", 0);
    sortQueue();
    let scannedDirs = 0;
    while (subdirsQueue.length > 0 && scannedDirs < 32) {
      const next = subdirsQueue.shift()!;
      scannedDirs++;
      try {
        const subRes = await client.listProjectFiles?.(projectId, next.rel);
        collectEntries(subRes?.entries, next.rel, next.depth);
        sortQueue();
      } catch (err) {
        console.warn("[projectAssistantFleet] remote subdir listProjectFiles skipped:", projectId, next.rel, err);
      }
    }
    // Check real mtimeMs in unvisited parent directories of dirty git files (bounded, never fabricates nowMs).
    let extraDirtyDirs = 0;
    for (const dir of dirtyDirs) {
      if (extraDirtyDirs >= 16) break;
      if (!dir || visitedDirs.has(dir)) continue;
      visitedDirs.add(dir);
      extraDirtyDirs++;
      try {
        const dirtyRes = await client.listProjectFiles?.(projectId, dir);
        collectEntries(dirtyRes?.entries, dir, 3);
      } catch (err) {
        console.warn("[projectAssistantFleet] remote dirty-dir listProjectFiles skipped:", projectId, dir, err);
      }
    }
  } catch (err) {
    console.warn("[projectAssistantFleet] remote listProjectFiles skipped:", projectId, err);
  }

  return {
    changed:
      (latestMtimeMs !== null && latestMtimeMs >= cutoffMs) ||
      (latestGitCommitMs !== null && latestGitCommitMs >= cutoffMs),
    latestMtimeMs,
    recentPaths,
    latestGitCommitMs,
  };
}

function makeRemoteClientWrapper(client: RemoteKernelClient): FleetClientLike {
  return {
    snapshot: (signal) => client.snapshot(signal),
    listBots: (signal) => client.listBots(signal),
    createBot: (body, signal) => client.createBot(body, signal),
    getBotRecipe: (botId, signal) => client.getBotRecipe(botId, signal),
    saveBotRecipe: (botId, content, signal) => client.saveBotRecipe(botId, content, signal),
    getProjectGitStatus: (projectId, signal) => client.getProjectGitStatus(projectId, signal),
    listProjectFiles: (projectId, dir, signal) => client.listProjectFiles(projectId, dir, signal),
    getThreadDetail: (threadId, signal, page) => client.getThreadDetail(threadId, signal, page),
    listRooms: async (includeArchived = true) => {
      const qs = includeArchived ? "?includeArchived=1" : "";
      const res = await client.request(`/api/rooms${qs}`, z.object({ rooms: z.array(DiscussionRoomSummarySchema) }));
      return res.rooms;
    },
    getRoom: (roomId) => client.request(`/api/rooms/${encodeURIComponent(roomId)}`, DiscussionRoomSchema),
  };
}

function findReusableProjectAssistant(
  project: ProjectRecord,
  bots: readonly (BotRecord & { recipeContent?: string })[],
  defaults: AssistantDefaults,
): BotRecord | undefined {
  if (isProjectRecordArchived(project)) return undefined;
  const eligible = bots.filter(
    (bot) => !bot.archived && bot.projectId === project.projectId && isDedicatedProjectAssistantBot(bot, project, defaults),
  );
  if (project.assistantBotId) {
    const bound = eligible.find((b) => b.botId === project.assistantBotId);
    if (bound) return bound;
  }
  return eligible[0];
}

/** Check whether transcript items contain a real user-initiated turn within the activity window. */
export function hasDirectUserTurnInItems(items: readonly TranscriptItem[], cutoffMs: number, untilMs?: number): boolean {
  return items.some((item, itemIndex) => {
    if (item.type !== "user") return false;
    const ts = parseTs(item.createdAt);
    if (ts < cutoffMs || (untilMs !== undefined && ts >= untilMs)) return false;
    return isHumanDirectTranscriptItem(item, {
      prevItem: itemIndex > 0 ? items[itemIndex - 1] ?? null : null,
      itemIndex,
    });
  });
}

async function buildRemoteDirectUserTurnChecker(
  client: FleetClientLike,
  projects: readonly ProjectRecord[],
  threads: readonly ThreadRecord[],
  bots: readonly BotRecord[],
  cutoffMs: number,
  defaults: AssistantDefaults,
): Promise<((threadId: string) => boolean) | undefined> {
  if (!client.getThreadDetail) return undefined;
  const dedicatedBotIds = new Set(
    bots
      .filter((b) => isDedicatedProjectAssistantBot(b, projects.find((p) => p.projectId === b.projectId), defaults))
      .map((b) => b.botId),
  );
  const candidates = threads.filter((t) => {
    const tBot = t.botId ?? (t.originKind === "bot" ? t.originId : undefined);
    const isBriefing = t.originKind === "schedule" || Boolean(tBot && dedicatedBotIds.has(tBot));
    const activityMs = Math.max(parseTs(t.lastActivityAt) || 0, parseTs(t.updatedAt) || 0, parseTs(t.createdAt) || 0);
    return isBriefing && activityMs >= cutoffMs;
  });
  if (candidates.length === 0) return undefined;
  const userTurnThreadIds = new Set<string>();
  await Promise.all(
    candidates.slice(0, 12).map(async (t) => {
      try {
        const detail = await client.getThreadDetail!(t.threadId, undefined, { userOnly: true });
        if (hasDirectUserTurnInItems(detail.items, cutoffMs)) userTurnThreadIds.add(t.threadId);
      } catch (err) {
        console.warn("[projectAssistantFleet] remote getThreadDetail skipped:", t.threadId, err);
      }
    }),
  );
  return (threadId) => userTurnThreadIds.has(threadId);
}

async function provisionAssistantsForNode(params: {
  nodeId: string;
  machineLabel: string;
  isLocal: boolean;
  defaults: AssistantDefaults;
  activities: readonly ActiveBusinessProject[];
  refreshOnly?: readonly ProjectRecord[];
  bots: BotRecord[];
  createBot: (req: CreateBotRequest) => Promise<BotRecord> | BotRecord;
  getRecipe?: (botId: string) => { content: string } | Promise<{ content: string }>;
  saveRecipe?: (botId: string, content: string) => unknown | Promise<unknown>;
  assistants: ProvisionedProjectAssistant[];
}): Promise<void> {
  const { nodeId, machineLabel, isLocal, activities, bots, createBot, getRecipe, saveRecipe, assistants } = params;
  // Recipe maintenance uses no model. Preserve it for recently used assistants even on a quiet day.
  const refresh = async (project: ProjectRecord, bot: BotRecord) => {
    if (getRecipe && saveRecipe) {
      await syncProjectAssistantRecipeIfNeededAsync({ project, botId: bot.botId, getRecipe, saveRecipe });
    }
  };
  for (const project of params.refreshOnly ?? []) {
    const existing = findReusableProjectAssistant(project, bots, params.defaults);
    if (existing) await refresh(project, existing);
  }
  for (const activity of activities) {
    const existing = findReusableProjectAssistant(activity.project, bots, params.defaults);
    if (existing) {
      await refresh(activity.project, existing);
      assistants.push({ nodeId, machineLabel, isLocal, project: activity.project, bot: existing, created: false, reused: true, activity });
      continue;
    }
    const createdBot = await createBot({
      name: formatBotDisplayName(activity.project.name),
      mode: PROJECT_ASSISTANT_MODE,
      ...params.defaults,
      projectId: activity.project.projectId,
      enabled: true,
      recipeContent: buildProjectAssistantRecipe(activity.project),
    });
    bots.push(createdBot);
    assistants.push({ nodeId, machineLabel, isLocal, project: activity.project, bot: createdBot, created: true, reused: false, activity });
  }
}

/**
 * Dynamically select 14-day active business projects across local + online paired remote nodes,
 * exclude system/sandbox/master-control bots, and idempotently provision persistent assistants using the shared role configuration.
 */
export async function ensureActiveProjectAssistants(
  ctx: ProjectFleetContext,
  options: EnsureProjectAssistantsOptions = {},
): Promise<ProjectFleetProvisionResult> {
  const nowMs = options.nowMs ?? Date.now();
  const windowDays = options.windowDays ?? ACTIVE_PROJECT_WINDOW_DAYS;
  const cutoffMs = nowMs - windowDays * DAY_MS;

  const configs = ctx.nodeConfigs();
  const localConfig = configs.find((n) => n.isLocal);
  const localNodeId = localConfig?.nodeId ?? ctx.machine.machineId;
  const localLabel = localConfig?.label ?? ctx.machine.displayName;

  const activeProjects: ActiveBusinessProject[] = [];
  const excludedProjects: ExcludedProjectInfo[] = [];
  const assistants: ProvisionedProjectAssistant[] = [];
  const offlineNodes: NodeFleetFailure[] = [];
  const excludedMasterControlBots: Array<{ nodeId: string; botId: string; name: string }> = [];

  const refreshOnly = (projects: ProjectRecord[], threads: ThreadRecord[], excluded: ExcludedProjectInfo[]) => {
    if (!options.dailyScreen) return [];
    const recent = new Set(threads.filter(t => parseTs(t.lastActivityAt) >= cutoffMs).map(t => t.projectId));
    return projects.filter(p => recent.has(p.projectId) &&
      excluded.some(e => e.projectId === p.projectId && e.reason === "inactive_over_14d"));
  };
  // 1. Local node
  const defaults = resolveProjectAssistantDefaults(ctx.dir);
  const localBots = ctx.bots.list();
  for (const bot of localBots) {
    if (isMasterControlBot(bot)) excludedMasterControlBots.push({ nodeId: localNodeId, botId: bot.botId, name: bot.name });
  }
  const localRooms = options.rooms ? [...options.rooms] : readLocalRooms(ctx);
  const localProjects = ctx.db.projects().map((p) => (ctx.engine ? ctx.engine.meta.project(p) : p));
  const localHasDirectUserTurn =
    options.hasDirectUserTurn ??
    (ctx.store
      ? (threadId: string, cutoff = cutoffMs) => {
          try {
            return hasDirectUserTurnInItems(ctx.store!.read(threadId), cutoff);
          } catch (err) {
            console.warn("[projectAssistantFleet] read transcript for user turn failed:", threadId, err);
            return false;
          }
        }
      : undefined);
  const localSelection = await selectActiveBusinessProjects(
    { nodeId: localNodeId, machineLabel: localLabel, isLocal: true, defaults, projects: localProjects, threads: ctx.db.threads(), bots: localBots, rooms: localRooms },
    { ...options, nowMs, windowDays, hasDirectUserTurn: localHasDirectUserTurn },
  );
  activeProjects.push(...localSelection.activeProjects);
  excludedProjects.push(...localSelection.excludedProjects);
  await provisionAssistantsForNode({
    nodeId: localNodeId,
    machineLabel: localLabel,
    isLocal: true,
    defaults,
    activities: localSelection.activeProjects,
    refreshOnly: refreshOnly(localProjects, ctx.db.threads(), localSelection.excludedProjects),
    bots: localBots,
    createBot: (req) => ctx.bots.create(req),
    getRecipe: ctx.bots.getRecipe ? (botId) => ctx.bots.getRecipe!(botId) : undefined,
    saveRecipe: ctx.bots.saveRecipe ? (botId, content) => ctx.bots.saveRecipe!(botId, content) : undefined,
    assistants,
  });

  // 2. Paired remote nodes
  const remoteConfigs = configs.filter((n) => !n.isLocal);
  if (remoteConfigs.length > 0) {
    const statusReport = options.probeNodes ? await options.probeNodes(configs) : await ctx.nodeStatus(configs);
    const statusById = new Map(statusReport.nodes.map((n) => [n.nodeId, n]));
    const bridge = getPeerBridge(ctx.dir);

    for (const remoteCfg of remoteConfigs) {
      const nodeStatus = statusById.get(remoteCfg.nodeId);
      if (!nodeStatus?.online || nodeStatus.authorized === false) {
        const isAuthFailure =
          nodeStatus?.failureKind === "auth_failed" ||
          nodeStatus?.failureKind === "address_restricted" ||
          (Boolean(nodeStatus?.online) && nodeStatus?.authorized === false);
        offlineNodes.push({
          nodeId: remoteCfg.nodeId,
          machineLabel: remoteCfg.label,
          reason: nodeStatus?.failureDetail || (isAuthFailure ? "远程节点鉴权失败" : "远程节点离线或不可达"),
          failureKind: isAuthFailure ? "unauthorized" : morningFailureKind(nodeStatus, false),
          lastSuccessAt: nodeStatus?.lastSuccessAt ?? null,
        });
        continue;
      }

      const client = options.createRemoteClient
        ? options.createRemoteClient(remoteCfg)
        : makeRemoteClientWrapper(bridge.createClient(remoteCfg, { timeoutMs: 8000 }));
      try {
        const [snap, remoteBotsList, remoteRooms] = await Promise.all([
          client.snapshot(),
          client.listBots(),
          readRemoteRoomsFromClient(client),
        ]);
        const remoteBots = [...remoteBotsList];
        for (const bot of remoteBots) {
          if (isMasterControlBot(bot)) excludedMasterControlBots.push({ nodeId: remoteCfg.nodeId, botId: bot.botId, name: bot.name });
        }
        const remoteHasDirectUserTurn = options.dailyScreen ? undefined :
          options.hasDirectUserTurn ??
          (await buildRemoteDirectUserTurnChecker(client, snap.projects, snap.threads, remoteBots, cutoffMs, defaults));

        const remoteSelection = await selectActiveBusinessProjects(
          { nodeId: remoteCfg.nodeId, machineLabel: remoteCfg.label, isLocal: false, defaults, projects: snap.projects, threads: snap.threads, bots: remoteBots, rooms: remoteRooms },
          {
            ...options,
            nowMs,
            windowDays,
            inspectLocalFiles: options.inspectLocalFiles ?? ((project, cutoff) => inspectRemoteProjectActivity(client, project.projectId, cutoff)),
            hasDirectUserTurn: remoteHasDirectUserTurn,
            dailyScreen: options.dailyScreen && { ...options.dailyScreen, remote: client },
          },
        );
        activeProjects.push(...remoteSelection.activeProjects);
        excludedProjects.push(...remoteSelection.excludedProjects);
        await provisionAssistantsForNode({
          nodeId: remoteCfg.nodeId,
          machineLabel: remoteCfg.label,
          isLocal: false,
          defaults,
          activities: remoteSelection.activeProjects,
          refreshOnly: refreshOnly(snap.projects, snap.threads, remoteSelection.excludedProjects),
          bots: remoteBots,
          createBot: (req) => client.createBot(req),
          getRecipe: client.getBotRecipe ? (botId) => client.getBotRecipe!(botId) : undefined,
          saveRecipe: client.saveBotRecipe ? (botId, content) => client.saveBotRecipe!(botId, content) : undefined,
          assistants,
        });
      } catch (err) {
        offlineNodes.push({
          nodeId: remoteCfg.nodeId,
          machineLabel: remoteCfg.label,
          reason: err instanceof Error ? err.message : String(err),
          failureKind: morningFailureKind(err, true),
          lastSuccessAt: nodeStatus?.lastSuccessAt ?? null,
        });
      }
    }
  }

  return { nowIso: new Date(nowMs).toISOString(), cutoffIso: new Date(cutoffMs).toISOString(), activeProjects, excludedProjects, assistants, offlineNodes, excludedMasterControlBots };
}
