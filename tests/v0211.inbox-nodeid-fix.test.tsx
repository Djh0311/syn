// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboxItem, InboxResponse, NotificationRecord } from "../src/shared/protocol";
import * as wb from "../src/renderer/store/workbenchStore";
import { mergeMultiNodeInbox } from "../src/renderer/store/unifiedInbox";
import { resetSharedInboxCacheForTest } from "../src/renderer/store/useSiteAttentionCount";
import { UnifiedInboxPane } from "../src/renderer/features/todo/UnifiedInboxPane";
import { ensureTestStorage } from "./testStorage";

const FRONTEND_NODE_ID = "local-18940";
const MACHINE_UUID = "d9ab1d3d-8d35-4b29-afb0-49eb6b6a385b";
const iso = "2026-12-09T01:00:00.000Z";

function makeInbox(nodeId: string, items: InboxItem[]): InboxResponse {
  return {
    revision: `rev-${items.length}`,
    generatedAt: iso,
    nodeId,
    items,
    counts: {
      total: items.length,
      blocked: items.filter((i) => i.group === "blocked").length,
      decisions: items.filter((i) => i.group === "decisions").length,
      reminders: items.filter((i) => i.group === "reminders").length,
      critical: items.filter((i) => i.severity === "critical").length,
      warn: items.filter((i) => i.severity === "warn").length,
      info: items.filter((i) => i.severity === "info").length,
    },
    sourceErrors: [],
  };
}

function makeUuidItems(): InboxItem[] {
  const notif: NotificationRecord = {
    notificationId: "notif-uuid-1",
    title: "通知：可直达对话",
    message: "请查看该对话状态",
    level: "warn",
    projectId: "proj-1",
    threadId: "thread-err-1",
    dedupKey: null,
    resolved: false,
    createdAt: iso,
    updatedAt: iso,
  };
  return [
    {
      id: "alert-1",
      group: "reminders",
      sourceKind: "unified_alert",
      sourceLabel: "告警",
      severity: "warn",
      title: "磁盘提醒",
      summary: "可用空间低于 20%",
      nodeId: MACHINE_UUID,
      timestamp: iso,
      alertId: "disk:low",
      status: "active",
      payload: {
        kind: "unified_alert",
        alert: {
          id: "disk:low",
          source: "ops",
          severity: "warn",
          title: "磁盘提醒",
          summary: "可用空间低于 20%",
          status: "active",
          firstSeenAt: iso,
          lastSeenAt: iso,
        },
      },
    } as InboxItem,
    {
      id: "morning-1",
      group: "decisions",
      sourceKind: "morning_decision",
      sourceLabel: "晨报",
      severity: "warn",
      title: "需要拍板的晨报事项",
      summary: "Syn",
      nodeId: MACHINE_UUID,
      timestamp: iso,
      payload: {
        kind: "morning_decision",
        morningItem: {
          source: "overview_md",
          decisionId: "dec-uuid-1",
          projectName: "Syn",
          text: "确认下周发布窗口",
          relPath: "总览.md",
          projectCardPath: null,
          currentFileHash: "hash-1",
        },
      },
    } as InboxItem,
    {
      id: "notif-1",
      group: "blocked",
      sourceKind: "notification",
      sourceLabel: "通知",
      severity: "critical",
      title: notif.title,
      summary: notif.message,
      nodeId: MACHINE_UUID,
      timestamp: iso,
      payload: { kind: "notification", notification: notif },
    } as InboxItem,
  ];
}

describe("v0.2.11 P0 fix — UnifiedInbox nodeId resolution against machine UUID", () => {
  const initialState = wb.useWorkbench.getState();
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    ensureTestStorage();
    resetSharedInboxCacheForTest();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    resetSharedInboxCacheForTest();
    wb.useWorkbench.setState(initialState, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("mergeMultiNodeInbox preserves frontend nodeId over raw.nodeId machine UUID", () => {
    const items = makeUuidItems();
    const merged = mergeMultiNodeInbox({
      primaryNodeId: FRONTEND_NODE_ID,
      nodes: [{ config: { nodeId: FRONTEND_NODE_ID, label: "WSL 本机" }, status: "online" }],
      slicesByNode: { [FRONTEND_NODE_ID]: { inbox: makeInbox(MACHINE_UUID, items) } },
    });

    expect(merged.items).toHaveLength(3);
    for (const item of merged.items) {
      expect(item.nodeId).toBe(FRONTEND_NODE_ID);
      expect(item.nodeLabel).toBe("WSL 本机");
    }

    // Empty nodes array still preserves the slice key nodeId rather than overwriting with UUID
    const emptyNodesMerged = mergeMultiNodeInbox({
      nodes: [],
      slicesByNode: { [FRONTEND_NODE_ID]: { inbox: makeInbox(MACHINE_UUID, items) } },
    });
    expect(emptyNodesMerged.items.every((it) => it.nodeId === FRONTEND_NODE_ID)).toBe(true);
  });

  it("UnifiedInboxPane ack/snooze/decide/openThread all hit frontend nodeId even when inbox carries UUID nodeId", async () => {
    const items = makeUuidItems();
    const uuidInbox = makeInbox(MACHINE_UUID, items);

    wb.useWorkbench.setState({
      nodes: {
        [FRONTEND_NODE_ID]: {
          config: { nodeId: FRONTEND_NODE_ID, label: "WSL 本机", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true },
          status: "online",
          snapshot: { pendingApprovals: [], pendingGavels: [], threads: [], notifications: [] },
        } as never,
      },
    });

    const ackAlert = vi.fn().mockResolvedValue({ ok: true });
    const snoozeAlert = vi.fn().mockResolvedValue({ ok: true });
    const govSpy = vi.spyOn(wb, "governanceClient").mockImplementation((id: string) => {
      if (id !== FRONTEND_NODE_ID) throw new Error(`unexpected nodeId: ${id}`);
      return { ackAlert, snoozeAlert } as never;
    });
    const decideSpy = vi.spyOn(wb, "decideMorningItem").mockResolvedValue({ ok: true } as never);
    const openThreadSpy = vi.fn();

    await act(async () => {
      root.render(
        h(UnifiedInboxPane, {
          nodeId: FRONTEND_NODE_ID,
          inbox: uuidInbox,
          onOpenThread: openThreadSpy,
        }),
      );
    });
    await act(async () => {});

    // 1. 打开对话 (notification item)
    const notifRow = host.querySelector<HTMLElement>('[data-inbox-row="notif-1"]');
    expect(notifRow).toBeTruthy();
    await act(async () => notifRow!.click());
    const openBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "打开对话");
    expect(openBtn).toBeTruthy();
    await act(async () => openBtn!.click());
    expect(openThreadSpy).toHaveBeenCalledWith(FRONTEND_NODE_ID, "thread-err-1");

    // 2. 决定 (morning_decision item)
    const morningRow = host.querySelector<HTMLElement>('[data-inbox-row="morning-1"]');
    expect(morningRow).toBeTruthy();
    await act(async () => morningRow!.click());
    const decisionInput = host.querySelector<HTMLTextAreaElement>('[data-testid="todo-decision-input"]')!;
    expect(decisionInput).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(decisionInput, "同意下周发布");
      decisionInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const decideBtn = host.querySelector<HTMLButtonElement>('[data-testid="todo-decision-submit-btn"]')!;
    expect(decideBtn).toBeTruthy();
    await act(async () => decideBtn.click());
    expect(decideSpy).toHaveBeenCalledWith(FRONTEND_NODE_ID, {
      source: "overview_md",
      decisionId: "dec-uuid-1",
      decision: "同意下周发布",
      expectedFileHash: "hash-1",
    });

    // 3. 暂闭 1 天 / 暂闭 7 天 / 知道了 (unified_alert item)
    const alertRow = host.querySelector<HTMLElement>('[data-inbox-row="alert-1"]');
    expect(alertRow).toBeTruthy();
    await act(async () => alertRow!.click());

    const snooze1d = host.querySelector<HTMLButtonElement>('[data-testid="alert-snooze-1d-btn"]')!;
    expect(snooze1d).toBeTruthy();
    await act(async () => snooze1d.click());
    expect(snoozeAlert).toHaveBeenCalledWith("disk:low", { duration: "1d" });

    // Re-render without props.nodeId (auto-picked from nodes) and test 暂闭 7 天 + 知道了
    await act(async () => {
      root.render(
        h(UnifiedInboxPane, {
          key: "snooze-7d-fresh",
          inbox: uuidInbox,
          onOpenThread: openThreadSpy,
        }),
      );
    });
    await act(async () => {});

    const alertRow2 = host.querySelector<HTMLElement>('[data-inbox-row="alert-1"]');
    await act(async () => alertRow2!.click());
    const snooze7d = host.querySelector<HTMLButtonElement>('[data-testid="alert-snooze-7d-btn"]')!;
    await act(async () => snooze7d.click());
    expect(snoozeAlert).toHaveBeenCalledWith("disk:low", { duration: "7d" });

    // Re-select alert row (optimistic dismiss hides it after snooze, so re-mount fresh)
    await act(async () => {
      root.render(
        h(UnifiedInboxPane, {
          key: "fresh-ack",
          inbox: uuidInbox,
          onOpenThread: openThreadSpy,
        }),
      );
    });
    await act(async () => {});
    const alertRow3 = host.querySelector<HTMLElement>('[data-inbox-row="alert-1"]');
    await act(async () => alertRow3!.click());
    const ackBtn = host.querySelector<HTMLButtonElement>('[data-testid="alert-ack-btn"]')!;
    await act(async () => ackBtn.click());
    expect(ackAlert).toHaveBeenCalledWith("disk:low");
    expect(govSpy).not.toHaveBeenCalledWith(MACHINE_UUID);

    // 4. Default openThread (without onOpenThread prop) calls wb.selectThread with frontend nodeId
    const selectThreadSpy = vi.spyOn(wb, "selectThread").mockResolvedValue(undefined);
    await act(async () => {
      root.render(
        h(UnifiedInboxPane, {
          key: "default-select-thread",
          inbox: uuidInbox,
        }),
      );
    });
    await act(async () => {});
    const notifRowDefault = host.querySelector<HTMLElement>('[data-inbox-row="notif-1"]');
    await act(async () => notifRowDefault!.click());
    const openBtnDefault = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "打开对话");
    await act(async () => openBtnDefault!.click());
    expect(selectThreadSpy).toHaveBeenCalledWith(FRONTEND_NODE_ID, "thread-err-1");
  });
});
