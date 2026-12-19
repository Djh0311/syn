import { probeFixture } from "./helpers/nodeProbe";
import { beforeAll, afterAll, expect, test, vi } from "vitest";
import { RemoteHttpError, type RemoteSocketHandlers } from "../src/shared/remoteClient";
import type { ThreadDetail, KernelSnapshot } from "../src/shared/protocol";
import { addNode, openBotChat, updateDraftBotChat, selectThread, useWorkbench } from "../src/renderer/store/workbenchStore";

const mock = vi.hoisted(() => ({
  detail: vi.fn<() => Promise<ThreadDetail>>(),
  handlers: undefined as RemoteSocketHandlers | undefined,
}));
vi.mock("../src/shared/remoteClient", async importOriginal => ({
  ...await importOriginal<typeof import("../src/shared/remoteClient")>(),
  RemoteKernelClient: class {
    health = async () => ({ok:true});
    snapshot = async () => ({epoch:"current",seq:10,bots:[]});
    probeConnectionWithSnapshot = probeFixture;
    getThreadDetail = mock.detail;
  },
  RemoteSocketCoordinator: class {
    constructor(_: unknown, handlers: RemoteSocketHandlers) { mock.handlers = handlers; }
    start() {}
  },
}));
beforeAll(async () => {
  vi.stubGlobal("window", {});
  await addNode({nodeId:"node", label:"test", baseUrl:"http://localhost", token:"fixture", isLocal:false});
});
afterAll(() => vi.unstubAllGlobals());
function baseline(seq: number, text: string, epoch = "current"): ThreadDetail {
  return {epoch, seq, items:[{type:"assistant",threadId:"thread",itemId:"item",createdAt:new Date().toISOString(),text}],
    thread:{} as KernelSnapshot["threads"][number], touchedFiles:[],pendingApprovals:[]};
}
function delta() {
  mock.handlers!.onEvent({type:"assistant-delta",threadId:"thread",itemId:"item",delta:"B"}, {epoch:"current",seq:11});
}
function check() {
  expect(useWorkbench.getState().items).toMatchObject([{type:"assistant",text:"AB"}]);
}
test("late seq 11 delta is already present in detail seq 11", async () => {
  mock.detail.mockResolvedValueOnce(baseline(11,"AB"));
  await selectThread("node","thread");
  delta();
  check();
});
test("seq 11 arriving during the detail request is replayed onto seq 10", async () => {
  mock.detail.mockResolvedValueOnce(baseline(10,"A"));
  const pending = selectThread("node","thread");
  delta();
  await pending;
  check();
});
test("stale detail epoch causes one refetch", async () => {
  mock.detail.mockClear().mockResolvedValueOnce(baseline(20,"stale","previous")).mockResolvedValueOnce(baseline(11,"AB"));
  await selectThread("node","thread");
  expect(mock.detail).toHaveBeenCalledTimes(2);
  check();
});

test("same-thread reload preserves items across 1s/3s/10s retries and recovers the live cursor", async () => {
  vi.useFakeTimers();
  try {
    mock.detail.mockResolvedValueOnce(baseline(10, "old"));
    await selectThread("node","thread");
    mock.detail.mockClear().mockRejectedValueOnce(Error("offline")).mockRejectedValueOnce(Error("offline"))
      .mockRejectedValueOnce(Error("offline")).mockResolvedValueOnce(baseline(10, "A"));
    await selectThread("node","thread");
    for (const [index, ms] of [1000,3000,10000].entries()) {
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(mock.detail).toHaveBeenCalledTimes(index + 1);
      expect(useWorkbench.getState().items).toMatchObject([{text:"old"}]);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(mock.detail).toHaveBeenCalledTimes(4);
    expect(useWorkbench.getState().detailError).toBe(false);
    delta();
    check();
  } finally { vi.useRealTimers(); }
});

test("404 stops retry and a newer selection supersedes a pending retry", async () => {
  vi.useFakeTimers();
  try {
    mock.detail.mockClear().mockRejectedValueOnce(new RemoteHttpError(404));
    await selectThread("node","missing");
    await vi.advanceTimersByTimeAsync(14000);
    expect(mock.detail).toHaveBeenCalledTimes(1);
    mock.detail.mockRejectedValueOnce(Error("offline")).mockResolvedValueOnce(baseline(20, "new"));
    await selectThread("node","stale");
    await selectThread("node","new");
    await vi.advanceTimersByTimeAsync(14000);
    expect(mock.detail).toHaveBeenCalledTimes(3);
    expect(useWorkbench.getState().items).toMatchObject([{ text:"new" }]);
  } finally { vi.useRealTimers(); }
});

test("a new Bot draft cancels the pending detail retry and preserves unsent text", async () => {
  vi.useFakeTimers();
  try {
    mock.detail.mockClear().mockRejectedValueOnce(Error("offline"));
    await selectThread("node","thread");
    await openBotChat("node","bot");
    updateDraftBotChat({text:"unsent"});
    for (const delay of [1000,3000,10000]) await vi.advanceTimersByTimeAsync(delay);
    expect(mock.detail).toHaveBeenCalledTimes(1);
    expect(useWorkbench.getState().draftBotChat?.text).toBe("unsent");
  } finally { vi.useRealTimers(); }
});

test("stops detail retries after four consecutive failures", async () => {
  vi.useFakeTimers();
  try {
    mock.detail.mockReset().mockRejectedValue(Error("offline"));
    await selectThread("node","thread");
    for (const delay of [1000,3000,10000,60_000]) await vi.advanceTimersByTimeAsync(delay);
    expect(mock.detail).toHaveBeenCalledTimes(4);
    expect(useWorkbench.getState().detailError).toBe(true);
  } finally { mock.detail.mockReset(); vi.useRealTimers(); }
});
