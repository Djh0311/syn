import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as P from "../shared/protocol";
import { redactSecrets } from "../shared/redaction";
import { RemoteHttpError, type RemoteKernelClient } from "../shared/remoteClient";
import type { IndexDb } from "./db";
import { resolveProjectHarnessPlan } from "./harness/projectPlanReader";
import { getPeerBridge } from "./peerBridge";
import { isProjectRecordArchived } from "./projectLifecycle";
import {
  listProjectDeclaredAutomations,
  listProjectExternalTools,
  resolveContainedProjectPath,
  resolveProjectToolsConfig,
  resolveRealProjectRoot,
} from "./harness/projectHarnessTools";
import type { ScheduleClaimStore, ScheduleIssueRecord } from "./scheduleClaims";

const DEFAULT_QUESTIONS: readonly P.CrossProjectQuestion[] = [
  "active_work",
  "projects",
  "tools",
  "automations",
];
const DEFAULT_REMOTE_TIMEOUT_MS = 2_000;
const DEFAULT_ARTIFACT_MAX_AGE_HOURS = 26;

const IGNORED_SCAN_DIRS = new Set([
  "node_modules",
  ".git",
  ".worktrees",
  ".syn",
  ".harness",
  ".agents",
  ".claude",
  ".codex",
  "dist",
  "build",
  "out",
  ".next",
  ".cache",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  "vendor",
  "tmp",
  "temp",
  ".tmp",
]);

const SOFTWARE_MARKER_FILES = new Set([
  "package.json",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "CMakeLists.txt",
  "Makefile",
  "tsconfig.json",
  "Gemfile",
  "composer.json",
]);

const DELIVERABLE_DIRS = new Set(["deliverables", "outputs", "exports", "artifacts", "reports"]);
const DELIVERABLE_EXTENSIONS = new Set([
  ".md",
  ".pdf",
  ".pptx",
  ".xlsx",
  ".docx",
  ".html",
  ".mp4",
  ".csv",
]);
const PRIORITY_ROOT_DELIVERABLES = new Set(["manifest.json", "index.html", "README.md"]);

export interface CrossProjectReadContext {
  dir: string;
  machine: P.MachineDescriptor;
  db: Pick<IndexDb, "projects" | "threads" | "tools" | "schedules">;
  engine: {
    meta: {
      read(): unknown;
      project(p: P.ProjectRecord, state?: unknown): P.ProjectRecord;
      thread(t: P.ThreadRecord, state?: unknown): P.ConversationThreadRecord;
    };
  };
  scheduler?: {
    claims?: Pick<ScheduleClaimStore, "listIssues">;
  };
  nodeConfigs: () => P.MachineNodeConfig[];
  lastNodeStatus: readonly P.KernelNodeStatus[];
  createRemoteClient?: (
    node: P.MachineNodeConfig,
  ) => Pick<RemoteKernelClient, "health" | "getCrossProjectOverview">;
  remoteTimeoutMs?: number;
}

function formatErrorReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactSecrets(raw).split(/\r?\n/, 1)[0]?.slice(0, 140) || "unknown_error";
}

function capString(value: string | null | undefined, maxLen: number, isDetail: boolean): string | null | undefined {
  if (value == null) return value;
  if (isDetail || value.length <= maxLen) return value;
  return `${value.slice(0, Math.max(1, maxLen - 1))}…`;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, controller: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`Remote node timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isThreadActiveOrErrored(thread: P.ConversationThreadRecord): boolean {
  return (
    thread.status === "running" ||
    thread.status === "waiting_approval" ||
    thread.status === "error" ||
    thread.backgroundWaiting === true
  );
}

interface LightweightProjectInspection {
  readable: boolean;
  hasSoftwareMarker: boolean;
  deliverableCandidates: string[];
}

function inspectProjectWorkspace(projectCwd: string, maxCandidates: number): LightweightProjectInspection {
  const realRoot = resolveRealProjectRoot(projectCwd);
  if (!realRoot) {
    return { readable: false, hasSoftwareMarker: false, deliverableCandidates: [] };
  }

  let rootEntries: fs.Dirent[];
  try {
    rootEntries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch (err) {
    console.warn("[crossProjectRead] readdirSync failed for project root:", realRoot, err);
    return { readable: false, hasSoftwareMarker: false, deliverableCandidates: [] };
  }

  let hasSoftwareMarker = false;
  const candidates: Array<{ relPath: string; priority: number; mtimeMs: number }> = [];

  for (const entry of rootEntries) {
    const name = entry.name;
    if (!name || IGNORED_SCAN_DIRS.has(name)) continue;
    if (name.startsWith(".") && name !== ".syn") continue;

    const abs = path.join(realRoot, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) continue;
    } catch (err) {
      console.warn("[crossProjectRead] lstatSync skipped entry:", abs, err);
      continue;
    }

    if (stat.isFile()) {
      if (SOFTWARE_MARKER_FILES.has(name)) {
        hasSoftwareMarker = true;
      }
      if (PRIORITY_ROOT_DELIVERABLES.has(name)) {
        const priority = name === "manifest.json" ? 0 : name === "index.html" ? 2 : 3;
        candidates.push({ relPath: name, priority, mtimeMs: stat.mtimeMs });
      } else {
        const ext = path.extname(name).toLowerCase();
        if (DELIVERABLE_EXTENSIONS.has(ext)) {
          candidates.push({ relPath: name, priority: 4, mtimeMs: stat.mtimeMs });
        }
      }
      continue;
    }

    if (stat.isDirectory() && DELIVERABLE_DIRS.has(name.toLowerCase())) {
      let subEntries: fs.Dirent[];
      try {
        subEntries = fs.readdirSync(abs, { withFileTypes: true });
      } catch (err) {
        console.warn("[crossProjectRead] readdirSync skipped subdir:", abs, err);
        continue;
      }
      let addedInDir = 0;
      for (const sub of subEntries) {
        if (!sub.name || sub.name.startsWith(".") || IGNORED_SCAN_DIRS.has(sub.name)) continue;
        const subAbs = path.join(abs, sub.name);
        let subStat: fs.Stats;
        try {
          subStat = fs.lstatSync(subAbs);
          if (subStat.isSymbolicLink() || !subStat.isFile()) continue;
        } catch (err) {
          console.warn("[crossProjectRead] lstatSync skipped subentry:", subAbs, err);
          continue;
        }
        const ext = path.extname(sub.name).toLowerCase();
        if (sub.name === "manifest.json" || DELIVERABLE_EXTENSIONS.has(ext) || sub.name.endsWith(".json")) {
          candidates.push({
            relPath: `${name}/${sub.name}`,
            priority: sub.name === "manifest.json" ? 0 : 1,
            mtimeMs: subStat.mtimeMs,
          });
          addedInDir++;
        }
      }
      if (addedInDir === 0) {
        candidates.push({ relPath: `${name}/`, priority: 2, mtimeMs: stat.mtimeMs });
      }
    }
  }

  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.relPath.localeCompare(b.relPath);
  });

  return {
    readable: true,
    hasSoftwareMarker,
    deliverableCandidates: candidates.slice(0, maxCandidates).map((c) => c.relPath),
  };
}

function evaluateDeclaredArtifactHealth(
  projectCwd: string,
  expectedArtifactPath: string | undefined,
  maxAgeHours: number | undefined,
): {
  artifactHealth: "ok" | "missing" | "stale" | "unknown";
  artifactObservedAt: string | null;
  artifactDetail?: string;
} {
  if (!expectedArtifactPath?.trim()) {
    return { artifactHealth: "unknown", artifactObservedAt: null };
  }
  const rawPath = expectedArtifactPath.trim();
  if (rawPath.includes("\0")) {
    return { artifactHealth: "unknown", artifactObservedAt: null, artifactDetail: "产物路径包含非法字符" };
  }

  const maxAgeMs = (maxAgeHours && maxAgeHours > 0 ? maxAgeHours : DEFAULT_ARTIFACT_MAX_AGE_HOURS) * 3_600_000;
  let stat: fs.Stats | null = null;

  const isExplicitAbsolute =
    path.isAbsolute(rawPath) || rawPath.startsWith("~/") || /^[a-zA-Z]:[\\/]/.test(rawPath);

  if (!isExplicitAbsolute) {
    const checked = resolveContainedProjectPath(projectCwd, rawPath, { allowMissingLeaf: true });
    if (!checked) {
      return {
        artifactHealth: "unknown",
        artifactObservedAt: null,
        artifactDetail: "预期产物相对路径越界或不可解析",
      };
    }
    if (!checked.exists || !checked.stat) {
      return {
        artifactHealth: "missing",
        artifactObservedAt: null,
        artifactDetail: `预期产物不存在：${checked.normRel}`,
      };
    }
    stat = checked.stat;
  } else {
    const expanded = rawPath.startsWith("~/") ? path.join(os.homedir(), rawPath.slice(2)) : rawPath;
    if (expanded.split(/[\\/]/).includes("..")) {
      return {
        artifactHealth: "unknown",
        artifactObservedAt: null,
        artifactDetail: "预期产物绝对路径不允许包含上跳段",
      };
    }
    try {
      stat = fs.statSync(expanded);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        return {
          artifactHealth: "missing",
          artifactObservedAt: null,
          artifactDetail: `预期产物不存在：${rawPath}`,
        };
      }
      console.warn("[crossProjectRead] statSync failed for expectedArtifactPath:", expanded, err);
      return {
        artifactHealth: "unknown",
        artifactObservedAt: null,
        artifactDetail: `无法读取产物状态：${formatErrorReason(err)}`,
      };
    }
  }

  const observedAt = stat.mtime.toISOString();
  const ageMs = Date.now() - stat.mtimeMs;
  if (ageMs > maxAgeMs) {
    const ageHours = Math.round((ageMs / 3_600_000) * 10) / 10;
    return {
      artifactHealth: "stale",
      artifactObservedAt: observedAt,
      artifactDetail: `产物已过期（距今约 ${ageHours}h，阈值 ${maxAgeHours ?? DEFAULT_ARTIFACT_MAX_AGE_HOURS}h）`,
    };
  }
  return {
    artifactHealth: "ok",
    artifactObservedAt: observedAt,
  };
}

function deduplicateCrossProjectTools(items: P.CrossProjectToolItem[]): P.CrossProjectToolItem[] {
  const scopeKey = (machineId: string, key: string) => `${machineId || "local"}::${key}`;
  const formalByOriginKey = new Map<string, P.CrossProjectToolItem>();
  const formalByKey = new Map<string, P.CrossProjectToolItem>();

  for (const item of items) {
    if (item.source === "project_doc") continue;
    if (item.originKey) {
      const ok = scopeKey(item.machineId, item.originKey);
      if (!formalByOriginKey.has(ok)) formalByOriginKey.set(ok, item);
    }
    formalByKey.set(scopeKey(item.machineId, item.toolKey), item);
    formalByKey.set(scopeKey(item.machineId, `tool:${item.toolKey}`), item);
    formalByKey.set(scopeKey(item.machineId, `toolbox:${item.toolKey}`), item);
  }

  const out: P.CrossProjectToolItem[] = [];
  const seenFormalOrigins = new Set<string>();
  const seenDocOrigins = new Set<string>();

  for (const item of items) {
    if (item.source !== "project_doc") {
      if (item.originKey) {
        const dedupKey = scopeKey(item.machineId, item.originKey);
        if (seenFormalOrigins.has(dedupKey)) continue;
        seenFormalOrigins.add(dedupKey);
      }
      out.push(item);
      continue;
    }

    // Formal toolbox entry on the SAME machine with same originKey ALWAYS wins (never shadows another machine).
    if (item.originKey && formalByOriginKey.has(scopeKey(item.machineId, item.originKey))) {
      continue;
    }

    const promoted = item.promotedTo?.trim();
    if (promoted) {
      const promotedKey = promoted.replace(/^(?:toolbox|tool):/, "");
      if (
        formalByKey.has(scopeKey(item.machineId, promoted)) ||
        formalByKey.has(scopeKey(item.machineId, promotedKey)) ||
        formalByOriginKey.has(scopeKey(item.machineId, promoted))
      ) {
        continue;
      }
      if (item.originKey) {
        const dedupKey = scopeKey(item.machineId, item.originKey);
        if (seenDocOrigins.has(dedupKey)) continue;
        seenDocOrigins.add(dedupKey);
      }
      out.push({
        ...item,
        available: false,
        callable: false,
        unavailableReason: `已晋升至正式入口 (${promoted})，请通过正式入口排查`,
      });
      continue;
    }

    if (item.originKey) {
      const dedupKey = scopeKey(item.machineId, item.originKey);
      if (seenDocOrigins.has(dedupKey)) continue;
      seenDocOrigins.add(dedupKey);
    }
    out.push(item);
  }

  return out;
}

function matchesMachineFilter(
  filterMachineId: string | undefined,
  nodeId: string,
  machineId: string,
): boolean {
  if (!filterMachineId) return true;
  return machineId === filterMachineId || nodeId === filterMachineId;
}

export async function queryCrossProjectOverview(
  ctx: CrossProjectReadContext,
  rawQuery?: Partial<P.CrossProjectOverviewQuery>,
): Promise<P.CrossProjectOverviewResponse> {
  const query = P.CrossProjectOverviewQuery.parse(rawQuery ?? {});
  const questions: P.CrossProjectQuestion[] = query.questions?.length
    ? [...query.questions]
    : [...DEFAULT_QUESTIONS];
  const questionSet = new Set<P.CrossProjectQuestion>(questions);
  const isDetail = query.depth === "detail";

  const degradedSources: P.CrossProjectDegradedSource[] = [];
  const localMachineId = ctx.machine.machineId;
  let configs: P.MachineNodeConfig[] = [];
  try {
    configs = ctx.nodeConfigs();
  } catch (err) {
    console.warn("[crossProjectRead] nodeConfigs failed:", err);
    degradedSources.push({
      source: "node_configs",
      machineId: localMachineId,
      reason: formatErrorReason(err),
    });
  }
  const localConfig = configs.find((n) => n.isLocal);
  const localNodeId = localConfig?.nodeId ?? ctx.machine.machineId;
  const localMachineLabel =
    ctx.machine.displayName || ctx.machine.hostname || localConfig?.label || localMachineId;

  const includeLocal = matchesMachineFilter(query.machineId, localNodeId, localMachineId);

  let activeWorkItems: P.CrossProjectActiveWorkItem[] = [];
  let projectItems: P.CrossProjectStatusItem[] = [];
  let toolItems: P.CrossProjectToolItem[] = [];
  let automationItems: P.CrossProjectAutomationItem[] = [];

  if (includeLocal) {
    let metaState: unknown;
    let hasMetaState = false;
    try {
      metaState = ctx.engine.meta.read();
      hasMetaState = true;
    } catch (err) {
      console.warn("[crossProjectRead] engine.meta.read failed:", err);
      degradedSources.push({
        source: "conversation_meta",
        nodeId: localNodeId,
        machineId: localMachineId,
        reason: formatErrorReason(err),
      });
    }

    let rawProjects: P.ProjectRecord[] = [];
    let projectsFailed = false;
    try {
      rawProjects = ctx.db.projects().filter((p) => !p.isSystem);
    } catch (err) {
      projectsFailed = true;
      console.warn("[crossProjectRead] db.projects failed:", err);
      degradedSources.push({
        source: "db_projects",
        nodeId: localNodeId,
        machineId: localMachineId,
        reason: formatErrorReason(err),
      });
    }
    const hydratedProjects = rawProjects.map((p) => {
      if (!hasMetaState) return p;
      try {
        return ctx.engine.meta.project(p, metaState);
      } catch (err) {
        console.warn("[crossProjectRead] engine.meta.project failed:", p.projectId, err);
        return p;
      }
    });

    const allProjectById = new Map<string, P.ProjectRecord>(
      hydratedProjects.map((p) => [p.projectId, p]),
    );
    const visibleProjects = hydratedProjects.filter((p) => {
      if (!query.includeArchived && isProjectRecordArchived(p)) return false;
      if (query.projectId && p.projectId !== query.projectId) return false;
      return true;
    });
    const visibleProjectIds = new Set(visibleProjects.map((p) => p.projectId));

    const needThreads = questionSet.has("active_work") || questionSet.has("projects");
    let visibleThreads: P.ConversationThreadRecord[] = [];
    if (needThreads) {
      let rawThreads: P.ThreadRecord[] = [];
      try {
        rawThreads = ctx.db.threads();
      } catch (err) {
        console.warn("[crossProjectRead] db.threads failed:", err);
        degradedSources.push({
          source: "db_threads",
          nodeId: localNodeId,
          machineId: localMachineId,
          reason: formatErrorReason(err),
        });
      }
      for (const rawThread of rawThreads) {
        if (rawThread.originKind === "room") continue;
        if (projectsFailed) {
          if (query.projectId && rawThread.projectId !== query.projectId) continue;
        } else if (!visibleProjectIds.has(rawThread.projectId)) {
          continue;
        }
        if (!query.includeArchived && rawThread.archived) continue;
        let hydrated: P.ConversationThreadRecord;
        if (hasMetaState) {
          try {
            hydrated = ctx.engine.meta.thread(rawThread, metaState);
          } catch (err) {
            console.warn("[crossProjectRead] engine.meta.thread failed:", rawThread.threadId, err);
            hydrated = rawThread;
          }
        } else {
          hydrated = rawThread;
        }
        if (!query.includeArchived && hydrated.archived) continue;
        visibleThreads.push(hydrated);
      }
    }

    // Question 1: active_work
    if (questionSet.has("active_work")) {
      const mainById = new Map<string, P.ConversationThreadRecord>();
      const allChildrenByParent = new Map<string, P.ConversationThreadRecord[]>();

      for (const thread of visibleThreads) {
        if (thread.parentThreadId) {
          const list = allChildrenByParent.get(thread.parentThreadId) ?? [];
          list.push(thread);
          allChildrenByParent.set(thread.parentThreadId, list);
        } else {
          mainById.set(thread.threadId, thread);
        }
      }

      for (const main of mainById.values()) {
        const descendantSubagents: P.ConversationThreadRecord[] = [];
        const visited = new Set<string>([main.threadId]);
        const queue: string[] = [main.threadId];

        while (queue.length > 0) {
          const currentId = queue.shift()!;
          const children = allChildrenByParent.get(currentId);
          if (!children) continue;
          for (const child of children) {
            if (visited.has(child.threadId)) continue;
            visited.add(child.threadId);
            if (isThreadActiveOrErrored(child)) {
              descendantSubagents.push(child);
            }
            queue.push(child.threadId);
          }
        }

        if (!isThreadActiveOrErrored(main) && descendantSubagents.length === 0) continue;

        descendantSubagents.sort((a, b) => {
          if (a.status === "error" && b.status !== "error") return -1;
          if (b.status === "error" && a.status !== "error") return 1;
          return (b.lastActivityAt || "").localeCompare(a.lastActivityAt || "");
        });

        const project = allProjectById.get(main.projectId);
        activeWorkItems.push({
          nodeId: localNodeId,
          machineId: localMachineId,
          machineLabel: localMachineLabel,
          projectId: main.projectId,
          projectName: project?.name ?? main.projectId,
          threadId: main.threadId,
          title: capString(main.title, 120, isDetail) ?? main.threadId,
          status: main.status,
          backgroundWaiting: Boolean(main.backgroundWaiting),
          ...(main.errorMessage ? { errorMessage: capString(main.errorMessage, 180, isDetail) } : {}),
          ...(main.lastActivityAt ? { lastActivityAt: main.lastActivityAt } : {}),
          subagents: descendantSubagents.map((sub) => ({
            threadId: sub.threadId,
            parentThreadId: sub.parentThreadId ?? main.threadId,
            title: capString(sub.title, 120, isDetail) ?? sub.threadId,
            status: sub.status,
            ...(isDetail && sub.entryId ? { entryId: sub.entryId } : {}),
            ...(isDetail && sub.modelId !== undefined ? { modelId: sub.modelId } : {}),
            ...(sub.errorMessage ? { errorMessage: capString(sub.errorMessage, 180, isDetail) } : {}),
            ...(sub.lastActivityAt ? { lastActivityAt: sub.lastActivityAt } : {}),
          })),
        });
      }

      activeWorkItems.sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""));
    }

    // Question 2: projects
    if (questionSet.has("projects")) {
      const threadsByProject = new Map<string, P.ConversationThreadRecord[]>();
      for (const thread of visibleThreads) {
        const list = threadsByProject.get(thread.projectId) ?? [];
        list.push(thread);
        threadsByProject.set(thread.projectId, list);
      }

      for (const project of visibleProjects) {
        const pThreads = threadsByProject.get(project.projectId) ?? [];
        let lastActivityAt: string | null = project.updatedAt ?? project.createdAt ?? null;
        let activeThreadCount = 0;
        let errorThreadCount = 0;

        for (const t of pThreads) {
          const ts = t.lastActivityAt || t.updatedAt;
          if (ts && (!lastActivityAt || ts > lastActivityAt)) {
            lastActivityAt = ts;
          }
          if (!t.archived) {
            if (t.status === "running" || t.status === "waiting_approval" || t.backgroundWaiting === true) {
              activeThreadCount++;
            }
            if (t.status === "error") {
              errorThreadCount++;
            }
          }
        }

        let plan: ReturnType<typeof resolveProjectHarnessPlan> | null = null;
        try {
          plan = resolveProjectHarnessPlan(project.cwd);
        } catch (err) {
          console.warn("[crossProjectRead] resolveProjectHarnessPlan failed:", project.cwd, err);
          degradedSources.push({
            source: `harness_plan:${project.projectId}`,
            nodeId: localNodeId,
            machineId: localMachineId,
            reason: formatErrorReason(err),
          });
        }

        let toolsDocRelPath: string | null = null;
        try {
          const toolsCfg = resolveProjectToolsConfig(project.cwd, ctx.dir, project.projectId);
          toolsDocRelPath = toolsCfg.docExists ? toolsCfg.docRelPath : null;
        } catch (err) {
          console.warn("[crossProjectRead] resolveProjectToolsConfig failed:", project.cwd, err);
          degradedSources.push({
            source: `project_tools_config:${project.projectId}`,
            nodeId: localNodeId,
            machineId: localMachineId,
            reason: formatErrorReason(err),
          });
        }

        const hasHarnessPlan = Boolean(
          plan && (plan.status === "ok" || plan.entryPlanRelPath),
        );
        let projectKind: "software" | "non_software" | "unknown" = "unknown";
        let deliverableEntryRelPath: string | null | undefined;
        let deliverableCandidates: string[] | undefined;

        if (hasHarnessPlan && plan) {
          projectKind = "software";
        } else {
          const inspection = inspectProjectWorkspace(project.cwd, isDetail ? 10 : 3);
          if (!inspection.readable) {
            projectKind = "unknown";
          } else if (inspection.hasSoftwareMarker) {
            projectKind = "software";
          } else {
            projectKind = "non_software";
          }
          if (inspection.deliverableCandidates.length > 0) {
            deliverableCandidates = inspection.deliverableCandidates;
            deliverableEntryRelPath = inspection.deliverableCandidates[0] ?? null;
          } else {
            deliverableEntryRelPath = null;
          }
        }

        projectItems.push({
          nodeId: localNodeId,
          machineId: localMachineId,
          machineLabel: localMachineLabel,
          projectId: project.projectId,
          projectName: project.name,
          cwd: project.cwd,
          archived: isProjectRecordArchived(project),
          projectKind,
          lastActivityAt,
          activeThreadCount,
          errorThreadCount,
          ...(plan?.entryPlanRelPath ? { planRelPath: plan.entryPlanRelPath } : {}),
          ...(plan?.currentStage ? { currentStage: capString(plan.currentStage, 120, isDetail) } : {}),
          ...(plan?.latestHandoffRelPath ? { latestHandoffRelPath: plan.latestHandoffRelPath } : {}),
          ...(deliverableEntryRelPath !== undefined ? { deliverableEntryRelPath } : {}),
          ...(deliverableCandidates ? { deliverableCandidates } : {}),
          ...(toolsDocRelPath !== null ? { toolsDocRelPath } : {}),
        });
      }

      projectItems.sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""));
    }

    const toolScanProjects = visibleProjects.map((p) => ({
      projectId: p.projectId,
      name: p.name,
      cwd: p.cwd,
      archived: query.includeArchived ? false : isProjectRecordArchived(p),
      isSystem: p.isSystem,
    }));

    // Question 3: tools
    if (questionSet.has("tools")) {
      const localTools: P.CrossProjectToolItem[] = [];
      let rawTools: P.ToolRecord[] = [];
      try {
        rawTools = ctx.db.tools();
      } catch (err) {
        console.warn("[crossProjectRead] db.tools failed:", err);
        degradedSources.push({
          source: "db_tools",
          nodeId: localNodeId,
          machineId: localMachineId,
          reason: formatErrorReason(err),
        });
      }

      for (const tool of rawTools) {
        if (tool.projectId) {
          const proj = allProjectById.get(tool.projectId);
          if (proj && !query.includeArchived && isProjectRecordArchived(proj)) continue;
        }

        const project = tool.projectId ? allProjectById.get(tool.projectId) : undefined;
        const available = tool.status !== "error";
        localTools.push({
          ...(tool.originKey ? { originKey: tool.originKey } : {}),
          nodeId: localNodeId,
          machineId: localMachineId,
          machineLabel: localMachineLabel,
          ...(tool.projectId ? { projectId: tool.projectId } : {}),
          ...(project?.name ? { projectName: project.name } : {}),
          source: "toolbox",
          toolKey: tool.toolId,
          title: tool.name,
          description:
            capString(
              tool.purpose || `${tool.kind} 工具（${tool.status}）`,
              180,
              isDetail,
            ) ?? tool.name,
          callable: true,
          available,
          ...(!available ? { unavailableReason: capString(tool.errorMessage || "工具状态异常", 160, isDetail) ?? "工具状态异常" } : {}),
          recentEvidenceStatus: tool.lastRunAt ? "observed" : "unknown",
          lastRunAt: tool.lastRunAt ?? null,
          lastExitCode: tool.lastExitCode ?? null,
        });
      }

      try {
        const externalTools = listProjectExternalTools({
          machineId: localMachineId,
          projects: toolScanProjects,
          dataDir: ctx.dir,
          onReadError: (projectId, docRelPath, reason) => {
            degradedSources.push({
              source: `project_tool_doc:${projectId}:${docRelPath}`,
              nodeId: localNodeId,
              machineId: localMachineId,
              reason: formatErrorReason(reason),
            });
          },
        });
        for (const item of externalTools) {
          const isCandidate = Boolean(item.candidate);
          const hasExplicitEvidence = Boolean(item.evidenceRef);
          localTools.push({
            originKey: item.originKey,
            nodeId: localNodeId,
            machineId: item.machineId || localMachineId,
            machineLabel: localMachineLabel,
            projectId: item.projectId,
            projectName: item.projectName,
            source: "project_doc",
            toolKey: item.toolKey,
            title: item.title,
            description: capString(item.description, 180, isDetail) ?? item.title,
            callable: false,
            available: !isCandidate,
            ...(isCandidate ? { unavailableReason: "待核候选脚本，尚未确认用途" } : {}),
            docRelPath: item.docRelPath,
            ...(item.entryRelPath ? { entryRelPath: item.entryRelPath } : {}),
            ...(item.promotedTo ? { promotedTo: item.promotedTo } : {}),
            recentEvidenceStatus: hasExplicitEvidence ? "observed" : "unknown",
            lastRunAt: hasExplicitEvidence ? (item.observedAt ?? null) : null,
            ...(item.evidenceRef ? { evidenceRef: item.evidenceRef } : {}),
          });
        }
      } catch (err) {
        console.warn("[crossProjectRead] listProjectExternalTools failed:", err);
        degradedSources.push({
          source: "project_external_tools",
          nodeId: localNodeId,
          machineId: localMachineId,
          reason: formatErrorReason(err),
        });
      }

      // Deduplicate across ALL local toolbox + project_doc items BEFORE filtering by projectId,
      // so promoted global toolbox entries still shadow old project scripts when querying one project.
      toolItems = deduplicateCrossProjectTools(localTools);
      if (query.projectId) {
        const originProjectMarker = `/${query.projectId}/`;
        toolItems = toolItems.filter(
          (item) =>
            item.projectId === query.projectId ||
            Boolean(item.originKey && item.originKey.includes(originProjectMarker)),
        );
      }
    }

    // Question 4: automations
    if (questionSet.has("automations")) {
      const openIssuesBySchedule = new Map<string, ScheduleIssueRecord[]>();
      let claimsDegraded = false;
      if (ctx.scheduler?.claims) {
        try {
          for (const issue of ctx.scheduler.claims.listIssues()) {
            if (issue.status !== "open") continue;
            const list = openIssuesBySchedule.get(issue.scheduleId) ?? [];
            list.push(issue);
            openIssuesBySchedule.set(issue.scheduleId, list);
          }
        } catch (err) {
          claimsDegraded = true;
          console.warn("[crossProjectRead] scheduler.claims.listIssues failed:", err);
          degradedSources.push({
            source: "schedule_claims",
            nodeId: localNodeId,
            machineId: localMachineId,
            reason: formatErrorReason(err),
          });
        }
      }

      let rawSchedules: P.ScheduleRecord[] = [];
      try {
        rawSchedules = ctx.db.schedules();
      } catch (err) {
        console.warn("[crossProjectRead] db.schedules failed:", err);
        degradedSources.push({
          source: "db_schedules",
          nodeId: localNodeId,
          machineId: localMachineId,
          reason: formatErrorReason(err),
        });
      }

      for (const schedule of rawSchedules) {
        const project = allProjectById.get(schedule.projectId);
        if (project && !query.includeArchived && isProjectRecordArchived(project)) continue;
        if (query.projectId && schedule.projectId !== query.projectId) continue;

        const openIssues = openIssuesBySchedule.get(schedule.scheduleId) ?? [];
        const openIssueCount = openIssues.length;
        const openIssueSummary = openIssues[0]?.message
          ? capString(openIssues[0].message, 160, isDetail) ?? undefined
          : undefined;
        const artifactHealth: "ok" | "missing" | "stale" | "unknown" = claimsDegraded
          ? "unknown"
          : openIssueCount > 0 || schedule.lastOutcome === "error"
            ? "stale"
            : "unknown";

        automationItems.push({
          nodeId: localNodeId,
          machineId: localMachineId,
          machineLabel: localMachineLabel,
          projectId: schedule.projectId,
          ...(project?.name ? { projectName: project.name } : {}),
          source: "schedule",
          automationId: schedule.scheduleId,
          name: schedule.name,
          enabled: schedule.enabled,
          cronText: schedule.cronText || schedule.cron,
          lastRunAt: schedule.lastRunAt ?? null,
          lastOutcome: schedule.lastOutcome ?? null,
          openIssueCount,
          ...(openIssueSummary ? { openIssueSummary } : {}),
          artifactHealth,
        });
      }

      try {
        const declared = listProjectDeclaredAutomations({
          projects: toolScanProjects,
          dataDir: ctx.dir,
          onReadError: (projectId, docRelPath, reason) => {
            degradedSources.push({
              source: `project_tool_doc:${projectId}:${docRelPath}`,
              nodeId: localNodeId,
              machineId: localMachineId,
              reason: formatErrorReason(reason),
            });
          },
        });
        for (const item of declared) {
          const project = allProjectById.get(item.projectId);
          const health = project
            ? evaluateDeclaredArtifactHealth(project.cwd, item.expectedArtifactPath, item.maxAgeHours)
            : { artifactHealth: "unknown" as const, artifactObservedAt: null };
          automationItems.push({
            nodeId: localNodeId,
            machineId: localMachineId,
            machineLabel: localMachineLabel,
            projectId: item.projectId,
            projectName: item.projectName,
            source: "declared_doc",
            automationId: item.automationId,
            name: item.name,
            ...(item.cronText ? { cronText: item.cronText } : {}),
            openIssueCount: 0,
            ...(item.expectedArtifactPath ? { expectedArtifactPath: item.expectedArtifactPath } : {}),
            artifactHealth: health.artifactHealth,
            artifactObservedAt: health.artifactObservedAt,
            ...(health.artifactDetail && (isDetail || health.artifactHealth !== "ok")
              ? { artifactDetail: capString(health.artifactDetail, 160, isDetail) ?? undefined }
              : {}),
          });
        }
      } catch (err) {
        console.warn("[crossProjectRead] listProjectDeclaredAutomations failed:", err);
        degradedSources.push({
          source: "project_declared_automations",
          nodeId: localNodeId,
          machineId: localMachineId,
          reason: formatErrorReason(err),
        });
      }
    }
  }

  // Cross-machine fan-out (anti-recursion: includeRemoteNodes: false)
  if (query.includeRemoteNodes) {
    const remoteConfigs = configs.filter((n) => !n.isLocal);
    const cachedByNodeId = new Map<string, P.KernelNodeStatus>(
      ctx.lastNodeStatus.map((s) => [s.nodeId, s]),
    );
    const onlineTargets: P.MachineNodeConfig[] = [];

    for (const node of remoteConfigs) {
      const cached = cachedByNodeId.get(node.nodeId);
      if (cached && (cached.online === false || cached.reachable === false)) {
        if (!query.machineId || matchesMachineFilter(query.machineId, node.nodeId, cached.machineId ?? "")) {
          degradedSources.push({
            source: "remote_node",
            nodeId: node.nodeId,
            ...(cached.machineId ? { machineId: cached.machineId } : {}),
            reason: "offline",
          });
        }
        continue;
      }
      if (cached?.machineId && cached.machineId === localMachineId) {
        degradedSources.push({
          source: "remote_node",
          nodeId: node.nodeId,
          machineId: cached.machineId,
          reason: "self_loop",
        });
        continue;
      }
      if (query.machineId && cached?.machineId && !matchesMachineFilter(query.machineId, node.nodeId, cached.machineId)) {
        continue;
      }
      onlineTargets.push(node);
    }

    if (onlineTargets.length > 0) {
      const timeoutMs = ctx.remoteTimeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
      const remoteResults = await Promise.allSettled(
        onlineTargets.map(async (node) => {
          const controller = new AbortController();
          const client = ctx.createRemoteClient
            ? ctx.createRemoteClient(node)
            : getPeerBridge(ctx.dir).createClient(node);

          const fetchSingle = async () => {
            const health = await client.health(controller.signal);
            const remoteMachineId = health.machine.machineId;
            if (remoteMachineId === localMachineId) {
              return { kind: "self_loop" as const, node, remoteMachineId };
            }
            if (query.machineId && !matchesMachineFilter(query.machineId, node.nodeId, remoteMachineId)) {
              return { kind: "filtered" as const, node, remoteMachineId };
            }
            const overview = await client.getCrossProjectOverview(
              {
                questions,
                depth: query.depth,
                ...(query.projectId ? { projectId: query.projectId } : {}),
                includeArchived: query.includeArchived,
                includeRemoteNodes: false,
              },
              controller.signal,
            );
            return { kind: "ok" as const, node, remoteMachineId, overview };
          };

          return withTimeout(fetchSingle(), timeoutMs, controller);
        }),
      );

      for (let i = 0; i < remoteResults.length; i++) {
        const res = remoteResults[i]!;
        const node = onlineTargets[i]!;
        const cached = cachedByNodeId.get(node.nodeId);

        if (res.status === "rejected") {
          const err = res.reason;
          const rawReason = formatErrorReason(err);
          const isTimeout =
            /timed?\s*out|abort/i.test(rawReason) ||
            (err instanceof Error && /Abort|Timeout/.test(err.name));
          const isUnsupported =
            err instanceof RemoteHttpError && (err.status === 404 || err.status === 405 || err.status === 501);
          degradedSources.push({
            source: "remote_node",
            nodeId: node.nodeId,
            ...(cached?.machineId ? { machineId: cached.machineId } : {}),
            reason: isTimeout ? "timeout" : isUnsupported ? "unsupported_remote_version" : rawReason,
          });
          continue;
        }

        if (res.value.kind === "self_loop") {
          degradedSources.push({
            source: "remote_node",
            nodeId: node.nodeId,
            machineId: res.value.remoteMachineId,
            reason: "self_loop",
          });
          continue;
        }

        if (res.value.kind === "filtered") continue;

        const { overview } = res.value;
        if (overview.degradedSources?.length) {
          for (const d of overview.degradedSources) {
            degradedSources.push({
              ...d,
              nodeId: d.nodeId ?? node.nodeId,
              machineId: d.machineId ?? overview.localMachineId,
            });
          }
        }
        if (questionSet.has("active_work") && overview.activeWork) {
          activeWorkItems.push(
            ...overview.activeWork.items.map((item) => ({ ...item, nodeId: node.nodeId })),
          );
        }
        if (questionSet.has("projects") && overview.projects) {
          projectItems.push(
            ...overview.projects.items.map((item) => ({ ...item, nodeId: node.nodeId })),
          );
        }
        if (questionSet.has("tools") && overview.tools) {
          toolItems.push(
            ...overview.tools.items.map((item) => ({ ...item, nodeId: node.nodeId })),
          );
        }
        if (questionSet.has("automations") && overview.automations) {
          automationItems.push(
            ...overview.automations.items.map((item) => ({ ...item, nodeId: node.nodeId })),
          );
        }
      }
    }
  }

  // Final cross-node dedup and sort
  if (questionSet.has("active_work")) {
    activeWorkItems.sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""));
  }
  if (questionSet.has("projects")) {
    projectItems.sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""));
  }
  if (questionSet.has("tools")) {
    toolItems = deduplicateCrossProjectTools(toolItems);
  }

  const response: P.CrossProjectOverviewResponse = {
    generatedAt: new Date().toISOString(),
    localNodeId,
    localMachineId,
    localMachineLabel,
    depth: query.depth,
    questions,
    degradedSources,
    ...(questionSet.has("active_work")
      ? {
          activeWork: {
            totalActiveMain: activeWorkItems.length,
            totalSubagents: activeWorkItems.reduce((sum, item) => sum + item.subagents.length, 0),
            totalErrorSubagents: activeWorkItems.reduce(
              (sum, item) => sum + item.subagents.filter((s) => s.status === "error").length,
              0,
            ),
            items: activeWorkItems,
          },
        }
      : {}),
    ...(questionSet.has("projects")
      ? {
          projects: {
            total: projectItems.length,
            activeCount: projectItems.filter((p) => p.activeThreadCount > 0).length,
            items: projectItems,
          },
        }
      : {}),
    ...(questionSet.has("tools")
      ? {
          tools: {
            total: toolItems.length,
            toolboxCount: toolItems.filter((t) => t.source === "toolbox").length,
            projectDocCount: toolItems.filter((t) => t.source === "project_doc").length,
            items: toolItems,
          },
        }
      : {}),
    ...(questionSet.has("automations")
      ? {
          automations: {
            total: automationItems.length,
            unhealthyCount: automationItems.filter(
              (a) =>
                a.openIssueCount > 0 ||
                a.artifactHealth === "missing" ||
                a.artifactHealth === "stale" ||
                a.lastOutcome === "error",
            ).length,
            items: automationItems,
          },
        }
      : {}),
  };

  return P.CrossProjectOverviewResponse.parse(response);
}
