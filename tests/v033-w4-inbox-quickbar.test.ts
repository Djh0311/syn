// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GavelTicket, InboxItem, InboxResponse, PendingApproval } from "../src/shared/protocol";
import * as wb from "../src/renderer/store/workbenchStore";
import { resetSharedInboxCacheForTest } from "../src/renderer/store/useSiteAttentionCount";
import { UnifiedInboxPane } from "../src/renderer/features/todo/UnifiedInboxPane";
import { ensureTestStorage } from "./testStorage";

const FRONTEND_NODE_ID = "node-alpha";
const MACHINE_UUID = "9f8e7d6c-5b4a-3210-fedc-ba9876543210";
const ISO = "2026-12-09T09:00:00.000Z";

function makeInbox(items: InboxItem[], nodeId = MACHINE_UUID): InboxResponse {
  return {
    revision: `rev-${items.length}`,
    generatedAt: ISO,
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

function makeAlertItem(id = "alert-ops-1", alertId = "ops:disk-low"): InboxItem {
  return {
    id,
    group: "reminders",
    sourceKind: "unified_alert",
    sourceLabel: "告警",
    severity: "warn",
    title: "节点磁盘可用空间低于 20%",
    summary: "100.64.0.12 分区剩余 17.5%",
    nodeId: MACHINE_UUID,
    timestamp: ISO,
    alertId,
    status: "active",
    payload: {
      kind: "unified_alert",
      alert: {
        id: alertId,
        source: "ops",
        severity: "warn",
        title: "节点磁盘可用空间低于 20%",
        summary: "100.64.0.12 分区剩余 17.5%",
        status: "active",
        firstSeenAt: ISO,
        lastSeenAt: ISO,
        payload: { detail: "请检查 /tmp 与构建缓存（example.test）" },
      },
    },
  } as InboxItem;
}

function makeDecisionItem(): InboxItem {
  return {
    id: "morning-1",
    group: "decisions",
    sourceKind: "morning_decision",
    sourceLabel: "晨报",
    severity: "warn",
    title: "确认 example.test 发布窗口",
    summary: "Syn",
    nodeId: MACHINE_UUID,
    timestamp: ISO,
    payload: {
      kind: "morning_decision",
      morningItem: {
        source: "overview_md",
        decisionId: "dec-w4-1",
        projectName: "Syn",
        text: "是否于今晚 22:00 推送更新？",
        relPath: "总览.md",
        projectCardPath: null,
        currentFileHash: "hash-w4",
      },
    },
  } as InboxItem;
}

function makeApprovalItem(): InboxItem {
  const approval: PendingApproval = {
    approvalId: "app-1",
    threadId: "thread-app-1",
    title: "审批执行清理脚本",
    kind: "command",
    rawInput: { command: "rm -rf /tmp/build-cache" },
    options: [{ optionId: "allow", name: "允许", kind: "allow_once" }],
    createdAt: ISO,
  };
  return {
    id: "approval:app-1",
    group: "blocked",
    sourceKind: "approval",
    sourceLabel: "审批",
    severity: "critical",
    title: "等待审批：清理构建缓存",
    summary: "thread-app-1",
    nodeId: MACHINE_UUID,
    timestamp: ISO,
    payload: { kind: "approval", approval },
  } as InboxItem;
}

function makeGavelItem(): InboxItem {
  const gavel: GavelTicket = {
    id: "gavel-1",
    capabilityId: "ops.deploy",
    caller: "agent-main",
    category: "architecture_or_service_switch",
    argsDigest: "digest-w4-1",
    summary: "确认推送到 100.64.0.15",
    argsPreview: "target=100.64.0.15",
    createdAt: Date.parse(ISO),
    expiresAt: Date.now() + 600_000,
    status: "pending",
  };
  return {
    id: "gavel:gavel-1",
    group: "blocked",
    sourceKind: "gavel",
    sourceLabel: "落槌",
    severity: "critical",
    title: "等待落槌：生产变更确认",
    summary: "确认推送到 100.64.0.15",
    nodeId: MACHINE_UUID,
    timestamp: ISO,
    payload: { kind: "gavel", gavel },
  } as InboxItem;
}

describe("v0.3.3 W-4 — Inbox detail quick bar, prominent entry, capsule button & filter persistence", () => {
  const initialState = wb.useWorkbench.getState();
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    ensureTestStorage();
    localStorage.clear();
    resetSharedInboxCacheForTest();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    wb.useWorkbench.setState({
      nodes: {
        [FRONTEND_NODE_ID]: {
          config: { nodeId: FRONTEND_NODE_ID, label: "测试节点", baseUrl: "http://100.64.0.10:18940", token: "t", isLocal: false },
          status: "online",
          snapshot: {
            pendingApprovals: [],
            pendingGavels: [],
            threads: [],
            notifications: [],
            projects: [{ projectId: "proj-1", name: "Demo", path: "/srv/demo", isSystem: false, archived: false }],
            entries: [{ id: "codex-main", label: "Codex", installed: true }],
          },
        } as never,
      },
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
    resetSharedInboxCacheForTest();
    wb.useWorkbench.setState(initialState, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders inline InboxDetailQuickBar in detail pane without drawer", async () => {
    await act(async () => {
      root.render(h(UnifiedInboxPane, { nodeId: FRONTEND_NODE_ID, inbox: makeInbox([makeAlertItem()]) }));
    });

    expect(host.querySelector('[data-testid="inbox-detail-quick-action"]')).toBeNull();
    expect(host.querySelector('[data-testid="inbox-quick-action-drawer"]')).toBeNull();
    expect(host.querySelector('[data-testid="todo-ack-snooze-bar"]')).toBeTruthy();
    expect(host.textContent).toContain("节点磁盘可用空间低于 20%");
  });

  it("executes 1h/4h/tomorrow/7d snooze, ack, and discuss directly from InboxDetailQuickBar without duplicating 1d", async () => {
    const ackAlert = vi.fn().mockResolvedValue({ ok: true });
    const snoozeAlert = vi.fn().mockResolvedValue({ ok: true });
    const govSpy = vi.spyOn(wb, "governanceClient").mockImplementation((id: string) => {
      if (id !== FRONTEND_NODE_ID) throw new Error(`unexpected nodeId: ${id}`);
      return { ackAlert, snoozeAlert } as never;
    });
    const createThreadSpy = vi.spyOn(wb, "createThread").mockResolvedValue({
      threadId: "thread-new-1",
      projectId: "proj-1",
      entryId: "codex-main",
      title: "讨论",
    } as never);
    const onOpenThread = vi.fn();

    const mountFresh = async (key: string) => {
      await act(async () => {
        root.render(h(UnifiedInboxPane, { key, nodeId: FRONTEND_NODE_ID, inbox: makeInbox([makeAlertItem()]), onOpenThread }));
      });
    };

    await mountFresh("bar-1h");
    const bar = host.querySelector('[data-testid="todo-ack-snooze-bar"]')!;
    expect(bar).toBeTruthy();
    // 明天 replaces 暂闭 1 天 without duplicate 1d buttons
    expect(bar.querySelectorAll('[data-testid="alert-snooze-1d-btn"]')).toHaveLength(1);
    expect(bar.textContent).toContain("1 小时后");
    expect(bar.textContent).toContain("4 小时后");
    expect(bar.textContent).toContain("明天");
    expect(bar.textContent).toContain("7 天");
    expect(bar.textContent).not.toContain("暂闭 1 天");

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="alert-snooze-1h-btn"]')!.click());
    expect(snoozeAlert).toHaveBeenCalledWith("ops:disk-low", { durationMs: 3_600_000 });

    await mountFresh("bar-4h");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="alert-snooze-4h-btn"]')!.click());
    expect(snoozeAlert).toHaveBeenCalledWith("ops:disk-low", { durationMs: 14_400_000 });

    await mountFresh("bar-1d");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="alert-snooze-1d-btn"]')!.click());
    expect(snoozeAlert).toHaveBeenCalledWith("ops:disk-low", { duration: "1d" });

    await mountFresh("bar-7d");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="alert-snooze-7d-btn"]')!.click());
    expect(snoozeAlert).toHaveBeenCalledWith("ops:disk-low", { duration: "7d" });

    await mountFresh("bar-ack-discuss");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="inbox-detail-discuss-btn"]')!.click());
    expect(createThreadSpy).toHaveBeenCalledWith(
      FRONTEND_NODE_ID,
      expect.objectContaining({ projectId: "proj-1", entryId: "codex-main" }),
    );
    expect(onOpenThread).toHaveBeenCalledWith(FRONTEND_NODE_ID, "thread-new-1");

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="alert-ack-btn"]')!.click());
    expect(ackAlert).toHaveBeenCalledWith("ops:disk-low");
    expect(govSpy).not.toHaveBeenCalledWith(MACHINE_UUID);
    expect(localStorage.length).toBe(0);
  });

  it("hides InboxDetailQuickBar for approval and gavel items without drawer", async () => {
    await act(async () => {
      root.render(h(UnifiedInboxPane, { nodeId: FRONTEND_NODE_ID, inbox: makeInbox([makeApprovalItem(), makeGavelItem()]) }));
    });

    // Approval selected first
    expect(host.querySelector('[data-testid="inbox-quick-action-drawer"]')).toBeNull();
    expect(host.querySelector('[data-testid="todo-ack-snooze-bar"]')).toBeNull();

    // Switch to gavel
    const gavelRow = host.querySelector<HTMLElement>('[data-inbox-row="gavel:gavel-1"]')!;
    await act(async () => gavelRow.click());
    expect(host.querySelector('[data-testid="inbox-quick-action-drawer"]')).toBeNull();
    expect(host.querySelector('[data-testid="todo-ack-snooze-bar"]')).toBeNull();
  });

  it("executes hover quick-ack button without triggering parent click propagation", async () => {
    const ackAlert = vi.fn().mockResolvedValue({ ok: true });
    vi.spyOn(wb, "governanceClient").mockImplementation((id: string) => {
      if (id !== FRONTEND_NODE_ID) throw new Error(`unexpected nodeId: ${id}`);
      return { ackAlert } as never;
    });
    const reactParentClick = vi.fn();
    const nativeParentClick = vi.fn();
    document.body.addEventListener("click", nativeParentClick);
    try {
      await act(async () => {
        root.render(
          h(
            "div",
            { onClick: reactParentClick },
            h(UnifiedInboxPane, {
              nodeId: FRONTEND_NODE_ID,
              inbox: makeInbox([makeAlertItem(), makeApprovalItem()]),
              initialSelectedId: "alert-ops-1",
            }),
          ),
        );
      });

      const quickAckBtn = host.querySelector<HTMLButtonElement>('[data-inbox-row="alert-ops-1"] [data-testid="inbox-quick-ack-btn"]')!;
      expect(quickAckBtn).toBeTruthy();
      expect(host.querySelector('[data-inbox-row="approval:appr-1"] [data-testid="inbox-quick-ack-btn"]')).toBeNull();

      await act(async () => quickAckBtn.click());
      expect(reactParentClick).not.toHaveBeenCalled();
      expect(nativeParentClick).not.toHaveBeenCalled();
      expect(ackAlert).toHaveBeenCalledWith("ops:disk-low");
    } finally {
      document.body.removeEventListener("click", nativeParentClick);
    }
  });

  it("persists inbox filter under syn-ui:inbox-filter, restores on remount, validates invalid values, and preserves dual-pane scroll", async () => {
    const items = [makeAlertItem(), makeDecisionItem()];
    await act(async () => {
      root.render(h(UnifiedInboxPane, { nodeId: FRONTEND_NODE_ID, inbox: makeInbox(items) }));
    });

    // Dual-pane fixed scroll containers remain intact
    const layout = host.querySelector('[data-testid="unified-inbox-layout"]')!;
    const queue = host.querySelector('[data-testid="unified-inbox-queue"]')!;
    const detail = host.querySelector('[data-testid="unified-inbox-detail"]')!;
    expect(layout.className).toContain("overflow-hidden");
    expect(queue.querySelector(".overflow-y-auto")).toBeTruthy();
    expect(detail.className).toContain("overflow-y-auto");

    // Click "等你定" filter in subBar
    const decisionFilterBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("等你定"))!;
    expect(decisionFilterBtn).toBeTruthy();
    await act(async () => decisionFilterBtn.click());
    expect(localStorage.getItem("syn-ui:inbox-filter")).toBe("decisions");
    expect(host.querySelector('[data-inbox-group="decisions"]')).toBeTruthy();
    expect(host.querySelector('[data-inbox-group="reminders"]')).toBeNull();

    // Unmount and remount -> filter stays "decisions"
    await act(async () => {
      root.render(h("div"));
    });
    await act(async () => {
      root.render(h(UnifiedInboxPane, { key: "remount", nodeId: FRONTEND_NODE_ID, inbox: makeInbox(items) }));
    });
    const remountedDecisionBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("等你定"),
    )!;
    expect(remountedDecisionBtn.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector('[data-inbox-group="decisions"]')).toBeTruthy();
    expect(host.querySelector('[data-inbox-group="reminders"]')).toBeNull();

    // Invalid persisted filter falls back to "all"
    localStorage.setItem("syn-ui:inbox-filter", "bogus-filter");
    await act(async () => {
      root.render(h(UnifiedInboxPane, { key: "invalid-reset", nodeId: FRONTEND_NODE_ID, inbox: makeInbox(items) }));
    });
    const allFilterBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("全部"),
    )!;
    expect(allFilterBtn.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector('[data-inbox-group="decisions"]')).toBeTruthy();
    expect(host.querySelector('[data-inbox-group="reminders"]')).toBeTruthy();
  });
});
