import type { TranscriptItem } from "../../shared/protocol";
import { RemoteHttpError, type RemoteKernelClient } from "../../shared/remoteClient";

export const PREV_THREAD_CURSOR_PREFIX = "__prev_thread__:";
export const MAX_PREV_THREAD_DEPTH = 12;

type ChainState = { visited: Set<string>; depth: number };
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

export type PrevThreadChainSnapshot = { visited: Set<string>; depth: number } | undefined;

export function snapshotPrevThreadChain(tKey: string): PrevThreadChainSnapshot {
  const state = chainStates.get(tKey);
  return state ? { visited: new Set(state.visited), depth: state.depth } : undefined;
}

export function restorePrevThreadChain(tKey: string, snapshot: PrevThreadChainSnapshot): void {
  if (snapshot) {
    chainStates.set(tKey, { visited: new Set(snapshot.visited), depth: snapshot.depth });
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
  depth: number,
  candidatePrevId: string | null | undefined,
): string | undefined {
  if (!candidatePrevId || visited.has(candidatePrevId) || depth >= MAX_PREV_THREAD_DEPTH) {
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
  return nextCursorFromState(state.visited, state.depth, candidatePrevId);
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

  for (let hop = 0; hop <= MAX_PREV_THREAD_DEPTH && parsed && current(); hop++) {
    const prevThreadId: string = parsed.prevThreadId;
    const beforeItemId: string | undefined = parsed.beforeItemId;
    if (!beforeItemId && (stagedVisited.has(prevThreadId) || stagedDepth >= MAX_PREV_THREAD_DEPTH)) {
      return { items: [], nextCursor: undefined };
    }

    let page: Awaited<ReturnType<RemoteKernelClient["getThreadDetail"]>>;
    try {
      page = await remote.getThreadDetail(
        prevThreadId,
        undefined,
        beforeItemId ? { tail: 50, beforeItemId } : { tail: 50 },
      );
    } catch (err) {
      if (err instanceof RemoteHttpError && err.status === 404) {
        return { items: [], nextCursor: undefined };
      }
      throw err;
    }
    if (!current()) return { items: [], nextCursor: undefined };

    if (!beforeItemId) {
      stagedVisited.add(prevThreadId);
      stagedDepth += 1;
    }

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
    const nextCursor = nextCursorFromState(stagedVisited, stagedDepth, candidatePrevId);
    if (page.items.length > 0 || !nextCursor) {
      chain.visited = stagedVisited;
      chain.depth = stagedDepth;
      return { items: page.items, nextCursor };
    }
    parsed = parsePrevThreadCursor(nextCursor);
  }

  return { items: [], nextCursor: undefined };
}
