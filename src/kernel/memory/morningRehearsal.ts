import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { DiscussionRoomSchema, DiscussionRoomSummarySchema, type DiscussionRoom } from "../../shared/contracts/rooms";
import { BotRecord, type CreateBotRequest, type MachineNodeConfig } from "../../shared/protocol";
import { httpError } from "../db";
import { getPeerBridge } from "../peerBridge";
import { createRoomService } from "../rooms/roomService";
import type { MarkdownStore } from "./markdownStore";
import {
  MorningBriefingOrchestrator,
  type MorningEditorExecutorInput,
  type MorningOrchestrateDeps,
  type MorningOrchestrationResult,
  type MorningOrchestratorContext,
  type ProjectAssistantBriefExecutorInput,
  type RemoteBriefClientLike,
} from "./morningOrchestrator";
import {
  MORNING_EDITOR_MODEL_ID,
  morningBriefCheckpointPath,
  morningCompanionRelPath,
  morningLocalDay,
  morningReportRelPath,
  morningStatusPath,
} from "./morningOrchestratorHelpers";
import type { FleetClientLike } from "./projectAssistantFleet";

export interface MorningRehearsalRequest {
  day?: string;
  nowMs?: number;
  activeWindowDays?: number;
  rehearsalDir?: string;
  staleInventoryDays?: number;
}

export interface MorningRehearsalSideEffectCounts {
  formalKbWrites: number;
  formalBotActions: number;
  formalNotifications: number;
}

export interface MorningRehearsalStageReceipt {
  stage: "project_assistant" | "morning_editor";
  threadId: string;
  invocationId: string | null;
  synthetic: boolean;
  projectId?: string;
  projectName?: string;
  entryId?: string;
  modelId?: string;
  provider?: string;
}

export interface MorningRehearsalStageEvidence {
  bothStagesRealModel: boolean;
  projectAssistant: {
    realModelCalls: number;
    syntheticCalls: number;
    receipts: MorningRehearsalStageReceipt[];
  };
  morningEditor: {
    realModelCalls: number;
    syntheticCalls: number;
    receipts: MorningRehearsalStageReceipt[];
  };
}

export interface MorningRehearsalResult {
  ok: boolean;
  day: string;
  rehearsalMode: "isolated_model" | "partial_model" | "synthetic_fallback";
  stageEvidence: MorningRehearsalStageEvidence;
  rehearsalDir: string;
  markdownPath: string | null;
  companionPath: string | null;
  statusPath: string;
  sideEffectCounts: MorningRehearsalSideEffectCounts;
  result: MorningOrchestrationResult;
}

const BLOCKED_KB_WRITE_PROPS = new Set([
  "revertChange",
  "revertChangeWithResult",
  "saveMorningAction",
  "setThreadContextEnabled",
  "writeDoc",
  "deleteDoc",
]);

const BLOCKED_BOT_WRITE_PROPS = new Set([
  "sendMessage",
  "update",
  "delete",
  "archive",
  "ensureBotSystemProject",
]);

const BLOCKED_DB_NOTIFICATION_PROPS = new Set([
  "addNotification",
  "resolveNotification",
]);

const BLOCKED_DB_WRITE_PROPS = new Set([
  "createThread",
  "updateThread",
  "deleteThread",
  "createProject",
  "updateProject",
  "deleteProject",
  "createSchedule",
  "updateSchedule",
  "createBot",
  "updateBot",
  "deleteBot",
]);

const BLOCKED_ENGINE_WRITE_PROPS = new Set([
  "sendMessage",
  "abort",
  "resolveApproval",
  "answerQuestion",
]);

function resolveCanonicalPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const trailing: string[] = [];
  let cur = abs;
  let symlinkHops = 0;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return trailing.length ? path.join(real, ...trailing.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const lst = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (lst?.isSymbolicLink() && symlinkHops < 32) {
        cur = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
        symlinkHops++;
        continue;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return trailing.length ? path.join(cur, ...trailing.reverse()) : cur;
      trailing.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isSameOrInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function pathsOverlap(a: string, b: string): boolean {
  return isSameOrInside(a, b) || isSameOrInside(b, a);
}

function resolveFormalKbDirs(memory: MarkdownStore): string[] {
  const dirs = new Set<string>();
  const kbDir = (memory as { kbDir?: string }).kbDir;
  const rootDir = (memory as { rootDir?: string }).rootDir;
  if (typeof kbDir === "string" && kbDir.trim()) dirs.add(resolveCanonicalPath(kbDir));
  if (typeof rootDir === "string" && rootDir.trim()) dirs.add(resolveCanonicalPath(rootDir));
  return [...dirs];
}

function assertRehearsalPathIsolated(
  canonicalPath: string,
  canonicalRehearsalDir: string,
  canonicalCtxDir: string,
  allowedSubdirRoot: string,
  formalKbDirs: readonly string[],
  label: string,
): void {
  for (const formalKbDir of formalKbDirs) {
    if (pathsOverlap(canonicalPath, formalKbDir)) {
      throw httpError(400, `演练目录及其内部路径不能与正式知识库目录重合、包含或嵌套：${label}`);
    }
  }
  if (!isSameOrInside(canonicalPath, canonicalRehearsalDir)) {
    throw httpError(400, `演练目录内部路径越界逃逸（检测到符号链接或外部跳转）：${label}`);
  }
  if (pathsOverlap(canonicalPath, canonicalCtxDir)) {
    const insideAllowedSubdir =
      isSameOrInside(canonicalPath, allowedSubdirRoot) && canonicalPath !== allowedSubdirRoot;
    if (!insideAllowedSubdir) {
      throw httpError(
        400,
        `演练目录及其内部路径不能指向、包含或落入正式数据目录：${label}`,
      );
    }
  }
}

function validateAndResolveRehearsalDir(
  ctx: MorningOrchestratorContext,
  day: string,
  rawRehearsalDir?: string,
): {
  rehearsalDir: string;
  formalKbDirs: string[];
} {
  const canonicalCtxDir = resolveCanonicalPath(ctx.dir);
  const allowedSubdirRoot = path.join(canonicalCtxDir, "modules", "morning-rehearsal");
  const candidate = rawRehearsalDir
    ? rawRehearsalDir
    : path.join(allowedSubdirRoot, `${morningLocalDay()}-${randomUUID().slice(0, 8)}`);
  const canonicalTarget = resolveCanonicalPath(candidate);
  const formalKbDirs = resolveFormalKbDirs(ctx.memory);

  for (const formalKbDir of formalKbDirs) {
    if (pathsOverlap(canonicalTarget, formalKbDir)) {
      throw httpError(400, `演练目录不能与正式知识库目录重合、包含或嵌套：${rawRehearsalDir ?? candidate}`);
    }
  }

  if (pathsOverlap(canonicalTarget, canonicalCtxDir)) {
    const insideAllowedSubdir =
      isSameOrInside(canonicalTarget, allowedSubdirRoot) && canonicalTarget !== allowedSubdirRoot;
    if (!insideAllowedSubdir) {
      throw httpError(
        400,
        `演练目录不能指向、包含或落入正式数据目录（仅允许独立目录或 <dataDir>/modules/morning-rehearsal/<subdir>）：${rawRehearsalDir ?? candidate}`,
      );
    }
  }

  const probePaths = [
    path.join(canonicalTarget, "modules"),
    path.join(canonicalTarget, "modules", "morning"),
    morningStatusPath(canonicalTarget, day),
    morningBriefCheckpointPath(canonicalTarget, day, "__probe__", "__probe__"),
    resolveRehearsalFilePath(canonicalTarget, morningReportRelPath(day)),
    resolveRehearsalFilePath(canonicalTarget, morningCompanionRelPath(day)),
  ];
  for (const probe of probePaths) {
    const canonicalProbe = resolveCanonicalPath(probe);
    assertRehearsalPathIsolated(
      canonicalProbe,
      canonicalTarget,
      canonicalCtxDir,
      allowedSubdirRoot,
      formalKbDirs,
      probe,
    );
  }

  return { rehearsalDir: canonicalTarget, formalKbDirs };
}

function resolveRehearsalFilePath(rehearsalDir: string, relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const root = path.resolve(rehearsalDir);
  const abs = path.resolve(root, normalized);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new Error(`Rehearsal path escapes isolated directory: ${relPath}`);
  }
  return abs;
}

function writeTextAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp.${randomUUID()}`;
  try {
    fs.writeFileSync(tempPath, content, { flag: "wx", mode: 0o600, encoding: "utf8" });
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

function readRehearsalFileOptional(rehearsalDir: string, relPath: string): string | null {
  try {
    const abs = resolveRehearsalFilePath(rehearsalDir, relPath);
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
    return fs.readFileSync(abs, "utf8");
  } catch (err) {
    console.warn("[morningRehearsal] read isolated artifact failed:", relPath, err);
    return null;
  }
}

function makeSyntheticRehearsalBot(body: CreateBotRequest, nowIso: string): BotRecord {
  const botId = `rehearsal-bot-${randomUUID().slice(0, 8)}`;
  return BotRecord.parse({
    botId,
    name: body.name,
    mode: body.mode,
    entryId: body.entryId,
    modelId: body.modelId ?? null,
    effort: body.effort ?? null,
    allowedCommands: body.allowedCommands ?? [],
    maxNativeCompacts: body.maxNativeCompacts ?? 1,
    compactTriggerRatio: body.compactTriggerRatio ?? 0.8,
    postCompactRolloverRatio: body.postCompactRolloverRatio ?? 0.9,
    fallbackRolloverRatio: body.fallbackRolloverRatio ?? 0.9,
    projectId: body.projectId ?? null,
    enabled: body.enabled ?? true,
    archived: false,
    isProjectAssistant: true,
    recipeFile: `rehearsal/${botId}.md`,
    nativeCompactCount: 0,
    status: "idle",
    createdAt: nowIso,
    updatedAt: nowIso,
  });
}

function createRehearsalMemoryProxy(params: {
  realMemory: MarkdownStore;
  rehearsalDir: string;
  formalKbDirs: readonly string[];
  sideEffectCounts: MorningRehearsalSideEffectCounts;
  day: string;
  nowIso: string;
  onWriteArtifact: (relPath: string, absPath: string) => void;
}): MarkdownStore {
  const { realMemory, rehearsalDir, formalKbDirs, sideEffectCounts, day, nowIso, onWriteArtifact } = params;
  const dayMdRel = morningReportRelPath(day);
  const dayCompRel = morningCompanionRelPath(day);
  const isTodayBriefingArtifact = (relPath: string) => relPath === dayMdRel || relPath === dayCompRel;

  return new Proxy(realMemory, {
    get(target, prop, receiver) {
      // Keep the live thresholds and citation history visible without updating either.
      if (prop === "readOnlyMetrics") return true;
      if (prop === "readOptional") {
        return (relPath: string) =>
          isTodayBriefingArtifact(relPath)
            ? readRehearsalFileOptional(rehearsalDir, relPath)
            : target.readOptional(relPath);
      }
      if (prop === "readDoc") {
        return (relPath: string) => {
          if (isTodayBriefingArtifact(relPath)) {
            const content = readRehearsalFileOptional(rehearsalDir, relPath);
            if (content === null) throw new Error(`Rehearsal artifact not found: ${relPath}`);
            return { relPath, title: path.posix.basename(relPath, ".md"), content, updatedAt: nowIso };
          }
          return target.readDoc(relPath);
        };
      }
      if (prop === "getWriteMode") return () => "local";
      if (prop === "prepareForWrite") return async () => undefined;
      if (prop === "flushPending") return async () => ({ status: "skipped" as const });
      if (prop === "runWriteTransaction") {
        return async <T>(fn: () => Promise<T> | T) => await fn();
      }
      if (prop === "applyBatchChanges") {
        return (
          files: Array<{ relPath: string; content: string }>,
          info?: { by?: string; summary?: string },
        ) => {
          const paths: string[] = [];
          for (const file of files) {
            let abs: string;
            try {
              abs = resolveRehearsalFilePath(rehearsalDir, file.relPath);
            } catch (err) {
              sideEffectCounts.formalKbWrites++;
              throw err;
            }
            const canonicalAbs = resolveCanonicalPath(abs);
            if (
              !isSameOrInside(canonicalAbs, rehearsalDir) ||
              formalKbDirs.some((kbDir) => pathsOverlap(canonicalAbs, kbDir))
            ) {
              sideEffectCounts.formalKbWrites++;
              throw new Error(`Rehearsal mode blocks formal KB write target: ${file.relPath}`);
            }
            writeTextAtomic(canonicalAbs, file.content);
            onWriteArtifact(file.relPath, canonicalAbs);
            paths.push(file.relPath);
          }
          return {
            changeId: `rehearsal-${randomUUID().slice(0, 8)}`,
            createdAt: nowIso,
            by: info?.by ?? "morning-editor",
            summary: info?.summary ?? `晨报演练写入 ${day}`,
            paths,
            source: "syn" as const,
          };
        };
      }
      if (typeof prop === "string" && BLOCKED_KB_WRITE_PROPS.has(prop)) {
        return () => {
          sideEffectCounts.formalKbWrites++;
          throw new Error(`Rehearsal mode blocks formal KB mutation: ${prop}`);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function createRehearsalBotsProxy(
  realBots: MorningOrchestratorContext["bots"],
  nowIso: string,
  sideEffectCounts: MorningRehearsalSideEffectCounts,
) {
  return new Proxy(realBots, {
    get(target, prop, receiver) {
      if (prop === "list") return () => [...target.list()];
      if (prop === "create") {
        return (body: CreateBotRequest) => makeSyntheticRehearsalBot(body, nowIso);
      }
      if (prop === "saveRecipe") {
        return () => ({ ok: true, rehearsal: true });
      }
      if (typeof prop === "string" && BLOCKED_BOT_WRITE_PROPS.has(prop)) {
        return () => {
          sideEffectCounts.formalBotActions++;
          throw new Error(`Rehearsal mode blocks formal bot action: ${prop}`);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function createRehearsalDbProxy(
  realDb: MorningOrchestratorContext["db"],
  sideEffectCounts: MorningRehearsalSideEffectCounts,
) {
  return new Proxy(realDb, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && BLOCKED_DB_NOTIFICATION_PROPS.has(prop)) {
        return () => {
          sideEffectCounts.formalNotifications++;
          throw new Error(`Rehearsal mode blocks formal notification DB mutation: ${prop}`);
        };
      }
      if (typeof prop === "string" && BLOCKED_DB_WRITE_PROPS.has(prop)) {
        return () => {
          sideEffectCounts.formalBotActions++;
          throw new Error(`Rehearsal mode blocks formal DB mutation: ${prop}`);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function createRehearsalEngineProxy(
  realEngine: MorningOrchestratorContext["engine"],
  sideEffectCounts: MorningRehearsalSideEffectCounts,
) {
  return new Proxy(realEngine, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && BLOCKED_ENGINE_WRITE_PROPS.has(prop)) {
        return () => {
          sideEffectCounts.formalBotActions++;
          throw new Error(`Rehearsal mode blocks formal engine action: ${prop}`);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function makeRealReadOnlyRemoteBase(
  ctx: MorningOrchestratorContext,
  node: MachineNodeConfig,
  overrideDeps?: MorningOrchestrateDeps,
): Partial<RemoteBriefClientLike> & FleetClientLike {
  if (overrideDeps?.createRemoteBriefClient) return overrideDeps.createRemoteBriefClient(node);
  if (overrideDeps?.createRemoteClient) return overrideDeps.createRemoteClient(node);
  const rawClient = getPeerBridge(ctx.dir).createClient(node, { timeoutMs: 12_000 });
  return {
    snapshot: (signal) => rawClient.snapshot(signal),
    listBots: (signal) => rawClient.listBots(signal),
    createBot: (body, signal) => rawClient.createBot(body, signal),
    getBotRecipe: (botId, signal) => rawClient.getBotRecipe(botId, signal),
    saveBotRecipe: (botId, content, signal) => rawClient.saveBotRecipe(botId, content, signal),
    getProjectGitStatus: (projectId, signal) => rawClient.getProjectGitStatus(projectId, signal),
    listProjectFiles: (projectId, dir, signal) => rawClient.listProjectFiles(projectId, dir, signal),
    getThreadDetail: (threadId, signal, page) => rawClient.getThreadDetail(threadId, signal, page),
    getProjectHarnessPlan: (projectId, signal) => rawClient.getProjectHarnessPlan(projectId, signal),
    listRooms: async (includeArchived = true) => {
      const qs = includeArchived ? "?includeArchived=1" : "";
      const res = await rawClient.request(`/api/rooms${qs}`, z.object({ rooms: z.array(DiscussionRoomSummarySchema) }));
      return res.rooms;
    },
    getRoom: (roomId) => rawClient.request(`/api/rooms/${encodeURIComponent(roomId)}`, DiscussionRoomSchema),
  };
}

function wrapRemoteClientForRehearsal(
  base: Partial<RemoteBriefClientLike> & FleetClientLike,
  nowIso: string,
  sideEffectCounts: MorningRehearsalSideEffectCounts,
): RemoteBriefClientLike {
  return {
    snapshot: (signal) => base.snapshot(signal),
    listBots: async (signal) => [...(await base.listBots(signal))],
    createBot: async (body) => makeSyntheticRehearsalBot(body, nowIso),
    ...(typeof base.getBotRecipe === "function"
      ? { getBotRecipe: (botId: string, signal?: AbortSignal) => base.getBotRecipe!(botId, signal) }
      : {}),
    saveBotRecipe: async () => ({ ok: true, rehearsal: true }),
    ...(typeof base.getProjectGitStatus === "function"
      ? { getProjectGitStatus: (projectId: string, signal?: AbortSignal) => base.getProjectGitStatus!(projectId, signal) }
      : {}),
    ...(typeof base.listProjectFiles === "function"
      ? { listProjectFiles: (projectId: string, dir?: string, signal?: AbortSignal) => base.listProjectFiles!(projectId, dir, signal) }
      : {}),
    ...(typeof base.listRooms === "function"
      ? { listRooms: (includeArchived?: boolean) => base.listRooms!(includeArchived) }
      : {}),
    ...(typeof base.getRoom === "function"
      ? { getRoom: (roomId: string) => base.getRoom!(roomId) }
      : {}),
    sendBotMessage: async () => {
      sideEffectCounts.formalBotActions++;
      throw new Error("Rehearsal mode blocks formal remote bot message");
    },
    getThreadDetail: async (threadId, signal, page) => {
      if (!base.getThreadDetail) throw new Error(`Remote client lacks getThreadDetail for ${threadId}`);
      return (await base.getThreadDetail(threadId, signal, page)) as Awaited<ReturnType<RemoteBriefClientLike["getThreadDetail"]>>;
    },
    ...(typeof base.getProjectHarnessPlan === "function"
      ? { getProjectHarnessPlan: (projectId: string, signal?: AbortSignal) => base.getProjectHarnessPlan!(projectId, signal) }
      : {}),
  };
}

function readRealLocalRoomsSafe(ctx: MorningOrchestratorContext): DiscussionRoom[] | undefined {
  const roomsDir = path.join(ctx.dir, "modules", "rooms");
  if (!fs.existsSync(roomsDir)) return undefined;
  try {
    const svc = createRoomService({ dir: ctx.dir, bus: ctx.bus });
    const out: DiscussionRoom[] = [];
    for (const summary of svc.listRooms(true)) {
      try {
        out.push(svc.getRoom(summary.roomId));
      } catch (err) {
        console.warn("[morningRehearsal] read local room detail skipped:", summary.roomId, err);
      }
    }
    return out;
  } catch (err) {
    console.warn("[morningRehearsal] read local rooms skipped:", err);
    return undefined;
  }
}

async function defaultRehearsalProjectBriefRunner(input: ProjectAssistantBriefExecutorInput) {
  const reasons = input.assistant.activity.reasons.join("、") || "常规演练取材";
  const files = input.assistant.activity.recentFilePaths.slice(0, 5).join("、");
  const lines = [
    `[演练简报] ${input.assistant.project.name}（${input.assistant.machineLabel}）`,
    `- 活动线索：${reasons}`,
    ...(files ? [`- 近期变动文件：${files}`] : []),
    ...(input.longUserMessages.length > 0 ? [`- 超 500 字用户原话：${input.longUserMessages.length} 条`] : []),
  ];
  return {
    threadId: `rehearsal-thread-${randomUUID().slice(0, 8)}`,
    text: lines.join("\n"),
    status: "ok" as const,
    synthetic: true,
  };
}

async function defaultRehearsalEditorRunner(input: MorningEditorExecutorInput) {
  const progressLines = input.briefs.length
    ? input.briefs.map((b) => `- ${b.projectName}（${b.machineLabel}）：${b.status === "no_change" ? "无实质变化" : "已采集实时演练简报"}`)
    : ["- 昨日无活跃业务项目变动"];
  const backgroundLines = input.missingSources.length
    ? input.missingSources.map((m) => `- [${m.sourceKind}] ${m.label}：${m.reason}`)
    : ["- 本次演练数据来源完整，无缺源异常"];
  const markdown = [
    `# 每日晨报（演练） · ${input.day}`,
    "",
    "## 今日真需出面",
    "- 今天没什么要你操心（零副作用演练生成）",
    "",
    "## 昨日实质推进",
    ...progressLines,
    "",
    "## 关注与背景",
    ...backgroundLines,
  ].join("\n");
  const companion = {
    schemaVersion: 1,
    date: input.day,
    finalizedAt: new Date().toISOString(),
    editorModel: MORNING_EDITOR_MODEL_ID,
    featuredDecisions: [],
    highlights: input.briefs.map((b) => ({
      id: `rehearsal-brief:${b.nodeId}:${b.projectId}`,
      section: "change",
      title: `${b.projectName} · 演练摘要`,
      summary: b.briefMarkdown.split(/\r?\n/).slice(0, 2).join("；").slice(0, 200),
      locator: {
        nodeId: b.nodeId,
        machineLabel: b.machineLabel,
        projectId: b.projectId,
        projectName: b.projectName,
        threadId: b.threadId,
      },
    })),
    missingSources: input.missingSources,
    projectBriefCount: input.briefs.length,
    coverageNote: "零副作用演练模式生成，未写入正式知识库、未创建正式助手、未触发正式推送。",
  };
  return {
    threadId: `rehearsal-editor-${randomUUID().slice(0, 8)}`,
    text: [
      "<<<MORNING_MARKDOWN>>>",
      markdown,
      "<<<END_MORNING_MARKDOWN>>>",
      "<<<MORNING_COMPANION_JSON>>>",
      JSON.stringify(companion, null, 2),
      "<<<END_MORNING_COMPANION_JSON>>>",
    ].join("\n"),
    synthetic: true,
  };
}

/**
 * Run a zero-side-effect morning briefing rehearsal against real live local & remote data.
 * Hard-disconnects formal KB writers, formal bot/thread mutations, and formal notifications at the DI boundary,
 * writing all state, checkpoints, and output artifacts exclusively into `rehearsalDir`.
 */
export async function runMorningRehearsal(
  ctx: MorningOrchestratorContext,
  req: MorningRehearsalRequest = {},
  overrideDeps: MorningOrchestrateDeps = {},
): Promise<MorningRehearsalResult> {
  const nowMs = req.nowMs ?? overrideDeps.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const day = req.day ?? overrideDeps.day ?? morningLocalDay(new Date(nowMs));
  const defaultRehearsalDir = path.join(ctx.dir, "modules", "morning-rehearsal", `${day}-${randomUUID().slice(0, 8)}`);
  const { rehearsalDir, formalKbDirs } = validateAndResolveRehearsalDir(ctx, day, req.rehearsalDir ?? defaultRehearsalDir);
  fs.mkdirSync(rehearsalDir, { recursive: true, mode: 0o700 });

  const sideEffectCounts: MorningRehearsalSideEffectCounts = {
    formalKbWrites: 0,
    formalBotActions: 0,
    formalNotifications: 0,
  };
  const assistantReceipts: MorningRehearsalStageReceipt[] = [];
  const editorReceipts: MorningRehearsalStageReceipt[] = [];
  const hasCustomAssistantRunner = typeof overrideDeps.runProjectAssistantBrief === "function";
  const hasCustomEditorRunner = typeof overrideDeps.runMorningEditor === "function";

  let markdownPath: string | null = null;
  let companionPath: string | null = null;
  const dayMdRel = morningReportRelPath(day);
  const dayCompRel = morningCompanionRelPath(day);

  const rehearsalMemory = createRehearsalMemoryProxy({
    realMemory: ctx.memory,
    rehearsalDir,
    formalKbDirs,
    sideEffectCounts,
    day,
    nowIso,
    onWriteArtifact: (relPath, absPath) => {
      if (relPath === dayMdRel) markdownPath = absPath;
      if (relPath === dayCompRel) companionPath = absPath;
    },
  });

  const rehearsalCtx: MorningOrchestratorContext = {
    ...ctx,
    dir: rehearsalDir,
    configDataDir: ctx.configDataDir ?? ctx.dir,
    db: createRehearsalDbProxy(ctx.db, sideEffectCounts),
    bots: createRehearsalBotsProxy(ctx.bots, nowIso, sideEffectCounts),
    engine: createRehearsalEngineProxy(ctx.engine, sideEffectCounts),
    memory: rehearsalMemory,
    publishMemory: () => undefined,
    ensureKbMirrorFresh: undefined,
  };

  const remoteProxyCache = new Map<string, RemoteBriefClientLike>();
  const getRehearsalRemoteClient = (node: MachineNodeConfig): RemoteBriefClientLike => {
    let wrapped = remoteProxyCache.get(node.nodeId);
    if (!wrapped) {
      wrapped = wrapRemoteClientForRehearsal(makeRealReadOnlyRemoteBase(ctx, node, overrideDeps), nowIso, sideEffectCounts);
      remoteProxyCache.set(node.nodeId, wrapped);
    }
    return wrapped;
  };

  const wrappedProjectAssistantRunner: NonNullable<MorningOrchestrateDeps["runProjectAssistantBrief"]> = async (input) => {
    const runner = overrideDeps.runProjectAssistantBrief ?? defaultRehearsalProjectBriefRunner;
    const out = await runner(input);
    const threadId = typeof out.threadId === "string" ? out.threadId.trim() : "";
    const receipt = "executionReceipt" in out ? out.executionReceipt : undefined;
    const invocationId =
      receipt?.realModel === true && typeof receipt.invocationId === "string" ? receipt.invocationId.trim() : "";
    const hasVerifiedRealExecution =
      hasCustomAssistantRunner &&
      !out.synthetic &&
      Boolean(threadId) &&
      Boolean(invocationId) &&
      Boolean(out.text?.trim()) &&
      out.status !== "busy_user_fallback";
    const isSynthetic = !hasVerifiedRealExecution;
    assistantReceipts.push({
      stage: "project_assistant",
      threadId,
      invocationId: invocationId || null,
      synthetic: isSynthetic,
      projectId: input.assistant.project.projectId,
      projectName: input.assistant.project.name,
      entryId: receipt?.entryId?.trim() || input.assistant.bot.entryId,
      ...(receipt?.modelId?.trim()
        ? { modelId: receipt.modelId.trim() }
        : input.assistant.bot.modelId
          ? { modelId: input.assistant.bot.modelId }
          : {}),
      ...(receipt?.provider?.trim() ? { provider: receipt.provider.trim() } : {}),
    });
    return isSynthetic ? { ...out, synthetic: true } : out;
  };

  const wrappedMorningEditorRunner: NonNullable<MorningOrchestrateDeps["runMorningEditor"]> = async (input) => {
    const runner = overrideDeps.runMorningEditor ?? defaultRehearsalEditorRunner;
    const out = await runner(input);
    const threadId = typeof out.threadId === "string" ? out.threadId.trim() : "";
    const receipt = "executionReceipt" in out ? out.executionReceipt : undefined;
    const invocationId =
      receipt?.realModel === true && typeof receipt.invocationId === "string" ? receipt.invocationId.trim() : "";
    const hasVerifiedRealExecution =
      hasCustomEditorRunner &&
      !out.synthetic &&
      Boolean(threadId) &&
      Boolean(invocationId) &&
      Boolean(out.text?.trim());
    const isSynthetic = !hasVerifiedRealExecution;
    editorReceipts.push({
      stage: "morning_editor",
      threadId,
      invocationId: invocationId || null,
      synthetic: isSynthetic,
      entryId: receipt?.entryId?.trim() || input.entryId,
      modelId: receipt?.modelId?.trim() || input.modelId,
      ...(receipt?.provider?.trim() ? { provider: receipt.provider.trim() } : {}),
    });
    return isSynthetic ? { ...out, synthetic: true } : out;
  };

  const localRooms = overrideDeps.rooms ?? readRealLocalRoomsSafe(ctx);
  const rehearsalDeps: MorningOrchestrateDeps = {
    ...overrideDeps,
    day,
    nowMs,
    ...(req.activeWindowDays !== undefined ? { windowDays: req.activeWindowDays } : {}),
    ...(req.staleInventoryDays !== undefined ? { staleInventoryDays: req.staleInventoryDays } : {}),
    ...(localRooms !== undefined ? { rooms: localRooms } : {}),
    createRemoteClient: getRehearsalRemoteClient,
    createRemoteBriefClient: getRehearsalRemoteClient,
    runProjectAssistantBrief: wrappedProjectAssistantRunner,
    runMorningEditor: wrappedMorningEditorRunner,
    sendFeishuDigest: async () => {
      sideEffectCounts.formalNotifications++;
      throw new Error("Rehearsal mode blocks formal Feishu notification");
    },
  };

  const orchestrator = new MorningBriefingOrchestrator(rehearsalCtx, rehearsalDeps);
  const result = await orchestrator.orchestrate();
  const resolvedMdPath = resolveRehearsalFilePath(rehearsalDir, dayMdRel);
  const resolvedCompPath = resolveRehearsalFilePath(rehearsalDir, dayCompRel);
  if (!markdownPath && fs.existsSync(resolvedMdPath)) markdownPath = resolvedMdPath;
  if (!companionPath && fs.existsSync(resolvedCompPath)) companionPath = resolvedCompPath;
  const statusPath = morningStatusPath(rehearsalDir, day);

  const realAssistantCalls = assistantReceipts.filter((r) => !r.synthetic).length;
  const syntheticAssistantCalls = assistantReceipts.length - realAssistantCalls;
  const realEditorCalls = editorReceipts.filter((r) => !r.synthetic).length;
  const syntheticEditorCalls = editorReceipts.length - realEditorCalls;
  const assistantStageReal =
    hasCustomAssistantRunner && realAssistantCalls > 0 && result.projectAssistantCalls > 0;
  const editorStageReal = hasCustomEditorRunner && realEditorCalls > 0 && result.editorCalls > 0;
  const bothStagesRealModel = assistantStageReal && editorStageReal;
  const rehearsalMode: MorningRehearsalResult["rehearsalMode"] = bothStagesRealModel
    ? "isolated_model"
    : assistantStageReal || editorStageReal
      ? "partial_model"
      : "synthetic_fallback";

  return {
    ok: true,
    day,
    rehearsalMode,
    stageEvidence: {
      bothStagesRealModel,
      projectAssistant: {
        realModelCalls: realAssistantCalls,
        syntheticCalls: syntheticAssistantCalls,
        receipts: assistantReceipts,
      },
      morningEditor: {
        realModelCalls: realEditorCalls,
        syntheticCalls: syntheticEditorCalls,
        receipts: editorReceipts,
      },
    },
    rehearsalDir,
    markdownPath,
    companionPath,
    statusPath,
    sideEffectCounts,
    result,
  };
}
