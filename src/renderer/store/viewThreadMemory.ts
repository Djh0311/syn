import { useEffect, useRef } from "react";
import type { ProjectRecord, ThreadRecord } from "../../shared/protocol";
import type { NodeView } from "./nodeConnectionStore";

export const VIEW_THREAD_MEMORY_STORAGE_KEY = "syn-ui:view-thread-memory";

export interface ThreadPointer {
  nodeId: string;
  threadId: string;
}

export interface ViewThreadMemory {
  lastChatThread: ThreadPointer | null;
  lastBotThread: ThreadPointer | null;
}

export interface IndexedThread extends ThreadPointer {
  thread: ThreadRecord;
}

export const EMPTY_VIEW_THREAD_MEMORY: ViewThreadMemory = {
  lastChatThread: null,
  lastBotThread: null,
};

function safeStorage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

export function sameThreadPointer(
  a: ThreadPointer | null | undefined,
  b: ThreadPointer | null | undefined,
): boolean {
  return Boolean(a && b && a.nodeId === b.nodeId && a.threadId === b.threadId);
}

function parseThreadPointer(value: unknown): ThreadPointer | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as { nodeId?: unknown; threadId?: unknown };
  if (typeof candidate.nodeId !== "string" || !candidate.nodeId.trim()) return null;
  if (typeof candidate.threadId !== "string" || !candidate.threadId.trim()) return null;
  return { nodeId: candidate.nodeId, threadId: candidate.threadId };
}

export function readViewThreadMemory(storage: Storage | null | undefined = safeStorage()): ViewThreadMemory {
  if (!storage) return { ...EMPTY_VIEW_THREAD_MEMORY };
  let raw: string | null = null;
  try {
    raw = storage.getItem(VIEW_THREAD_MEMORY_STORAGE_KEY);
  } catch {
    return { ...EMPTY_VIEW_THREAD_MEMORY };
  }
  if (!raw) return { ...EMPTY_VIEW_THREAD_MEMORY };
  try {
    const parsed = JSON.parse(raw) as { lastChatThread?: unknown; lastBotThread?: unknown } | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...EMPTY_VIEW_THREAD_MEMORY };
    }
    return {
      lastChatThread: parseThreadPointer(parsed.lastChatThread),
      lastBotThread: parseThreadPointer(parsed.lastBotThread),
    };
  } catch {
    return { ...EMPTY_VIEW_THREAD_MEMORY };
  }
}

export function writeViewThreadMemory(
  memory: ViewThreadMemory,
  storage: Storage | null | undefined = safeStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(
      VIEW_THREAD_MEMORY_STORAGE_KEY,
      JSON.stringify({
        lastChatThread: parseThreadPointer(memory.lastChatThread),
        lastBotThread: parseThreadPointer(memory.lastBotThread),
      }),
    );
  } catch {
    // Storage may be blocked in tests, private windows, or restricted preload contexts.
  }
}

export function isBotThread(thread: ThreadRecord | undefined): boolean {
  return Boolean(thread && thread.originKind !== "room" && (thread.botId || thread.originKind === "bot"));
}

export function isNormalChatThread(thread: ThreadRecord | undefined, project?: ProjectRecord): boolean {
  return Boolean(
    thread &&
      !thread.archived &&
      !thread.botId &&
      thread.originKind !== "bot" &&
      thread.originKind !== "schedule" &&
      thread.originKind !== "room" &&
      thread.originKind !== "sidechat" &&
      !project?.isSystem &&
      !project?.archived,
  );
}

export function collectUserThreads(nodes: Record<string, NodeView>): IndexedThread[] {
  return Object.values(nodes)
    .filter((n) => n.status === "online" && n.snapshot)
    .flatMap((n) => {
      const projectById = new Map<string, ProjectRecord>();
      for (const p of n.snapshot?.projects ?? []) projectById.set(p.projectId, p);
      return (n.snapshot?.threads ?? [])
        .filter((t) => isNormalChatThread(t, projectById.get(t.projectId)))
        .map((thread) => ({ nodeId: n.config.nodeId, threadId: thread.threadId, thread }));
    })
    .sort((a, b) => b.thread.lastActivityAt.localeCompare(a.thread.lastActivityAt));
}

export function collectBotThreads(nodes: Record<string, NodeView>): IndexedThread[] {
  return Object.values(nodes)
    .filter((n) => n.status === "online" && n.snapshot)
    .flatMap((n) => {
      const expertBotIds = new Set((n.snapshot?.bots ?? []).filter((b) => Boolean(b.parentBotId)).map((b) => b.botId));
      return (n.snapshot?.threads ?? [])
        .filter((t) => !t.archived && isBotThread(t) && !(t.botId && expertBotIds.has(t.botId)))
        .map((thread) => ({ nodeId: n.config.nodeId, threadId: thread.threadId, thread }));
    })
    .sort((a, b) => b.thread.lastActivityAt.localeCompare(a.thread.lastActivityAt));
}

export function resolveRestoredChatThread(
  memory: ViewThreadMemory,
  currentSelected: ThreadPointer | null | undefined,
  userThreads: readonly ThreadPointer[],
): ThreadPointer | null {
  if (memory.lastChatThread) {
    const remembered = userThreads.find((t) => sameThreadPointer(t, memory.lastChatThread));
    if (remembered) return { nodeId: remembered.nodeId, threadId: remembered.threadId };
  }
  if (currentSelected) {
    const current = userThreads.find((t) => sameThreadPointer(t, currentSelected));
    if (current) return { nodeId: current.nodeId, threadId: current.threadId };
  }
  const first = userThreads[0];
  return first ? { nodeId: first.nodeId, threadId: first.threadId } : null;
}

export function resolveRestoredBotThread(
  memory: ViewThreadMemory,
  currentSelected: ThreadPointer | null | undefined,
  botThreads: readonly ThreadPointer[],
): ThreadPointer | null {
  if (memory.lastBotThread) {
    const remembered = botThreads.find((t) => sameThreadPointer(t, memory.lastBotThread));
    if (remembered) return { nodeId: remembered.nodeId, threadId: remembered.threadId };
  }
  if (currentSelected) {
    const current = botThreads.find((t) => sameThreadPointer(t, currentSelected));
    if (current) return { nodeId: current.nodeId, threadId: current.threadId };
  }
  const first = botThreads[0];
  return first ? { nodeId: first.nodeId, threadId: first.threadId } : null;
}

export function recordSelectedThread(
  memory: ViewThreadMemory,
  nodes: Record<string, NodeView>,
  selected: ThreadPointer | null | undefined,
  view: string,
): ViewThreadMemory {
  if (!selected) return memory;
  const node = nodes[selected.nodeId];
  if (!node || node.status !== "online" || !node.snapshot) return memory;
  const thread = node.snapshot.threads.find((t) => t.threadId === selected.threadId);
  if (!thread) return memory;
  const project = node.snapshot.projects.find((p) => p.projectId === thread.projectId);
  if (view === "chat" && isNormalChatThread(thread, project)) {
    if (sameThreadPointer(memory.lastChatThread, selected)) return memory;
    return { ...memory, lastChatThread: { nodeId: selected.nodeId, threadId: selected.threadId } };
  }
  if (view === "bots" && !thread.archived && isBotThread(thread)) {
    if (sameThreadPointer(memory.lastBotThread, selected)) return memory;
    return { ...memory, lastBotThread: { nodeId: selected.nodeId, threadId: selected.threadId } };
  }
  return memory;
}

export function resolveStartupChatHydration(params: {
  memory: ViewThreadMemory;
  nodes: Record<string, NodeView>;
  selected: ThreadPointer | null | undefined;
  prevSelected: ThreadPointer | null | undefined;
  view: string;
  blocked: boolean;
}): { done: boolean; selectTarget: ThreadPointer | null } {
  const target = params.memory.lastChatThread;
  if (!target) return { done: true, selectTarget: null };
  const userChanged = Boolean(
    params.prevSelected && params.selected && !sameThreadPointer(params.prevSelected, params.selected),
  );
  const nodeIds = Object.keys(params.nodes);
  const targetNode = params.nodes[target.nodeId];
  if (userChanged || (nodeIds.length > 0 && !targetNode)) {
    return { done: true, selectTarget: null };
  }
  if (!targetNode || targetNode.status !== "online" || !targetNode.snapshot) {
    return { done: false, selectTarget: null };
  }
  const restored = collectUserThreads(params.nodes).find((t) => sameThreadPointer(t, target));
  if (restored && params.view === "chat" && !params.blocked && !sameThreadPointer(params.selected, restored)) {
    return { done: true, selectTarget: { nodeId: restored.nodeId, threadId: restored.threadId } };
  }
  return { done: true, selectTarget: null };
}

export function useViewThreadMemory(params: {
  nodes: Record<string, NodeView>;
  selected: ThreadPointer | null | undefined;
  view: string;
  draftActive: boolean;
  hydrationBlocked: boolean;
  hasUpgradeResume: () => boolean;
  onSelectThread: (nodeId: string, threadId: string) => void;
}) {
  const memoryRef = useRef<ViewThreadMemory | null>(null);
  if (!memoryRef.current) memoryRef.current = readViewThreadMemory();
  const startupHydratedRef = useRef<boolean | null>(null);
  if (startupHydratedRef.current === null) {
    startupHydratedRef.current = !memoryRef.current.lastChatThread || params.hasUpgradeResume();
  }
  const prevSelectedRef = useRef(params.selected);
  const onSelectRef = useRef(params.onSelectThread);
  onSelectRef.current = params.onSelectThread;

  useEffect(() => {
    const prevSelected = prevSelectedRef.current;
    prevSelectedRef.current = params.selected;
    const memory = memoryRef.current!;
    if (!startupHydratedRef.current) {
      const hydration = resolveStartupChatHydration({
        memory,
        nodes: params.nodes,
        selected: params.selected,
        prevSelected,
        view: params.view,
        blocked: params.hydrationBlocked,
      });
      if (hydration.done) startupHydratedRef.current = true;
      if (hydration.selectTarget) {
        onSelectRef.current(hydration.selectTarget.nodeId, hydration.selectTarget.threadId);
        return;
      }
      if (!startupHydratedRef.current) return;
    }
    if (params.draftActive) return;
    const nextMemory = recordSelectedThread(memory, params.nodes, params.selected, params.view);
    if (nextMemory !== memory) {
      memoryRef.current = nextMemory;
      writeViewThreadMemory(nextMemory);
    }
  }, [params.selected, params.nodes, params.view, params.draftActive, params.hydrationBlocked]);

  return {
    current: (): ViewThreadMemory => memoryRef.current!,
    markHydrated: (): void => {
      startupHydratedRef.current = true;
    },
  };
}
