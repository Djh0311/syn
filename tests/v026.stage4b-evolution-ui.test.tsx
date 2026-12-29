// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, test, vi } from "vitest";
import { mergeMultiNodeInbox } from "../src/renderer/store/unifiedInbox";
import { UnifiedInboxPane } from "../src/renderer/features/todo/UnifiedInboxPane";
import * as wb from "../src/renderer/store/workbenchStore";
import type { InboxItem, InboxResponse, NotificationRecord } from "../src/shared/protocol";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

function mount(element: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  mountedRoot = root;
  mountedContainer = container;
  return container;
}

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot!.unmount());
    mountedRoot = null;
  }
  if (mountedContainer) {
    mountedContainer.remove();
    mountedContainer = null;
  }
  vi.restoreAllMocks();
});

// [三日简报 → 仅现役告警与通知 → V4 删除简报入口]
function makeInbox(items: InboxItem[]): InboxResponse {
  return {
    revision: "rev-evo",
    generatedAt: "2026-12-05T08:00:00.000Z",
    nodeId: "local",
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

function notifInboxItem(n: NotificationRecord): InboxItem {
  return {
    id: `notification:local:${n.notificationId}`,
    group: "reminders",
    sourceKind: "notification",
    sourceLabel: "通知",
    severity: n.level === "error" ? "critical" : n.level === "warn" ? "warn" : "info",
    title: n.title,
    summary: n.message,
    nodeId: "local",
    timestamp: n.createdAt,
    payload: { kind: "notification", notification: n },
  };
}

describe("v026 Stage 4b Evolution Inbox UI & One-Click Discuss (4b-1..4b-3)", () => {
  // [简报去重 → 共享晨报决定去重 → V4 保留跨节点语义]
  test("shared morning decisions merge without duplicating notifications", () => {
    const shared: InboxItem = {
      nodeId: "local", severity: "info", id: "morning:1", sourceKind: "morning_decision", group: "decisions",
      title: "决定", summary: "确认", timestamp: "2026-12-05T08:00:00.000Z", sourceLabel: "晨报", sharedScope: true,
      payload: { kind: "morning_decision", morningItem: { decisionId: "1", text: "确认" } },
    };
    const unrelatedNotif: NotificationRecord = {
      notificationId: "n-other-1",
      title: "普通通知",
      message: "独立提醒",
      level: "info",
      resolved: false,
      createdAt: "2026-12-05T07:00:00.000Z",
      updatedAt: "2026-12-05T07:00:00.000Z",
    };

    const result = mergeMultiNodeInbox({
      primaryNodeId: "local",
      nodes: [
        { config: { nodeId: "local", label: "本机" }, status: "online" },
        { config: { nodeId: "mac", label: "Mac" }, status: "online" },
      ],
      slicesByNode: {
        local: { inbox: makeInbox([shared, notifInboxItem(unrelatedNotif)]) },
        mac: { inbox: makeInbox([{ ...shared, nodeId: "mac" }]) },
      },
    });
    expect(result.items.filter((i) => i.sourceKind === "morning_decision")).toHaveLength(1);
    expect(result.items.filter((i) => i.sourceKind === "notification")).toHaveLength(1);
    expect(result.items.find((i) => i.sourceKind === "morning_decision")?.id).toBe(
      shared.id,
    );
  });

  test("NotificationDetail for evolution:alert calls backend idempotent discussEvolutionAlert and opens the thread", async () => {
    const openThread = vi.fn();
    const discussEvolutionAlert = vi.fn().mockResolvedValue({
      alert: {
        alertId: "ea-112233445566",
        dedupeKey: "billing:main:2026-12-05",
        category: "billing",
        entityId: "main",
        title: "计费红线告警",
        summary: "本月已用额度超 92% 红线",
        severity: "critical",
        day: "2026-12-05",
        firstSeenAt: "2026-12-05T08:02:00.000Z",
        lastSeenAt: "2026-12-05T08:02:00.000Z",
        suppressedCount: 0,
        correlatedCategories: ["billing"],
        resolved: true,
        feishuSent: true,
        discussionThreadId: "thread-alert-77",
        inboxLink: "syn://inbox?alert=ea-112233445566",
      },
      thread: {
        threadId: "thread-alert-77",
        projectId: "proj-1",
        entryId: "agy",
        title: "讨论：计费红线告警",
        status: "idle",
        archived: false,
        createdAt: "2026-12-05T08:10:00.000Z",
        updatedAt: "2026-12-05T08:10:00.000Z",
        lastActivityAt: "2026-12-05T08:10:00.000Z",
      },
      alreadyExisted: false,
    });
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      discussEvolutionAlert,
    } as unknown as ReturnType<typeof wb.governanceClient>);
    vi.spyOn(wb, "applyWorkbenchEvent").mockImplementation(() => {});

    const alertNotif: NotificationRecord = {
      notificationId: "n-alert-1",
      title: "计费红线告警",
      message: "本月已用额度超 92% 红线",
      level: "error",
      dedupKey: "evolution:alert:ea-112233445566",
      resolved: false,
      createdAt: "2026-12-05T08:02:00.000Z",
      updatedAt: "2026-12-05T08:02:00.000Z",
    };

    const container = mount(
      <UnifiedInboxPane
        nodeId="local"
        nodes={[{ config: { nodeId: "local", label: "本机" }, status: "online" }]}
        inbox={makeInbox([notifInboxItem(alertNotif)])}
        monitoring={{} as never}
        initialAlertKey="ea-112233445566"
        selectionSeq={2}
        openThread={openThread}
      />,
    );

    const btn = container.querySelector<HTMLButtonElement>('[data-testid="notification-discuss-btn"]');
    expect(btn).toBeTruthy();
    await act(async () => {
      btn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(discussEvolutionAlert).toHaveBeenCalledWith({ alertKey: "ea-112233445566" });
    expect(openThread).toHaveBeenCalledWith("local", "thread-alert-77");
  });

  test("B1: Deep-linking to an already-resolved/discussed alert renders '历史告警记录 / 打开已建讨论对话' even when other pending inbox items exist", async () => {
    const openThread = vi.fn();
    const otherPending: NotificationRecord = {
      notificationId: "n-other-pending",
      title: "其他未处理通知",
      message: "收件箱里还有别的活跃待办",
      level: "error",
      resolved: false,
      createdAt: "2026-12-05T09:00:00.000Z",
      updatedAt: "2026-12-05T09:00:00.000Z",
    };

    const container = mount(
      <UnifiedInboxPane
        nodeId="local"
        nodes={[{ config: { nodeId: "local", label: "本机" }, status: "online" }]}
        inbox={makeInbox([notifInboxItem(otherPending)])}
        monitoring={{} as never}
        evolutionAlerts={[
          {
            alertId: "ea-resolved0001",
            dedupeKey: "billing:main:2026-12-05",
            correlationKey: "cost_redline:2026-12-05",
            category: "billing",
            entityId: "main",
            title: "已转讨论的计费红线",
            summary: "已关联既有讨论对话",
            severity: "critical",
            day: "2026-12-05",
            firstSeenAt: "2026-12-05T08:00:00.000Z",
            lastSeenAt: "2026-12-05T08:05:00.000Z",
            suppressedCount: 1,
            correlatedCategories: ["billing", "renewal"],
            resolved: true,
            feishuSent: true,
            discussionThreadId: "thread-existing-88",
            inboxLink: "syn://inbox?alert=ea-resolved0001",
          },
        ]}
        initialAlertKey="ea-resolved0001"
        selectionSeq={5}
        openThread={openThread}
      />,
    );

    // Must render the resolved-alert deep-link card instead of being overridden by otherPending
    const card = container.querySelector('[data-testid="resolved-alert-deeplink"]');
    expect(card).toBeTruthy();
    expect(card?.textContent).toContain("已转讨论的计费红线");
    const openBtn = container.querySelector<HTMLButtonElement>('[data-testid="resolved-alert-open-thread-btn"]');
    expect(openBtn).toBeTruthy();
    await act(async () => {
      openBtn!.click();
    });
    expect(openThread).toHaveBeenCalledWith("local", "thread-existing-88");

    // Clicking another row in the queue dismisses the deep-link override and displays that row
    const otherRow = container.querySelector<HTMLButtonElement>('[data-inbox-row="notification:local:n-other-pending"]');
    expect(otherRow).toBeTruthy();
    await act(async () => {
      otherRow!.click();
    });
    expect(container.querySelector('[data-testid="resolved-alert-deeplink"]')).toBeNull();
    expect(container.textContent).toContain("收件箱里还有别的活跃待办");
  });
});
