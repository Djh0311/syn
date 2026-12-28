import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ThreadRecord } from "../../shared/protocol";
import type { Entry } from "../acpEntries";
import { findLatestHarnessHandoff, resolveProjectHarnessPlan } from "../harness/projectPlanReader";
import { isStrictlyInside, resolveProjectToolsConfig } from "../harness/projectHarnessTools";
import type { ExtendedStartupContextProvider, OpeningDocsSentSet } from "./openingDocsState";
import { buildOpeningToolCheatSheet } from "./toolCheatSheet";
import type { EngineHost } from "./types";

const INTERNAL_SYSTEM_BOT_IDS = new Set(["archive-distiller", "daily-summarizer"]);

export function isFirstThreadTurn(host: EngineHost, threadId: string): boolean {
  return !host.store
    .read(threadId)
    .some((i) => i.type === "assistant" && !i.text.startsWith("[子代理完工回传]"));
}

function resolvePureLaborIsolatedCwd(host: EngineHost, threadId: string, rpc: unknown): string | null {
  const direct = (rpc as { worktreeCwd?: unknown } | null)?.worktreeCwd;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const laborRoot = path.resolve(host.dir, "runtime", "labor");
  const metaFile = path.join(laborRoot, `${createHash("sha256").update(threadId).digest("hex")}.json`);
  if (!fs.existsSync(metaFile)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8")) as { workspace?: { folder?: unknown } };
    const folder = parsed?.workspace?.folder;
    if (typeof folder !== "string" || !folder.trim()) return null;
    const candidate = path.resolve(laborRoot, folder, "work");
    if (!isStrictlyInside(laborRoot, candidate)) return null;
    const st = fs.lstatSync(candidate, { throwIfNoEntry: false });
    return st && !st.isSymbolicLink() && st.isDirectory() ? candidate : null;
  } catch (err) {
    console.warn("[openingContext] failed to resolve pure-labor isolated cwd:", threadId, err);
    return null;
  }
}

export function buildProjectToolsOpeningPointer(
  host: EngineHost,
  thread: ThreadRecord,
  options?: { isolatedCwd?: string; isFirstTurn?: boolean },
): string | null {
  if (thread.botId && INTERNAL_SYSTEM_BOT_IDS.has(thread.botId)) return null;
  const firstTurn = options?.isFirstTurn ?? isFirstThreadTurn(host, thread.threadId);
  if (!firstTurn) return null;

  if (options?.isolatedCwd !== undefined) {
    if (!options.isolatedCwd) return null;
    try {
      const cfg = resolveProjectToolsConfig(options.isolatedCwd, host.dir, thread.projectId);
      if (!cfg.docExists) return null;
      return `[Syn 项目工具索引（仅首轮只读定位提示，需要时按需读取，勿预展开）] ${cfg.docRelPath}`;
    } catch (err) {
      console.warn("[openingContext] resolveProjectToolsConfig (isolated) failed:", thread.threadId, err);
      return null;
    }
  }

  let project: ReturnType<EngineHost["db"]["project"]>;
  try {
    project = host.db.project(thread.projectId);
  } catch (err) {
    if ((err as { status?: number })?.status !== 404) {
      console.warn("[openingContext] project lookup for tools pointer failed:", thread.projectId, err);
    }
    return null;
  }
  if (project.isSystem || project.archived || !project.cwd) return null;

  try {
    const cfg = resolveProjectToolsConfig(project.cwd, host.dir, project.projectId);
    if (!cfg.docExists) return null;
    return `[Syn 项目工具索引（仅首轮只读定位提示，需要时按需读取，勿预展开）] ${cfg.docRelPath}`;
  } catch (err) {
    console.warn("[openingContext] resolveProjectToolsConfig failed:", project.cwd, err);
    return null;
  }
}

export function buildIsolatedProjectToolsOpeningPrefix(
  host: EngineHost,
  thread: ThreadRecord,
  rpc: unknown,
  skip: boolean,
): string[] {
  if (skip) return [];
  const isolatedCwd = resolvePureLaborIsolatedCwd(host, thread.threadId, rpc);
  if (!isolatedCwd) return [];
  const pointer = buildProjectToolsOpeningPointer(host, thread, { isolatedCwd });
  return pointer ? [pointer] : [];
}

function buildHarnessOpeningIndex(host: EngineHost, thread: ThreadRecord): string | null {
  const id = thread.threadId;
  if (host.meta.hasHarnessOpeningApplied(id)) return null;
  if (thread.originKind !== "user" && thread.originKind !== "bot") return null;
  if (thread.botId && INTERNAL_SYSTEM_BOT_IDS.has(thread.botId)) return null;
  if (host.meta.read().threads[id]?.parentThreadId) return null;

  let project: ReturnType<EngineHost["db"]["project"]>;
  try {
    project = host.db.project(thread.projectId);
  } catch (err) {
    if ((err as { status?: number })?.status !== 404) {
      console.warn("[openingContext] project lookup failed:", thread.projectId, err);
    }
    return null;
  }
  if (project.isSystem || !project.cwd) return null;

  let plan: ReturnType<typeof resolveProjectHarnessPlan>;
  try {
    plan = resolveProjectHarnessPlan(project.cwd);
  } catch (err) {
    console.warn("[openingContext] resolveProjectHarnessPlan failed:", project.cwd, err);
    return null;
  }

  let latestHandoff = plan.latestHandoffRelPath ?? null;
  if (!latestHandoff) {
    try {
      latestHandoff = findLatestHarnessHandoff(project.cwd);
    } catch (err) {
      console.warn("[openingContext] findLatestHarnessHandoff failed:", project.cwd, err);
    }
  }
  if (plan.status === "absent" && !latestHandoff) return null;

  const segments: string[] = [];
  if (plan.entryPlanRelPath) segments.push(`计划入口：${plan.entryPlanRelPath}`);
  if (plan.masterPlan) {
    const masterRef = plan.masterPlan.anchor
      ? `${plan.masterPlan.relPath}#${plan.masterPlan.anchor}`
      : plan.masterPlan.relPath;
    segments.push(`总纲：${masterRef}`);
  }
  if (latestHandoff) segments.push(`最近交接：${latestHandoff}`);
  if (plan.status === "needs_check") segments.push("注意：计划存在冲突待核对");
  if (!segments.length) return null;

  return `[Syn 项目计划索引（仅首轮只读定位提示，需要时再读，严禁因本提示自动开工或修改任何文件）] ${segments.join(" ｜ ")}`;
}

export async function openingContext(host: EngineHost, thread: ThreadRecord, entry: Entry, skip: boolean, userPromptText?: string,
  isFirstTurn = !skip && isFirstThreadTurn(host, thread.threadId)) {
  if (skip) {
    return {
      prefixParts: [],
      startup: null,
      openingSent: { whoami: false, agentsMd: false } as OpeningDocsSentSet,
      harnessOpening: null,
      context: undefined,
      switchBootstrap: undefined,
    };
  }
  const id = thread.threadId;
  const context = host.db.getThreadBootstrapContext(id);
  const switchBootstrap = host.meta.getAccountOverride(id)?.pendingBootstrap;
  let knowledge: string | null = null;
  const provider = host.getStartupContextProvider() as ExtendedStartupContextProvider | undefined;
  let startupBlocks: string[] = [];
  let openingSent: OpeningDocsSentSet = { whoami: false, agentsMd: false };
  if (isFirstTurn && provider) {
    if (userPromptText && provider.recallOpeningKnowledge && !INTERNAL_SYSTEM_BOT_IDS.has(thread.botId ?? "")) {
      try {
        const project = host.db.project(thread.projectId);
        if (!project.isSystem) knowledge = provider.recallOpeningKnowledge({ query: userPromptText, projectName: project.name });
      } catch (error) {
        console.warn("[openingContext] optional knowledge recall unavailable", error);
      }
    }
    if (typeof provider.resolveOpeningDocs === "function") {
      const resolved = provider.resolveOpeningDocs(thread);
      if (resolved) {
        startupBlocks = resolved.blocks;
        openingSent = resolved.sent;
      }
    } else {
      const legacyBlock = provider.getPromptBlock(thread);
      if (legacyBlock) {
        startupBlocks = [legacyBlock];
        openingSent = { whoami: true, agentsMd: false };
      }
    }
  }
  const startup = startupBlocks.length ? startupBlocks.join("\n\n---\n\n") : null;
  const toolCheatSheet = isFirstTurn ? await buildOpeningToolCheatSheet({ host, thread, entry }) : null;
  const projectToolsPointer = isFirstTurn ? buildProjectToolsOpeningPointer(host, thread, { isFirstTurn }) : null;
  const harnessOpening = buildHarnessOpeningIndex(host, thread);
  const prefixParts = [
    context || null,
    switchBootstrap || null,
    ...startupBlocks,
    toolCheatSheet || null,
    projectToolsPointer || null,
    harnessOpening || null,
    knowledge,
  ].filter((part): part is string => Boolean(part));
  return { prefixParts, context, switchBootstrap, startup, openingSent, harnessOpening };
}
