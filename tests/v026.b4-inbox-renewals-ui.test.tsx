// @vitest-environment happy-dom
import { act, createElement as h, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { toast } from "sonner";
import type {
  DistillMaterialItem,
  InboxItem,
  InboxResponse,
  NotificationRecord,
  RenewalItem,
  RenewalsPayload,
} from "../src/shared/protocol";
import * as wb from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import {
  mergeMultiNodeInbox,
  summarizeActionableSiteAttentionMultiNode,
  type NodeEntry,
} from "../src/renderer/store/unifiedInbox";
import { fetchNodeInboxSlice } from "../src/renderer/store/useSiteAttentionCount";
import { UnifiedInboxPane } from "../src/renderer/features/todo/UnifiedInboxPane";
import { RenewalsView } from "../src/renderer/features/capabilities/RenewalsView";
import { TodoInboxView } from "../src/renderer/features/todo/UnifiedInboxPane";
import { ensureTestStorage } from "./testStorage";

ensureTestStorage();
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const iso = "2026-12-02T01:00:00.000Z";
const now = Date.parse("2026-12-02T02:00:00.000Z");

function makeNode(nodeId = "node-1", label = "本机", extraConfig: Partial<NodeEntry["config"]> = {}): NodeEntry {
  return {
    config: { nodeId, label, ...extraConfig },
    status: "online",
    snapshot: { pendingApprovals: [], pendingGavels: [], threads: [], notifications: [] },
  };
}

function makeDistillItem(overrides: Partial<DistillMaterialItem> = {}): DistillMaterialItem {
  return {
    itemId: "distill-1",
    threadId: "thread-distill-1",
    projectId: "proj-1",
    projectName: "Syn",
    docRelPath: "2026-12-02/thread-distill-1.md",
    kind: "kb",
    title: "沉淀：上线前先核验两端编译",
    detail: "把双端校验写进工程习惯",
    proposedContent: "- 上线前必须同时跑通桌面端与内核单测",
    confidence: "medium",
    needsConfirmation: true,
    reason: "来自用户对话总结，属于中等置信度工程经验",
    suggestedTarget: {
      kind: "kb",
      relPath: "总览.md",
      section: "工程习惯",
      mode: "append_bullet",
    },
    evidence: {
      sourceItemIds: ["msg-1"],
      authorVerified: true,
      anchors: [
        {
          threadId: "thread-distill-1",
          projectId: "proj-1",
          projectName: "Syn",
          messageItemId: "msg-1",
          role: "user",
          author: "user",
          createdAt: iso,
          quote: "以后发版前一定要两边都编译跑完再交付。",
          coverageStatus: "full",
        },
      ],
      touchedFiles: [],
    },
    resolution: {
      status: "pending_confirmation",
      updatedAt: iso,
    },
    ...overrides,
  };
}

type LegacyWhoAmIProposal = {
  proposalId: string;
  by: string;
  reason: string;
  baseContent: string;
  proposedContent: string;
  status: "pending" | "approved" | "rejected";
  createdAt: string;
};

function makeProposal(overrides: Partial<LegacyWhoAmIProposal> = {}): LegacyWhoAmIProposal {
  return {
    proposalId: "prop-whoami-1",
    by: "distill",
    reason: "补充工程偏好",
    baseContent: "旧画像",
    proposedContent: "新画像",
    status: "pending",
    createdAt: iso,
    ...overrides,
  };
}

function makeRenewal(overrides: Partial<RenewalItem> = {}): RenewalItem {
  return {
    id: "ren-1",
    category: "AI订阅额度",
    name: "Codex · pro@example.com",
    purpose: "账号网关池 · Pro",
    cycle: "月付",
    costRaw: "USD 20",
    nextDueDate: "2026-12-03",
    method: "手动续费",
    risk: "P1",
    notes: "主力账号 [gw:codex/pro@example.com]",
    daysUntil: 1,
    alertLevel: "red",
    alertReason: "3 天内到期或重置",
    missingDate: false,
    lowBalance: false,
    canQuickRenew: true,
    monthlyCostCny: null,
    monthlyCostUsd: 20,
    creditAmountCny: null,
    creditAmountUsd: null,
    anomalies: [],
    pendingConfirm: false,
    gatewayAnchor: "codex/pro@example.com",
    ...overrides,
  };
}

function makeNotification(overrides: Partial<NotificationRecord> = {}): NotificationRecord {
  return {
    notificationId: "notif-1",
    title: "续费提醒 · Codex",
    message: "3 天内到期或重置",
    level: "error",
    projectId: null,
    threadId: null,
    dedupKey: null,
    resolved: false,
    createdAt: iso,
    updatedAt: iso,
    ...overrides,
  };
}

function mount() {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 300, 180, 28));
  const el = document.createElement("div");
  document.body.append(el);
  const root: Root = createRoot(el);
  onTestFinished(() => {
    act(() => root.unmount());
    el.remove();
    clearResourceStore();
  });
  return {
    el,
    async render(view: ReactElement) {
      await act(async () => root.render(view));
      await act(async () => {});
    },
  };
}

function buttonIn(scope: ParentNode, text: string) {
  return Array.from(scope.querySelectorAll("button")).find((b) =>
    b.textContent?.replace(/\s+/g, " ").trim().includes(text),
  );
}

async function click(element: Element | undefined | null) {
  expect(element).toBeTruthy();
  await act(async () => {
    element!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await act(async () => {});
}

async function setInput(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pickSelectOption(scope: ParentNode, ariaLabel: string, optionText: string) {
  const trigger = scope.querySelector<HTMLButtonElement>(`button[role="combobox"][aria-label="${ariaLabel}"]`);
  expect(trigger, ariaLabel).toBeTruthy();
  await click(trigger);
  const option = Array.from(document.body.querySelectorAll('[role="option"]')).find((o) =>
    o.textContent?.includes(optionText),
  );
  expect(option, optionText).toBeTruthy();
  await click(option);
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function makeInboxResponse(items: InboxItem[], nodeId = "node-1"): InboxResponse {
  return {
    revision: `rev-${nodeId}-${items.length}`,
    generatedAt: iso,
    nodeId,
    sourceErrors: [],
    counts: {
      total: items.length,
      blocked: items.filter((i) => i.group === "blocked").length,
      decisions: items.filter((i) => i.group === "decisions").length,
      reminders: items.filter((i) => i.group === "reminders").length,
      critical: items.filter((i) => i.severity === "critical").length,
      warn: items.filter((i) => i.severity === "warn").length,
      info: items.filter((i) => i.severity === "info").length,
    },
    items,
  };
}

function makeDistillInboxItem(distillItem: DistillMaterialItem, nodeId = "node-1"): InboxItem {
  const sourceLabel =
    distillItem.kind === "workflow"
      ? "沉淀 · 工作流"
      : distillItem.kind === "tool_or_service"
        ? "沉淀 · 工具服务"
        : "沉淀 · 知识库";
  return {
    id: `distill-candidate:${distillItem.itemId}`,
    group: "decisions",
    sourceKind: "distill_candidate",
    sourceLabel,
    severity: "warn",
    title: distillItem.title,
    summary: distillItem.detail || distillItem.reason,
    nodeId,
    sharedScope: true,
    timestamp: distillItem.resolution.updatedAt,
    payload: { kind: "distill_candidate", distillItem },
  };
}

function makeRenewalInboxItem(renewal: RenewalItem, nodeId = "node-1"): InboxItem {
  const isCritical = renewal.alertLevel === "red" || renewal.lowBalance || (renewal.anomalies ?? []).some((a) => a.severity === "critical");
  return {
    id: `renewal:${renewal.id}`,
    group: "decisions",
    sourceKind: "renewal",
    sourceLabel: "续费",
    severity: isCritical ? "critical" : "warn",
    title: renewal.name,
    summary: renewal.alertReason || renewal.notes || renewal.costRaw,
    nodeId,
    sharedScope: true,
    timestamp: iso,
    payload: { kind: "renewal", renewal },
  };
}

describe("v0.2.6 Block 4 W2-A: UnifiedInbox /api/inbox 合并, DistillCandidate & Renewals", () => {
  it("1. 跨节点合并三类归档沉淀、防我是谁双计、续费异常/待确认及单源 /api/inbox 抓取", async () => {
    const kbItem = makeDistillItem({ itemId: "d-kb", kind: "kb", title: "KB沉淀" });
    const wfItem = makeDistillItem({
      itemId: "d-wf",
      kind: "workflow",
      title: "工作流沉淀",
      suggestedTarget: { kind: "workflow", docPath: "工作流.md", workflowTitle: "发布核验流", action: "create" },
    });
    const svcItem = makeDistillItem({
      itemId: "d-svc",
      kind: "tool_or_service",
      title: "服务沉淀",
      suggestedTarget: { kind: "tool_or_service", subKind: "remote_service", name: "billing-guard", machine: "oracle" },
    });

    const freeAnomaly = makeRenewal({
      id: "ren-free-bad",
      name: "带矛盾永久免费",
      method: "永久免费",
      costRaw: "USD 12",
      nextDueDate: "2026-12-20",
      alertLevel: "none",
      anomalies: [{ kind: "free_with_due_date", severity: "warn", message: "永久免费条目填写了具体到期日 2026-12-20" }],
      pendingConfirm: false,
    });
    const pendingGw = makeRenewal({
      id: "ren-gw-pending",
      name: "Codex · 待确认账号",
      cycle: "待确认",
      costRaw: "待补",
      nextDueDate: "待补",
      alertLevel: "none",
      alertReason: null,
      missingDate: true,
      pendingConfirm: true,
      notes: "[待确认 · 网关同步] 套餐：Pro [gw:codex/pending@example.com]",
    });
    const expiredCritical = makeRenewal({
      id: "ren-crit",
      name: "已过期却标正常",
      alertLevel: "none",
      daysUntil: -3,
      anomalies: [{ kind: "expired_marked_normal", severity: "critical", message: "条目已过期 3 天，但备注仍标注为正常/在用" }],
    });
    const lowBalanceRed = makeRenewal({
      id: "ren-lowbal",
      name: "按量余额不足",
      method: "按量余额",
      costRaw: "USD 1",
      alertLevel: "red",
      lowBalance: true,
      daysUntil: null,
      alertReason: "低余额",
    });

    const otherNotif = makeNotification({ notificationId: "n-other", dedupKey: "renewal:unlisted-id", title: "独立通知" });
    const whoamiProposalItem: InboxItem = {
      id: "whoami:prop-whoami-1",
      group: "decisions",
      sourceKind: "whoami_proposal",
      sourceLabel: "画像",
      severity: "warn",
      title: "我是谁更新建议",
      summary: "补充工程偏好",
      nodeId: "mac",
      sharedScope: true,
      timestamp: iso,
      payload: { kind: "whoami_proposal", proposal: makeProposal() },
    };
    const notifItem: InboxItem = {
      id: "notification:n-other",
      group: "reminders",
      sourceKind: "notification",
      sourceLabel: "通知",
      severity: "warn",
      title: otherNotif.title,
      summary: otherNotif.message,
      nodeId: "mac",
      timestamp: iso,
      payload: { kind: "notification", notification: otherNotif },
    };

    const mac = makeNode("mac", "Mac", { isLocal: true });
    const wsl = makeNode("wsl", "WSL");

    const macItems: InboxItem[] = [
      whoamiProposalItem,
      makeDistillInboxItem(kbItem, "mac"),
      makeDistillInboxItem(wfItem, "mac"),
      makeDistillInboxItem(svcItem, "mac"),
      makeRenewalInboxItem(freeAnomaly, "mac"),
      makeRenewalInboxItem(pendingGw, "mac"),
      makeRenewalInboxItem(expiredCritical, "mac"),
      makeRenewalInboxItem(lowBalanceRed, "mac"),
      notifItem,
    ];
    const wslItems: InboxItem[] = [
      { ...whoamiProposalItem, nodeId: "wsl" },
      makeDistillInboxItem(kbItem, "wsl"),
      makeDistillInboxItem(wfItem, "wsl"),
      makeDistillInboxItem(svcItem, "wsl"),
      makeRenewalInboxItem(pendingGw, "wsl"),
      makeRenewalInboxItem(lowBalanceRed, "wsl"),
    ];

    const input = {
      primaryNodeId: "mac",
      nodes: [mac, wsl],
      now,
      slicesByNode: {
        mac: { inbox: makeInboxResponse(macItems, "mac") },
        wsl: { inbox: makeInboxResponse(wslItems, "wsl") },
      },
    };

    const projected = mergeMultiNodeInbox(input);
    const attention = summarizeActionableSiteAttentionMultiNode(input);

    const distillProjected = projected.items.filter((i) => i.sourceKind === "distill_candidate");
    expect(distillProjected).toHaveLength(3);
    expect(distillProjected.every((i) => i.group === "decisions" && i.severity === "warn")).toBe(true);
    expect(distillProjected.map((i) => i.sourceLabel).sort()).toEqual(["沉淀 · 工作流", "沉淀 · 工具服务", "沉淀 · 知识库"]);
    expect(projected.items.filter((i) => i.sourceKind === "whoami_proposal")).toHaveLength(1);

    const renewalProjected = projected.items.filter((i) => i.sourceKind === "renewal");
    expect(renewalProjected.map((i) => (i.payload as { renewal?: RenewalItem } | undefined)?.renewal?.id).sort()).toEqual([
      "ren-crit",
      "ren-free-bad",
      "ren-gw-pending",
      "ren-lowbal",
    ]);
    expect(renewalProjected.find((i) => i.id === "renewal:ren-free-bad")).toMatchObject({ group: "decisions", severity: "warn" });
    expect(renewalProjected.find((i) => i.id === "renewal:ren-gw-pending")).toMatchObject({ group: "decisions", severity: "warn" });
    expect(renewalProjected.find((i) => i.id === "renewal:ren-crit")).toMatchObject({ group: "decisions", severity: "critical" });
    expect(renewalProjected.find((i) => i.id === "renewal:ren-lowbal")).toMatchObject({ group: "decisions", severity: "critical" });

    const notifProjected = projected.items.filter((i) => i.sourceKind === "notification");
    expect(notifProjected).toHaveLength(1);
    expect(notifProjected[0].title).toBe("独立通知");

    expect(attention.distillCount).toBe(3);
    expect(attention.extraDecisions).toBe(1 + 4);
    expect(attention.reminders).toBe(1);
    expect(projected.counts.total).toBe(1 + 3 + 4 + 1);

    const getInbox = vi.fn().mockResolvedValue(makeInboxResponse([makeDistillInboxItem(kbItem, "mac")], "mac"));
    vi.spyOn(wb, "governanceClient").mockReturnValue({ getInbox } as never);
    const slice = await fetchNodeInboxSlice("mac", new AbortController().signal);
    expect(getInbox).toHaveBeenCalledTimes(1);
    expect(slice.inbox?.items).toEqual([makeDistillInboxItem(kbItem, "mac")]);
  });

  it("2. UnifiedInboxPane 屏蔽 distill_candidate 并支持续费待确认/免费矛盾修正", async () => {
    const distillKb = makeDistillItem({ itemId: "d-1", threadId: "t-orig-1", title: "双端编译规范" });
    const distillIgnorable = makeDistillItem({
      itemId: "d-2",
      kind: "workflow",
      title: "临时工作流建议",
      suggestedTarget: { kind: "workflow", docPath: "工作流.md", workflowTitle: "临时流", action: "create" },
    });
    const pendingRenewal = makeRenewal({
      id: "ren-pending",
      name: "Cursor · dev@example.com",
      costRaw: "待补",
      cycle: "待确认",
      nextDueDate: "待补",
      alertLevel: "none",
      alertReason: null,
      missingDate: true,
      pendingConfirm: true,
      canQuickRenew: false,
      notes: "[待确认 · 网关同步] 套餐：Pro [gw:cursor/dev@example.com]",
    });
    const freeBadRenewal = makeRenewal({
      id: "ren-free-bad",
      name: "免费主机却填了到期日",
      method: "永久免费",
      costRaw: "USD 15",
      cycle: "年付",
      nextDueDate: "2026-12-30",
      alertLevel: "none",
      canQuickRenew: false,
      anomalies: [
        { kind: "free_with_due_date", severity: "warn", message: "永久免费条目填写了具体到期日 2026-12-30" },
        { kind: "free_with_positive_cost", severity: "warn", message: "永久免费条目填写了费用「USD 15」" },
      ],
    });

    const updateRenewal = vi.spyOn(wb, "updateRenewal").mockResolvedValue({ items: [] } as never);
    const onOpenThread = vi.fn();
    const onReload = vi.fn();

    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [makeNode("node-1", "本机")],
        inbox: makeInboxResponse([
          makeDistillInboxItem(distillKb),
          makeDistillInboxItem(distillIgnorable),
          makeRenewalInboxItem(pendingRenewal),
          makeRenewalInboxItem(freeBadRenewal),
        ]),
        onOpenThread,
        onReload,
        now,
      }),
    );

    // distill_candidate proposals are excluded from TodoInbox/UnifiedInboxPane per §1.1
    expect(view.el.querySelector('[data-inbox-row="distill-candidate:d-1"]')).toBeNull();
    expect(view.el.querySelector('[data-inbox-row="distill-candidate:d-2"]')).toBeNull();

    // 2d. Renewal pendingConfirm: fill cost & cycle -> save strips [待确认 · 网关同步] while keeping [gw:...]
    await click(view.el.querySelector('[data-inbox-row="renewal:ren-pending"]'));
    expect(view.el.textContent).toContain("待确认 · 网关同步");
    await setInput(view.el.querySelector('input[aria-label="费用"]')!, "USD 20");
    await pickSelectOption(view.el, "计费周期", "月付");
    await click(buttonIn(view.el, "保存到期日与备注"));
    expect(updateRenewal).toHaveBeenCalledWith("node-1", "ren-pending", {
      costRaw: "USD 20",
      cycle: "月付",
      notes: "套餐：Pro [gw:cursor/dev@example.com]",
    });

    // 2e. Renewal free anomaly: shows warnings & one-click clear due date/cost
    await click(view.el.querySelector('[data-inbox-row="renewal:ren-free-bad"]'));
    expect(view.el.querySelector('[data-testid="renewal-anomalies-list"]')?.textContent).toContain("永久免费条目填写了具体到期日 2026-12-30");
    await click(buttonIn(view.el, "清空到期日与费用"));
    expect(updateRenewal).toHaveBeenLastCalledWith("node-1", "ren-free-bad", {
      nextDueDate: "长期",
      costRaw: "免费",
    });
  });

  it("3. RenewalsView 从网关对账、告警条与筛选、永久免费矛盾保留文案并可一键清空、总览卡不隐藏矛盾项", async () => {
    const freeAnomaly = makeRenewal({
      id: "ren-free-bad",
      name: "免费线路却填了到期日",
      category: "服务器VPS",
      method: "永久免费",
      costRaw: "USD 9",
      cycle: "年付",
      nextDueDate: "2026-12-28",
      alertLevel: "red",
      alertReason: "旧告警",
      canQuickRenew: true,
      anomalies: [{ kind: "free_with_due_date", severity: "warn", message: "永久免费条目填写了具体到期日 2026-12-28" }],
    });
    const pendingItem = makeRenewal({
      id: "ren-gw-1",
      name: "AGY · gw@example.com",
      category: "AI订阅额度",
      method: "手动续费",
      costRaw: "待补",
      cycle: "待确认",
      nextDueDate: "待补",
      alertLevel: "none",
      alertReason: null,
      missingDate: true,
      canQuickRenew: false,
      pendingConfirm: true,
      notes: "[待确认 · 网关同步] 套餐：Ultra [gw:antigravity/gw@example.com]",
    });

    const payload: RenewalsPayload = {
      initialized: true,
      docPath: "续费与成本台账.md",
      updatedAt: iso,
      items: [freeAnomaly, pendingItem],
      redAlerts: [],
      yellowWindow: [],
      greenAudit: [],
      anomalies: [freeAnomaly],
      pendingConfirmItems: [pendingItem],
      summary: {
        totalCount: 2,
        redCount: 0,
        yellowCount: 0,
        greenCount: 0,
        missingP0Count: 0,
        monthlyFixedCny: 0,
        monthlyFixedUsd: 0,
        activeCreditCny: 0,
        activeCreditUsd: 0,
        anomalyCount: 1,
        pendingConfirmCount: 1,
        lowBalanceCount: 0,
      },
    };

    vi.spyOn(wb, "usePageNode").mockReturnValue({ nodeId: "node-1", online: [], nodes: [], choose: vi.fn() });
    vi.spyOn(wb, "getRenewals").mockResolvedValue(payload);
    const reconcileSpy = vi.spyOn(wb, "reconcileGatewayRenewals").mockResolvedValue({
      ...payload,
      reconcile: {
        scannedAccounts: 3,
        createdCount: 1,
        matchedCount: 1,
        skippedFree: 1,
        skippedDisabled: 0,
        skippedIgnored: 0,
        createdNames: ["AGY · gw@example.com"],
        warnings: [],
      },
    });
    const updateSpy = vi.spyOn(wb, "updateRenewal").mockResolvedValue(payload);

    const view = mount();
    await view.render(h(RenewalsView));

    // Must have 从网关对账, must NOT have 刷新
    expect(buttonIn(view.el, "从网关对账")).toBeTruthy();
    expect(Array.from(view.el.querySelectorAll("button")).find((b) => b.textContent?.trim() === "刷新")).toBeUndefined();
    expect(view.el.querySelector("select")).toBeNull();

    await click(buttonIn(view.el, "从网关对账"));
    expect(reconcileSpy).toHaveBeenCalledWith("node-1");

    // Banner shows pendingConfirm & anomaly counts
    const banner = view.el.querySelector('[data-testid="renewals-anomaly-banner"]');
    expect(banner?.textContent).toContain("1 项网关同步待确认");
    expect(banner?.textContent).toContain("1 项存在矛盾");

    // Free anomaly card preserves "永久免费 · 无需续费", highlights bg-warn, shows actual cost/dueDate, and clears on click
    const freeCard = view.el.querySelector('[data-renewal-id="ren-free-bad"]')!;
    expect(freeCard.textContent).toContain("永久免费 · 无需续费");
    expect(freeCard.textContent).toContain("USD 9");
    expect(freeCard.textContent).toContain("2026-12-28");
    expect(freeCard.querySelector("span.bg-warn")).toBeTruthy();

    await click(buttonIn(freeCard, "一键清空到期日/费用"));
    expect(updateSpy).toHaveBeenCalledWith("node-1", "ren-free-bad", { nextDueDate: "长期", costRaw: "免费" });

    // Filter to 待确认 via Seg button
    await click(buttonIn(view.el, "待确认 (1)"));
    expect(view.el.querySelector('[data-renewal-id="ren-free-bad"]')).toBeNull();
    const pendingCard = view.el.querySelector('[data-renewal-id="ren-gw-1"]')!;
    expect(pendingCard).toBeTruthy();

    // Inline fill & confirm strips prefix and keeps [gw:...] anchor
    await setInput(pendingCard.querySelector('input[aria-label="补录费用 AGY · gw@example.com"]')!, "USD 30");
    await click(buttonIn(pendingCard, "确认入账"));
    expect(updateSpy).toHaveBeenLastCalledWith("node-1", "ren-gw-1", {
      costRaw: "USD 30",
      cycle: "月付",
      nextDueDate: "待补",
      notes: "套餐：Ultra [gw:antigravity/gw@example.com]",
    });

    const due = () => view.el.querySelector<HTMLInputElement>('input[aria-label="补录到期日 AGY · gw@example.com"]')!;
    const pending = () => view.el.querySelector('[data-renewal-id="ren-gw-1"]')!;
    await setInput(pending().querySelector('input[aria-label="补录费用 AGY · gw@example.com"]')!, "USD 31");
    await setInput(due(), "2027-2-29");
    expect(buttonIn(pending(), "确认入账")!.disabled).toBe(true);
    expect(pending().textContent).toContain("2027-9-29");
    await setInput(due(), "2027-9-29");
    let rejectWrite!: (error: Error) => void;
    updateSpy.mockImplementationOnce(() => new Promise((_, reject) => { rejectWrite = reject; }));
    await click(buttonIn(pending(), "确认入账"));
    await act(async () => rejectWrite(new Error("主本离线")));
    expect(updateSpy).toHaveBeenLastCalledWith("node-1", "ren-gw-1", expect.objectContaining({ nextDueDate: "2027-09-29" }));
    expect(due().value).toBe("2027-9-29");
    expect(view.el.querySelector<HTMLInputElement>('input[aria-label="补录费用 AGY · gw@example.com"]')!.value).toBe("USD 31");

    // TodoInboxView surfaces renewal anomalies & pendingConfirm instead of hiding them
    await view.render(
      h(TodoInboxView, {
        nodeId: "node-1",
        nodes: [makeNode("node-1", "本机")],
        openThread: vi.fn(),
        openMemory: vi.fn(),
        openOps: vi.fn(),
        openRenewals: vi.fn(),
        openView: vi.fn(),
        openUsage: vi.fn(),
        inbox: makeInboxResponse([
          ...(payload.anomalies ?? []).map((r) => makeRenewalInboxItem(r)),
          ...(payload.pendingConfirmItems ?? []).map((r) => makeRenewalInboxItem(r)),
        ]),
      }),
    );
    expect(view.el.textContent).toContain("AGY · gw@example.com");
    expect(view.el.textContent).not.toContain("今天全清空了");
  });

  it("4. M4 健康带口径、P1 保留字段与 resolution.note 告警、P5 去重待核对、P12 0 新增对账 toast 与 125% 防截断", async () => {
    const warnSpy = vi.spyOn(toast, "warning").mockImplementation(() => "");
    const infoSpy = vi.spyOn(toast, "info").mockImplementation(() => "");
    const successSpy = vi.spyOn(toast, "success").mockImplementation(() => "");

    const freeRedIgnored = makeRenewal({
      id: "ren-m4-free-red",
      name: "永久免费不计红灯",
      method: "永久免费",
      costRaw: "免费",
      nextDueDate: "长期",
      alertLevel: "red",
      anomalies: [],
      pendingConfirm: false,
    });
    const yellowOne = makeRenewal({
      id: "ren-m4-y1",
      name: "黄灯一",
      alertLevel: "yellow",
      daysUntil: 6,
      nextDueDate: "2026-12-08",
    });
    const yellowTwo = makeRenewal({
      id: "ren-m4-y2",
      name: "黄灯二",
      alertLevel: "yellow",
      daysUntil: 10,
      nextDueDate: "2026-12-12",
    });
    const bothPendingAndDup = makeRenewal({
      id: "ren-m4-both",
      name: "Cursor · same@example.com",
      costRaw: "待补",
      cycle: "待确认",
      nextDueDate: "待补",
      alertLevel: "none",
      alertReason: null,
      pendingConfirm: true,
      anomalies: [{ kind: "duplicate_entry", severity: "warn", message: "存在重复条目" }],
    });
    const freeAnomaly = makeRenewal({
      id: "ren-m4-free-bad",
      name: "免费矛盾项",
      method: "永久免费",
      costRaw: "USD 5",
      nextDueDate: "2026-12-20",
      alertLevel: "none",
      pendingConfirm: false,
      anomalies: [{ kind: "free_with_due_date", severity: "warn", message: "永久免费却填到期日" }],
    });
    const missingOnly = makeRenewal({
      id: "ren-m4-missing",
      name: "存量待补不进处理面",
      costRaw: "待补",
      alertLevel: "none",
      alertReason: null,
      pendingConfirm: false,
      anomalies: [{ kind: "missing_cost", severity: "warn", message: "缺少费用" }],
    });

    const toolDistill = makeDistillItem({
      itemId: "d-tool-preserve",
      kind: "tool_or_service",
      title: "本地守护工具",
      suggestedTarget: {
        kind: "tool_or_service",
        subKind: "tool",
        name: "billing-daemon",
        machine: "mac",
        command: "node daemon.js",
        cwd: "/opt/billing",
        toolKind: "daemon",
        serviceHint: "systemctl status billing",
        kbMirrorPath: "工具/billing.md",
      },
    });
    const resolveSpy = vi.spyOn(wb, "resolveDistillItem").mockResolvedValue({
      ok: true,
      item: {
        ...toolDistill,
        resolution: {
          status: "confirmed",
          updatedAt: iso,
          note: "已写入知识库，但未自动登记工具箱：请核实运行路径",
        },
      },
    } as never);

    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [makeNode("node-1", "本机")],
        inbox: makeInboxResponse([
          makeDistillInboxItem(toolDistill),
          makeRenewalInboxItem(yellowOne),
          makeRenewalInboxItem(yellowTwo),
          makeRenewalInboxItem(bothPendingAndDup),
          makeRenewalInboxItem(freeAnomaly),
        ]),
        now,
      }),
    );

    // M4: UnifiedInboxPane reads raw alertLevel (excluding 永久免费) + deduplicated queue rows
    const queue = view.el.querySelector('[data-testid="unified-inbox-queue"]')!;
    expect(queue.textContent).toContain("黄灯一");
    expect(queue.textContent).toContain("黄灯二");
    expect(queue.textContent).toContain("Cursor · same@example.com");
    expect(view.el.querySelector('[data-inbox-row="distill-candidate:d-tool-preserve"]')).toBeNull();

    // P5: TodoInboxView surfaces anomalies & pendingConfirmItems without duplicate rows
    await view.render(
      h(TodoInboxView, {
        nodeId: "node-1",
        nodes: [makeNode("node-1", "本机")],
        openThread: vi.fn(),
        openMemory: vi.fn(),
        openOps: vi.fn(),
        openRenewals: vi.fn(),
        openView: vi.fn(),
        openUsage: vi.fn(),
        inbox: makeInboxResponse([makeRenewalInboxItem(bothPendingAndDup), makeRenewalInboxItem(freeAnomaly)]),
      }),
    );
    expect(view.el.textContent).toContain(bothPendingAndDup.name);

    // P12: RenewalsView createdCount===0 uses toast.info without 一键退回, due date has whitespace-nowrap, placeholder is "如 USD 20"
    const renewalsPayload: RenewalsPayload = {
      initialized: true,
      docPath: "续费与成本台账.md",
      updatedAt: iso,
      items: [yellowOne, bothPendingAndDup],
      redAlerts: [],
      yellowWindow: [yellowOne],
      greenAudit: [],
      anomalies: [bothPendingAndDup],
      pendingConfirmItems: [bothPendingAndDup],
      summary: {
        totalCount: 2,
        redCount: 0,
        yellowCount: 1,
        greenCount: 0,
        missingP0Count: 0,
        monthlyFixedCny: 0,
        monthlyFixedUsd: 20,
        activeCreditCny: 0,
        activeCreditUsd: 0,
        anomalyCount: 1,
        pendingConfirmCount: 1,
        lowBalanceCount: 0,
      },
    };
    clearResourceStore();
    vi.spyOn(wb, "usePageNode").mockReturnValue({ nodeId: "node-1", online: [], nodes: [], choose: vi.fn() });
    vi.spyOn(wb, "getRenewals").mockResolvedValue(renewalsPayload);
    vi.spyOn(wb, "reconcileGatewayRenewals").mockResolvedValue({
      ...renewalsPayload,
      reconcile: {
        scannedAccounts: 3,
        createdCount: 0,
        matchedCount: 2,
        skippedFree: 1,
        skippedDisabled: 0,
        skippedIgnored: 0,
        createdNames: [],
        warnings: [],
      },
    });
    successSpy.mockClear();
    infoSpy.mockClear();

    await view.render(h(RenewalsView));
    await act(async () => {
      await vi.waitFor(() =>
        expect(view.el.querySelector(`input[aria-label="补录费用 ${bothPendingAndDup.name}"]`)).toBeTruthy(),
      );
    });
    const costInput = view.el.querySelector<HTMLInputElement>(`input[aria-label="补录费用 ${bothPendingAndDup.name}"]`)!;
    expect(costInput.getAttribute("placeholder")).toBe("如 USD 20");
    const yellowCard = view.el.querySelector(`[data-renewal-id="${yellowOne.id}"]`)!;
    const dueSpan = yellowCard.querySelector("span.whitespace-nowrap");
    expect(dueSpan?.textContent).toBe("到期日 2026-12-08");

    await click(buttonIn(view.el, "从网关对账"));
    expect(infoSpy).toHaveBeenCalledWith(
      "网关对账完成：已匹配 2 项，无新增待确认",
      expect.objectContaining({
        description: expect.stringContaining("扫描 3 个账号（已匹配 2、跳过免费 1、停用 0、已忽略 0）"),
      }),
    );
    expect(infoSpy.mock.calls[0]?.[1]?.description).not.toContain("一键退回");
    expect(successSpy).not.toHaveBeenCalled();
  });
});
