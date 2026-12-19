import type { ThreadRecord } from "../../shared/protocol";
import type { Entry } from "../acpEntries";
import { findLatestHarnessHandoff, resolveProjectHarnessPlan } from "../harness/projectPlanReader";
import type { ExtendedStartupContextProvider, OpeningDocsSentSet } from "./openingDocsState";
import { buildOpeningToolCheatSheet } from "./toolCheatSheet";
import type { EngineHost } from "./types";

const INTERNAL_SYSTEM_BOT_IDS = new Set(["archive-distiller", "daily-summarizer"]);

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

export async function openingContext(host: EngineHost, thread: ThreadRecord, entry: Entry, skip: boolean) {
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
  const isFirstTurn = !host.store
    .read(id)
    .some((i) => i.type === "assistant" && !i.text.startsWith("[子代理完工回传]"));
  const provider = host.getStartupContextProvider() as ExtendedStartupContextProvider | undefined;
  let startupBlocks: string[] = [];
  let openingSent: OpeningDocsSentSet = { whoami: false, agentsMd: false };
  if (isFirstTurn && provider) {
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
  const harnessOpening = buildHarnessOpeningIndex(host, thread);
  const prefixParts = [
    context || null,
    switchBootstrap || null,
    ...startupBlocks,
    toolCheatSheet || null,
    harnessOpening || null,
  ].filter((part): part is string => Boolean(part));
  return { prefixParts, context, switchBootstrap, startup, openingSent, harnessOpening };
}
