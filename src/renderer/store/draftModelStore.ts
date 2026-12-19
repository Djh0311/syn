import { isDoubleEffortModelId, sanitizeDoubleEffortModelId, stripModelEffortSuffix } from "../../shared/modelIdentity";
import type { ConversationThreadRecord, KernelSnapshot, TranscriptItem } from "../../shared/protocol";
import { DEFAULT_OPENING_DOCS, resolveDefaultOpeningDocs } from "../../shared/openingDocsDefaults";
import {
  bumpNavigationGeneration,
  getState,
  setState,
  type DraftBotChat,
  type DraftChat,
} from "./nodeConnectionStore";

export interface ThreadStartStateInput {
  thread?: Pick<
    ConversationThreadRecord,
    "acpSessionId" | "previousThreadId" | "parentThreadId" | "handoffMeta" | "status" | "archived"
  > | null;
  items?: readonly Pick<TranscriptItem, "type">[];
  loading?: boolean;
  running?: boolean;
}

/**
 * Shared predicate deciding whether the below-composer auxiliary bar must be cleared (0 DOM).
 * While loading is true, returns true so the auxiliary bar never flashes before transcript state arrives.
 */
export function isThreadStartedForComposer({
  thread,
  items,
  loading = false,
  running = false,
}: ThreadStartStateInput): boolean {
  if (loading || running) return true;
  if (!thread) return false;
  return Boolean(
    thread.archived ||
      thread.acpSessionId ||
      thread.previousThreadId ||
      thread.parentThreadId ||
      thread.handoffMeta?.fromThreadId ||
      thread.status === "running" ||
      thread.status === "waiting_approval" ||
      thread.status === "error" ||
      thread.status === "load_error" ||
      items?.some((item) => item.type === "user"),
  );
}

const LAST_MODEL_KEY = "syn-last-model-v1";
const LAST_MODEL_BY_NODE_KEY = "syn-last-model-by-node-v2";
const DEFAULT_NODE_MODEL_SLOT = "__default__";

let selectThreadHandler: ((nodeId: string, threadId: string) => Promise<void>) | undefined;
let draftHasEnhancementsHandler: ((draft: DraftChat) => boolean) | undefined;

export function registerDraftSelectThread(fn: (nodeId: string, threadId: string) => Promise<void>): void {
  selectThreadHandler = fn;
}

export function registerDraftHasEnhancements(fn: (draft: DraftChat) => boolean): void {
  draftHasEnhancementsHandler = fn;
}

export function isPoisonedDoubleEffortModelId(modelId?: string): boolean {
  return isDoubleEffortModelId(modelId);
}

export function sanitizePoisonedModelId(modelId?: string): string {
  return sanitizeDoubleEffortModelId(modelId);
}

export function isEntryModelAvailable(
  entry: KernelSnapshot["entries"][number] | undefined,
  id?: string,
): boolean {
  if (!id || !entry) return false;
  if (isDoubleEffortModelId(id)) return false;
  const variant = /^(.*)\[([^\]]+)\]$/.exec(id);
  return entry.models.some(
    (m) =>
      m.modelId === id ||
      (variant &&
        !m.variantEffort &&
        stripModelEffortSuffix(m.modelId).effort === undefined &&
        !/\[[^\]]+\]$/.test(m.modelId.trim()) &&
        m.modelId === variant[1] &&
        m.efforts?.includes(variant[2])),
  );
}

function readNodeModelMap(): Record<string, { entryId?: string; modelId?: string }> {
  try {
    const raw = localStorage.getItem(LAST_MODEL_BY_NODE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, { entryId?: string; modelId?: string }> = {};
    let healed = false;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const rec = v as { entryId?: unknown; modelId?: unknown };
      const entryId = typeof rec.entryId === "string" ? rec.entryId : undefined;
      const rawModel = typeof rec.modelId === "string" ? rec.modelId : undefined;
      const cleaned = rawModel !== undefined ? sanitizePoisonedModelId(rawModel) : undefined;
      if (rawModel !== undefined && cleaned !== rawModel) healed = true;
      out[k] = { entryId, modelId: cleaned };
    }
    if (healed) {
      try {
        localStorage.setItem(LAST_MODEL_BY_NODE_KEY, JSON.stringify(out));
      } catch {
        /* ignore */
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveLastModelChoice(entryId: string, modelId: string, nodeId?: string) {
  try {
    const cleanModelId = sanitizePoisonedModelId(modelId);
    const slot = nodeId?.trim() || DEFAULT_NODE_MODEL_SLOT;
    const map = readNodeModelMap();
    map[slot] = { entryId, modelId: cleanModelId };
    localStorage.setItem(LAST_MODEL_BY_NODE_KEY, JSON.stringify(map));
    // Heal legacy v1 key if present so poisoned double-suffix values never linger in storage.
    const rawLegacy = localStorage.getItem(LAST_MODEL_KEY);
    if (rawLegacy) {
      if (nodeId?.trim()) {
        localStorage.removeItem(LAST_MODEL_KEY);
      } else {
        localStorage.setItem(LAST_MODEL_KEY, JSON.stringify({ entryId, modelId: cleanModelId }));
      }
    }
  } catch {
    /* ignore */
  }
}

export function loadLastModelChoice(nodeId?: string): { entryId?: string; modelId?: string } {
  try {
    const map = readNodeModelMap();
    const trimmedNode = nodeId?.trim();
    if (trimmedNode) {
      if (Object.hasOwn(map, trimmedNode)) return map[trimmedNode] ?? {};
      if (Object.hasOwn(map, DEFAULT_NODE_MODEL_SLOT)) return map[DEFAULT_NODE_MODEL_SLOT] ?? {};
      if (Object.keys(map).length > 0) return {};
    } else if (Object.hasOwn(map, DEFAULT_NODE_MODEL_SLOT)) {
      return map[DEFAULT_NODE_MODEL_SLOT] ?? {};
    }
    const raw = localStorage.getItem(LAST_MODEL_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    const entryId = typeof parsed?.entryId === "string" ? parsed.entryId : undefined;
    const rawModelId = typeof parsed?.modelId === "string" ? parsed.modelId : undefined;
    const healedModelId = rawModelId !== undefined ? sanitizePoisonedModelId(rawModelId) : undefined;
    if (rawModelId !== undefined && healedModelId !== rawModelId) {
      try {
        localStorage.setItem(LAST_MODEL_KEY, JSON.stringify({ entryId, modelId: healedModelId }));
      } catch {
        /* ignore */
      }
    }
    return { entryId, modelId: healedModelId };
  } catch {
    return {};
  }
}

export function draftDefaults(
  snapshot: KernelSnapshot,
  currentEntryId?: string,
  manualEntryId?: string,
  nodeId?: string,
) {
  const installed = snapshot.entries.filter((e) => e.installed);
  const saved = loadLastModelChoice(nodeId);
  const chosenEntry =
    installed.find((e) => e.id === manualEntryId) ??
    installed.find((e) => e.id === snapshot.settings?.defaultAgent) ??
    installed.find((e) => e.id === saved.entryId) ??
    installed.find((e) => e.id === currentEntryId) ??
    installed.find((e) => e.id !== "devin") ??
    installed[0];
  const entryId = chosenEntry?.id ?? "";
  const available = (id?: string) => isEntryModelAvailable(chosenEntry, id);
  const settings = snapshot.settings;
  const rawPreferred = !settings?.defaultAgent || settings.defaultAgent === entryId ? settings?.defaultModel : undefined;
  const preferred = rawPreferred ? sanitizePoisonedModelId(rawPreferred) : undefined;
  const last = saved.entryId === entryId && saved.modelId ? sanitizePoisonedModelId(saved.modelId) : undefined;
  const rawDefault = chosenEntry?.defaultModelId ? sanitizePoisonedModelId(chosenEntry.defaultModelId) : "";
  const fallbackDefault = !rawDefault || !chosenEntry?.models.length || available(rawDefault) ? rawDefault : "";
  const modelId = [preferred, last].find(available) ?? fallbackDefault;
  return { entryId, modelId };
}

export function startNewChat(target?: {
  fresh?: boolean;
  workflowIds?: string[];
  nodeId?: string;
  projectId?: string;
}): boolean {
  const { nodes, selected, draftChat, savedDraftChat } = getState();
  const previous = draftChat ?? savedDraftChat;
  const archived =
    previous && nodes[previous.nodeId]?.snapshot?.projects.find((p) => p.projectId === previous.projectId)?.archived;
  const prevDraft = target?.fresh || archived ? undefined : previous;
  if (prevDraft && !target?.nodeId && !target?.projectId && !target?.workflowIds) {
    setState((s) => ({
      draftChat: prevDraft,
      draftBotChat: undefined,
      savedDraftChat: undefined,
      newChatPulseSeq: s.newChatPulseSeq + 1,
    }));
    bumpNavigationGeneration();
    if (typeof window !== "undefined") {
      const focusKey = prevDraft.draftId
        ? `${prevDraft.nodeId}:${prevDraft.projectId}:${prevDraft.draftId}`
        : `${prevDraft.nodeId}:${prevDraft.projectId}`;
      window.dispatchEvent(new CustomEvent("syn-composer-focus", { detail: focusKey }));
      window.dispatchEvent(new CustomEvent("syn-draft-focus-pulse"));
    }
    return true;
  }
  const online = Object.values(nodes).filter((n) => n.status === "online" && n.snapshot);
  // If user explicitly clicked "+" on a specific machine's project and that machine is offline, never silently switch machines.
  if (target?.nodeId) {
    const explicit = nodes[target.nodeId];
    if (!explicit || explicit.status !== "online" || !explicit.snapshot) return false;
  }
  const preferredNodeId = target?.nodeId ?? prevDraft?.nodeId ?? selected?.nodeId;
  const node =
    online.find(
      (n) => n.config.nodeId === preferredNodeId && n.snapshot!.projects.some((p) => !p.isSystem && !p.archived),
    ) ?? online.find((n) => n.snapshot!.projects.some((p) => !p.isSystem && !p.archived));
  if (!node?.snapshot || (target?.nodeId && node.config.nodeId !== target.nodeId)) return false;
  const projects = node.snapshot.projects.filter((p) => !p.isSystem && !p.archived);
  if (target?.projectId && !projects.some((p) => p.projectId === target.projectId)) return false;
  const currentThread =
    selected?.nodeId === node.config.nodeId
      ? node.snapshot.threads.find((t) => t.threadId === selected.threadId)
      : undefined;
  const projectId =
    projects.find((p) => p.projectId === target?.projectId)?.projectId ??
    projects.find((p) => p.projectId === currentThread?.projectId)?.projectId ??
    projects[0]?.projectId;
  if (!projectId) return false;
  const { entryId, modelId } = draftDefaults(node.snapshot, currentThread?.entryId, undefined, node.config.nodeId);
  const reuseDraftId =
    prevDraft?.draftId && prevDraft.nodeId === node.config.nodeId && prevDraft.projectId === projectId
      ? prevDraft.draftId
      : crypto.randomUUID();
  const openingDocs = resolveDefaultOpeningDocs({
    whoamiEnabled: prevDraft?.openingWhoamiEnabled ?? prevDraft?.contextEnabled,
    agentsMdEnabled: prevDraft?.openingAgentsMdEnabled,
  });
  const openingWhoamiEnabled = openingDocs.whoamiEnabled;
  const openingAgentsMdEnabled = openingDocs.agentsMdEnabled;
  bumpNavigationGeneration();
  setState({
    draftChat: {
      draftId: reuseDraftId,
      workflowIds: target?.workflowIds ?? (prevDraft?.nodeId === node.config.nodeId ? prevDraft.workflowIds : undefined),
      nodeId: node.config.nodeId,
      projectId,
      entryId,
      modelId,
      text: prevDraft?.text ?? "",
      permissionMode:
        prevDraft?.projectId === projectId && prevDraft.nodeId === node.config.nodeId
          ? prevDraft.permissionMode ?? null
          : null,
      referencedThreadIds: prevDraft?.nodeId === node.config.nodeId ? prevDraft.referencedThreadIds : undefined,
      contextEnabled: openingWhoamiEnabled,
      openingWhoamiEnabled,
      openingAgentsMdEnabled,
    },
    draftBotChat: undefined,
    savedDraftChat: undefined,
    pendingDocRef: null,
  });
  return true;
}

/** Prefill a new conversation only after the user reviews the proposed text. */
export function openPreparedDraft(
  nodeId: string,
  text: string,
  projectId?: string,
): "opened" | "occupied" | "unavailable" {
  const { draftChat, savedDraftChat, draftBotChat, pendingDocRef } = getState();
  if (draftBotChat || pendingDocRef || [draftChat, savedDraftChat].some(hasUnsentDraft)) return "occupied";
  if (!text.trim() || !startNewChat({ fresh: true, nodeId, ...(projectId ? { projectId } : {}) })) return "unavailable";
  updateDraftChat({ text });
  setState((s) => ({ mainOpenSeq: s.mainOpenSeq + 1, mainOpenTarget: "draft" }));
  return "opened";
}

export function updateDraftChat(patch: Partial<DraftChat>) {
  const current = getState().draftChat;
  const targetChanged = Boolean(
    current &&
      ((patch.nodeId && patch.nodeId !== current.nodeId) || (patch.projectId && patch.projectId !== current.projectId)),
  );
  if (targetChanged) {
    bumpNavigationGeneration();
  }
  const normalizedPatch: Partial<DraftChat> = { ...patch };
  if (patch.openingWhoamiEnabled !== undefined && patch.contextEnabled === undefined) {
    normalizedPatch.contextEnabled = patch.openingWhoamiEnabled;
  } else if (patch.contextEnabled !== undefined && patch.openingWhoamiEnabled === undefined) {
    normalizedPatch.openingWhoamiEnabled = patch.contextEnabled;
  }
  const nextPatch = targetChanged && !normalizedPatch.draftId ? { ...normalizedPatch, draftId: crypto.randomUUID() } : normalizedPatch;
  setState((s) => (s.draftChat ? { draftChat: { ...s.draftChat, ...nextPatch } } : {}));
}

export function hasUnsentDraft(draft?: DraftChat): draft is DraftChat {
  return Boolean(draft && (draft.text?.trim() || draft.workflowIds?.length ||
    draft.referencedThreadIds?.length || draftHasEnhancementsHandler?.(draft)));
}

export function clearDraftChat(opts?: { preserveUnsent?: boolean }) {
  bumpNavigationGeneration();
  setState(({ draftChat, savedDraftChat }) => ({
    draftChat: undefined,
    savedDraftChat: opts?.preserveUnsent ? (hasUnsentDraft(draftChat) ? draftChat : savedDraftChat) : undefined,
  }));
}

export function openBotChat(
  nodeId: string,
  botId: string,
  opts?: { targetView?: "chat" | "bots" },
) {
  const targetView = opts?.targetView ?? "bots";
  const { nodes, optimisticArchivedIds } = getState();
  const snap = nodes[nodeId]?.snapshot;
  const bot = snap?.bots.find((b) => b.botId === botId);
  const activeThread =
    bot?.mode === "persistent" && bot.activeThreadId
      ? snap?.threads.find(
          (t) =>
            t.threadId === bot.activeThreadId &&
            !t.archived &&
            !optimisticArchivedIds[`${nodeId}:${t.threadId}`] &&
            t.status !== "load_error",
        )
      : undefined;
  clearDraftChat({ preserveUnsent: true });
  if (activeThread) {
    setState((s) => ({ draftBotChat: undefined, mainOpenSeq: s.mainOpenSeq + 1, mainOpenTarget: targetView }));
    return selectThreadHandler ? selectThreadHandler(nodeId, activeThread.threadId) : Promise.resolve();
  }
  setState((s) => {
    const same = s.draftBotChat?.nodeId === nodeId && s.draftBotChat?.botId === botId;
    return {
      draftBotChat: {
        nodeId,
        botId,
        text: same ? s.draftBotChat?.text ?? "" : "",
        openingWhoamiEnabled: same ? (s.draftBotChat?.openingWhoamiEnabled ?? DEFAULT_OPENING_DOCS.whoamiEnabled) : DEFAULT_OPENING_DOCS.whoamiEnabled,
        openingAgentsMdEnabled: same ? (s.draftBotChat?.openingAgentsMdEnabled ?? DEFAULT_OPENING_DOCS.agentsMdEnabled) : DEFAULT_OPENING_DOCS.agentsMdEnabled,
      },
      mainOpenSeq: s.mainOpenSeq + 1,
      mainOpenTarget: targetView,
    };
  });
  return Promise.resolve();
}

export function updateDraftBotChat(patch: Partial<DraftBotChat>) {
  setState((s) => (s.draftBotChat ? { draftBotChat: { ...s.draftBotChat, ...patch } } : {}));
}

export function clearDraftBotChat() {
  setState({ draftBotChat: undefined });
}
