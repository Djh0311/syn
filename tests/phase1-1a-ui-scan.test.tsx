// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelSnapshot } from "../src/shared/protocol";
import * as wb from "../src/renderer/store/workbenchStore";
import * as hc from "../src/renderer/store/sessionHistoryClient";
import { resetSharedInboxCacheForTest } from "../src/renderer/store/useSiteAttentionCount";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { clearUpgradeResume } from "../src/renderer/store/upgradeResume";
import { sidebarActivity } from "../src/renderer/store/threadActivityState";
import { UnifiedInboxPane } from "../src/renderer/features/todo/UnifiedInboxPane";
import { humanizeScheduleFreq } from "../src/renderer/widgets/opsHumanize";
import {
  useLiveTokenStream,
  computeThreadTokenSpeed,
  estimateTokenCount,
} from "../src/renderer/widgets/ChatCore/PlanPanel";
import { CommandPalette } from "../src/renderer/widgets/AppShell/CommandPalette";
import { collectCollapsedTrayThreads } from "../src/renderer/widgets/AppShell/CollapsedThreadTray";
import { App } from "../src/renderer/App";
import { ensureTestStorage } from "./testStorage";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

const nid = "isolated";
const iso = "2026-12-13T08:00:00.000Z";
const orig = wb.useWorkbench.getState();

function item(id: string) {
  const alert = {
    id: "flag-" + id,
    source: "ops",
    severity: "warn",
    title: id,
    summary: "磁盘空间不足",
    status: "active",
    firstSeenAt: iso,
    lastSeenAt: iso,
  };
  return {
    id,
    nodeId: nid,
    sourceKind: "unified_alert",
    sourceLabel: "告警",
    severity: "warn",
    group: "reminders",
    title: id,
    summary: alert.summary,
    timestamp: iso,
    alertId: alert.id,
    status: "active",
    payload: { kind: "unified_alert", alert },
  };
}

const three = ["A", "B", "C"].map(item);

describe("Phase 1-1A UI scan regressions (7 failures + 3 controls)", () => {
  let root: Root;
  let host: HTMLElement;
  let ack: ReturnType<typeof vi.fn>;
  let unack: ReturnType<typeof vi.fn>;
  let arch: ReturnType<typeof vi.spyOn>;

  const node = {
    config: { nodeId: nid, label: "隔离", baseUrl: "", isLocal: true },
    status: "online",
    snapshot: {
      pendingApprovals: [],
      pendingGavels: [],
      threads: [],
      notifications: [],
      projects: [],
      entries: [],
    },
  };

  beforeEach(() => {
    ensureTestStorage();
    localStorage.clear();
    resetSharedInboxCacheForTest();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network disabled")));
    ack = vi.fn().mockResolvedValue({ ok: true });
    unack = vi.fn().mockResolvedValue({ ok: true });
    arch = vi.spyOn(wb, "updateThread").mockRejectedValue(new Error("simulated archive failure"));
    vi.spyOn(wb, "governanceClient").mockImplementation(
      () => ({ ackAlert: ack, unackAlert: unack, searchKb: async () => [] }) as never,
    );
    wb.useWorkbench.setState({ nodes: { [nid]: node as never } });
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.body.replaceChildren();
    resetSharedInboxCacheForTest();
    wb.useWorkbench.setState(orig, true);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render(props: Record<string, unknown> = {}, items: unknown[] = three) {
    const inbox = {
      revision: "ui",
      nodeId: nid,
      generatedAt: iso,
      items: [...items],
      counts: {
        total: items.length,
        blocked: 0,
        decisions: 0,
        reminders: items.length,
        warn: items.length,
        critical: 0,
        info: 0,
      },
      sourceErrors: [],
    };
    await act(async () => root.render(h(UnifiedInboxPane, { ...props, nodeId: nid, inbox } as never)));
  }

  const rows = () =>
    [...host.querySelectorAll<HTMLElement>("[data-inbox-row]")].map((e) => e.dataset.inboxRow);
  const sel = () =>
    host.querySelector<HTMLElement>('[data-inbox-row][aria-selected="true"]')?.dataset.inboxRow;
  const click = async (id: string) =>
    act(async () => host.querySelector<HTMLElement>('[data-inbox-row="' + id + '"]')!.click());
  const key = async (keyName: string, ctrlKey = false) =>
    act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, ctrlKey, bubbles: true, cancelable: true }));
    });

  it("L147 linked item on fresh projection", async () => {
    const p = { initialSelectedId: "B", selectionSeq: 1 };
    await render(p);
    expect(sel()).toBe("B");
    await click("C");
    expect(sel()).toBe("C");
    await render(p);
    expect(sel()).toBe("C");
    await render({ initialSelectedId: "B", selectionSeq: 2 });
    expect(sel()).toBe("B");
  });

  it("L214 double E + late result", async () => {
    let resolve!: (v: unknown) => void;
    const wait = new Promise((r) => {
      resolve = r;
    });
    ack.mockImplementation(() => wait);
    await render();
    const [a, , c] = rows();
    expect(sel()).toBe(a);
    await key("e");
    await key("e");
    await click(c!);
    expect(sel()).toBe(c);
    await act(async () => resolve({ ok: true }));
    const after = sel();
    await key("z", true);
    await key("z", true);
    expect({ acks: ack.mock.calls.length, after }).toEqual({ acks: 1, after: c });
    expect(unack).toHaveBeenCalledTimes(1);
  });

  it("L213 30s suppression with no pending gavel", async () => {
    vi.useFakeTimers();
    const t = Date.now();
    await render();
    const [a] = rows();
    await key("e");
    expect(rows().includes(a)).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61000);
    });
    await render();
    const res = rows();
    await render({ now: t + 61000 });
    expect(res).toContain(a);
  });

  it("L248 failed archive", async () => {
    const err = {
      ...item("D"),
      sourceKind: "thread_error",
      payload: { kind: "thread_error", thread: { threadId: "T", errorMessage: "模拟错误", title: "T" } },
    };
    await render({}, [err]);
    const btn = host.querySelector<HTMLButtonElement>('[data-testid="inbox-archive-clear-btn"]');
    expect(btn).toBeTruthy();
    await act(async () => btn!.click());
    expect(arch).toHaveBeenCalledWith(nid, "T", { archived: true });
    expect(ack).not.toHaveBeenCalled();
    expect(rows()).toEqual(["D"]);
    expect(host.textContent).toContain("操作失败，请检查机器连接后重试");
    expect(host.querySelector('[role="alert"]')).toBeTruthy();
  });

  it("L208 custom schedule", () => {
    const crons = ["0 8 * * *", "15,45 8-17 * * 1-5", "0 9 1,15 * *"];
    const labels = crons.map((c) => humanizeScheduleFreq(c));
    expect(labels[0]).toBe("每天 08:00");
    expect(labels[1]).not.toBe(labels[2]);
    expect(labels[1]).toContain("15,45 8-17 * * 1-5");
    expect(labels[2]).toContain("0 9 1,15 * *");
  });

  it("L200 same stream before and after entering midway", async () => {
    vi.useFakeTimers();
    const unit = "测".repeat(32);
    const text = (n: number) => [{ type: "assistant", text: unit.repeat(n), status: "streaming", id: "msg" }];
    const speeds: Record<string, number | undefined> = {};
    function Stream({ n, which }: { n: number; which: string }) {
      const live = useLiveTokenStream(true, texts[n as keyof typeof texts] as never);
      speeds[which] = computeThreadTokenSpeed(texts[n as keyof typeof texts] as never, live)?.liveTokPerSec;
      return null;
    }
    const texts = { 1: text(1), 60: text(60), 61: text(61) };
    await act(async () => root.render(h("div", {}, h(Stream, { which: "always", n: 1 }))));
    await act(async () => vi.advanceTimersByTime(59000));
    for (const n of [60, 61]) {
      if (n === 61) await act(async () => vi.advanceTimersByTime(1000));
      await act(async () =>
        root.render(h("div", {}, h(Stream, { which: "always", n }), h(Stream, { which: "late", n }))),
      );
    }
    expect(estimateTokenCount(unit)).toBe(22);
    expect(speeds.always).toBeGreaterThan(0);
    expect(speeds.late! / speeds.always!).toBeLessThan(1.1);
  });

  it("L207 history search changed before scan resolves", async () => {
    vi.useFakeTimers();
    let resolve!: (v: unknown) => void;
    let ready = false;
    const wait = new Promise((r) => {
      resolve = r;
    });
    const scan = vi.fn().mockReturnValue(wait);
    const queries: Array<{ q: string; ready: boolean }> = [];
    vi.spyOn(hc, "sessionHistoryClient").mockImplementation(
      () =>
        ({
          scan,
          search: async (q: string) => {
            queries.push({ q, ready });
            return { items: [] };
          },
        }) as never,
    );
    await act(async () => root.render(h(CommandPalette, { close: vi.fn(), newChat: vi.fn(), openThread: vi.fn() })));
    const input = document.querySelector<HTMLInputElement>('input[aria-label="搜索对话、项目或页面"]');
    expect(input).toBeTruthy();
    for (const q of ["晨", "晨报"]) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, q);
        input!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => vi.advanceTimersByTime(250));
    }
    ready = true;
    await act(async () => resolve({}));
    await act(async () => vi.advanceTimersByTime(4000));
    expect(scan).toHaveBeenCalledTimes(1);
    expect(queries).toContainEqual({ q: "晨报", ready: true });
  });

  it("L207 control without query change", async () => {
    vi.useFakeTimers();
    let resolve!: (v: unknown) => void;
    let ready = false;
    const wait = new Promise((r) => {
      resolve = r;
    });
    const scan = vi.fn().mockReturnValue(wait);
    const queries: Array<{ q: string; ready: boolean }> = [];
    vi.spyOn(hc, "sessionHistoryClient").mockImplementation(
      () =>
        ({
          scan,
          search: async (q: string) => {
            queries.push({ q, ready });
            return { items: [] };
          },
        }) as never,
    );
    await act(async () => root.render(h(CommandPalette, { close: vi.fn(), newChat: vi.fn(), openThread: vi.fn() })));
    const input = document.querySelector<HTMLInputElement>('input[aria-label="搜索对话、项目或页面"]');
    expect(input).toBeTruthy();
    for (const q of ["晨报"]) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, q);
        input!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => vi.advanceTimersByTime(250));
    }
    ready = true;
    await act(async () => resolve({}));
    await act(async () => vi.advanceTimersByTime(4000));
    expect(scan).toHaveBeenCalledTimes(1);
    expect(queries).toContainEqual({ q: "晨报", ready: true });
  });

  it("L214 control single ack", async () => {
    await render();
    const [a, b] = rows();
    expect(sel()).toBe(a);
    await key("e");
    expect(ack).toHaveBeenCalledTimes(1);
    expect(sel()).toBe(b);
  });

  it("L147 control refresh without link", async () => {
    await render();
    await click("C");
    expect(sel()).toBe("C");
    await render();
    expect(sel()).toBe("C");
  });
});

describe("Task A: Sidebar & CollapsedThreadTray completed checkmark lifecycle", () => {
  let root: Root;
  let host: HTMLElement;

  const baseAt = new Date().toISOString();
  const makeSnap = (
    threads: Array<{
      threadId: string;
      title: string;
      status: "idle" | "running" | "waiting_approval" | "error";
      lastActivityAt?: string;
    }>,
    runtime: Record<string, { lastOutcome?: "ok" | "error" | "cancelled" }> = {},
  ) =>
    KernelSnapshot.parse({
      epoch: "e-1a-read",
      seq: 1,
      machine: { machineId: "m1", displayName: "WSL", hostname: "wsl", osKind: "linux" },
      entries: [
        {
          id: "claude",
          label: "Claude",
          command: "claude",
          installed: true,
          models: [{ modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
          capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
        },
      ],
      projects: [
        {
          projectId: "p1",
          machineId: "m1",
          name: "主项目",
          cwd: "/tmp/p1",
          isSystem: false,
          createdAt: baseAt,
          updatedAt: baseAt,
        },
      ],
      threads: threads.map((t, idx) => ({
        threadId: t.threadId,
        projectId: "p1",
        entryId: "claude",
        modelId: "claude-sonnet-4-6",
        title: t.title,
        status: t.status,
        archived: false,
        createdAt: baseAt,
        updatedAt: baseAt,
        lastActivityAt: t.lastActivityAt ?? new Date(Date.parse(baseAt) - idx * 60_000).toISOString(),
      })),
      threadRuntimeByThread: runtime,
      pendingApprovals: [],
      pendingGavels: [],
      touchedFilesByThread: {},
      workflows: [],
    });

  beforeEach(() => {
    ensureTestStorage();
    localStorage.clear();
    clearUpgradeResume();
    clearResourceStore();
    resetSharedInboxCacheForTest();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network disabled")));
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 180, 28));
    vi.spyOn(wb, "bootstrap").mockResolvedValue(undefined);
    vi.spyOn(wb, "loadGatewayQuotas").mockResolvedValue({
      machine: { machineId: "m1", displayName: "WSL", hostname: "wsl", osKind: "linux" },
      at: baseAt,
      sources: [],
    });
    vi.spyOn(wb, "selectThread").mockImplementation(async (nodeId: string, threadId: string) => {
      wb.useWorkbench.setState({ selected: { nodeId, threadId } });
    });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.body.replaceChildren();
    wb.useWorkbench.setState(orig, true);
    clearUpgradeResume();
    clearResourceStore();
    resetSharedInboxCacheForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setNodeSnap(snap: ReturnType<typeof makeSnap>) {
    wb.useWorkbench.setState({
      nodes: {
        n1: {
          config: { nodeId: "n1", label: "WSL", baseUrl: "http://n1.test", token: "tok", isLocal: true },
          status: "online",
          snapshot: snap,
        },
      },
    });
  }

  async function renderApp() {
    await act(async () => root.render(h(App)));
    await act(async () => {});
  }

  const recentCompleted = (tid: string) =>
    host.querySelector(`[data-testid="sidebar-recent-section"] [data-recent-thread-id="${tid}"] [data-thread-status="completed"]`);
  const wsCompleted = (tid: string) =>
    host.querySelector(`[data-testid="sidebar-workspaces-section"] [data-thread-id="${tid}"] [data-thread-status="completed"]`);
  const recentRunning = (tid: string) =>
    host.querySelector(`[data-testid="sidebar-recent-section"] [data-recent-thread-id="${tid}"] [data-thread-status="running"]`);
  const wsRunning = (tid: string) =>
    host.querySelector(`[data-testid="sidebar-workspaces-section"] [data-thread-id="${tid}"] [data-thread-status="running"]`);

  async function readTrayItems() {
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="collapsed-thread-tray-toggle"]')?.click();
    });
    const list = host.querySelector('[data-testid="collapsed-thread-tray-list"]');
    const result = [...(list?.querySelectorAll<HTMLElement>('[data-testid="collapsed-tray-item"]') ?? [])].map((el) => ({
      label: el.getAttribute("aria-label") ?? "",
      status: el.dataset.trayStatus,
    }));
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="collapsed-thread-tray-toggle"]')?.click();
    });
    return result;
  }

  it("shows completed green check only while unread across recent, workspace, and CollapsedThreadTray, clears on read, stays cleared on switch, and relights on next background completion", async () => {
    // 1. Initial mount: t-fg selected & idle, t-bg running in background
    setNodeSnap(
      makeSnap([
        { threadId: "t-fg", title: "前台对话", status: "idle" },
        { threadId: "t-bg", title: "后台对话", status: "running" },
        { threadId: "t-err", title: "报错对话", status: "error" },
        { threadId: "t-wait", title: "审批对话", status: "waiting_approval" },
      ]),
    );
    wb.useWorkbench.setState({ selected: { nodeId: "n1", threadId: "t-fg" } });
    await renderApp();
    expect(recentRunning("t-bg")).toBeTruthy();
    expect(wsRunning("t-bg")).toBeTruthy();

    // 2. t-bg finishes in background -> green checkmark lights up in BOTH recent and workspace
    await act(async () => {
      setNodeSnap(
        makeSnap(
          [
            { threadId: "t-fg", title: "前台对话", status: "idle" },
            { threadId: "t-bg", title: "后台对话", status: "idle" },
            { threadId: "t-err", title: "报错对话", status: "error" },
            { threadId: "t-wait", title: "审批对话", status: "waiting_approval" },
          ],
          { "t-bg": { lastOutcome: "ok" } },
        ),
      );
    });
    expect(recentCompleted("t-bg")).toBeTruthy();
    expect(wsCompleted("t-bg")).toBeTruthy();
    // Collapsed tray parity check (via pure collector using same nodes)
    expect(
      collectCollapsedTrayThreads(
        Object.values(wb.useWorkbench.getState().nodes),
        {},
        new Set([JSON.stringify(["n1", "t-bg"])]),
      ).map((x) => [x.thread.threadId, x.status]),
    ).toEqual([
      ["t-wait", "waiting_approval"],
      ["t-err", "error"],
      ["t-bg", "completed"],
    ]);

    // Hovering over the row does NOT mark it read
    await act(async () => {
      host
        .querySelector('[data-testid="sidebar-recent-section"] [data-recent-thread-id="t-bg"]')!
        .dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(recentCompleted("t-bg")).toBeTruthy();
    expect(wsCompleted("t-bg")).toBeTruthy();

    // 3. User clicks t-bg to view it in foreground -> green checkmark disappears and time returns
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="sidebar-workspaces-section"] [data-thread-id="t-bg"]')!.click();
    });
    await act(async () => {});
    expect(recentCompleted("t-bg")).toBeNull();
    expect(wsCompleted("t-bg")).toBeNull();
    expect(
      host.querySelector('[data-testid="sidebar-recent-section"] [data-recent-thread-id="t-bg"] span.num')?.textContent,
    ).toBeTruthy();

    // Collapse sidebar -> CollapsedThreadTray also has no completed item for t-bg
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="收起侧栏"]')!.click();
    });
    const trayAfterRead = await readTrayItems();
    expect(trayAfterRead.some((i) => i.status === "completed")).toBe(false);
    expect(trayAfterRead.map((i) => i.status)).toEqual(["waiting_approval", "error"]);

    // Expand sidebar back
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="展开侧栏"]')!.click();
    });

    // 4. Switch back to t-fg -> old green checkmark on t-bg does NOT reappear
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="sidebar-recent-section"] [data-recent-thread-id="t-fg"]')!.click();
    });
    await act(async () => {});
    expect(recentCompleted("t-bg")).toBeNull();
    expect(wsCompleted("t-bg")).toBeNull();

    // 5. Next turn on t-bg runs in background then completes -> green checkmark lights up again
    await act(async () => {
      setNodeSnap(
        makeSnap(
          [
            { threadId: "t-fg", title: "前台对话", status: "idle" },
            { threadId: "t-bg", title: "后台对话", status: "running" },
            { threadId: "t-err", title: "报错对话", status: "error" },
            { threadId: "t-wait", title: "审批对话", status: "waiting_approval" },
          ],
          { "t-bg": { lastOutcome: "ok" } },
        ),
      );
    });
    expect(recentRunning("t-bg")).toBeTruthy();
    expect(wsRunning("t-bg")).toBeTruthy();

    await act(async () => {
      setNodeSnap(
        makeSnap(
          [
            { threadId: "t-fg", title: "前台对话", status: "idle" },
            { threadId: "t-bg", title: "后台对话", status: "idle" },
            { threadId: "t-err", title: "报错对话", status: "error" },
            { threadId: "t-wait", title: "审批对话", status: "waiting_approval" },
          ],
          { "t-bg": { lastOutcome: "ok" } },
        ),
      );
    });
    expect(recentCompleted("t-bg")).toBeTruthy();
    expect(wsCompleted("t-bg")).toBeTruthy();

    // Error & waiting_approval statuses remain intact
    expect(
      host.querySelector('[data-testid="sidebar-workspaces-section"] [data-thread-id="t-err"] [data-thread-status="error"]'),
    ).toBeTruthy();
    expect(
      host.querySelector('[data-testid="sidebar-workspaces-section"] [data-thread-id="t-wait"] [data-thread-status="waiting_approval"]'),
    ).toBeTruthy();
  });

  it("leaves no completed checkmark when watching current focused thread finish, but keeps checkmark while window is unfocused until focus returns", async () => {
    let focused = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);

    setNodeSnap(makeSnap([{ threadId: "t-fg", title: "前台对话", status: "running" }]));
    wb.useWorkbench.setState({ selected: { nodeId: "n1", threadId: "t-fg" } });
    await renderApp();

    // Finishes while foreground & focused -> NO completed checkmark
    await act(async () => {
      setNodeSnap(
        makeSnap([{ threadId: "t-fg", title: "前台对话", status: "idle" }], { "t-fg": { lastOutcome: "ok" } }),
      );
    });
    expect(recentCompleted("t-fg")).toBeNull();
    expect(wsCompleted("t-fg")).toBeNull();

    // Next turn finishes while window is unfocused -> checkmark stays until window regains focus
    focused = false;
    await act(async () => {
      setNodeSnap(makeSnap([{ threadId: "t-fg", title: "前台对话", status: "running" }]));
    });
    await act(async () => {
      setNodeSnap(
        makeSnap([{ threadId: "t-fg", title: "前台对话", status: "idle" }], { "t-fg": { lastOutcome: "ok" } }),
      );
    });
    expect(recentCompleted("t-fg")).toBeTruthy();
    expect(wsCompleted("t-fg")).toBeTruthy();

    focused = true;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(recentCompleted("t-fg")).toBeNull();
    expect(wsCompleted("t-fg")).toBeNull();
  });

  it("sidebarActivity preserves completed when unread/omitted and hides when read", () => {
    const thread = makeSnap([{ threadId: "t1", title: "T1", status: "idle" }]).threads[0];
    expect(sidebarActivity(thread, true, false, false, "ok")).toBe("completed");
    expect(sidebarActivity(thread, true, false, false, "ok", true)).toBe("completed");
    expect(sidebarActivity(thread, true, false, false, "ok", false)).toBeUndefined();
    expect(sidebarActivity(thread, true, false, false, "error", false)).toBe("error");
  });
});
