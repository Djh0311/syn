// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelSnapshot } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import {
  VIEW_THREAD_MEMORY_STORAGE_KEY,
  collectBotThreads,
  collectUserThreads,
  readViewThreadMemory,
  recordSelectedThread,
  resolveRestoredBotThread,
  resolveRestoredChatThread,
  resolveStartupChatHydration,
  writeViewThreadMemory,
  type ViewThreadMemory,
} from "../src/renderer/store/viewThreadMemory";
import { saveUpgradeResume, clearUpgradeResume } from "../src/renderer/store/upgradeResume";
import { App } from "../src/renderer/App";
import { ensureTestStorage } from "./testStorage";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

const initialState = store.useWorkbench.getState();

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  const baseAt = "2026-12-09T10:00:00.000Z";
  return KernelSnapshot.parse({
    epoch: "e-v032-restore",
    seq: 1,
    machine: { machineId: "m-local", displayName: "本机", hostname: "local", osKind: "linux" },
    entries: [
      {
        id: "claude",
        label: "Claude CLI",
        command: "claude",
        installed: true,
        models: [{ modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
        capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
      },
    ],
    projects: [
      { projectId: "p-main", machineId: "m-local", name: "主项目", cwd: "/tmp/p-main", isSystem: false, createdAt: baseAt, updatedAt: baseAt },
      { projectId: "p-sys", machineId: "m-local", name: "系统", cwd: "/tmp/p-sys", isSystem: true, createdAt: baseAt, updatedAt: baseAt },
    ],
    threads: [
      {
        threadId: "t-A",
        projectId: "p-main",
        entryId: "claude",
        modelId: "claude-sonnet-4-6",
        title: "较新对话 A",
        status: "idle",
        archived: false,
        originKind: "user",
        createdAt: "2026-12-09T09:00:00.000Z",
        updatedAt: "2026-12-09T12:00:00.000Z",
        lastActivityAt: "2026-12-09T12:00:00.000Z",
      },
      {
        threadId: "t-B",
        projectId: "p-main",
        entryId: "claude",
        modelId: "claude-sonnet-4-6",
        title: "正在看的旧对话 B",
        status: "idle",
        archived: false,
        originKind: "user",
        createdAt: "2026-12-09T08:00:00.000Z",
        updatedAt: "2026-12-09T10:00:00.000Z",
        lastActivityAt: "2026-12-09T10:00:00.000Z",
      },
      {
        threadId: "t-bot-1",
        projectId: "p-sys",
        entryId: "claude",
        modelId: "claude-sonnet-4-6",
        title: "总控助理会话 1",
        status: "idle",
        archived: false,
        botId: "b1",
        originKind: "bot",
        createdAt: "2026-12-09T09:00:00.000Z",
        updatedAt: "2026-12-09T11:30:00.000Z",
        lastActivityAt: "2026-12-09T11:30:00.000Z",
      },
      {
        threadId: "t-bot-2",
        projectId: "p-sys",
        entryId: "claude",
        modelId: "claude-sonnet-4-6",
        title: "巡检助理会话 2",
        status: "idle",
        archived: false,
        botId: "b2",
        originKind: "bot",
        createdAt: "2026-12-09T08:30:00.000Z",
        updatedAt: "2026-12-09T09:30:00.000Z",
        lastActivityAt: "2026-12-09T09:30:00.000Z",
      },
      {
        threadId: "t-sched",
        projectId: "p-sys",
        entryId: "claude",
        modelId: "claude-sonnet-4-6",
        title: "定时巡检",
        status: "idle",
        archived: false,
        originKind: "schedule",
        createdAt: "2026-12-09T08:00:00.000Z",
        updatedAt: "2026-12-09T12:30:00.000Z",
        lastActivityAt: "2026-12-09T12:30:00.000Z",
      },
    ],
    bots: [
      {
        botId: "b1",
        name: "总控助理",
        entryId: "claude",
        mode: "persistent",
        activeThreadId: "t-bot-1",
        recipeFile: "recipe.md",
        allowedCommands: [],
        maxNativeCompacts: 2,
        nativeCompactCount: 0,
        compactTriggerRatio: 0.6,
        postCompactRolloverRatio: 0.58,
        fallbackRolloverRatio: 0.65,
        status: "idle",
        createdAt: baseAt,
        updatedAt: baseAt,
      },
      {
        botId: "b2",
        name: "巡检助理",
        entryId: "claude",
        mode: "persistent",
        activeThreadId: "t-bot-2",
        recipeFile: "recipe2.md",
        allowedCommands: [],
        maxNativeCompacts: 2,
        nativeCompactCount: 0,
        compactTriggerRatio: 0.6,
        postCompactRolloverRatio: 0.58,
        fallbackRolloverRatio: 0.65,
        status: "idle",
        createdAt: baseAt,
        updatedAt: baseAt,
      },
    ],
    schedules: [],
    pendingApprovals: [],
    pendingGavels: [],
    touchedFilesByThread: {},
    workflows: [],
    ...overrides,
  });
}

function makeNode(nodeId = "n-local", snap = makeSnapshot()): store.NodeView {
  return {
    config: { nodeId, label: "本机", baseUrl: `http://${nodeId}.test`, token: "tok", isLocal: true },
    status: "online",
    snapshot: snap,
  };
}

describe("viewThreadMemory pure helpers", () => {
  beforeEach(() => {
    ensureTestStorage();
    localStorage.clear();
  });

  it("persists and reads independent lastChatThread and lastBotThread safely", () => {
    expect(readViewThreadMemory()).toEqual({ lastChatThread: null, lastBotThread: null });

    writeViewThreadMemory({
      lastChatThread: { nodeId: "n1", threadId: "t-B" },
      lastBotThread: { nodeId: "n1", threadId: "t-bot-2" },
    });
    expect(readViewThreadMemory()).toEqual({
      lastChatThread: { nodeId: "n1", threadId: "t-B" },
      lastBotThread: { nodeId: "n1", threadId: "t-bot-2" },
    });

    // Handles corrupt JSON and missing/throwing storage gracefully
    localStorage.setItem(VIEW_THREAD_MEMORY_STORAGE_KEY, "{broken-json");
    expect(readViewThreadMemory()).toEqual({ lastChatThread: null, lastBotThread: null });

    const brokenStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    } as unknown as Storage;
    expect(readViewThreadMemory(brokenStorage)).toEqual({ lastChatThread: null, lastBotThread: null });
    expect(() =>
      writeViewThreadMemory({ lastChatThread: { nodeId: "n1", threadId: "t-B" }, lastBotThread: null }, brokenStorage),
    ).not.toThrow();
    expect(readViewThreadMemory(null)).toEqual({ lastChatThread: null, lastBotThread: null });
  });

  it("restores lastChatThread 100% of the time even when another thread has newer lastActivityAt", () => {
    const nodes = { "n-local": makeNode() };
    const userThreads = collectUserThreads(nodes);
    // Sorted by lastActivityAt desc: t-A (12:00) before t-B (10:00)
    expect(userThreads.map((t) => t.threadId)).toEqual(["t-A", "t-B"]);

    const memory = {
      lastChatThread: { nodeId: "n-local", threadId: "t-B" },
      lastBotThread: { nodeId: "n-local", threadId: "t-bot-1" },
    };

    // Even when currentSelected is a bot thread or t-A, lastChatThread (t-B) wins
    expect(resolveRestoredChatThread(memory, { nodeId: "n-local", threadId: "t-bot-1" }, userThreads)).toEqual({
      nodeId: "n-local",
      threadId: "t-B",
    });
    expect(resolveRestoredChatThread(memory, { nodeId: "n-local", threadId: "t-A" }, userThreads)).toEqual({
      nodeId: "n-local",
      threadId: "t-B",
    });
  });

  it("falls back to currentSelected or userThreads[0] when lastChatThread is archived or deleted", () => {
    const userThreads = [
      { nodeId: "n-local", threadId: "t-A" },
      { nodeId: "n-local", threadId: "t-C" },
    ];
    const staleMemory = {
      lastChatThread: { nodeId: "n-local", threadId: "t-B-deleted" },
      lastBotThread: null,
    };

    // Fallback to valid currentSelected first
    expect(resolveRestoredChatThread(staleMemory, { nodeId: "n-local", threadId: "t-C" }, userThreads)).toEqual({
      nodeId: "n-local",
      threadId: "t-C",
    });
    // Fallback to userThreads[0] when currentSelected is non-user (e.g. bot) or null
    expect(resolveRestoredChatThread(staleMemory, { nodeId: "n-local", threadId: "t-bot-1" }, userThreads)).toEqual({
      nodeId: "n-local",
      threadId: "t-A",
    });
    expect(resolveRestoredChatThread(staleMemory, null, [])).toBeNull();
  });

  it("keeps lastChatThread and lastBotThread strictly isolated across views and thread kinds", () => {
    const nodes = { "n-local": makeNode() };
    let mem: ViewThreadMemory = { lastChatThread: null, lastBotThread: null };

    mem = recordSelectedThread(mem, nodes, { nodeId: "n-local", threadId: "t-B" }, "chat");
    expect(mem).toEqual({ lastChatThread: { nodeId: "n-local", threadId: "t-B" }, lastBotThread: null });

    // Selecting a bot thread in bots updates lastBotThread WITHOUT overwriting lastChatThread
    mem = recordSelectedThread(mem, nodes, { nodeId: "n-local", threadId: "t-bot-2" }, "bots");
    expect(mem).toEqual({
      lastChatThread: { nodeId: "n-local", threadId: "t-B" },
      lastBotThread: { nodeId: "n-local", threadId: "t-bot-2" },
    });

    // Background snapshot selection on non-chat views (usage/ops/etc.) does not clobber lastChatThread
    const afterUsage = recordSelectedThread(mem, nodes, { nodeId: "n-local", threadId: "t-A" }, "usage");
    expect(afterUsage).toBe(mem);

    // Schedule threads never pollute either slot
    const afterSchedule = recordSelectedThread(mem, nodes, { nodeId: "n-local", threadId: "t-sched" }, "bots");
    expect(afterSchedule).toBe(mem);

    // Bot restoration prefers lastBotThread (t-bot-2) over newer t-bot-1
    const botThreads = collectBotThreads(nodes);
    expect(botThreads.map((t) => t.threadId)).toEqual(["t-bot-1", "t-bot-2"]);
    expect(resolveRestoredBotThread(mem, { nodeId: "n-local", threadId: "t-B" }, botThreads)).toEqual({
      nodeId: "n-local",
      threadId: "t-bot-2",
    });
    // Fallback to botThreads[0] when lastBotThread is removed
    expect(
      resolveRestoredBotThread(
        { lastChatThread: mem.lastChatThread, lastBotThread: { nodeId: "n-local", threadId: "t-bot-gone" } },
        { nodeId: "n-local", threadId: "t-B" },
        botThreads,
      ),
    ).toEqual({ nodeId: "n-local", threadId: "t-bot-1" });
  });

  it("handles startup hydration waiting for node online without clobbering user switches", () => {
    const memory = { lastChatThread: { nodeId: "n-local", threadId: "t-B" }, lastBotThread: null };
    // Node still connecting -> wait
    expect(
      resolveStartupChatHydration({
        memory,
        nodes: { "n-local": { ...makeNode(), status: "reconnecting", snapshot: undefined } },
        selected: undefined,
        prevSelected: undefined,
        view: "chat",
        blocked: false,
      }),
    ).toEqual({ done: false, selectTarget: null });

    // Node online with snapshot where handleNodeSnapshot auto-selected t-A -> restore t-B
    expect(
      resolveStartupChatHydration({
        memory,
        nodes: { "n-local": makeNode() },
        selected: { nodeId: "n-local", threadId: "t-A" },
        prevSelected: undefined,
        view: "chat",
        blocked: false,
      }),
    ).toEqual({ done: true, selectTarget: { nodeId: "n-local", threadId: "t-B" } });
  });
});

describe("App chat/bots thread restoration integration", () => {
  let root: Root;
  let host: HTMLElement;

  beforeEach(() => {
    ensureTestStorage();
    localStorage.clear();
    clearUpgradeResume();
    clearResourceStore();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 180, 28));
    vi.spyOn(store, "bootstrap").mockResolvedValue(undefined);
    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({
      machine: makeSnapshot().machine,
      at: "2026-12-09T12:00:00.000Z",
      sources: [],
    });
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.body.replaceChildren();
    store.useWorkbench.setState(initialState, true);
    clearUpgradeResume();
    clearResourceStore();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderApp() {
    await act(async () => root.render(h(App)));
    await act(async () => {});
  }

  async function clickRail(label: string) {
    const btn = document.querySelector<HTMLButtonElement>(
      `[data-testid="icon-rail"] button[aria-label="${label}"]`,
    );
    expect(btn, `rail button ${label}`).toBeTruthy();
    await act(async () => {
      btn!.click();
    });
    await act(async () => {});
  }

  it("stays on older thread B after chat -> bots -> usage -> capabilities -> chat (never jumps to newer thread A)", async () => {
    store.useWorkbench.setState({
      nodes: { "n-local": makeNode() },
      selected: { nodeId: "n-local", threadId: "t-B" },
    });

    await renderApp();
    expect(store.useWorkbench.getState().selected).toEqual({ nodeId: "n-local", threadId: "t-B" });
    expect(readViewThreadMemory().lastChatThread).toEqual({ nodeId: "n-local", threadId: "t-B" });

    // Switch to 助手 -> selects bot thread without overwriting lastChatThread
    await clickRail("助手");
    expect(store.useWorkbench.getState().selected).toEqual({ nodeId: "n-local", threadId: "t-bot-1" });
    expect(readViewThreadMemory().lastChatThread).toEqual({ nodeId: "n-local", threadId: "t-B" });
    expect(readViewThreadMemory().lastBotThread).toEqual({ nodeId: "n-local", threadId: "t-bot-1" });

    // Switch to bot 2 while in 助手
    await act(async () => {
      void store.selectThread("n-local", "t-bot-2");
    });
    await act(async () => {});
    expect(readViewThreadMemory().lastBotThread).toEqual({ nodeId: "n-local", threadId: "t-bot-2" });
    expect(readViewThreadMemory().lastChatThread).toEqual({ nodeId: "n-local", threadId: "t-B" });

    // Switch to 用量 and 资源
    await clickRail("用量");
    await clickRail("资源");

    // Switch back to 对话 -> MUST restore thread B (NOT newer thread A!)
    await clickRail("对话");
    expect(store.useWorkbench.getState().selected).toEqual({ nodeId: "n-local", threadId: "t-B" });

    // Switch back to 助手 -> MUST restore lastBotThread (t-bot-2, NOT t-bot-1!)
    await clickRail("助手");
    expect(store.useWorkbench.getState().selected).toEqual({ nodeId: "n-local", threadId: "t-bot-2" });
  });

  it("falls back cleanly to thread A when remembered thread B is archived or deleted while away", async () => {
    const snap = makeSnapshot();
    store.useWorkbench.setState({
      nodes: { "n-local": makeNode("n-local", snap) },
      selected: { nodeId: "n-local", threadId: "t-B" },
    });

    await renderApp();
    expect(readViewThreadMemory().lastChatThread).toEqual({ nodeId: "n-local", threadId: "t-B" });

    // Navigate away to 助手 then archive t-B
    await clickRail("助手");
    const archivedSnap = makeSnapshot({
      threads: snap.threads.map((t) => (t.threadId === "t-B" ? { ...t, archived: true } : t)),
    });
    await act(async () => {
      store.useWorkbench.setState({ nodes: { "n-local": makeNode("n-local", archivedSnap) } });
    });

    // Return to 对话 -> falls back to t-A
    await clickRail("对话");
    expect(store.useWorkbench.getState().selected).toEqual({ nodeId: "n-local", threadId: "t-A" });

    // Now test deletion while on 用量
    await clickRail("用量");
    const deletedSnap = makeSnapshot({
      threads: snap.threads.filter((t) => t.threadId !== "t-A"),
    });
    await act(async () => {
      store.useWorkbench.setState({ nodes: { "n-local": makeNode("n-local", deletedSnap) } });
    });
    await clickRail("对话");
    expect(store.useWorkbench.getState().selected).toEqual({ nodeId: "n-local", threadId: "t-B" });
  });

  it("hydrates persisted lastChatThread on reload and yields to upgradeResume when present", async () => {
    writeViewThreadMemory({
      lastChatThread: { nodeId: "n-local", threadId: "t-B" },
      lastBotThread: null,
    });
    store.useWorkbench.setState({
      nodes: { "n-local": makeNode() },
      selected: { nodeId: "n-local", threadId: "t-A" },
    });

    await renderApp();
    expect(store.useWorkbench.getState().selected).toEqual({ nodeId: "n-local", threadId: "t-B" });

    // Unmount and verify upgradeResume takes precedence when present
    await act(async () => root.unmount());
    root = createRoot(host);
    writeViewThreadMemory({
      lastChatThread: { nodeId: "n-local", threadId: "t-B" },
      lastBotThread: null,
    });
    saveUpgradeResume({
      jobId: "job-1",
      nodeId: "n-local",
      targetVersion: "0.3.2",
      selectedNodeId: "n-local",
      selectedThreadId: "t-A",
    });
    store.useWorkbench.setState({
      nodes: { "n-local": makeNode() },
      selected: { nodeId: "n-local", threadId: "t-A" },
    });

    await renderApp();
    expect(store.useWorkbench.getState().selected).toEqual({ nodeId: "n-local", threadId: "t-A" });
  });
});
