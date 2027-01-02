import { useEffect, useState } from "react";
import { isExpertSubagentBot } from "../../../shared/contracts/botLifecycle";
import type { BotRecord, ThreadRecord } from "../../../shared/protocol";
import { getBotExpertsOverview, type ExpertProposalView } from "../../store/expertClient";
import type { NodeView } from "../../store/workbenchStore";

export interface BindingScopedLike {
  projectId?: string | null;
  bindingEpoch?: string | null;
}

/**
 * Safely read optional `bindingEpoch` from BotRecord / ThreadRecord / ExpertProposalView.
 * Compatible both before and after backend protocol adds `bindingEpoch?: string | null`.
 */
export function readBindingEpoch(record?: { bindingEpoch?: string | null } | null): string | null {
  const raw = (record as { bindingEpoch?: unknown } | null | undefined)?.bindingEpoch;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

/**
 * Strict ownership match between a candidate expert/proposal and a parent bot's active binding.
 * - `projectId` must match exactly (normalized `null` for global/master bots).
 * - When `parentBot` carries a `bindingEpoch`, candidate's `bindingEpoch` must match if present
 *   (explicit `null` also fails against a non-null parent epoch).
 */
export function matchesParentBinding(
  candidate: BindingScopedLike,
  parent: BindingScopedLike,
): boolean {
  const parentProjectId = parent.projectId ?? null;
  const candidateProjectId = candidate.projectId ?? null;
  if (parentProjectId !== candidateProjectId) return false;
  const parentEpoch = readBindingEpoch(parent);
  const candidateEpoch = readBindingEpoch(candidate);
  if (parentEpoch && candidateEpoch && parentEpoch !== candidateEpoch) return false;
  if (
    parentEpoch &&
    "bindingEpoch" in candidate &&
    (candidate as { bindingEpoch?: unknown }).bindingEpoch === null
  ) {
    return false;
  }
  return true;
}

export function filterExpertsForParent(
  experts: readonly BotRecord[],
  parentBot: BotRecord | undefined,
): BotRecord[] {
  if (!parentBot) return [];
  const parentBinding: BindingScopedLike = {
    projectId: parentBot.projectId ?? null,
    bindingEpoch: readBindingEpoch(parentBot),
  };
  return experts.filter(
    (b) =>
      !b.archived &&
      b.parentBotId === parentBot.botId &&
      matchesParentBinding(
        { projectId: b.projectId ?? null, bindingEpoch: (b as BindingScopedLike).bindingEpoch },
        parentBinding,
      ),
  );
}

export function filterProposalsForParent(
  proposals: readonly ExpertProposalView[],
  parentBot: Pick<BotRecord, "botId" | "projectId"> & { bindingEpoch?: string | null },
): ExpertProposalView[] {
  const parentBinding: BindingScopedLike = {
    projectId: parentBot.projectId ?? null,
    bindingEpoch: readBindingEpoch(parentBot),
  };
  return proposals.filter(
    (p) =>
      p.parentBotId === parentBot.botId &&
      matchesParentBinding(
        { projectId: p.projectId ?? null, bindingEpoch: (p as BindingScopedLike).bindingEpoch },
        parentBinding,
      ),
  );
}

export function usePendingExpertProposalCount(
  nodeId: string | undefined,
  parentBotId: string | undefined,
  online: boolean,
  refreshSignal?: string | number | null,
  bindingFilter?: BindingScopedLike,
): number {
  const [count, setCount] = useState(0);
  const filterProjectId = bindingFilter?.projectId ?? null;
  const filterBindingEpoch = readBindingEpoch(bindingFilter);
  const hasBindingFilter = Boolean(bindingFilter);
  useEffect(() => {
    if (!nodeId || !parentBotId || !online) {
      setCount(0);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    void getBotExpertsOverview(nodeId, parentBotId, controller.signal)
      .then((res) => {
        if (cancelled) return;
        const matching = res.proposals.filter((p) => {
          if (p.status !== "pending") return false;
          if (!hasBindingFilter) return true;
          return matchesParentBinding(
            { projectId: p.projectId ?? null, bindingEpoch: (p as BindingScopedLike).bindingEpoch },
            { projectId: filterProjectId, bindingEpoch: filterBindingEpoch },
          );
        });
        setCount(matching.length);
      })
      .catch(() => {
        if (!cancelled) setCount(0);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [nodeId, parentBotId, online, refreshSignal, hasBindingFilter, filterProjectId, filterBindingEpoch]);
  return count;
}

export interface ActiveExpertContext {
  nodeId?: string;
  parentBot?: BotRecord;
  projectId?: string | null;
  projectName?: string;
  bindingEpoch?: string | null;
  experts: BotRecord[];
  expertCount: number;
  expertRunning: boolean;
}

/**
 * Resolve the owning parent bot (and its attached persistent expert subagents) for the currently
 * focused chat or bot draft view. If the user is currently inspecting an expert's own thread,
 * resolves back to its `parentBotId`.
 */
export function deriveActiveExpertContext(opts: {
  nodes: Record<string, NodeView>;
  node?: NodeView;
  thread?: ThreadRecord;
  draftBotChat?: { nodeId: string; botId: string } | null;
}): ActiveExpertContext {
  const targetNode = opts.draftBotChat ? opts.nodes[opts.draftBotChat.nodeId] : opts.node;
  const snap = targetNode?.snapshot;
  if (!targetNode || !snap) {
    return { experts: [], expertCount: 0, expertRunning: false };
  }
  const bots = snap.bots ?? [];
  const rawBotId =
    opts.draftBotChat?.botId ??
    (opts.thread?.originKind === "bot" ? opts.thread.botId ?? opts.thread.originId ?? undefined : undefined);
  let directBot = rawBotId ? bots.find((b) => b.botId === rawBotId && !b.archived) : undefined;
  // If user is on a normal project chat, find that project's dedicated project assistant if any.
  if (!directBot && opts.thread?.projectId) {
    const project = snap.projects.find((p) => p.projectId === opts.thread!.projectId && !p.isSystem && !p.archived);
    if (project?.assistantBotId) {
      directBot = bots.find((b) => b.botId === project.assistantBotId && !b.archived);
    }
    if (!directBot && project) {
      directBot = bots.find(
        (b) => !b.archived && !isExpertSubagentBot(b) && b.projectId === project.projectId && b.isProjectAssistant,
      );
    }
  }
  const parentBot = directBot?.parentBotId
    ? bots.find((b) => b.botId === directBot!.parentBotId && !b.archived)
    : directBot;
  if (!parentBot || isExpertSubagentBot(parentBot)) {
    return { nodeId: targetNode.config.nodeId, experts: [], expertCount: 0, expertRunning: false };
  }
  const experts = filterExpertsForParent(bots, parentBot);
  const expertRunning = experts.some(
    (e) =>
      e.status === "running" ||
      e.status === "maintaining" ||
      Boolean(
        e.activeThreadId &&
          snap.threads.some(
            (t) => t.threadId === e.activeThreadId && (t.status === "running" || t.status === "waiting_approval"),
          ),
      ),
  );
  const boundProject = parentBot.projectId
    ? snap.projects.find((p) => p.projectId === parentBot.projectId)
    : undefined;
  const projectName = parentBot.projectId
    ? (boundProject?.name ?? parentBot.projectId)
    : "全局 / 总控";
  return {
    nodeId: targetNode.config.nodeId,
    parentBot,
    projectId: parentBot.projectId ?? null,
    projectName,
    bindingEpoch: readBindingEpoch(parentBot),
    experts,
    expertCount: experts.length,
    expertRunning,
  };
}
