import type { TranscriptItem } from "../../shared/protocol";
import { resolveBotMaintenanceHotConfig, type RuntimeAndAutomationDomain } from "../../shared/contracts/unifiedConfig";
import type { RemoteKernelClient } from "../../shared/remoteClient";

export const PREV_THREAD_CURSOR_PREFIX = "__prev_thread__:";

type ChainState = { visited: Set<string>; depth: number; cycle?: boolean };
const chainStates = new Map<string, ChainState>();

export function isPrevThreadCursor(cursor: string | undefined): cursor is string {
  return typeof cursor === "string" && cursor.startsWith(PREV_THREAD_CURSOR_PREFIX);
}

export function encodePrevThreadCursor(prevThreadId: string, beforeItemId?: string): string {
  return beforeItemId
    ? `${PREV_THREAD_CURSOR_PREFIX}${prevThreadId}::${beforeItemId}`
    : `${PREV_THREAD_CURSOR_PREFIX}${prevThreadId}`;
}

export function parsePrevThreadCursor(
  cursor: string | undefined,
): { prevThreadId: string; beforeItemId?: string } | null {
  if (!isPrevThreadCursor(cursor)) return null;
  const rest = cursor.slice(PREV_THREAD_CURSOR_PREFIX.length);
  if (!rest) return null;
  const sep = rest.indexOf("::");
  if (sep < 0) return { prevThreadId: rest };
  const prevThreadId = rest.slice(0, sep);
  const beforeItemId = rest.slice(sep + 2);
  return prevThreadId ? { prevThreadId, ...(beforeItemId ? { beforeItemId } : {}) } : null;
}

export type PrevThreadChainSnapshot = ChainState | undefined;

export function historyEndLabel(nodeId: string, threadId: string): string {
  return chainStates.get(JSON.stringify([nodeId, threadId]))?.cycle
    ? "历史会话出现循环，已停止加载" : "已到最早会话";
}

export function snapshotPrevThreadChain(tKey: string): PrevThreadChainSnapshot {
  const state = chainStates.get(tKey);
  return state ? { ...state, visited: new Set(state.visited) } : undefined;
}

export function restorePrevThreadChain(tKey: string, snapshot: PrevThreadChainSnapshot): void {
  if (snapshot) {
    chainStates.set(tKey, { ...snapshot, visited: new Set(snapshot.visited) });
  } else {
    chainStates.delete(tKey);
  }
}

export function resetPrevThreadChain(tKey: string, rootThreadId: string): void {
  chainStates.set(tKey, { visited: new Set([rootThreadId]), depth: 0 });
}

export function clearPrevThreadChain(tKey: string): void {
  chainStates.delete(tKey);
}

export function clearNodePrevThreadChains(nodeId: string): void {
  for (const key of [...chainStates.keys()]) {
    try {
      const parsed = JSON.parse(key) as [string, string];
      if (parsed[0] === nodeId) chainStates.delete(key);
    } catch {
      chainStates.delete(key);
    }
  }
}

export function getPrevThreadChainState(tKey: string, rootThreadId: string): ChainState {
  let state = chainStates.get(tKey);
  if (!state) {
    state = { visited: new Set([rootThreadId]), depth: 0 };
    chainStates.set(tKey, state);
  }
  return state;
}

function nextCursorFromState(
  visited: Set<string>,
  candidatePrevId: string | null | undefined,
): string | undefined {
  if (!candidatePrevId || visited.has(candidatePrevId)) {
    return undefined;
  }
  return encodePrevThreadCursor(candidatePrevId);
}

export function nextPrevThreadCursor(
  tKey: string,
  rootThreadId: string,
  candidatePrevId: string | null | undefined,
): string | undefined {
  const state = getPrevThreadChainState(tKey, rootThreadId);
  if (candidatePrevId && state.visited.has(candidatePrevId)) state.cycle = true;
  return nextCursorFromState(state.visited, candidatePrevId);
}

export function nextBotPrevThreadCursor(
  tKey: string,
  rootThreadId: string,
  thread: { botId?: string | null; originKind?: string; previousThreadId?: string | null } | undefined,
): string | undefined {
  return thread && (thread.botId || thread.originKind === "bot")
    ? nextPrevThreadCursor(tKey, rootThreadId, thread.previousThreadId)
    : undefined;
}

export async function fetchPredecessorThreadPage(
  remote: RemoteKernelClient,
  tKey: string,
  rootThreadId: string,
  cursor: string,
  current: () => boolean,
): Promise<{ items: TranscriptItem[]; nextCursor: string | undefined }> {
  let parsed = parsePrevThreadCursor(cursor);
  if (!parsed) return { items: [], nextCursor: undefined };
  const chain = getPrevThreadChainState(tKey, rootThreadId);
  const stagedVisited = new Set(chain.visited);
  let stagedDepth = chain.depth;

  const cursors = new Set<string>();
  let batchSize: number | undefined;
  while (parsed && current()) {
    const key = encodePrevThreadCursor(parsed.prevThreadId, parsed.beforeItemId);
    if (cursors.has(key)) throw Error("历史游标出现循环，请重试");
    cursors.add(key);
    const prevThreadId: string = parsed.prevThreadId;
    const beforeItemId: string | undefined = parsed.beforeItemId;
    if (!beforeItemId && stagedVisited.has(prevThreadId)) {
      chain.cycle = true;
      return { items: [], nextCursor: undefined };
    }

    const page = await remote.getThreadDetail(
      prevThreadId, undefined, beforeItemId ? { tail: 50, beforeItemId } : { tail: 50 },
    );
    if (!current()) return { items: [], nextCursor: undefined };

    if (!beforeItemId) {
      stagedVisited.add(prevThreadId);
      stagedDepth += 1;
    }

    if (page.hasMoreBefore && !page.oldestItemId) throw Error("历史分页缺少游标，请重试");
    if (page.hasMoreBefore && page.oldestItemId) {
      if (page.oldestItemId === beforeItemId) {
        throw Error("历史游标未前进，请重试");
      }
      const nextCursor = encodePrevThreadCursor(prevThreadId, page.oldestItemId);
      if (page.items.length > 0) {
        chain.visited = stagedVisited;
        chain.depth = stagedDepth;
        return { items: page.items, nextCursor };
      }
      parsed = { prevThreadId, beforeItemId: page.oldestItemId };
      continue;
    }

    const candidatePrevId =
      page.thread && (page.thread.botId || page.thread.originKind === "bot")
        ? page.thread.previousThreadId
        : undefined;
    const nextCursor = nextCursorFromState(stagedVisited, candidatePrevId);
    // 普通翻页每次最多取一页。只有连续空窗才需要读取跨窗批量设置。
    if (!page.items.length && nextCursor && batchSize === undefined) {
      batchSize = 0;
      if (remote.getUnifiedConfig) {
        try {
          const view = await remote.getUnifiedConfig({ includeRevisions: false, includeGlobalRules: false });
          const domains = view.domains as Record<string, RuntimeAndAutomationDomain> | undefined;
          batchSize = resolveBotMaintenanceHotConfig(domains?.["runtime-and-automation"]).maxPrevThreadWindows;
        } catch (error) {
          console.warn("读取历史翻页配置失败，继续按需加载", error);
        }
        if (!current()) return { items: [], nextCursor: undefined };
      }
    }
    if (page.items.length > 0 || !nextCursor || (batchSize && stagedDepth - chain.depth >= batchSize)) {
      chain.cycle = Boolean(candidatePrevId && stagedVisited.has(candidatePrevId));
      chain.visited = stagedVisited;
      chain.depth = stagedDepth;
      return { items: page.items, nextCursor };
    }
    parsed = parsePrevThreadCursor(nextCursor);
  }

  return { items: [], nextCursor: undefined };
}
