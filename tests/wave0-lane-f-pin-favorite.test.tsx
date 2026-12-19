// @vitest-environment happy-dom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeThreadAccountSwitch } from "../src/kernel/agent/accountSwitch";
import { ConversationMeta } from "../src/kernel/conversationMeta";
import { IndexDb } from "../src/kernel/db";
import { createSessionsDomain } from "../src/kernel/domains/sessionsDomain";
import { EventBus } from "../src/kernel/eventBus";
import * as P from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { Sidebar } from "../src/renderer/widgets/AppShell/Sidebar";
import {
  sliceRecentSidebarRows,
  sortProjectThreadRows,
  sortRecentThreadRows,
} from "../src/renderer/widgets/AppShell/sidebarThreadOrder";
import { ensureTestStorage } from "./testStorage";

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), toastMocks),
}));

const tempDirs: string[] = [];
function makeTempDir(prefix = "syn-lane-f-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：左侧「最近」启用 48 小时活跃窗口，超 48h 的非运行/非等待/非审批/非收藏/非置顶对话移出「最近」；原固定基准 2026-12-14 已超 48h，改为相对当前时间基准使「最新普通对话」处于 48h 窗口内
const baseNow = Date.now();
const isoAt = (offsetMinutes: number) => new Date(baseNow - offsetMinutes * 60_000).toISOString();

function makeThread(
  overrides: Partial<P.ConversationThreadRecord> & { threadId: string; title: string },
): P.ConversationThreadRecord {
  const ts = overrides.lastActivityAt ?? isoAt(0);
  return {
    projectId: "p1",
    entryId: "agy",
    modelId: "gemini-4-neon-high",
    status: "idle",
    originKind: "user",
    queuedCount: 0,
    archived: false,
    permissionMode: "ask",
    createdAt: ts,
    updatedAt: ts,
    lastActivityAt: ts,
    pinned: false,
    pinnedAt: null,
    favorited: false,
    favoritedAt: null,
    ...overrides,
  };
}

function makeDomainsForDir(dir: string) {
  const db = new IndexDb(dir);
  const events: P.WsEventPayload[] = [];
  const bus = new EventBus((frame) => {
    events.push(frame.event);
  });
  const domain = createSessionsDomain({
    db,
    dir,
    bus,
    host: { eventBus: { emit: vi.fn() } } as never,
    entry: () =>
      ({
        id: "mock",
        label: "Mock",
        command: process.execPath,
        installed: true,
        models: [],
        transport: "acp",
        capabilities: { nativeCompact: false, cancel: true, mcp: false, loadSession: false },
      }) as never,
    notify: vi.fn(),
    kernelEnv: () => ({}),
    healthy: () => false,
    getMemory: () => undefined,
    getWorkflows: () => undefined,
    getBots: () => ({ syncArchivedThread: vi.fn(), syncActiveModel: vi.fn() }) as never,
    resolveManagedModel: undefined as never,
    customMcpServers: [],
    defaultMcp: null,
  });
  return { db, bus, events, domain };
}

describe("Wave0 Lane F: kernel pin & favorite persistence", () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists pinned & favorited in ConversationMeta without modifying SQLite 8-table schema, preserves timestamps idempotently, and survives restart", () => {
    const dir = makeTempDir();
    const { db, events, domain } = makeDomainsForDir(dir);
    const project = db.createProject("m1", "核心项目", dir);
    const t = db.createThread(project.projectId, "mock", "测试置顶与收藏");
    const initialLastActivity = t.lastActivityAt;

    // Verify SQLite stays strictly at 8 tables
    const sql = new DatabaseSync(path.join(dir, "kernel.sqlite"), { readOnly: true });
    try {
      expect(
        sql.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all(),
      ).toHaveLength(8);
    } finally {
      sql.close();
    }

    // Set both pinned and favorited
    const updated1 = domain.updateThread(t.threadId, { pinned: true, favorited: true });
    const parsed1 = P.ConversationThreadRecord.parse(updated1);
    expect(parsed1.pinned).toBe(true);
    expect(parsed1.pinnedAt).toEqual(expect.any(String));
    expect(parsed1.favorited).toBe(true);
    expect(parsed1.favoritedAt).toEqual(expect.any(String));
    // Pure pin/favorite does not bump lastActivityAt
    expect(parsed1.lastActivityAt).toBe(initialLastActivity);
    expect(events.some((e) => e.type === "thread-updated" && e.thread.threadId === t.threadId && e.thread.pinned && e.thread.favorited)).toBe(true);

    // Idempotent re-pin keeps original pinnedAt
    const updated2 = domain.updateThread(t.threadId, { pinned: true });
    const parsed2 = P.ConversationThreadRecord.parse(updated2);
    expect(parsed2.pinnedAt).toBe(parsed1.pinnedAt);
    expect(parsed2.favoritedAt).toBe(parsed1.favoritedAt);

    // Archiving and unarchiving preserves pinned/favorited state
    const archived = P.ConversationThreadRecord.parse(domain.updateThread(t.threadId, { archived: true }));
    expect(archived.archived).toBe(true);
    expect(archived.pinned).toBe(true);
    expect(archived.favorited).toBe(true);
    const unarchived = P.ConversationThreadRecord.parse(domain.updateThread(t.threadId, { archived: false }));
    expect(unarchived.archived).toBe(false);
    expect(unarchived.pinned).toBe(true);
    expect(unarchived.pinnedAt).toBe(parsed1.pinnedAt);
    expect(unarchived.favorited).toBe(true);
    expect(unarchived.favoritedAt).toBe(parsed1.favoritedAt);

    // Simulate restart with fresh IndexDb & ConversationMeta
    db.sql.close();
    const restartedDb = new IndexDb(dir);
    const restartedMeta = new ConversationMeta(dir);
    const hydratedAfterRestart = P.ConversationThreadRecord.parse(
      restartedMeta.thread(restartedDb.thread(t.threadId)),
    );
    expect(hydratedAfterRestart.pinned).toBe(true);
    expect(hydratedAfterRestart.pinnedAt).toBe(parsed1.pinnedAt);
    expect(hydratedAfterRestart.favorited).toBe(true);
    expect(hydratedAfterRestart.favoritedAt).toBe(parsed1.favoritedAt);

    // Combined SQLite field + metadata update works cleanly
    const renamed = restartedMeta.thread(restartedDb.thread(t.threadId));
    expect(renamed.title).toBe("测试置顶与收藏");
    restartedDb.sql.close();

    const { db: db3, domain: domain3 } = makeDomainsForDir(dir);
    const combined = P.ConversationThreadRecord.parse(
      domain3.updateThread(t.threadId, { title: "重命名并取消置顶", pinned: false }),
    );
    expect(combined.title).toBe("重命名并取消置顶");
    expect(combined.pinned).toBe(false);
    expect(combined.pinnedAt).toBeNull();
    expect(combined.favorited).toBe(true);

    // Clear favorite too -> preferences.json row is cleaned up
    const cleared = P.ConversationThreadRecord.parse(domain3.updateThread(t.threadId, { favorited: false }));
    expect(cleared.pinned).toBe(false);
    expect(cleared.favorited).toBe(false);
    expect(cleared.favoritedAt).toBeNull();

    const prefsRaw = JSON.parse(
      fs.readFileSync(path.join(dir, "modules/conversations/preferences.json"), "utf8"),
    ) as { threads: Record<string, unknown> };
    expect(prefsRaw.threads[t.threadId]).toBeUndefined();
    db3.sql.close();
  });
});

describe("Wave0 Lane F: pure ordering & collapsed recent slicing", () => {
  it("orders pinned threads first in project list and favorited threads first in recent list without slicing favorites when collapsed", () => {
    const rows = [
      { t: makeThread({ threadId: "t-1", title: "最新普通", lastActivityAt: isoAt(1) }) },
      { t: makeThread({ threadId: "t-2", title: "置顶较旧", lastActivityAt: isoAt(20), pinned: true }) },
      { t: makeThread({ threadId: "t-3", title: "置顶较新", lastActivityAt: isoAt(10), pinned: true }) },
      { t: makeThread({ threadId: "t-4", title: "收藏最旧", lastActivityAt: isoAt(60), favorited: true }) },
      { t: makeThread({ threadId: "t-5", title: "收藏较新", lastActivityAt: isoAt(5), favorited: true }) },
      { t: makeThread({ threadId: "t-6", title: "收藏次新", lastActivityAt: isoAt(15), favorited: true }) },
      { t: makeThread({ threadId: "t-7", title: "收藏第四", lastActivityAt: isoAt(30), favorited: true }) },
    ];

    expect(sortProjectThreadRows(rows).map((r) => r.t.threadId)).toEqual([
      "t-3",
      "t-2",
      "t-1",
      "t-5",
      "t-6",
      "t-7",
      "t-4",
    ]);

    const recentSorted = sortRecentThreadRows(rows);
    expect(recentSorted.map((r) => r.t.threadId)).toEqual([
      "t-5",
      "t-6",
      "t-7",
      "t-4",
      "t-1",
      "t-3",
      "t-2",
    ]);

    // Collapsed recent (defaultLimit = 3) MUST still show all 4 favorited threads
    const collapsed = sliceRecentSidebarRows(recentSorted, false, 3);
    expect(collapsed.visibleRows.map((r) => r.t.threadId)).toEqual(["t-5", "t-6", "t-7", "t-4"]);
    expect(collapsed.hiddenCount).toBe(3);
    expect(collapsed.canToggle).toBe(true);

    // Unfavoriting t-4 returns it back to chronological tail
    const afterUnfav = sortRecentThreadRows(
      rows.map((r) => (r.t.threadId === "t-4" ? { t: { ...r.t, favorited: false } } : r)),
    );
    expect(afterUnfav.map((r) => r.t.threadId)).toEqual(["t-5", "t-6", "t-7", "t-1", "t-3", "t-2", "t-4"]);
    const collapsedAfter = sliceRecentSidebarRows(afterUnfav, false, 3);
    expect(collapsedAfter.visibleRows.map((r) => r.t.threadId)).toEqual(["t-5", "t-6", "t-7"]);
    expect(collapsedAfter.hiddenCount).toBe(4);
  });
});

describe("Wave0 Lane F: Sidebar UI pin/favorite badges, hover toggles & context menu", () => {
  const initial = store.useWorkbench.getState();
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    ensureTestStorage();
    localStorage.clear();
    toastMocks.success.mockReset();
    toastMocks.error.mockReset();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.body.replaceChildren();
    localStorage.clear();
    store.useWorkbench.setState(initial, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mountSidebarThreads(threads: P.ConversationThreadRecord[]) {
    const snap = P.KernelSnapshot.parse({
      epoch: "e-lane-f",
      seq: 1,
      machine: { machineId: "m1", displayName: "Mac", hostname: "mac", osKind: "mac" },
      entries: [
        {
          id: "agy",
          label: "AGY",
          command: "agy",
          installed: true,
          capabilities: { mcp: false, loadSession: false, cancel: true, nativeCompact: false },
          models: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon High" }],
          defaultModelId: "gemini-4-neon-high",
        },
      ],
      projects: [
        { projectId: "p1", machineId: "m1", name: "项目 Alpha", cwd: "/tmp/p1", createdAt: isoAt(0), updatedAt: isoAt(0) },
        { projectId: "p2", machineId: "m1", name: "项目 Beta", cwd: "/tmp/p2", createdAt: isoAt(0), updatedAt: isoAt(0) },
      ],
      threads,
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    store.useWorkbench.setState({
      ...initial,
      nodes: {
        n1: {
          config: { nodeId: "n1", label: "Mac", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true },
          status: "online",
          snapshot: snap,
        },
      },
    });
  }

  async function renderSidebar() {
    await act(async () => {
      root.render(
        h(Sidebar, {
          view: "chat",
          setView: vi.fn(),
          onNewChat: vi.fn(),
          openDialog: vi.fn(),
        }),
      );
    });
    await act(async () => {});
  }

  it("renders all favorited rows even when Recent is collapsed, pins first per project, shows persistent icons, and supports hover & context menu toggles + Esc close", async () => {
    const threads = [
      makeThread({ threadId: "t-newest", projectId: "p1", title: "最新普通对话", lastActivityAt: isoAt(1) }),
      makeThread({ threadId: "t-pin-new", projectId: "p1", title: "置顶较新", lastActivityAt: isoAt(10), pinned: true }),
      makeThread({ threadId: "t-pin-old", projectId: "p1", title: "置顶较旧", lastActivityAt: isoAt(20), pinned: true }),
      makeThread({ threadId: "t-fav-1", projectId: "p2", title: "收藏一", lastActivityAt: isoAt(30), favorited: true }),
      makeThread({ threadId: "t-fav-2", projectId: "p2", title: "收藏二", lastActivityAt: isoAt(40), favorited: true }),
      makeThread({ threadId: "t-fav-3", projectId: "p2", title: "收藏三", lastActivityAt: isoAt(50), favorited: true }),
      makeThread({ threadId: "t-fav-4", projectId: "p2", title: "收藏四", lastActivityAt: isoAt(60), favorited: true }),
    ];
    mountSidebarThreads(threads);
    const updateSpy = vi
      .spyOn(store, "updateThread")
      .mockImplementation(async (_nodeId, threadId, patch) => {
        const cur = store.useWorkbench.getState().nodes.n1?.snapshot?.threads.find((t) => t.threadId === threadId)!;
        return { ...cur, ...patch } as P.ConversationThreadRecord;
      });
    const selectSpy = vi.spyOn(store, "selectThread").mockResolvedValue(undefined);

    await renderSidebar();

    // Recent collapsed still renders all 4 favorited rows without cutting any off
    const recentIds = [...host.querySelectorAll('[data-testid="recent-thread-row"]')].map((el) =>
      el.getAttribute("data-recent-thread-id"),
    );
    expect(recentIds).toEqual(["t-fav-1", "t-fav-2", "t-fav-3", "t-fav-4"]);
    expect(host.querySelector('[data-testid="sidebar-recent-toggle"]')?.textContent).toBe("+ 还有 3 个");

    // Project p1 puts pinned threads at the top by lastActivityAt DESC
    const p1Group = host.querySelector('[data-workspace-project-key="n1/p1"]')!;
    const p1Ids = [...p1Group.querySelectorAll("[data-thread-id]")].map((el) => el.getAttribute("data-thread-id"));
    expect(p1Ids).toEqual(["t-pin-new", "t-pin-old", "t-newest"]);

    // Persistent badges are visible without hovering
    const pinRow = p1Group.querySelector('[data-thread-id="t-pin-new"]')!;
    expect(pinRow.querySelector('[data-testid="thread-pin-badge"]')).toBeTruthy();
    const favRow = host.querySelector('[data-recent-thread-id="t-fav-1"]')!;
    expect(favRow.querySelector('[data-testid="thread-favorite-badge"]')).toBeTruthy();

    // Click hover favorite button on t-newest (should NOT call selectThread, optimistically promote to Recent top)
    const newestInProject = p1Group.querySelector('[data-thread-id="t-newest"]')?.parentElement!;
    const favBtn = newestInProject.querySelector<HTMLButtonElement>('[data-testid="thread-row-favorite-btn"]')!;
    await act(async () => {
      favBtn.click();
    });
    expect(selectSpy).not.toHaveBeenCalled();
    expect(updateSpy).toHaveBeenCalledWith("n1", "t-newest", { favorited: true });
    const recentIdsAfterFav = [...host.querySelectorAll('[data-testid="recent-thread-row"]')].map((el) =>
      el.getAttribute("data-recent-thread-id"),
    );
    expect(recentIdsAfterFav).toEqual(["t-newest", "t-fav-1", "t-fav-2", "t-fav-3", "t-fav-4"]);

    // Click hover favorite button again on t-newest to unfavorite (retractable)
    const newestInRecent = host.querySelector('[data-recent-thread-id="t-newest"]')?.parentElement!;
    const unfavBtn = newestInRecent.querySelector<HTMLButtonElement>('[data-testid="thread-row-favorite-btn"]')!;
    await act(async () => {
      unfavBtn.click();
    });
    expect(updateSpy).toHaveBeenCalledWith("n1", "t-newest", { favorited: false });
    const recentIdsAfterUnfav = [...host.querySelectorAll('[data-testid="recent-thread-row"]')].map((el) =>
      el.getAttribute("data-recent-thread-id"),
    );
    expect(recentIdsAfterUnfav).toEqual(["t-fav-1", "t-fav-2", "t-fav-3", "t-fav-4"]);

    // Right-click t-newest to open context menu & pin it
    await act(async () => {
      newestInProject.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }));
    });
    const menu = document.body.querySelector('[role="menu"][aria-label="对话快捷菜单"]');
    expect(menu).toBeTruthy();
    const menuPinBtn = menu!.querySelector<HTMLButtonElement>('[data-testid="context-menu-pin-btn"]')!;
    expect(menuPinBtn.textContent).toContain("置顶");
    await act(async () => {
      menuPinBtn.click();
    });
    expect(updateSpy).toHaveBeenCalledWith("n1", "t-newest", { pinned: true });
    expect(document.body.querySelector('[role="menu"][aria-label="对话快捷菜单"]')).toBeNull();

    // t-newest is now pinned and newer than t-pin-new, so it leads p1!
    const p1IdsAfterPin = [...p1Group.querySelectorAll("[data-thread-id]")].map((el) => el.getAttribute("data-thread-id"));
    expect(p1IdsAfterPin).toEqual(["t-newest", "t-pin-new", "t-pin-old"]);

    // Open context menu again and press Escape to close
    await act(async () => {
      newestInProject.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }));
    });
    expect(document.body.querySelector('[role="menu"][aria-label="对话快捷菜单"]')).toBeTruthy();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.body.querySelector('[role="menu"][aria-label="对话快捷菜单"]')).toBeNull();

    // Failed backend toggle rolls back optimistic state & shows toast.error
    updateSpy.mockRejectedValueOnce(new Error("网络断开"));
    const pinBtn = newestInProject.querySelector<HTMLButtonElement>('[data-testid="thread-row-pin-btn"]')!;
    await act(async () => {
      pinBtn.click();
    });
    await act(async () => {});
    expect(toastMocks.error).toHaveBeenCalledTimes(1);
    const p1IdsAfterRollback = [...p1Group.querySelectorAll("[data-thread-id]")].map((el) => el.getAttribute("data-thread-id"));
    expect(p1IdsAfterRollback).toEqual(["t-newest", "t-pin-new", "t-pin-old"]);
  });
});

describe("Wave0 Lane F P1-10: account switch & partial ThreadRecord merge preserves pin/favorite", () => {
  const initial = store.useWorkbench.getState();

  afterEach(() => {
    store.connections.delete("n1");
    store.useWorkbench.setState(initial, true);
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it("kernel executeThreadAccountSwitch returns hydrated pinned/favorited ConversationThreadRecord and frontend merge keeps pin/favorite across partial ThreadRecord updates", async () => {
    const dir = makeTempDir("syn-lane-f-acct-");
    const db = new IndexDb(dir);
    const meta = new ConversationMeta(dir);
    const events: P.WsEventPayload[] = [];
    const bus = new EventBus((frame) => {
      events.push(frame.event);
    });
    const project = db.createProject("m1", "测试项目", dir);
    const raw = db.createThread(project.projectId, "codex", "置顶收藏账号切换测试");
    meta.setPinAndFavorite(raw.threadId, { pinned: true, favorited: true });
    const hydratedBefore = P.ConversationThreadRecord.parse(meta.thread(db.thread(raw.threadId)));
    expect(hydratedBefore.pinned).toBe(true);
    expect(hydratedBefore.favorited).toBe(true);

    const routeBinding = {
      get: () => undefined,
      setManualSwitchRoute: vi.fn(),
    };
    const host = {
      dir,
      db,
      meta,
      bus,
      routeBinding,
      sessions: new Map(),
      busy: () => false,
      cancel: vi.fn(async () => {}),
      getRoutePaths: () => ({ config: dir }),
      getAutoResume: () => undefined,
    } as never;

    const switched = await executeThreadAccountSwitch(
      host,
      raw.threadId,
      "acct-2@example.com",
      [{ id: "codex", accounts: [{ id: "acct-2@example.com" }] }] as never,
      () => [],
    );
    expect(switched.thread.pinned).toBe(true);
    expect(switched.thread.pinnedAt).toBe(hydratedBefore.pinnedAt);
    expect(switched.thread.favorited).toBe(true);
    expect(switched.thread.favoritedAt).toBe(hydratedBefore.favoritedAt);
    db.sql.close();

    // Frontend: switchThreadAccount + partial ThreadRecord merge preserves pinned/favorited when undefined, and overwrites when explicitly false
    const snap = P.KernelSnapshot.parse({
      epoch: "e-acct",
      seq: 1,
      machine: { machineId: "m1", displayName: "Mac", hostname: "mac", osKind: "mac" },
      entries: [],
      projects: [{ projectId: "p1", machineId: "m1", name: "P1", cwd: "/tmp/p1", createdAt: isoAt(0), updatedAt: isoAt(0) }],
      threads: [hydratedBefore],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    store.useWorkbench.setState({
      ...initial,
      nodes: {
        n1: {
          config: { nodeId: "n1", label: "Mac", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true },
          status: "online",
          snapshot: snap,
        },
      },
    });

    const partialThread = P.ThreadRecord.parse({
      ...hydratedBefore,
      title: "换号后标题",
    }) as unknown as P.ConversationThreadRecord;
    expect(partialThread.pinned).toBeUndefined();

    store.connections.set("n1", {
      client: {
        switchThreadAccount: vi.fn(async () => ({
          thread: partialThread,
          previousAccount: "acct-1",
          account: "acct-2",
          mode: "clean_session_bootstrap",
        })),
      } as never,
      socket: {} as never,
    });

    const res = await store.switchThreadAccount("n1", hydratedBefore.threadId, "acct-2");
    expect(res.thread.pinned).toBe(true);
    expect(res.thread.pinnedAt).toBe(hydratedBefore.pinnedAt);
    expect(res.thread.favorited).toBe(true);
    expect(res.thread.favoritedAt).toBe(hydratedBefore.favoritedAt);

    const stateAfterSwitch = store.useWorkbench.getState().nodes.n1?.snapshot?.threads.find(
      (t) => t.threadId === hydratedBefore.threadId,
    )!;
    expect(stateAfterSwitch.pinned).toBe(true);
    expect(stateAfterSwitch.favorited).toBe(true);

    // Explicit pinned: false MUST unpin while keeping favorited: true
    store.applyWorkbenchEvent("n1", {
      type: "thread-updated",
      thread: { ...partialThread, pinned: false, pinnedAt: null },
    });
    const stateAfterUnpin = store.useWorkbench.getState().nodes.n1?.snapshot?.threads.find(
      (t) => t.threadId === hydratedBefore.threadId,
    )!;
    expect(stateAfterUnpin.pinned).toBe(false);
    expect(stateAfterUnpin.pinnedAt).toBeNull();
    expect(stateAfterUnpin.favorited).toBe(true);
    expect(stateAfterUnpin.favoritedAt).toBe(hydratedBefore.favoritedAt);
  });
});
