// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboxItem, InboxResponse, RenewalItem } from "../src/shared/protocol";
import * as wb from "../src/renderer/store/workbenchStore";
import { resetSharedInboxCacheForTest } from "../src/renderer/store/useSiteAttentionCount";
import { UnifiedInboxPane } from "../src/renderer/features/todo/UnifiedInboxPane";
import { ensureTestStorage } from "./testStorage";

const FRONTEND_NODE_ID = "local-18940";
const MACHINE_UUID = "d9ab1d3d-8d35-4b29-afb0-49eb6b6a385b";
const iso = "2026-12-09T09:00:00.000Z";

function makeInbox(items: InboxItem[], nodeId = MACHINE_UUID): InboxResponse {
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

function makeFixtures(): InboxItem[] {
  const renewal: RenewalItem = {
    id: "ren-vps-1",
    name: "东京节点 VPS",
    category: "服务器VPS",
    costRaw: "USD 12",
    cycle: "月付",
    method: "手动续费",
    nextDueDate: "2026-12-12",
    daysUntil: 3,
    alertLevel: "yellow",
    alertReason: "3 天后到期",
    risk: "P1",
    purpose: "主网关节点",
    notes: "",
    canQuickRenew: true,
    monthlyCostCny: null,
    monthlyCostUsd: 12,
    creditAmountCny: null,
    creditAmountUsd: null,
    lowBalance: false,
    missingDate: false,
    pendingConfirm: false,
    anomalies: [],
  };

  return [
    {
      id: "alert-ops-1",
      group: "reminders",
      sourceKind: "unified_alert",
      sourceLabel: "告警",
      severity: "warn",
      title: "磁盘可用空间低于 20%，建议尽快清理构建缓存与旧日志",
      summary: "当前 /home 分区剩余 18.4%，最近 24 小时下降 3.1%",
      nodeId: MACHINE_UUID,
      timestamp: iso,
      alertId: "ops:disk-low",
      status: "active",
      payload: {
        kind: "unified_alert",
        alert: {
          id: "ops:disk-low",
          source: "ops",
          severity: "warn",
          title: "磁盘可用空间低于 20%，建议尽快清理构建缓存与旧日志",
          summary: "当前 /home 分区剩余 18.4%，最近 24 小时下降 3.1%",
          status: "active",
          firstSeenAt: iso,
          lastSeenAt: iso,
          payload: { detail: "建议清理 /tmp 与旧 docker 镜像" },
        },
      },
    } as InboxItem,
    {
      id: "morning-1",
      group: "decisions",
      sourceKind: "morning_decision",
      sourceLabel: "晨报",
      severity: "warn",
      title: "确认 v0.3.2 灰度发布时间窗口",
      summary: "Syn",
      nodeId: MACHINE_UUID,
      timestamp: iso,
      payload: {
        kind: "morning_decision",
        morningItem: {
          source: "overview_md",
          decisionId: "dec-v032-1",
          projectName: "Syn",
          text: "是否于今晚 22:00 推送双机静默更新？",
          relPath: "总览.md",
          projectCardPath: null,
          currentFileHash: "hash-v032",
        },
      },
    } as InboxItem,
    {
      id: "alert-acct-1",
      group: "blocked",
      sourceKind: "unified_alert",
      sourceLabel: "账号",
      severity: "critical",
      title: "Codex 账号授权已过期，需要重新登录",
      summary: "team@example.com 刷新令牌失效",
      nodeId: MACHINE_UUID,
      timestamp: iso,
      alertId: "account:codex:team@example.com",
      status: "active",
      payload: {
        kind: "unified_alert",
        alert: {
          id: "account:codex:team@example.com",
          source: "account",
          severity: "critical",
          title: "Codex 账号授权已过期，需要重新登录",
          summary: "team@example.com 刷新令牌失效",
          status: "active",
          firstSeenAt: iso,
          payload: { agent: "codex", email: "team@example.com", loginUrl: "javascript:alert(1)" },
        },
      },
    } as InboxItem,
    {
      id: "renewal:ren-vps-1",
      group: "reminders",
      sourceKind: "renewal",
      sourceLabel: "续费",
      severity: "warn",
      title: "东京节点 VPS 即将到期",
      summary: "3 天后到期",
      nodeId: MACHINE_UUID,
      timestamp: iso,
      payload: { kind: "renewal", renewal },
    } as InboxItem,
  ];
}

describe("v0.3.2 W-3 — InboxQuickActionDrawer in-place fast actions", () => {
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
          config: { nodeId: FRONTEND_NODE_ID, label: "WSL 主机", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true },
          status: "online",
          snapshot: { pendingApprovals: [], pendingGavels: [], threads: [], notifications: [], projects: [], entries: [] },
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

  function selectRowFor(itemId: string) {
    const row = host.querySelector<HTMLElement>(`[data-inbox-row="${itemId}"]`);
    expect(row).toBeTruthy();
    return act(async () => row!.click());
  }

  it("displays full context & evidence in right detail workbench without drawer and executes in-place ack", async () => {
    const ackAlert = vi.fn().mockResolvedValue({ ok: true });
    const snoozeAlert = vi.fn().mockResolvedValue({ ok: true });
    const govSpy = vi.spyOn(wb, "governanceClient").mockImplementation((id: string) => {
      if (id !== FRONTEND_NODE_ID) throw new Error(`unexpected nodeId: ${id}`);
      return { ackAlert, snoozeAlert } as never;
    });

    await act(async () => {
      root.render(h(UnifiedInboxPane, { nodeId: FRONTEND_NODE_ID, inbox: makeInbox(makeFixtures()) }));
    });

    expect(host.querySelector('[data-testid="inbox-quick-action-drawer"]')).toBeNull();
    expect(host.querySelector('[data-testid="inbox-quick-action-btn"]')).toBeNull();

    await selectRowFor("alert-ops-1");
    const detailCard = host.querySelector('[data-testid="unified-alert-detail"]')!;
    expect(detailCard).toBeTruthy();
    const detail = host.querySelector('[data-testid="unified-inbox-detail"]')!;
    expect(detail).toBeTruthy();
    expect(detail.textContent).toContain("磁盘可用空间低于 20%，建议尽快清理构建缓存与旧日志");
    expect(detail.textContent).toContain("WSL 主机");
    expect(detail.textContent).toContain("建议清理 /tmp 与旧 docker 镜像");

    // Execute in-place ack directly from InboxDetailQuickBar below detail card
    const ackBtn = host.querySelector<HTMLButtonElement>('[data-testid="alert-ack-btn"]');
    expect(ackBtn).toBeTruthy();
    await act(async () => ackBtn!.click());

    expect(ackAlert).toHaveBeenCalledWith("ops:disk-low");
    expect(govSpy).not.toHaveBeenCalledWith(MACHINE_UUID);
    expect(localStorage.length).toBe(0);
  });

  it("executes backend snooze presets (1h / 4h / tomorrow) with frontend nodeId and never writes localStorage", async () => {
    const ackAlert = vi.fn().mockResolvedValue({ ok: true });
    const snoozeAlert = vi.fn().mockResolvedValue({ ok: true });
    const govSpy = vi.spyOn(wb, "governanceClient").mockImplementation((id: string) => {
      if (id !== FRONTEND_NODE_ID) throw new Error(`unexpected nodeId: ${id}`);
      return { ackAlert, snoozeAlert } as never;
    });

    // 1 小时后
    await act(async () => {
      root.render(h(UnifiedInboxPane, { key: "s1", nodeId: FRONTEND_NODE_ID, inbox: makeInbox(makeFixtures()) }));
    });
    await selectRowFor("alert-ops-1");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="alert-snooze-1h-btn"]')!.click());
    expect(snoozeAlert).toHaveBeenCalledWith("ops:disk-low", { durationMs: 3_600_000 });
    expect(localStorage.length).toBe(0);

    // 4 小时后
    await act(async () => {
      root.render(h(UnifiedInboxPane, { key: "s4", nodeId: FRONTEND_NODE_ID, inbox: makeInbox(makeFixtures()) }));
    });
    await selectRowFor("alert-ops-1");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="alert-snooze-4h-btn"]')!.click());
    expect(snoozeAlert).toHaveBeenCalledWith("ops:disk-low", { durationMs: 14_400_000 });
    expect(localStorage.length).toBe(0);

    // 明天
    await act(async () => {
      root.render(h(UnifiedInboxPane, { key: "s1d", nodeId: FRONTEND_NODE_ID, inbox: makeInbox(makeFixtures()) }));
    });
    await selectRowFor("alert-ops-1");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="alert-snooze-1d-btn"]')!.click());
    expect(snoozeAlert).toHaveBeenCalledWith("ops:disk-low", { duration: "1d" });
    expect(govSpy).not.toHaveBeenCalledWith(MACHINE_UUID);
    expect(localStorage.length).toBe(0);
  });

  it("supports in-place morning decision, account relogin/usage jump, discuss, and 1-click destination navigation", async () => {
    const decideSpy = vi.spyOn(wb, "decideMorningItem").mockResolvedValue({ ok: true } as never);
    const gatewayAccountLogin = vi.fn().mockResolvedValue({ sessionId: "sess-1", url: "https://auth.openai.com/oauth/authorize?client_id=1" });
    vi.spyOn(wb, "governanceClient").mockImplementation((id: string) => {
      if (id !== FRONTEND_NODE_ID) throw new Error(`unexpected nodeId: ${id}`);
      return { gatewayAccountLogin } as never;
    });
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const onNavigate = vi.fn();
    const onOpenUsageTab = vi.fn();
    const onDiscuss = vi.fn();

    await act(async () => {
      root.render(
        h(UnifiedInboxPane, {
          nodeId: FRONTEND_NODE_ID,
          inbox: makeInbox(makeFixtures()),
          onNavigate,
          onOpenUsageTab,
          onDiscuss,
        }),
      );
    });

    // 1. In-place morning decision in right detail workbench
    await selectRowFor("morning-1");
    const input = host.querySelector<HTMLTextAreaElement>('textarea[data-testid="todo-decision-input"]')!;
    expect(input).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "同意今晚 22:00 推送");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="todo-decision-submit-btn"]')!.click());
    expect(decideSpy).toHaveBeenCalledWith(FRONTEND_NODE_ID, {
      source: "overview_md",
      decisionId: "dec-v032-1",
      decision: "同意今晚 22:00 推送",
      expectedFileHash: "hash-v032",
    });

    // 2. Account relogin ignores unsafe javascript: URL and uses gatewayAccountLogin; plus usage & route jumps
    await selectRowFor("alert-acct-1");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="alert-relogin-btn"]')!.click());
    expect(gatewayAccountLogin).toHaveBeenCalledWith({ agent: "codex", email: "team@example.com" });
    expect(openSpy).toHaveBeenCalledWith("https://auth.openai.com/oauth/authorize?client_id=1", "_blank", "noopener,noreferrer");

    const usageBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("去用量与账号"))!;
    expect(usageBtn).toBeTruthy();
    await act(async () => usageBtn.click());
    expect(onOpenUsageTab).toHaveBeenCalledWith("accounts", FRONTEND_NODE_ID);

    // 3. One-click origin navigation in detail header ("续费台账")
    await selectRowFor("renewal:ren-vps-1");
    const originBtn = host.querySelector<HTMLButtonElement>('[data-testid="inbox-origin-link-btn"]')!;
    expect(originBtn).toBeTruthy();
    await act(async () => originBtn.click());
    expect(onNavigate).toHaveBeenCalledWith("renewals", FRONTEND_NODE_ID);

    // 4. Discuss & ops origin jump from detail workbench
    await selectRowFor("alert-ops-1");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="inbox-detail-discuss-btn"]')!.click());
    expect(onDiscuss).toHaveBeenCalledTimes(1);
    expect(onDiscuss.mock.calls[0][0].id).toBe("alert-ops-1");
    expect(onDiscuss.mock.calls[0][0].nodeId).toBe(FRONTEND_NODE_ID);

    const opsOriginBtn = host.querySelector<HTMLButtonElement>('[data-testid="inbox-origin-link-btn"]')!;
    await act(async () => opsOriginBtn.click());
    expect(onNavigate).toHaveBeenCalledWith("ops", FRONTEND_NODE_ID);
  });
});
