// @vitest-environment happy-dom
import { probeFixture } from "./helpers/nodeProbe";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { RemoteHttpError, type RemoteSocketHandlers } from "../src/shared/remoteClient";
import { computeTranscriptDigest, KernelSnapshot, type ThreadDetail, type TranscriptItem } from "../src/shared/protocol";
import {
  addNode,
  applyWorkbenchEvent,
  frontendMemoryStats,
  loadEarlierMessages,
  MAX_BUFFERED_RECOVERY_FRAMES,
  releaseFrontendIdleMemory,
  selectThread,
  subscribeVisibleTranscriptItems,
  threadReadingPosition,
  useWorkbench,
} from "../src/renderer/store/workbenchStore";
import * as store from "../src/renderer/store/workbenchStore";
import { ChatView } from "../src/renderer/features/chat/ChatView";
import { makeTranscript } from "./fixtures/v025/transcriptFixture";
import { ensureTestStorage } from "./testStorage";

const mock = vi.hoisted(() => ({
  detail: vi.fn<(threadId:string, signal?:AbortSignal, page?:{tail:number;beforeItemId?:string;anchorItemId?:string}) => Promise<ThreadDetail>>(),
  snapshotImpl: undefined as (() => Promise<unknown>) | undefined,
  handlers: undefined as RemoteSocketHandlers | undefined,
  handlersByNode: new Map<string, RemoteSocketHandlers>(),
}));
vi.mock("../src/shared/remoteClient", async importOriginal => ({
  ...await importOriginal<typeof import("../src/shared/remoteClient")>(),
  RemoteKernelClient: class {
    baseUrl: string;
    constructor(baseUrl: string) { this.baseUrl = baseUrl; }
    health = async () => ({ok:true});
    snapshot = async () =>
      (await mock.snapshotImpl?.()) ?? {epoch:"current",seq:10,bots:[],threads:[],projects:[],pendingApprovals:[],touchedFilesByThread:{}};
    probeConnectionWithSnapshot = probeFixture;
    getThreadDetail = mock.detail;
  },
  RemoteSocketCoordinator: class {
    constructor(client: { baseUrl?: string }, handlers: RemoteSocketHandlers) {
      mock.handlers = handlers;
      if (client?.baseUrl) mock.handlersByNode.set(client.baseUrl, handlers);
    }
    start() {}
    dispose() {}
  },
}));

const nodeA = {nodeId:"node-a",label:"A",baseUrl:"http://fixture-a.test",token:"",isLocal:false};
const nodeB = {nodeId:"node-b",label:"B",baseUrl:"http://fixture-b.test",token:"",isLocal:false};
beforeAll(async () => {
  await addNode(nodeA);
  await addNode(nodeB);
});
beforeEach(() => {
  ensureTestStorage();
  mock.detail.mockReset();
  mock.snapshotImpl = undefined;
});
const activeRoots: Array<{ root: ReturnType<typeof createRoot>; container: HTMLElement }> = [];
afterEach(() => {
  while (activeRoots.length) {
    const entry = activeRoots.pop()!;
    try { act(() => entry.root.unmount()); } catch { /* ignore */ }
    entry.container.remove();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function detail(
  threadId:string,
  items:TranscriptItem[],
  cursor?:string,
  epoch="current",
  seq=20,
  totalItems?:number,
  extra?: { prefixDigest?: string; anchorPresent?: boolean },
): ThreadDetail {
  return {
    epoch,
    seq,
    items,
    ...(totalItems !== undefined ? { totalItems } : {}),
    ...(extra?.prefixDigest !== undefined ? { prefixDigest: extra.prefixDigest } : {}),
    ...(extra?.anchorPresent !== undefined ? { anchorPresent: extra.anchorPresent } : {}),
    hasMoreBefore:!!cursor,
    oldestItemId:cursor,
    thread:{threadId} as ThreadDetail["thread"],
    touchedFiles:[],
    pendingApprovals:[],
  };
}
function page(
  rows:TranscriptItem[],
  threadId:string,
  beforeItemId?:string,
  epoch="current",
  seq=20,
  anchorItemId?:string,
) {
  const end = beforeItemId ? rows.findIndex(row => row.itemId === beforeItemId) : rows.length;
  if (end < 0) return Promise.reject(new RemoteHttpError(409));
  const start = Math.max(0,end - 50);
  return Promise.resolve(
    detail(
      threadId,
      rows.slice(start,end),
      start ? rows[start].itemId : undefined,
      epoch,
      seq,
      rows.length,
      {
        prefixDigest: computeTranscriptDigest(rows.slice(0, start)),
        ...(anchorItemId ? { anchorPresent: rows.some(r => r.itemId === anchorItemId) } : {}),
      },
    ),
  );
}
function useRows(rows:TranscriptItem[], threadId:string, epoch="current") {
  mock.detail.mockImplementation((id,_signal,pageOpts) => page(rows,id,pageOpts?.beforeItemId,epoch,20,pageOpts?.anchorItemId));
}
function ids(items:TranscriptItem[]) { return items.map(item => item.itemId); }
function deferred<T>() {
  let resolve!:(value:T)=>void, reject!:(error:unknown)=>void;
  const promise = new Promise<T>((res,rej) => { resolve=res; reject=rej; });
  return {promise,resolve,reject};
}
function user(threadId:string,itemId:string,text=itemId):TranscriptItem {
  return {type:"user",threadId,itemId,text,createdAt:new Date().toISOString()};
}
function assistant(threadId:string,itemId:string,text=itemId,status:"streaming"|"completed"="completed"):TranscriptItem {
  return {type:"assistant",threadId,itemId,text,createdAt:new Date().toISOString(),status};
}

it("single-flights a deferred page, applies it once in order and keeps the original next cursor", async () => {
  const thread = "single-flight";
  const rows = makeTranscript(thread,150);
  useRows(rows,thread);
  await selectThread(nodeA.nodeId,thread);
  const firstCursor = useWorkbench.getState().oldestPageCursor;
  expect(firstCursor).toBe(rows[100].itemId);
  const gate = deferred<ThreadDetail>();
  mock.detail.mockImplementation((id,_signal,pageOpts) => {
    if (pageOpts?.beforeItemId === firstCursor) return gate.promise;
    return page(rows,id,pageOpts?.beforeItemId);
  });
  const beforeApply = vi.fn();
  const one = loadEarlierMessages(beforeApply);
  const two = loadEarlierMessages(beforeApply);
  expect(two).toBe(one);
  expect(mock.detail.mock.calls.filter(call => call[2]?.beforeItemId === firstCursor)).toHaveLength(1);
  gate.resolve((await page(rows,thread,firstCursor)) as ThreadDetail);
  await one;
  expect(beforeApply).toHaveBeenCalledTimes(1);
  expect(ids(useWorkbench.getState().items)).toEqual(ids(rows.slice(50)));
  expect(useWorkbench.getState().items.map(item => item.type === "user" || item.type === "assistant" ? item.text : item.itemId))
    .toEqual(rows.slice(50).map(item => item.type === "user" || item.type === "assistant" ? item.text : item.itemId));
  expect(useWorkbench.getState().oldestPageCursor).toBe(rows[50].itemId);
});

it("reuses an in-flight physical page transport across A→B→A with peak 1 HTTP request and merges once (T2-07)", async () => {
  const threadA = "inflight-aba-a";
  const threadB = "inflight-aba-b";
  const rowsA = makeTranscript(threadA, 150);
  const rowsB = makeTranscript(threadB, 60);
  mock.detail.mockImplementation((id, _signal, pageOpts) =>
    page(id === threadA ? rowsA : rowsB, id, pageOpts?.beforeItemId),
  );
  await selectThread(nodeA.nodeId, threadA);
  const cursorC = useWorkbench.getState().oldestPageCursor!;
  expect(cursorC).toBe(rowsA[100].itemId);

  const pageCGate = deferred<ThreadDetail>();
  mock.detail.mockImplementation((id, _signal, pageOpts) => {
    if (id === threadA && pageOpts?.beforeItemId === cursorC) return pageCGate.promise;
    return page(id === threadA ? rowsA : rowsB, id, pageOpts?.beforeItemId);
  });

  // Start page C on A, switch A -> B -> A while page C is still in flight, then touch top again on A
  const firstConsumer = loadEarlierMessages(() => {});
  expect(mock.detail.mock.calls.filter(c => c[0] === threadA && c[2]?.beforeItemId === cursorC)).toHaveLength(1);

  await selectThread(nodeA.nodeId, threadB);
  await selectThread(nodeA.nodeId, threadA);
  const secondBeforeApply = vi.fn();
  const secondConsumer = loadEarlierMessages(secondBeforeApply);

  // Physical HTTP calls for (nodeA, threadA, current, cursorC) MUST still be 1!
  expect(mock.detail.mock.calls.filter(c => c[0] === threadA && c[2]?.beforeItemId === cursorC)).toHaveLength(1);

  pageCGate.resolve(await page(rowsA, threadA, cursorC));
  await Promise.all([firstConsumer, secondConsumer]);

  expect(secondBeforeApply).toHaveBeenCalledTimes(1);
  expect(ids(useWorkbench.getState().items)).toEqual(ids(rowsA.slice(50)));
  expect(useWorkbench.getState().oldestPageCursor).toBe(rowsA[50].itemId);
});

it("keeps painted rows after a rejected page and only fetches again on explicit retry", async () => {
  const thread = "rejected-page";
  const rows = makeTranscript(thread,150);
  useRows(rows,thread);
  await selectThread(nodeA.nodeId,thread);
  const before = useWorkbench.getState().oldestPageCursor!;
  const painted = useWorkbench.getState().items;
  let fail = true;
  mock.detail.mockImplementation((id,_signal,pageOpts) => {
    if (pageOpts?.beforeItemId === before && fail) return Promise.reject(Error("offline"));
    return page(rows,id,pageOpts?.beforeItemId);
  });
  await expect(loadEarlierMessages(() => {})).rejects.toThrow("offline");
  await Promise.resolve();
  expect(useWorkbench.getState().items).toBe(painted);
  expect(mock.detail.mock.calls.filter(call => call[2]?.beforeItemId === before)).toHaveLength(1);
  fail = false;
  await loadEarlierMessages(() => {});
  expect(mock.detail.mock.calls.filter(call => call[2]?.beforeItemId === before)).toHaveLength(2);
  expect(ids(useWorkbench.getState().items)).toEqual(ids(rows.slice(50)));
});

it("holds old rows through a 409 tail rebuild, deletes a missing anchor, replays only same-epoch frames and ignores a foreign late frame", async () => {
  const thread = "rewritten-history";
  const rows = makeTranscript(thread,160);
  useRows(rows,thread);
  await selectThread(nodeA.nodeId,thread);
  await loadEarlierMessages(() => {});
  const invalid = useWorkbench.getState().oldestPageCursor!;
  const painted = useWorkbench.getState().items;
  const tailGate = deferred<ThreadDetail>();
  const tailRows = rows.slice(120);
  const olderRows = rows.slice(100,120).filter(row => row.itemId !== rows[110].itemId);
  const live = user(thread,"live-new","live new");
  mock.detail.mockImplementation((id,_signal,pageOpts) => {
    if (pageOpts?.beforeItemId === invalid) return Promise.reject(new RemoteHttpError(409));
    if (!pageOpts?.beforeItemId) return tailGate.promise;
    if (pageOpts.beforeItemId === rows[120].itemId)
      return Promise.resolve(detail(id,olderRows,rows[100].itemId,"new-epoch",30));
    return Promise.reject(Error("unexpected page " + pageOpts.beforeItemId));
  });
  const beforeApply = vi.fn();
  const pending = loadEarlierMessages(beforeApply,() => [rows[110].itemId,rows[111].itemId]);
  for (let i=0;i<5;i++) await Promise.resolve();
  expect(useWorkbench.getState().items).toBe(painted);
  expect(beforeApply).not.toHaveBeenCalled();
  applyWorkbenchEvent(nodeA.nodeId,{type:"assistant-delta",threadId:thread,itemId:"foreign-epoch-row",delta:"must not appear"},{epoch:"current",seq:31});
  applyWorkbenchEvent(nodeA.nodeId,{type:"transcript-item",item:live},{epoch:"new-epoch",seq:31});
  tailGate.resolve(detail(thread,tailRows,rows[120].itemId,"new-epoch",30));
  await pending;
  const expected = [...rows.slice(100).filter(row => row.itemId !== rows[110].itemId),live];
  expect(ids(useWorkbench.getState().items)).toEqual(ids(expected));
  expect(useWorkbench.getState().items.at(-1)).toMatchObject({itemId:"live-new",text:"live new"});
  expect(ids(useWorkbench.getState().items)).not.toContain("foreign-epoch-row");
  expect(beforeApply).toHaveBeenCalledTimes(1);
  expect(useWorkbench.getState().oldestPageCursor).toBe(rows[100].itemId);
});

it("avoids double-concatenating deltas on newer older-pages, retains WS frames across failed rebuilds, and bounds timer retries on hot-switch epoch failure (T2-08)", async () => {
  // 1. Older page returned at seq=21 already containing seq=21 delta -> zero double concatenation
  const thread = "t2-08-watermarks";
  const baseRows = makeTranscript(thread, 150);
  const olderAssistantIdx = 80;
  baseRows[olderAssistantIdx] = assistant(thread, "older-stream", "hello", "streaming");
  const tailAssistantIdx = 149;
  baseRows[tailAssistantIdx] = assistant(thread, "tail-stream", "start", "streaming");
  useRows(baseRows, thread);
  await selectThread(nodeA.nodeId, thread);
  await loadEarlierMessages(() => {});
  const invalidCursor = useWorkbench.getState().oldestPageCursor!;

  const olderPageGate = deferred<ThreadDetail>();
  mock.detail.mockImplementation((id, _signal, pageOpts) => {
    if (pageOpts?.beforeItemId === invalidCursor) return Promise.reject(new RemoteHttpError(409));
    if (!pageOpts?.beforeItemId) {
      return Promise.resolve(detail(id, baseRows.slice(100), baseRows[100].itemId, "epoch-2", 20, 150));
    }
    if (pageOpts.beforeItemId === baseRows[100].itemId) return olderPageGate.promise;
    return Promise.reject(new Error("unexpected cursor"));
  });

  const rebuildPromise = loadEarlierMessages(() => {}, () => ["older-stream"]);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  // Frame seq=21 arrives for older-stream, AND frame seq=22 arrives for tail-stream
  applyWorkbenchEvent(nodeA.nodeId, { type: "assistant-delta", threadId: thread, itemId: "older-stream", delta: " world" }, { epoch: "epoch-2", seq: 21 });
  applyWorkbenchEvent(nodeA.nodeId, { type: "assistant-delta", threadId: thread, itemId: "tail-stream", delta: " end" }, { epoch: "epoch-2", seq: 22 });

  // Older page returns at seq=21 ALREADY containing "hello world"
  const olderWithDelta = baseRows.slice(50, 100).map(r =>
    r.itemId === "older-stream" ? assistant(thread, "older-stream", "hello world", "streaming") : r,
  );
  olderPageGate.resolve(detail(thread, olderWithDelta, baseRows[50].itemId, "epoch-2", 21, 150));
  await rebuildPromise;

  const rebuiltOlder = useWorkbench.getState().items.find(i => i.itemId === "older-stream");
  const rebuiltTail = useWorkbench.getState().items.find(i => i.itemId === "tail-stream");
  expect(rebuiltOlder).toMatchObject({ text: "hello world" });
  expect(rebuiltTail).toMatchObject({ text: "start end" });

  // 2. Rebuild fails with 503 after WS message arrives -> WS message retained for explicit retry
  const stale2 = useWorkbench.getState().oldestPageCursor!;
  const failGate = deferred<ThreadDetail>();
  mock.detail.mockImplementation((id, _signal, pageOpts) => {
    if (pageOpts?.beforeItemId === stale2) return Promise.reject(new RemoteHttpError(409));
    if (!pageOpts?.beforeItemId) return failGate.promise;
    return page(baseRows, id, pageOpts?.beforeItemId, "epoch-3", 30);
  });
  const failedAttempt = loadEarlierMessages(() => {}, () => [baseRows[110].itemId]);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  const arrivedDuringFail = user(thread, "arrived-before-503", "must survive retry");
  applyWorkbenchEvent(nodeA.nodeId, { type: "transcript-item", item: arrivedDuringFail }, { epoch: "epoch-3", seq: 31 });
  failGate.reject(new RemoteHttpError(503));
  await expect(failedAttempt).rejects.toThrow();
  expect(ids(useWorkbench.getState().items)).not.toContain("arrived-before-503");

  mock.detail.mockImplementation((id, _signal, pageOpts) => page(baseRows, id, pageOpts?.beforeItemId, "epoch-3", 30));
  await loadEarlierMessages(() => {}, () => [baseRows[110].itemId]);
  expect(useWorkbench.getState().items.at(-1)).toMatchObject({ itemId: "arrived-before-503", text: "must survive retry" });

  // 3. Hot-switch to cached thread whose epoch rebuild fails -> keeps cached items still, three bounded retries, manual retry recovers
  vi.useFakeTimers();
  const otherThread = "t2-08-other";
  mock.detail.mockImplementation(async id => detail(id, [user(id, "b-1")], undefined, "epoch-3", 35, 1));
  await selectThread(nodeA.nodeId, otherThread);

  let hotCalls = 0;
  mock.detail.mockImplementation((id, _signal, pageOpts) => {
    if (id === thread) {
      hotCalls++;
      return Promise.reject(new RemoteHttpError(503));
    }
    return Promise.resolve(detail(id, [user(id, "b-1")], undefined, "epoch-3", 35, 1));
  });
  await selectThread(nodeA.nodeId, thread);
  expect(hotCalls).toBe(1);
  expect(useWorkbench.getState().detailError).toBe(false);
  expect(useWorkbench.getState().rebuildError).toBe(true);
  expect(useWorkbench.getState().items.length).toBeGreaterThan(50);

  // Wave 3: a cache hit must not leave a transient failure stuck until the next manual switch.
  const cachedIds = ids(useWorkbench.getState().items);
  for (const [i, delay] of [1000, 3000, 10000].entries()) {
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(hotCalls).toBe(i + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(hotCalls).toBe(i + 2);
    expect(ids(useWorkbench.getState().items)).toEqual(cachedIds);
  }
  await vi.advanceTimersByTimeAsync(60_000);
  expect(hotCalls).toBe(4);
  vi.useRealTimers();

  mock.detail.mockImplementation((id, _signal, pageOpts) => page(baseRows, id, pageOpts?.beforeItemId, "epoch-4", 40));
  await loadEarlierMessages(() => {}, () => [baseRows[110].itemId]);
  expect(useWorkbench.getState().rebuildError).toBe(false);
  expect(useWorkbench.getState().oldestPageCursor).toBe(baseRows[100].itemId);
});

it("continues paging past a reordered predecessor until the primary anchor is found and supports predecessor-only recovery (T2-09)", async () => {
  // 1. Reordered predecessor moved into tail while primary anchor is 2 pages back
  const thread = "t2-09-priority";
  const rows = makeTranscript(thread, 180);
  useRows(rows, thread);
  await selectThread(nodeA.nodeId, thread);
  await loadEarlierMessages(() => {});
  await loadEarlierMessages(() => {});
  const staleCursor = useWorkbench.getState().oldestPageCursor!;

  // Primary anchor is rows[70]; predecessor rows[60] was moved to the very end of the new epoch!
  const reorderedRows = [
    ...rows.slice(0, 60),
    ...rows.slice(61),
    rows[60],
  ];
  mock.detail.mockImplementation((id, _signal, pageOpts) => {
    if (pageOpts?.beforeItemId === staleCursor) return Promise.reject(new RemoteHttpError(409));
    return page(reorderedRows, id, pageOpts?.beforeItemId, "reordered-epoch", 50);
  });
  await loadEarlierMessages(() => {}, () => [rows[70].itemId, rows[71].itemId, rows[60].itemId]);
  expect(ids(useWorkbench.getState().items)).toContain(rows[70].itemId);

  // 2. Anchor and ALL successors deleted -> predecessor-only recovery loads surviving predecessor
  const threadPred = "t2-09-predecessor-only";
  const predRows = makeTranscript(threadPred, 160);
  useRows(predRows, threadPred);
  await selectThread(nodeA.nodeId, threadPred);
  await loadEarlierMessages(() => {});
  const stalePredCursor = useWorkbench.getState().oldestPageCursor!;
  // Delete anchor predRows[80]..predRows[95]; keep predecessors predRows[0..79] and new tail items
  const rewrittenPred = [
    ...predRows.slice(0, 80),
    ...Array.from({ length: 60 }, (_, idx) => user(threadPred, `brand-new-${idx}`)),
  ];
  mock.detail.mockImplementation((id, _signal, pageOpts) => {
    if (pageOpts?.beforeItemId === stalePredCursor) return Promise.reject(new RemoteHttpError(409));
    return page(rewrittenPred, id, pageOpts?.beforeItemId, "pred-epoch", 60);
  });
  await loadEarlierMessages(() => {}, () => [predRows[80].itemId, predRows[81].itemId, predRows[79].itemId]);
  expect(ids(useWorkbench.getState().items)).toContain(predRows[79].itemId);
  expect(ids(useWorkbench.getState().items)).not.toContain(predRows[80].itemId);
});

it("latches a 409 cursor across a rebuild failure and retry starts from the tail without reusing it", async () => {
  const thread = "latched-cursor";
  const rows = makeTranscript(thread,150);
  useRows(rows,thread);
  await selectThread(nodeA.nodeId,thread);
  const invalid = useWorkbench.getState().oldestPageCursor!;
  const painted = useWorkbench.getState().items;
  let tailFails = true;
  mock.detail.mockImplementation((id,_signal,pageOpts) => {
    if (pageOpts?.beforeItemId === invalid) return Promise.reject(new RemoteHttpError(409));
    if (!pageOpts?.beforeItemId && tailFails) return Promise.reject(Error("tail offline"));
    return page(rows,id,pageOpts?.beforeItemId,"new-epoch",30);
  });
  await expect(loadEarlierMessages(() => {},() => [rows[110].itemId])).rejects.toThrow("tail offline");
  expect(useWorkbench.getState().items).toBe(painted);
  expect(mock.detail.mock.calls.filter(call => call[2]?.beforeItemId === invalid)).toHaveLength(1);
  tailFails = false;
  await loadEarlierMessages(() => {},() => [rows[110].itemId]);
  expect(mock.detail.mock.calls.filter(call => call[2]?.beforeItemId === invalid)).toHaveLength(1);
  expect(mock.detail.mock.calls.filter(call => !call[2]?.beforeItemId).length).toBeGreaterThanOrEqual(2);
  expect(useWorkbench.getState().items).not.toBe(painted);
});

it("toasts and atomically replaces only after a whole rebuilt chain has no common IDs", async () => {
  const thread = "no-common-history";
  const rows = makeTranscript(thread,150);
  useRows(rows,thread);
  await selectThread(nodeA.nodeId,thread);
  const invalid = useWorkbench.getState().oldestPageCursor!;
  const painted = useWorkbench.getState().items;
  const replacement = Array.from({length:20},(_,i) => user(thread,"replacement-"+i,"replacement "+i));
  const info = vi.spyOn(toast,"info");
  const beforeApply = vi.fn();
  mock.detail.mockImplementation((id,_signal,pageOpts) => {
    if (pageOpts?.beforeItemId === invalid) return Promise.reject(new RemoteHttpError(409));
    if (!pageOpts?.beforeItemId) return Promise.resolve(detail(id,replacement,undefined,"new-epoch",30,replacement.length));
    return Promise.reject(Error("no further pages"));
  });
  await loadEarlierMessages(beforeApply,() => [rows[120].itemId]);
  expect(beforeApply).toHaveBeenCalledTimes(1);
  expect(info).toHaveBeenCalledWith("对话历史已变化，已载入新的记录");
  expect(useWorkbench.getState().items).not.toBe(painted);
  expect(ids(useWorkbench.getState().items)).toEqual(ids(replacement));
});

it("merges three cached pages on A→B→A, applies background non-tail updates, detects same-epoch prefix deletions, and drops late B (T2-10)", async () => {
  const visibleEvents:string[] = [];
  const unsubscribeVisible = subscribeVisibleTranscriptItems(event => { if (event.threadId === "hot-a") visibleEvents.push(event.itemId); });
  const threadA = "hot-a";
  const threadB = "hot-b";
  const rows = makeTranscript(threadA,160);
  // Ensure rows[30] (in cached page 1, far before tail) is a user message we can update over WS while on B
  rows[30] = user(threadA, "page1-item-30", "original page1 text");
  useRows(rows,threadA);
  await selectThread(nodeA.nodeId,threadA);
  await loadEarlierMessages(() => {});
  await loadEarlierMessages(() => {});
  expect(ids(useWorkbench.getState().items)).toEqual(ids(rows.slice(10)));
  expect(useWorkbench.getState().oldestPageCursor).toBe(rows[10].itemId);

  const bGate = deferred<ThreadDetail>();
  mock.detail.mockImplementation((id,_signal,pageOpts) => {
    if (id === threadB) return bGate.promise;
    return page(rows,id,pageOpts?.beforeItemId);
  });
  const pendingB = selectThread(nodeA.nodeId,threadB);
  expect(useWorkbench.getState().selected?.threadId).toBe(threadB);

  // While on B, update non-tail cached item rows[30] via WS!
  const updatedPage1Item = user(threadA, "page1-item-30", "updated in background on page 1");
  applyWorkbenchEvent(nodeA.nodeId, { type: "transcript-item", item: updatedPage1Item }, { epoch: "current", seq: 21 });

  const updatedTail = rows.slice(110).map(row => row.itemId === rows[120].itemId && (row.type === "user" || row.type === "assistant") ? {...row,text:"latest overlapping value"} : row);
  const hydrated = user(threadA,"hydrated-tail","hydrated tail");
  const appended = user(threadA,"tail-appended","tail appended");
  mock.detail.mockImplementation((id,_signal,pageOpts) => {
    if (id === threadA && !pageOpts?.beforeItemId)
      return Promise.resolve(detail(id,[...updatedTail,hydrated],rows[110].itemId,"current",30,161));
    if (id === threadA) return page(rows,id,pageOpts?.beforeItemId);
    return bGate.promise;
  });
  const pendingA = selectThread(nodeA.nodeId,threadA);
  expect(useWorkbench.getState().items.length).toBe(150);
  applyWorkbenchEvent(nodeA.nodeId,{type:"transcript-item",item:appended},{epoch:"current",seq:31});
  bGate.resolve(detail(threadB,[user(threadB,"late-b","late b")],undefined,"current",30,1));
  await pendingB;
  await pendingA;
  expect(useWorkbench.getState().selected?.threadId).toBe(threadA);
  expect(useWorkbench.getState().items.find(i => i.itemId === "page1-item-30")).toMatchObject({
    text: "updated in background on page 1",
  });
  const expected = [
    ...rows.slice(10,110).map(r => r.itemId === "page1-item-30" ? updatedPage1Item : r),
    ...updatedTail,
    hydrated,
    appended,
  ];
  expect(ids(useWorkbench.getState().items)).toEqual(ids(expected));
  const overlapping = useWorkbench.getState().items.find(item => item.itemId === rows[120].itemId);
  expect(overlapping).toMatchObject({text:"latest overlapping value"});
  expect(useWorkbench.getState().oldestPageCursor).toBe(rows[10].itemId);
  expect(ids(useWorkbench.getState().items)).not.toContain("late-b");
  expect(visibleEvents.filter(id => id === "hydrated-tail")).toHaveLength(1);
  applyWorkbenchEvent(nodeA.nodeId,{type:"transcript-item",item:hydrated},{epoch:"current",seq:32});
  expect(visibleEvents.filter(id => id === "hydrated-tail")).toHaveLength(1);
  unsubscribeVisible();

  // Same-epoch deletion in non-tail cached page (delete rows[40], append extra tail item so total count stays equal!)
  mock.detail.mockImplementation(async id => detail(id, [user(id, "b-2")], undefined, "current", 35, 1));
  await selectThread(nodeA.nodeId, threadB);
  const sameEpochRewritten = [
    ...rows.slice(0, 40).map(r => r.itemId === "page1-item-30" ? updatedPage1Item : r),
    ...rows.slice(41),
    hydrated,
    appended,
    user(threadA, "extra-tail-compensating-count"),
  ];
  mock.detail.mockImplementation((id, _signal, pageOpts) => page(sameEpochRewritten, id, pageOpts?.beforeItemId, "current", 40));
  await selectThread(nodeA.nodeId, threadA);
  expect(ids(useWorkbench.getState().items)).not.toContain(rows[40].itemId);
  expect(ids(useWorkbench.getState().items)).toEqual(ids(sameEpochRewritten));
});

it("keys same-named threads by node, clears painted items on same-nodeId endpoint/auth replacement even when delayed/failed, and evicts >12 threads (T2-11)", async () => {
  const shared = "same-name";
  const bodies = ["node-a-body","node-b-body","node-a-refreshed"];
  mock.detail.mockImplementation(async id => detail(id,[user(id,bodies.shift() ?? "later-body")]));
  await selectThread(nodeA.nodeId,shared);
  expect(useWorkbench.getState().items[0].itemId).toBe("node-a-body");
  await selectThread(nodeB.nodeId,shared);
  expect(useWorkbench.getState().items[0].itemId).toBe("node-b-body");
  const back = selectThread(nodeA.nodeId,shared);
  expect(useWorkbench.getState().items[0].itemId).toBe("node-a-body");
  await back;
  for (let i=0;i<13;i++) await selectThread(nodeA.nodeId,"evict-"+i);
  const evicted = selectThread(nodeA.nodeId,"evict-0");
  expect(useWorkbench.getState().items).toEqual([]);
  await evicted;

  // Replace nodeA's endpoint/token while "same-name" is selected and new endpoint delays then 503s -> 0 old items!
  mock.detail.mockImplementation(async id => detail(id, [user(id, "old-secret-node-body")], "old-cursor", "current", 10, 60));
  await selectThread(nodeA.nodeId, shared);
  expect(useWorkbench.getState().items[0].itemId).toBe("old-secret-node-body");

  const newNodeGate = deferred<ThreadDetail>();
  mock.detail.mockImplementation(() => newNodeGate.promise);
  mock.snapshotImpl = async () => ({
    epoch: "new-node-epoch",
    seq: 1,
    bots: [],
    threads: [{ threadId: shared, title: "S", projectId: "p", entryId: "agent", status: "idle", archived: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastActivityAt: new Date().toISOString() }],
    projects: [{ projectId: "p", machineId: "node-a", name: "P", cwd: "/tmp/p", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastActivityAt: new Date().toISOString() }],
    pendingApprovals: [],
    touchedFilesByThread: {},
  });
  await addNode({ ...nodeA, baseUrl: "http://fixture-a-replacement.test", token: "new-token" }, nodeA.nodeId);
  // Immediately after endpoint replacement (while delayed): 0 old items, no old cursor!
  expect(useWorkbench.getState().items).toEqual([]);
  expect(useWorkbench.getState().oldestPageCursor).toBeUndefined();

  newNodeGate.reject(new RemoteHttpError(503));
  for (let i = 0; i < 5; i++) await Promise.resolve();
  expect(useWorkbench.getState().items).toEqual([]);
  expect(useWorkbench.getState().detailError).toBe(true);

  // Restore original nodeA config
  mock.snapshotImpl = undefined;
  mock.detail.mockImplementation(async id => detail(id, [user(id, "restored")]));
  await addNode(nodeA, nodeA.nodeId);
});

it("counts each live visible user/assistant ID once and never counts replayed or history-page IDs", async () => {
  const thread = "identity-source";
  const rows = makeTranscript(thread,120);
  useRows(rows,thread);
  await selectThread(nodeA.nodeId,thread);
  const seen:string[] = [];
  const off = subscribeVisibleTranscriptItems(event => { if (event.threadId === thread) seen.push(event.itemId); });
  try {
    const liveUser = user(thread,"live-user","live user");
    applyWorkbenchEvent(nodeA.nodeId,{type:"transcript-item",item:liveUser},{epoch:"current",seq:21});
    applyWorkbenchEvent(nodeA.nodeId,{type:"transcript-item",item:liveUser},{epoch:"current",seq:22});
    applyWorkbenchEvent(nodeA.nodeId,{type:"transcript-item",item:{type:"assistant",threadId:thread,itemId:"stream-assistant",text:"",createdAt:new Date().toISOString(),status:"streaming"}},{epoch:"current",seq:23});
    applyWorkbenchEvent(nodeA.nodeId,{type:"assistant-delta",threadId:thread,itemId:"stream-assistant",delta:" first"},{epoch:"current",seq:24});
    applyWorkbenchEvent(nodeA.nodeId,{type:"assistant-delta",threadId:thread,itemId:"stream-assistant",delta:" second"},{epoch:"current",seq:25});
    expect(seen).toEqual(["live-user","stream-assistant"]);
    const before = useWorkbench.getState().oldestPageCursor!;
    mock.detail.mockImplementation((id,_signal,pageOpts) => {
      if (pageOpts?.beforeItemId === before) return Promise.resolve(detail(id,[user(thread,"history-only","history only")],undefined,"current",26));
      return page(rows,id,pageOpts?.beforeItemId);
    });
    await loadEarlierMessages(() => {});
    expect(seen).toEqual(["live-user","stream-assistant"]);
    applyWorkbenchEvent(nodeA.nodeId,{type:"transcript-item",item:liveUser},{epoch:"current",seq:27});
    expect(seen).toEqual(["live-user","stream-assistant"]);
  } finally { off(); }
});

const at = new Date().toISOString();
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };
const behaviorSnapshot = KernelSnapshot.parse({
  epoch:"current",seq:1,machine:{machineId:nodeA.nodeId,hostname:"n",displayName:"n",osKind:"linux"},
  settings:{defaultAgent:"agent",defaultModel:"model"},
  entries:[{id:"agent",label:"Agent",command:"mock",installed:true,models:[{modelId:"model",name:"Model"}],capabilities:{mcp:true,loadSession:true,cancel:true}}],
  projects:[{projectId:"p",machineId:nodeA.nodeId,name:"项目",cwd:"/tmp/p",...times}],
  threads:[{threadId:"ui-thread",title:"对话",projectId:"p",entryId:"agent",status:"idle",archived:false,...times}],
  pendingApprovals:[],touchedFilesByThread:{},
});
const behaviorNode:store.NodeView = {config:{...nodeA,nodeId:nodeA.nodeId,label:"本机",isLocal:true},status:"online",snapshot:behaviorSnapshot};
const uiUser = (id:string,text=id):TranscriptItem => ({type:"user",itemId:id,threadId:"ui-thread",createdAt:at,text});
const uiAssistant:TranscriptItem = {type:"assistant",itemId:"assistant",threadId:"ui-thread",createdAt:at,text:"reply bold",status:"completed"};

function mountBehaviorChat(initialItems?: TranscriptItem[], draft = "", explicitCursor?: string | null) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const prevState = store.useWorkbench.getState();
  store.useWorkbench.setState({
    ...prevState,
    nodes:{...prevState.nodes, [nodeA.nodeId]:behaviorNode},
    selected:{nodeId:nodeA.nodeId,threadId:"ui-thread"},
    items: initialItems ?? prevState.items,
    draftsByThread:{[nodeA.nodeId+":ui-thread"]:draft},
    detailError:false,
    rebuildError:false,
    loading:false,
    oldestPageCursor: explicitCursor === null ? undefined : (explicitCursor ?? prevState.oldestPageCursor),
  });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  activeRoots.push({ root, container });
  function SyncedChat() {
    const liveNode = store.useWorkbench(s => s.nodes[nodeA.nodeId]) ?? behaviorNode;
    return h(ChatView, { node: liveNode, thread: behaviorSnapshot.threads[0], drawer: false, toggleDrawer: vi.fn() });
  }
  return { root, container, render: () => act(async () => root.render(h(SyncedChat))) };
}

async function renderChat(items:TranscriptItem[], draft="", explicitCursor:string|null = null) {
  const mounted = mountBehaviorChat(items, draft, explicitCursor);
  await mounted.render();
  return mounted.root;
}

function selectText(element:Element) {
  const range = document.createRange();
  range.selectNodeContents(element);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  element.dispatchEvent(new MouseEvent("mouseup",{bubbles:true}));
  return selection;
}
function measureScroller(scroller:HTMLElement, scrollH = 900, clientH = 300) {
  let top = 0;
  let currentScrollH = scrollH;
  let currentClientH = clientH;
  Object.defineProperties(scroller,{
    scrollHeight:{get:()=>currentScrollH,set:v=>{currentScrollH=v;},configurable:true},
    clientHeight:{get:()=>currentClientH,set:v=>{currentClientH=v;},configurable:true},
    scrollTop:{get:()=>top,set:value=>{top=Math.max(0,Math.min(value,Math.max(0,currentScrollH-currentClientH)));},configurable:true},
  });
}

it("shows the detached count as a reconciled set across WS, rebuilt tail, history prepend, deletion, and A→B→A remounts (T2-14, T3-03)", async () => {
  threadReadingPosition(nodeA.nodeId, "ui-thread", null);
  const rows = makeTranscript("ui-thread",220);
  useRows(rows,"ui-thread");
  await selectThread(nodeA.nodeId,"ui-thread");
  const preservedCursor = useWorkbench.getState().oldestPageCursor!;
  expect(preservedCursor).toBe(rows[170].itemId);

  const root = await renderChat(useWorkbench.getState().items, "", preservedCursor);
  const scroller = document.querySelector<HTMLElement>("[data-chat-scroll]")!;
  // Ensure at least one visible laid-out anchor so detached position persists across remounts
  const anchorEl = scroller.querySelector<HTMLElement>("[data-transcript-item-id]")!;
  vi.spyOn(anchorEl, "getBoundingClientRect").mockReturnValue({
    top: 40, bottom: 80, left: 0, right: 400, width: 400, height: 40, x: 0, y: 40, toJSON: () => ({}),
  } as DOMRect);
  measureScroller(scroller, 1500, 300);
  scroller.scrollTop = 600;
  await act(async()=>scroller.dispatchEvent(new Event("scroll")));

  // 1. Three live messages + duplicate replay + old assistant delta -> 3
  const additions = [1,2,3].map(i => user("ui-thread","new-"+i,"new "+i));
  await act(async()=>{
    additions.forEach((item,i) => applyWorkbenchEvent(nodeA.nodeId,{type:"transcript-item",item},{epoch:"current",seq:21+i}));
    applyWorkbenchEvent(nodeA.nodeId,{type:"transcript-item",item:additions[0]},{epoch:"current",seq:24});
    applyWorkbenchEvent(nodeA.nodeId,{type:"assistant-delta",threadId:"ui-thread",itemId:rows.slice(170).find(row => row.type === "assistant")!.itemId,delta:"old"},{epoch:"current",seq:25});
  });
  expect([...document.querySelectorAll("button")].some(row => row.textContent === "3 条新消息 ↓")).toBe(true);

  // 2. Real older-page prepend (T3-03): cursor preserved, mock receives beforeItemId, "history only" rendered, count stays 3!
  const before = useWorkbench.getState().oldestPageCursor!;
  expect(before).toBeTruthy();
  mock.detail.mockImplementation((id,_signal,pageOpts) => {
    if (pageOpts?.beforeItemId === before)
      return Promise.resolve(detail(id,[user("ui-thread","history-only","history only")],rows[60].itemId,"current",26,224));
    return page(rows,id,pageOpts?.beforeItemId);
  });
  await act(async()=> { await loadEarlierMessages(() => {}); });
  expect(mock.detail.mock.calls.some(c => c[0] === "ui-thread" && c[2]?.beforeItemId === before)).toBe(true);
  expect(document.body.textContent).toContain("history only");
  expect([...document.querySelectorAll("button")].some(row => row.textContent === "3 条新消息 ↓")).toBe(true);

  // 3. 409 rebuild adds "new-tail-snap" directly in tail snapshot (seq <= tail.seq) AND deletes "new-2" & "new-3" -> count becomes 2!
  const staleAfterPrepend = useWorkbench.getState().oldestPageCursor!;
  expect(staleAfterPrepend).toBeTruthy();
  const rebuiltList = [
    ...rows,
    additions[0],
    user("ui-thread", "new-tail-snap", "arrived in tail snapshot"),
  ];
  mock.detail.mockImplementation((id, _signal, pageOpts) => {
    if (pageOpts?.beforeItemId === staleAfterPrepend) return Promise.reject(new RemoteHttpError(409));
    return page(rebuiltList, id, pageOpts?.beforeItemId, "reconciled-epoch", 40);
  });
  await act(async () => { await loadEarlierMessages(() => {}, () => [rows[180].itemId]); });
  expect([...document.querySelectorAll("button")].map(b => b.textContent)).toContain("2 条新消息 ↓");

  // 4. Unmount & remount (simulating A -> B -> A while detached) -> preserves "2 条新消息 ↓"!
  act(() => root.unmount());
  const remounted = await renderChat(useWorkbench.getState().items, "", useWorkbench.getState().oldestPageCursor ?? null);
  expect([...document.querySelectorAll("button")].map(b => b.textContent)).toContain("2 条新消息 ↓");
  act(() => remounted.unmount());
});

it("restores the early process summary at the top of a long reopened conversation", async () => {
  const step: TranscriptItem = {
    type: "tool_call", threadId: "ui-thread", itemId: "early-step", toolCallId: "tc-1",
    title: "Read config", status: "completed", rawOutput: "original", createdAt: at,
  };
  threadReadingPosition(nodeA.nodeId, "ui-thread", {
    detached: true, anchors: [{ id: "summary-process-early-step", offset: -6 }], expanded: [],
  });
  const root = await renderChat([uiUser("first"), step, uiAssistant,
    ...Array.from({ length: 52 }, (_, i) => uiUser("later-" + i))]);
  expect(document.querySelector('[data-transcript-item-id="summary-process-early-step"]')).not.toBeNull();
  act(() => root.unmount());
});

it("preserves expanded process details and step identity when new steps stream in and across A→B→A remounts (T2-12)", async () => {
  threadReadingPosition(nodeA.nodeId, "ui-thread", null);
  const s1: TranscriptItem = {
    type: "tool_call",
    threadId: "ui-thread",
    itemId: "step-s1",
    toolCallId: "tc-1",
    title: "Read config",
    status: "completed",
    rawOutput: "ok-s1",
    createdAt: at,
  };
  const s2: TranscriptItem = {
    type: "tool_call",
    threadId: "ui-thread",
    itemId: "step-s2",
    toolCallId: "tc-2",
    title: "Run check",
    status: "completed",
    rawOutput: "ok-s2",
    createdAt: at,
  };
  const initialItems: TranscriptItem[] = [uiUser("u-proc"), s1, uiAssistant];
  const root1 = await renderChat(initialItems);
  const details1 = document.querySelector<HTMLDetailsElement>("details[data-chat-process]")!;
  expect(details1).toBeTruthy();
  await act(async () => {
    details1.open = true;
    details1.dispatchEvent(new Event("toggle"));
  });
  expect(details1.open).toBe(true);

  // Append s2 to the same process group, then unmount & remount (A -> B -> A)
  await act(async () => {
    useWorkbench.setState({ items: [uiUser("u-proc"), s1, s2, uiAssistant] });
  });
  act(() => root1.unmount());

  const root2 = await renderChat([uiUser("u-proc"), s1, s2, uiAssistant]);
  const details2 = document.querySelector<HTMLDetailsElement>("details[data-chat-process]")!;
  expect(details2.open).toBe(true);
  expect(details2.textContent).toContain("Read config");
  expect(details2.textContent).toContain("Run check");
  act(() => root2.unmount());
});

it("detaches on pointerup before scroll when thumb moved upward, ignores pure layout growth while following, and preserves multi-line composer arrows (T2-13)", async () => {
  threadReadingPosition(nodeA.nodeId, "ui-thread", null);
  const streamingAssistant = assistant("ui-thread", "live-reply", "chunk-0", "streaming");
  const root = await renderChat([uiUser("u-13"), streamingAssistant]);
  const scroller = document.querySelector<HTMLElement>("[data-chat-scroll]")!;
  measureScroller(scroller, 900, 300);
  // Establish initial following bottom at 600
  scroller.scrollTop = 600;
  await act(async () => scroller.dispatchEvent(new Event("scroll")));
  expect([...document.querySelectorAll("button")].some(r => r.textContent?.includes("回到底部"))).toBe(false);

  // 1. Pure layout growth (slow image decode: scrollHeight 900 -> 1100 while at bottom) MUST follow, NOT detach!
  (scroller as unknown as { scrollHeight: number }).scrollHeight = 1100;
  await act(async () => scroller.dispatchEvent(new Event("scroll")));
  expect(scroller.scrollTop).toBe(800);
  expect([...document.querySelectorAll("button")].some(r => r.textContent?.includes("回到底部"))).toBe(false);

  // 2. Multi-line composer ArrowUp/ArrowDown moves caret without detaching or intercepting non-zero caret
  const textarea = document.querySelector("textarea")!;
  await act(async () => {
    useWorkbench.setState(s => ({ draftsByThread: { ...s.draftsByThread, [nodeA.nodeId + ":ui-thread"]: "line one\nline two" } }));
  });
  textarea.value = "line one\nline two";
  textarea.selectionStart = 12;
  textarea.selectionEnd = 12;
  const upEvt = new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true });
  await act(async () => textarea.dispatchEvent(upEvt));
  expect(upEvt.defaultPrevented).toBe(false);
  expect([...document.querySelectorAll("button")].some(r => r.textContent?.includes("回到底部"))).toBe(false);

  // 3. Pointer drag upward 8px + pointerup BEFORE scroll event + stream chunk BEFORE scroll event -> detaches & holds 792!
  await act(async () => {
    scroller.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    scroller.scrollTop = 792; // 8 CSS px upward from 800
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    // Inject streaming chunk BEFORE any scroll event is dispatched!
    useWorkbench.setState({
      items: [uiUser("u-13"), assistant("ui-thread", "live-reply", "chunk-0\nchunk-1\nchunk-2", "streaming")],
    });
  });
  expect(scroller.scrollTop).toBe(792);
  expect([...document.querySelectorAll("button")].some(r => r.textContent === "↓ 回到底部")).toBe(true);
  act(() => root.unmount());
});

it("reclaims side-table memory on thread delete, >32 MiB eviction, and releaseFrontendIdleMemory (T3-02)", async () => {
  const doomed = "doomed-thread";
  const rows = makeTranscript(doomed, 120);
  useRows(rows, doomed);
  await selectThread(nodeA.nodeId, doomed);
  const badCursor = useWorkbench.getState().oldestPageCursor!;
  mock.detail.mockImplementation((id, _signal, pageOpts) => {
    if (pageOpts?.beforeItemId === badCursor) return Promise.reject(new RemoteHttpError(409));
    return Promise.reject(new RemoteHttpError(503));
  });
  await expect(loadEarlierMessages(() => {})).rejects.toThrow();
  expect(frontendMemoryStats().invalidHistoryCursors).toBeGreaterThanOrEqual(1);

  // Delete doomed thread -> invalid cursors, baselines, cache, and recovery frames for doomed are cleaned
  mock.handlers?.onSnapshot({
    ...behaviorSnapshot,
    threads: [{ ...behaviorSnapshot.threads[0], threadId: doomed }],
  });
  await selectThread(nodeA.nodeId, doomed).catch(() => {});
  applyWorkbenchEvent(nodeA.nodeId, { type: "thread-deleted", threadId: doomed });
  expect(useWorkbench.getState().selected).toBeUndefined();

  // >32 MiB oversized transcript is not retained in threadCache when deselected
  const hugeText = "x".repeat(17 * 1024 * 1024);
  mock.detail.mockImplementation(async id =>
    detail(id, [user(id, id === "huge-thread" ? "huge-item" : "small-item", id === "huge-thread" ? hugeText : "hi")]),
  );
  await selectThread(nodeA.nodeId, "huge-thread");
  await selectThread(nodeA.nodeId, "small-after-huge");

  releaseFrontendIdleMemory();
  const stats = frontendMemoryStats();
  expect(stats.threadCache).toBe(0);
  expect(stats.invalidHistoryCursors).toBe(0);
  expect(stats.pendingRecoveryFrames).toBe(0);
  expect(stats.physicalPageFlights).toBe(0);
  expect(stats.readingPositions).toBe(0);
});

it("retains the text selection endpoints when the return button is clicked", async () => {
  threadReadingPosition(nodeA.nodeId, "ui-thread", null);
  const root = await renderChat([uiUser("u"),uiAssistant]);
  const scroller = document.querySelector<HTMLElement>("[data-chat-scroll]")!;
  measureScroller(scroller, 1500, 300);
  scroller.scrollTop = 600;
  await act(async()=>scroller.dispatchEvent(new Event("scroll")));
  const markdown = document.querySelector('[data-chat-role="assistant"] .markdown')!;
  let selection!:Selection;
  await act(async()=>{ selection = selectText(markdown); });
  const before = selection.getRangeAt(0).cloneRange();
  const activeBefore = document.activeElement;
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(row => row.textContent === "↓ 回到底部")!;
  await act(async()=>{
    button.dispatchEvent(new MouseEvent("mousedown",{bubbles:true,cancelable:true}));
    button.click();
  });
  const range = window.getSelection()!.getRangeAt(0);
  expect(window.getSelection()?.toString()).toContain("reply bold");
  expect(range.compareBoundaryPoints(Range.START_TO_START,before)).toBe(0);
  expect(range.compareBoundaryPoints(Range.END_TO_END,before)).toBe(0);
  expect(document.activeElement).toBe(activeBefore);
  act(()=>root.unmount());
});

it("reading keys detach outside the composer and sending preserves the reading position until explicitly returning", async () => {
  threadReadingPosition(nodeA.nodeId, "ui-thread", null);
  const send = vi.spyOn(store,"sendMessageToNode").mockResolvedValue(undefined as never);
  const root = await renderChat([uiUser("u"),uiAssistant],"send now");
  const scroller = document.querySelector<HTMLElement>("[data-chat-scroll]")!;
  measureScroller(scroller);
  await act(async()=>scroller.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowUp",bubbles:true})));
  expect([...document.querySelectorAll("button")].some(row => row.textContent === "↓ 回到底部")).toBe(true);
  await act(async()=>scroller.dispatchEvent(new KeyboardEvent("keydown",{key:"PageUp",bubbles:true})));
  const input = document.querySelector("textarea")!;
  scroller.scrollTop = 600;
  await act(async()=>scroller.dispatchEvent(new Event("scroll")));
  expect([...document.querySelectorAll("button")].some(row => row.textContent === "↓ 回到底部")).toBe(false);
  await act(async()=>input.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowUp",bubbles:true})));
  expect([...document.querySelectorAll("button")].some(row => row.textContent === "↓ 回到底部")).toBe(false);
  scroller.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}));
  scroller.scrollTop = 20;
  await act(async()=>scroller.dispatchEvent(new Event("scroll")));
  expect([...document.querySelectorAll("button")].some(row => row.textContent === "↓ 回到底部")).toBe(true);
  await act(async()=>input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true})));
  expect(send).toHaveBeenCalled();
  expect(scroller.scrollTop).toBe(20);
  const jump = [...document.querySelectorAll("button")].find(row => row.textContent === "↓ 回到底部")!;
  expect(jump).toBeTruthy();
  // happy-dom does not animate scrollTo. Apply its requested destination to the measured viewport.
  scroller.scrollTo = (options: ScrollToOptions | number = {}, y?: number) => {
    scroller.scrollTop = typeof options === "number" ? y ?? 0 : options.top ?? 0;
  };
  await act(async () => jump.click());
  await act(async () => scroller.dispatchEvent(new Event("scroll")));
  expect(scroller.scrollTop).toBe(600);
  expect([...document.querySelectorAll("button")].some(row => row.textContent === "↓ 回到底部")).toBe(false);
  act(()=>root.unmount());
});

it("hands off a background page that resolves BEFORE return-tail completion on A→B→A with 1 HTTP call and invalidates stale handoff on dirty rewrite (T2-07)", async () => {
  const threadA = "t2-07-early-resolve-a";
  const threadB = "t2-07-early-resolve-b";
  const rowsA = makeTranscript(threadA, 150);
  const rowsB = makeTranscript(threadB, 60);
  mock.detail.mockImplementation((id, _signal, pageOpts) =>
    page(id === threadA ? rowsA : rowsB, id, pageOpts?.beforeItemId, "current", 20, pageOpts?.anchorItemId),
  );
  await selectThread(nodeA.nodeId, threadA);
  const cursorC = useWorkbench.getState().oldestPageCursor!;
  expect(cursorC).toBe(rowsA[100].itemId);

  const pageCGate = deferred<ThreadDetail>();
  const returnTailGate = deferred<ThreadDetail>();
  let holdReturnTail = false;
  mock.detail.mockImplementation((id, _signal, pageOpts) => {
    if (id === threadA && pageOpts?.beforeItemId === cursorC) return pageCGate.promise;
    if (id === threadA && !pageOpts?.beforeItemId && holdReturnTail) return returnTailGate.promise;
    return page(id === threadA ? rowsA : rowsB, id, pageOpts?.beforeItemId, "current", 20, pageOpts?.anchorItemId);
  });

  // Start page C on A, switch to B, start returning to A (tail read still pending!)
  const firstConsumer = loadEarlierMessages(() => {});
  await selectThread(nodeA.nodeId, threadB);
  holdReturnTail = true;
  const returningA = selectThread(nodeA.nodeId, threadA);
  for (let i = 0; i < 4; i++) await Promise.resolve();

  // Resolve page C BEFORE A's return tail completes!
  pageCGate.resolve(await page(rowsA, threadA, cursorC, "current", 20));
  await firstConsumer;
  expect(frontendMemoryStats().resolvedPageHandoffs).toBeGreaterThanOrEqual(1);

  // Now complete return tail, then consumer re-checks sentinel without second HTTP call!
  returnTailGate.resolve(await page(rowsA, threadA, undefined, "current", 20));
  await returningA;
  const secondBeforeApply = vi.fn();
  await loadEarlierMessages(secondBeforeApply);

  expect(mock.detail.mock.calls.filter(c => c[0] === threadA && c[2]?.beforeItemId === cursorC)).toHaveLength(1);
  expect(secondBeforeApply).toHaveBeenCalledTimes(1);
  expect(ids(useWorkbench.getState().items)).toEqual(ids(rowsA.slice(50)));
  expect(useWorkbench.getState().oldestPageCursor).toBe(rowsA[50].itemId);
});

it("retains 501+ sequential small deltas verbatim AND runs authoritative catch-up covering older-page IDs when exceeding buffer cap (T2-08)", async () => {
  // Part 1: 501 sequential small deltas on tail item X@seq=20 while waiting on older page not containing X
  const thread = "t2-08-501-deltas";
  const rows = makeTranscript(thread, 150);
  rows[149] = assistant(thread, "tail-x", "BASE:", "streaming");
  useRows(rows, thread);
  await selectThread(nodeA.nodeId, thread);
  await loadEarlierMessages(() => {});
  const stale = useWorkbench.getState().oldestPageCursor!;

  const olderGate = deferred<ThreadDetail>();
  const olderRequested = deferred<void>();
  mock.detail.mockImplementation((id, _signal, pageOpts) => {
    if (pageOpts?.beforeItemId === stale) return Promise.reject(new RemoteHttpError(409));
    if (!pageOpts?.beforeItemId) return Promise.resolve(detail(id, rows.slice(100), rows[100].itemId, "e2", 20, 150));
    if (pageOpts.beforeItemId === rows[100].itemId) {
      olderRequested.resolve();
      return olderGate.promise;
    }
    return page(rows, id, pageOpts?.beforeItemId, "e2", 20, pageOpts?.anchorItemId);
  });

  const rebuild = loadEarlierMessages(() => {}, () => [rows[80].itemId]);
  await olderRequested.promise;
  let expectedText = "BASE:";
  for (let i = 0; i < 501; i++) {
    const chunk = `[d${i}]`;
    expectedText += chunk;
    applyWorkbenchEvent(nodeA.nodeId, { type: "assistant-delta", threadId: thread, itemId: "tail-x", delta: chunk }, { epoch: "e2", seq: 21 + i });
  }
  olderGate.resolve(detail(thread, rows.slice(50, 100), rows[50].itemId, "e2", 20, 150));
  await rebuild;
  const finalTailX = useWorkbench.getState().items.find(i => i.itemId === "tail-x");
  expect(finalTailX).toMatchObject({ text: expectedText });

  // Part 2: Exceeding MAX_BUFFERED_RECOVERY_FRAMES on an older-page item triggers authoritative catch-up covering that ID!
  const threadOv = "t2-08-overflow-catchup";
  const ovRows = makeTranscript(threadOv, 160);
  ovRows[80] = assistant(threadOv, "older-ov", "INIT:", "streaming");
  useRows(ovRows, threadOv);
  await selectThread(nodeA.nodeId, threadOv);
  await loadEarlierMessages(() => {});
  const staleOv = useWorkbench.getState().oldestPageCursor!;

  const ovGate = deferred<ThreadDetail>();
  const ovRequested = deferred<void>();
  let tailCalls = 0;
  const totalChunks = MAX_BUFFERED_RECOVERY_FRAMES + 40;
  let serverOlderText = "INIT:";
  for (let i = 0; i < totalChunks; i++) serverOlderText += `{${i}}`;
  const catchupRows = ovRows.map(r => (r.itemId === "older-ov" ? assistant(threadOv, "older-ov", serverOlderText, "streaming") : r));

  mock.detail.mockImplementation((id, _signal, pageOpts) => {
    if (pageOpts?.beforeItemId === staleOv) return Promise.reject(new RemoteHttpError(409));
    if (!pageOpts?.beforeItemId) {
      tailCalls++;
      if (tailCalls === 1) return Promise.resolve(detail(id, ovRows.slice(110), ovRows[110].itemId, "ov-e2", 20, 160));
      // Authoritative catch-up snapshot has seq covering ALL buffered deltas (20 + totalChunks)
      return page(catchupRows, id, undefined, "ov-e2", 20 + totalChunks, pageOpts?.anchorItemId);
    }
    if (tailCalls === 1 && pageOpts.beforeItemId === ovRows[110].itemId) {
      ovRequested.resolve();
      return ovGate.promise;
    }
    return page(catchupRows, id, pageOpts?.beforeItemId, "ov-e2", 20 + totalChunks, pageOpts?.anchorItemId);
  });

  const ovRebuild = loadEarlierMessages(() => {}, () => [ovRows[80].itemId]);
  await ovRequested.promise;
  for (let i = 0; i < totalChunks; i++) {
    applyWorkbenchEvent(nodeA.nodeId, { type: "assistant-delta", threadId: threadOv, itemId: "older-ov", delta: `{${i}}` }, { epoch: "ov-e2", seq: 21 + i });
  }
  ovGate.resolve(detail(threadOv, ovRows.slice(60, 110), ovRows[60].itemId, "ov-e2", 20, 160));
  await ovRebuild;
  expect(tailCalls).toBeGreaterThanOrEqual(2);
  const finalOlderOv = useWorkbench.getState().items.find(i => i.itemId === "older-ov");
  expect(finalOlderOv).toMatchObject({ text: serverOlderText });
});

it("does NOT stop early when an old predecessor is moved to the FIRST ROW of the new tail page while primary anchor is on an earlier page (T2-09)", async () => {
  for (const withAuthoritativeIndex of [true, false]) {
    const thread = `t2-09-tail-row0-${withAuthoritativeIndex}`;
    const rows = makeTranscript(thread, 180);
    useRows(rows, thread);
    await selectThread(nodeA.nodeId, thread);
    await loadEarlierMessages(() => {});
    await loadEarlierMessages(() => {});
    const staleCursor = useWorkbench.getState().oldestPageCursor!;

    // Primary anchor is rows[70], predecessor is rows[60].
    // Move rows[60] to EXACT index length - 50 (FIRST ROW of the new tail=50 page!), keeping successors in that tail page!
    const withoutPred = [...rows.slice(0, 60), ...rows.slice(61)];
    const insertAt = withoutPred.length - 49;
    const reorderedRows = [...withoutPred.slice(0, insertAt), rows[60], ...withoutPred.slice(insertAt)];
    expect(reorderedRows.at(-50)?.itemId).toBe(rows[60].itemId);

    mock.detail.mockImplementation((id, _signal, pageOpts) => {
      if (pageOpts?.beforeItemId === staleCursor) return Promise.reject(new RemoteHttpError(409));
      const end = pageOpts?.beforeItemId ? reorderedRows.findIndex(r => r.itemId === pageOpts.beforeItemId) : reorderedRows.length;
      if (end < 0) return Promise.reject(new RemoteHttpError(409));
      const start = Math.max(0, end - 50);
      return Promise.resolve(
        detail(
          id,
          reorderedRows.slice(start, end),
          start ? reorderedRows[start].itemId : undefined,
          "reordered-row0",
          50,
          reorderedRows.length,
          withAuthoritativeIndex && pageOpts?.anchorItemId
            ? { anchorPresent: reorderedRows.some(r => r.itemId === pageOpts.anchorItemId) }
            : undefined,
        ),
      );
    });

    await loadEarlierMessages(() => {}, () => [rows[70].itemId, rows[150].itemId, rows[60].itemId]);
    expect(ids(useWorkbench.getState().items)).toContain(rows[70].itemId);
  }
});

it("detects equal-count in-place non-tail prefix replacement via prefixDigest, ignores interleaved B seq, and preserves depth on dirty rebuild (T2-10)", async () => {
  const threadA = "t2-10-inplace-a";
  const threadB = "t2-10-inplace-b";
  const rowsA = makeTranscript(threadA, 160);
  const rowsB = makeTranscript(threadB, 60);
  mock.detail.mockImplementation((id, _signal, pageOpts) =>
    page(id === threadA ? rowsA : rowsB, id, pageOpts?.beforeItemId, "current", 20, pageOpts?.anchorItemId),
  );
  await selectThread(nodeA.nodeId, threadA);
  await loadEarlierMessages(() => {});
  await loadEarlierMessages(() => {});
  expect(ids(useWorkbench.getState().items)).toEqual(ids(rowsA.slice(10)));

  // Switch to B; interleave multiple B WS events advancing global bus seq (21..25)
  await selectThread(nodeA.nodeId, threadB);
  for (let s = 21; s <= 25; s++) {
    applyWorkbenchEvent(nodeA.nodeId, { type: "transcript-item", item: user(threadB, `b-live-${s}`, `b live ${s}`) }, { epoch: "current", seq: s });
  }

  // Replace non-tail item rowsA[40] IN-PLACE with Y: EXACT same length, tail, epoch, cursor, ZERO WS notification!
  const replacedRowsA = rowsA.map((r, idx) =>
    idx === 40 ? user(threadA, "inplace-y-40", "In-place replacement Y body") : r,
  );
  expect(replacedRowsA.length).toBe(rowsA.length);
  expect(ids(replacedRowsA.slice(-50))).toEqual(ids(rowsA.slice(-50)));

  mock.detail.mockImplementation((id, _signal, pageOpts) =>
    page(id === threadA ? replacedRowsA : rowsB, id, pageOpts?.beforeItemId, "current", 25, pageOpts?.anchorItemId),
  );
  await selectThread(nodeA.nodeId, threadA);
  expect(ids(useWorkbench.getState().items)).not.toContain(rowsA[40].itemId);
  expect(ids(useWorkbench.getState().items)).toContain("inplace-y-40");
  expect(useWorkbench.getState().items.find(i => i.itemId === "inplace-y-40")).toMatchObject({
    text: "In-place replacement Y body",
  });
  expect(ids(useWorkbench.getState().items)).toEqual(ids(replacedRowsA.slice(10)));
});

it("clears painted items, cursor, and pending approval cards on independent HTTP 401 (with WS open) AND WS 4001, while ignoring late 401 from old auth identity (T2-11)", async () => {
  const apprNode = { ...nodeA, nodeId: "node-auth-t211", baseUrl: "http://fixture-auth-t211.test" };
  const threadId = "auth-thread";
  const pendingApproval = {
    approvalId: "appr-secret-1",
    threadId,
    title: "Sensitive Approval Card",
    kind: "exec",
    rawInput: {},
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    createdAt: at,
  };
  const snapWithApproval = KernelSnapshot.parse({
    ...behaviorSnapshot,
    machine: { machineId: apprNode.nodeId, hostname: "a", displayName: "a", osKind: "linux" },
    projects: [{ ...behaviorSnapshot.projects[0], machineId: apprNode.nodeId }],
    threads: [{ ...behaviorSnapshot.threads[0], threadId }],
    pendingApprovals: [pendingApproval],
  });
  mock.snapshotImpl = async () => snapWithApproval;
  mock.detail.mockImplementation(async id => detail(id, [user(id, "secret-msg-1", "Secret Message 1")], "cursor-secret", "current", 20, 80));
  await addNode(apprNode);
  store.useWorkbench.setState(s => ({
    nodes: { ...s.nodes, [apprNode.nodeId]: { ...s.nodes[apprNode.nodeId], status: "online", snapshot: snapWithApproval } },
  }));
  await selectThread(apprNode.nodeId, threadId);
  expect(useWorkbench.getState().items).toHaveLength(1);
  expect(useWorkbench.getState().oldestPageCursor).toBe("cursor-secret");

  // Mount ChatView and verify pending approval card IS rendered before 401
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  activeRoots.push({ root, container });
  function AuthChat() {
    const liveNode = store.useWorkbench(s => s.nodes[apprNode.nodeId]);
    if (!liveNode?.snapshot) return null;
    return h(ChatView, { node: liveNode, thread: liveNode.snapshot.threads[0], drawer: false, toggleDrawer: vi.fn() });
  }
  await act(async () => root.render(h(AuthChat)));
  expect(container.textContent).toContain("Sensitive Approval Card");

  // 1. Keep WS OPEN, return independent HTTP 401 on detail GET -> items, cursor, AND approval card MUST clear!
  mock.detail.mockImplementationOnce(() => Promise.reject(new RemoteHttpError(401, "Unauthorized")));
  await act(async () => {
    await selectThread(apprNode.nodeId, threadId);
  });
  expect(useWorkbench.getState().nodes[apprNode.nodeId]?.status).toBe("unauthorized");
  expect(useWorkbench.getState().items).toEqual([]);
  expect(useWorkbench.getState().oldestPageCursor).toBeUndefined();
  expect(container.textContent).not.toContain("Sensitive Approval Card");
  expect(container.textContent).not.toContain("Secret Message 1");

  // Stale WS event arriving on still-open revoked socket MUST NOT re-populate approval card or items!
  await act(async () => {
    applyWorkbenchEvent(apprNode.nodeId, { type: "approval-requested", approval: pendingApproval }, { epoch: "current", seq: 21 });
    applyWorkbenchEvent(apprNode.nodeId, { type: "transcript-item", item: user(threadId, "leaked-ws", "Leaked") }, { epoch: "current", seq: 22 });
  });
  expect(useWorkbench.getState().items).toEqual([]);
  expect(container.textContent).not.toContain("Sensitive Approval Card");

  // 2. Re-authorize with new identity, start a slow detail call under old auth, replace identity, then reject old call with 401 -> MUST NOT clear new identity!
  const stale401Gate = deferred<ThreadDetail>();
  mock.detail.mockImplementationOnce(() => stale401Gate.promise);
  await addNode({ ...apprNode, token: "token-v2" }, apprNode.nodeId);
  store.useWorkbench.setState(s => ({
    nodes: { ...s.nodes, [apprNode.nodeId]: { ...s.nodes[apprNode.nodeId], status: "online", snapshot: snapWithApproval } },
  }));
  const slowOldFlight = selectThread(apprNode.nodeId, threadId);
  for (let i = 0; i < 3; i++) await Promise.resolve();

  // Replace node with token-v3 and load fresh body
  mock.detail.mockImplementation(async id => detail(id, [user(id, "fresh-v3", "Fresh V3 Body")], undefined, "current", 1, 1));
  await addNode({ ...apprNode, token: "token-v3" }, apprNode.nodeId);
  store.useWorkbench.setState(s => ({
    nodes: { ...s.nodes, [apprNode.nodeId]: { ...s.nodes[apprNode.nodeId], status: "online", snapshot: snapWithApproval } },
  }));
  await selectThread(apprNode.nodeId, threadId);
  expect(useWorkbench.getState().items[0]?.itemId).toBe("fresh-v3");

  // Now reject the stale v2 flight with 401 -> MUST NOT clear v3!
  stale401Gate.reject(new RemoteHttpError(401, "Old Token Expired"));
  await slowOldFlight;
  expect(useWorkbench.getState().nodes[apprNode.nodeId]?.status).toBe("online");
  expect(useWorkbench.getState().items[0]?.itemId).toBe("fresh-v3");

  // 3. WS unauthorized status callback ALSO scrubs approval card and items!
  await act(async () => {
    mock.handlersByNode.get(apprNode.baseUrl)?.onStatusChange?.("unauthorized");
  });
  expect(useWorkbench.getState().nodes[apprNode.nodeId]?.status).toBe("unauthorized");
  expect(useWorkbench.getState().items).toEqual([]);
  expect(container.textContent).not.toContain("Sensitive Approval Card");
  act(() => root.unmount());
});

it("reconciles detached unread set when rewrite deletes ALL baseline items and keeps only a counted unread X plus new tail Y (T2-14)", async () => {
  releaseFrontendIdleMemory();
  threadReadingPosition(nodeA.nodeId, "ui-thread", null);
  const initialRows = [user("ui-thread", "base-u1", "U1"), assistant("ui-thread", "base-u2", "U2")];
  mock.detail.mockImplementation(async (id, _sig, pageOpts) =>
    pageOpts?.beforeItemId
      ? detail(id, [user("ui-thread", "base-u0", "U0")], undefined, "current", 10, 10)
      : detail(id, initialRows, "cursor-u", "current", 10, 10),
  );
  await selectThread(nodeA.nodeId, "ui-thread");
  const root = await renderChat(useWorkbench.getState().items, "", "cursor-u");
  const scroller = document.querySelector<HTMLElement>("[data-chat-scroll]")!;
  const sentinelEl = scroller.querySelector<HTMLElement>("[data-history-sentinel]");
  vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({
    top: 0, bottom: 300, left: 0, right: 400, width: 400, height: 300, x: 0, y: 0, toJSON: () => ({}),
  } as DOMRect);
  if (sentinelEl) {
    vi.spyOn(sentinelEl, "getBoundingClientRect").mockReturnValue({
      top: -600, bottom: -599, left: 0, right: 400, width: 400, height: 1, x: 0, y: -600, toJSON: () => ({}),
    } as DOMRect);
  }
  const anchorEl = scroller.querySelector<HTMLElement>("[data-transcript-item-id]")!;
  vi.spyOn(anchorEl, "getBoundingClientRect").mockReturnValue({
    top: 40, bottom: 80, left: 0, right: 400, width: 400, height: 40, x: 0, y: 40, toJSON: () => ({}),
  } as DOMRect);
  measureScroller(scroller, 1500, 300);
  scroller.scrollTop = 600;
  await act(async () => scroller.dispatchEvent(new Event("scroll")));

  // Live message X arrives while detached -> unreadIds = ["unread-X"] (count = 1)
  const itemX = user("ui-thread", "unread-X", "Message X");
  await act(async () => {
    applyWorkbenchEvent(nodeA.nodeId, { type: "transcript-item", item: itemX }, { epoch: "current", seq: 11 });
  });
  expect(threadReadingPosition(nodeA.nodeId, "ui-thread")?.unreadIds).toEqual(["unread-X"]);
  expect([...document.querySelectorAll("button")].map(b => b.textContent)).toContain("1 条新消息 ↓");

  // Rewrite deletes ALL baseline items (base-u1, base-u2 GONE!), keeps X, has older history H_old before X, and adds authoritative Y after X!
  const rewritten = [
    user("ui-thread", "hist-before-X", "Historical item before X"),
    itemX,
    assistant("ui-thread", "unread-Y", "Authoritative Y after X"),
  ];
  mock.detail.mockImplementation((id, _signal, pageOpts) => {
    if (pageOpts?.beforeItemId === "cursor-u") return Promise.reject(new RemoteHttpError(409));
    return Promise.resolve(detail(id, rewritten, "cursor-older", "e2", 30, 10));
  });
  await act(async () => {
    await loadEarlierMessages(() => {}, () => ["unread-X"]);
  });
  // Exact ID-by-ID check: MUST be ["unread-X", "unread-Y"] (NOT containing hist-before-X!)
  expect(threadReadingPosition(nodeA.nodeId, "ui-thread")?.unreadIds).toEqual(["unread-X", "unread-Y"]);
  expect([...document.querySelectorAll("button")].map(b => b.textContent)).toContain("2 条新消息 ↓");

  // Prepending an even older history page before hist-before-X MUST keep unreadIds === ["unread-X", "unread-Y"]
  mock.detail.mockImplementation((id, _signal, pageOpts) => {
    if (pageOpts?.beforeItemId === "cursor-older") {
      return Promise.resolve(detail(id, [user("ui-thread", "even-older-hist", "Older history")], undefined, "e2", 31, 10));
    }
    return Promise.resolve(detail(id, rewritten, "cursor-older", "e2", 30, 10));
  });
  await act(async () => {
    await loadEarlierMessages(() => {});
  });
  expect(threadReadingPosition(nodeA.nodeId, "ui-thread")?.unreadIds).toEqual(["unread-X", "unread-Y"]);
  expect([...document.querySelectorAll("button")].map(b => b.textContent)).toContain("2 条新消息 ↓");
  act(() => root.unmount());
});

it("enforces per-point memory reclamation on delete, background >32MiB growth, oversized foreground switch, delayed failure, and idle (T3-02)", async () => {
  releaseFrontendIdleMemory();
  // 1. Background cached thread grows >32 MiB via WS -> immediately evicted (not waiting for idle!)
  const bgThread = "t3-02-bg-grow";
  const fgThread = "t3-02-fg";
  mock.detail.mockImplementation(async id => detail(id, [user(id, `${id}-0`, "small")], undefined, "current", 10, 1));
  await selectThread(nodeA.nodeId, bgThread);
  threadReadingPosition(nodeA.nodeId, bgThread, { anchors: [{ id: `${bgThread}-0`, offset: 10 }], expanded: [], detached: true });
  await selectThread(nodeA.nodeId, fgThread);
  expect(frontendMemoryStats().threadCache).toBeGreaterThanOrEqual(1);

  applyWorkbenchEvent(
    nodeA.nodeId,
    { type: "transcript-item", item: user(bgThread, "bg-giant", "G".repeat(17 * 1024 * 1024)) },
    { epoch: "current", seq: 11 },
  );
  expect(frontendMemoryStats().threadCacheBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
  expect(threadReadingPosition(nodeA.nodeId, bgThread)).toBeUndefined();

  // 2. Oversized foreground thread deselected -> immediately clears cache AND readingPositions (old anchors/unread)!
  const hugeFg = "t3-02-huge-fg";
  mock.detail.mockImplementation(async id =>
    detail(id, [user(id, `${id}-0`, id === hugeFg ? "H".repeat(17 * 1024 * 1024) : "tiny")], undefined, "current", 20, 1),
  );
  await selectThread(nodeA.nodeId, hugeFg);
  threadReadingPosition(nodeA.nodeId, hugeFg, { anchors: [{ id: `${hugeFg}-0`, offset: 12 }], expanded: ["p1"], detached: true, unreadIds: ["u1"] });
  await selectThread(nodeA.nodeId, fgThread);
  expect(threadReadingPosition(nodeA.nodeId, hugeFg)).toBeUndefined();
  expect(frontendMemoryStats().threadCacheBytes).toBeLessThanOrEqual(32 * 1024 * 1024);

  // 3. Delayed rebuild failure AFTER thread-deleted MUST NOT refill pendingRecoveryFrames!
  const doomed = "t3-02-delayed-fail";
  const doomedRows = makeTranscript(doomed, 120);
  useRows(doomedRows, doomed);
  await selectThread(nodeA.nodeId, doomed);
  const badCur = useWorkbench.getState().oldestPageCursor!;
  const tailFailGate = deferred<ThreadDetail>();
  const tailRequested = deferred<void>();
  mock.detail.mockImplementation((id, _signal, pageOpts) => {
    if (pageOpts?.beforeItemId === badCur) return Promise.reject(new RemoteHttpError(409));
    tailRequested.resolve();
    return tailFailGate.promise;
  });
  const pendingRebuild = loadEarlierMessages(() => {});
  await tailRequested.promise;
  applyWorkbenchEvent(nodeA.nodeId, { type: "transcript-item", item: user(doomed, "buffered-frame") }, { epoch: "e2", seq: 30 });
  applyWorkbenchEvent(nodeA.nodeId, { type: "thread-deleted", threadId: doomed });
  // Immediately after delete (BEFORE idle): doomed thread's invalid cursors and reading positions are already reclaimed!
  expect(frontendMemoryStats().invalidHistoryCursors).toBe(0);
  expect(frontendMemoryStats().pendingRecoveryFrames).toBe(0);
  tailFailGate.reject(new RemoteHttpError(503));
  await expect(pendingRebuild).rejects.toThrow();
  // Delayed failure MUST NOT repopulate pendingRecoveryFrames!
  expect(frontendMemoryStats().pendingRecoveryFrames).toBe(0);

  // 4. releaseFrontendIdleMemory keeps active reading intact while zeroing all inactive buckets
  await selectThread(nodeA.nodeId, fgThread);
  releaseFrontendIdleMemory();
  expect(frontendMemoryStats().threadCache).toBe(0);
  expect(frontendMemoryStats().pendingRecoveryFrames).toBe(0);
  expect(frontendMemoryStats().resolvedPageHandoffs).toBe(0);
  expect(useWorkbench.getState().selected?.threadId).toBe(fgThread);
  expect(useWorkbench.getState().items).toHaveLength(1);
});

it("preserves N2-01 (normal prepend does not drop late native-image frame outside older page) and N3-01 (large rebuild never hits Math.max call-stack limit)", async () => {
  // N2-01: Tail X@20; history page returns at seq=21 NOT containing X (already containing older-a delta@21);
  // then WS #21 arrives for tail X with native image contentBlocks -> MUST be applied once; older-a delta@21 MUST NOT double-concat!
  const thread = "n2-01-interleave";
  const tailX: TranscriptItem = { type: "assistant", threadId: thread, itemId: "tail-img-x", text: "text before", status: "streaming", createdAt: at };
  const olderA: TranscriptItem = { type: "assistant", threadId: thread, itemId: "older-a", text: "old1", status: "streaming", createdAt: at };
  const rows = [olderA, ...makeTranscript(thread, 50), tailX];
  mock.detail.mockImplementation((id, _signal, pageOpts) => {
    if (!pageOpts?.beforeItemId) return Promise.resolve(detail(id, rows.slice(1), rows[1].itemId, "current", 20, rows.length));
    // History page arrives at higher global bus seq=21 ALREADY containing olderA's seq=21 delta, NOT containing tailX!
    return Promise.resolve(detail(id, [{ ...olderA, text: "old1+delta21" }], undefined, "current", 21, rows.length));
  });
  await selectThread(nodeA.nodeId, thread);
  await loadEarlierMessages(() => {});

  // Late WS #21 arrives for olderA (already included at seq=21 -> MUST NOT double-concat!)
  applyWorkbenchEvent(nodeA.nodeId, { type: "assistant-delta", threadId: thread, itemId: "older-a", delta: "+delta21" }, { epoch: "current", seq: 21 });
  // Late WS #21 arrives for tailX (outside older page, seq=21 > tailX@20 -> MUST apply native image block!)
  const nativeImgItem: TranscriptItem = {
    type: "assistant",
    threadId: thread,
    itemId: "tail-img-x",
    text: "text before",
    contentBlocks: [
      { type: "text", text: "text before" },
      { type: "image", attachment: { relPath: ".syn/attachments/native.png", mimeType: "image/png", sizeBytes: 123 } },
    ],
    status: "completed",
    createdAt: at,
  };
  applyWorkbenchEvent(nodeA.nodeId, { type: "transcript-item", item: nativeImgItem }, { epoch: "current", seq: 22 });
  // Even seq=21 directly for tailX (same seq as older page!) works when detailWatermark stayed at 20!
  const thread2 = "n2-01-same-seq";
  mock.detail.mockImplementation((id, _signal, pageOpts) => {
    if (!pageOpts?.beforeItemId) return Promise.resolve(detail(id, rows.slice(1), rows[1].itemId, "current", 20, rows.length));
    return Promise.resolve(detail(id, [{ ...olderA, text: "old1+delta21" }], undefined, "current", 21, rows.length));
  });
  await selectThread(nodeA.nodeId, thread2);
  await loadEarlierMessages(() => {});
  applyWorkbenchEvent(
    nodeA.nodeId,
    { type: "transcript-item", item: { ...nativeImgItem, threadId: thread2 } },
    { epoch: "current", seq: 21 },
  );
  const gotTail = useWorkbench.getState().items.find(i => i.itemId === "tail-img-x");
  expect(gotTail?.type === "assistant" && gotTail.contentBlocks?.some(b => b.type === "image")).toBe(true);
  const gotOlder = useWorkbench.getState().items.find(i => i.itemId === "older-a");
  expect(gotOlder).toMatchObject({ text: "old1+delta21" });

  // N3-01: Rebuild with 130,000 items (exceeding JS engine function argument spread limit!) MUST NOT throw RangeError!
  const threadBig = "n3-01-huge-rebuild";
  const bigChunk = Array.from({ length: 130_000 }, (_, i) => user(threadBig, `big-${i}`, `b${i}`));
  mock.detail.mockImplementation(async id => detail(id, bigChunk, undefined, "current", 50, bigChunk.length));
  await expect(selectThread(nodeA.nodeId, threadBig)).resolves.toBeUndefined();
  expect(useWorkbench.getState().items).toHaveLength(130_000);
});

it("retains the read range above 32 MiB on same-identity refresh and honors a real deletion", async () => {
  const id="large-active-range";
  const rows=Array.from({length:82},(_,i)=>user(id,"u"+i,"x".repeat(210000)));
  useRows(rows,id);
  await selectThread(nodeA.nodeId,id);
  await loadEarlierMessages(()=>{});
  expect(ids(useWorkbench.getState().items)).toEqual(ids(rows));
  await selectThread(nodeA.nodeId,id);
  expect(ids(useWorkbench.getState().items)).toEqual(ids(rows));
  rows.splice(12,1);
  await selectThread(nodeA.nodeId,id);
  expect(ids(useWorkbench.getState().items)).toEqual(ids(rows));
});
