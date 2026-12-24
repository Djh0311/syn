// @vitest-environment happy-dom
import { act, createElement as h, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  GavelTicket,
  InboxItem,
  InboxResponse,
  KbSyncStatus,
  LedgerItem,
  MissedJobAlert,
  MonitoringSummary,
  MorningReport,
  NotificationRecord,
  OpsAlertItem,
  PendingApproval,
  QuotaSource,
  RenewalItem,
  UnifiedScheduleEntry,
} from "../src/shared/protocol";
import { toast } from "sonner";
import { UnifiedInboxPane, validExternalUrl } from "../src/renderer/features/todo/UnifiedInboxPane";
import * as wb from "../src/renderer/store/workbenchStore";
import {
  mergeMultiNodeInbox,
  summarizeActionableSiteAttentionMultiNode,
  summarizeP0BlockersMultiNode,
  type NodeEntry,
} from "../src/renderer/store/unifiedInbox";
import { resetSharedInboxCacheForTest } from "../src/renderer/store/useSiteAttentionCount";
import { ensureTestStorage } from "./testStorage";

ensureTestStorage();
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const iso = "2026-12-02T01:00:00.000Z";
const now = Date.parse("2026-12-02T02:00:00.000Z");

function approval(overrides: Partial<PendingApproval> = {}): PendingApproval {
  return {
    approvalId: "approval-1",
    threadId: "thread-1",
    title: "允许执行 npm install",
    kind: "command",
    rawInput: { command: "npm install" },
    options: [
      { optionId: "allow", name: "允许", kind: "allow_once" },
      { optionId: "reject", name: "拒绝", kind: "reject_once" },
    ],
    createdAt: iso,
    ...overrides,
  } as PendingApproval;
}

function thread(overrides: Record<string, unknown> = {}) {
  return {
    threadId: "thread-1",
    title: "卡住的对话",
    status: "error",
    archived: false,
    errorMessage: "模型返回错误",
    loadErrorMessage: null,
    lastActivityAt: iso,
    createdAt: iso,
    updatedAt: iso,
    ...overrides,
  } as NonNullable<NonNullable<NodeEntry["snapshot"]>["threads"]>[number];
}

function gavel(overrides: Partial<GavelTicket> = {}): GavelTicket {
  return {
    id: "gavel-1",
    capabilityId: "update_thread",
    caller: "desktop",
    category: "archive_item",
    argsDigest: "digest",
    summary: "归档这个对话",
    argsPreview: "{}",
    createdAt: now - 1000,
    expiresAt: now + 60_000,
    status: "pending",
    ...overrides,
  } as GavelTicket;
}

function notification(overrides: Partial<NotificationRecord> = {}): NotificationRecord {
  return {
    notificationId: "notice-1",
    title: "备份完成",
    message: "备份已经完成，请查看结果",
    level: "warn",
    projectId: null,
    threadId: null,
    dedupKey: null,
    resolved: false,
    createdAt: iso,
    updatedAt: iso,
    ...overrides,
  } as NotificationRecord;
}

function node(overrides: Partial<NodeEntry> = {}): NodeEntry {
  return {
    config: { nodeId: "node-1", label: "本机" },
    status: "online",
    snapshot: { pendingApprovals: [], pendingGavels: [], threads: [], notifications: [] },
    ...overrides,
  };
}

function ledger(overrides: Partial<LedgerItem> = {}): LedgerItem {
  return {
    itemId: "ledger-1",
    number: 1,
    title: "总览待定事项",
    detail: "需要人拍板",
    projectName: "Syn",
    projectId: null,
    nodeId: null,
    category: "awaiting_user",
    decisionStatus: "discussing",
    deliveryStatus: "not_started",
    overviewStatus: "unhandled",
    originAuthor: "user",
    authorEvidence: { creationSource: null, createdBy: null, verified: true, note: "" },
    sources: [
      {
        threadId: "总览.md",
        role: "overview_md",
        author: "user",
        createdAt: iso,
        quote: "总览待定事项",
        coverageStatus: "full",
      },
    ],
    deliveryEvidence: {
      dispatchedThreadId: null,
      dispatchedNodeId: null,
      dispatchedAt: null,
      claimedDoneAt: null,
      claimedSummary: null,
      artifacts: [],
      verifiedByUserAt: null,
      rejectionNotes: [],
    },
    createdAt: iso,
    updatedAt: iso,
    ...overrides,
  } as LedgerItem;
}

function morningItem(overrides: Record<string, unknown> = {}) {
  return {
    source: "overview_md",
    decisionId: "morning-1",
    projectName: "Syn",
    text: "晨报待定事项",
    relPath: "总览.md",
    projectCardPath: null,
    ledgerItemId: "morning-ledger-1",
    currentFileHash: "hash-1",
    ...overrides,
  } as MorningReport["pendingDecisions"][number];
}

function morningReport(items = [morningItem()]): MorningReport {
  return {
    date: "2026-12-02",
    relPath: "晨报.md",
    summaryLines: [],
    changes: [],
    pendingDecisions: items,
  };
}

function renewal(overrides: Partial<RenewalItem> = {}): RenewalItem {
  return {
    id: "renewal-1",
    category: "服务器VPS",
    name: "主力服务器",
    purpose: "生产服务",
    cycle: "年付",
    costRaw: "CNY 1000",
    nextDueDate: "2026-12-03",
    method: "手动续费",
    risk: "P0",
    notes: "原备注",
    daysUntil: 1,
    alertLevel: "red",
    alertReason: "明天到期",
    missingDate: false,
    lowBalance: false,
    canQuickRenew: true,
    monthlyCostCny: 83.3,
    monthlyCostUsd: null,
    creditAmountCny: null,
    creditAmountUsd: null,
    ...overrides,
  } as RenewalItem;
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

function proposal(overrides: Partial<LegacyWhoAmIProposal> = {}): LegacyWhoAmIProposal {
  return {
    proposalId: "proposal-1",
    by: "distill",
    reason: "补充新的工作偏好",
    baseContent: "我是谁\n旧内容",
    proposedContent: "我是谁\n新内容",
    status: "pending",
    createdAt: iso,
    ...overrides,
  };
}

function kbSync(overrides: Partial<KbSyncStatus> = {}): KbSyncStatus {
  return {
    healthy: false,
    state: "publish_failed",
    writeMode: "publish",
    isGitRepo: true,
    dirtyCount: 2,
    aheadCount: 1,
    behindCount: 0,
    syncScriptState: null,
    lastPublish: null,
    summary: "中心仓发布失败",
    actionHint: "检查网络后重试",
    checkedAt: iso,
    ...overrides,
  } as KbSyncStatus;
}

function quota(overrides: Partial<QuotaSource> = {}): QuotaSource {
  return {
    id: "claude",
    name: "Claude",
    kind: "claude",
    health: "exhausted",
    remainingPct: 0,
    accounts: [],
    pools: [],
    readAt: iso,
    ...overrides,
  } as QuotaSource;
}

function schedule(overrides: Partial<UnifiedScheduleEntry> = {}): UnifiedScheduleEntry {
  return {
    id: "schedule-1",
    name: "backup.timer",
    machine: "local",
    source: "systemd",
    schedule: "daily",
    lastRunAt: iso,
    nextRunAt: null,
    lastStatus: "failed",
    enabled: true,
    detail: "backup.timer failed",
    ...overrides,
  } as UnifiedScheduleEntry;
}

function opsAlert(): OpsAlertItem {
  return { alertKey: "backup_failed", message: "备份连续失败" };
}

function monitoring(): MonitoringSummary {
  return {
    komari: {
      configured: true,
      url: "https://komari.example.com",
      nodes: [
        {
          uuid: "k1",
          name: "vps",
          online: true,
          updatedAt: iso,
          cpu: 1,
          ramUsed: 1,
          ramTotal: 2,
          diskUsed: 1,
          diskTotal: 2,
          diskPercent: 50,
          traffic: 0,
          trafficLimit: 0,
          trafficPercent: 0,
        },
      ],
    },
    uptimeKuma: { status: "ok", url: "https://kuma.example.com", monitors: [{ id: 1, name: "site", status: 1 }] },
    sentry: { configured: true, url: "https://sentry.example.com", issues: [{ id: "s1", title: "frontend error" }] },
    fetchedAt: iso,
    warnings: [],
  } as MonitoringSummary;
}

function inboxResponse(
  items: InboxItem[],
  nodeId = "node-1",
  sourceErrors: { source: string; message: string; at: string }[] = [],
): InboxResponse {
  return {
    revision: `rev-${nodeId}-${items.length}`,
    generatedAt: iso,
    nodeId,
    sourceErrors,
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

function makeItem(overrides: Partial<InboxItem> & Pick<InboxItem, "id" | "group" | "sourceKind" | "title">): InboxItem {
  return {
    sourceLabel: "提醒",
    severity: "warn",
    summary: overrides.title,
    nodeId: "node-1",
    timestamp: iso,
    ...overrides,
  };
}

describe("mergeMultiNodeInbox & unifiedInbox thin helpers", () => {
  it("跨在线节点合并、对共享来源去重并按严重度与时间倒序排序", () => {
    const macNode = node({ config: { nodeId: "mac", label: "Mac", isLocal: true } });
    const wslNode = node({ config: { nodeId: "wsl", label: "WSL" } });
    const sharedRenewal = makeItem({
      id: "renewal:shared-r1",
      group: "decisions",
      sourceKind: "renewal",
      sourceLabel: "续费",
      severity: "critical",
      title: "主力服务器即将到期",
      nodeId: "mac",
      sharedScope: true,
      payload: { kind: "renewal", renewal: renewal({ id: "shared-r1" }) },
    });
    const sharedOverview = makeItem({
      id: "overview-decision:shared-l1",
      group: "decisions",
      sourceKind: "overview_decision",
      sourceLabel: "总览",
      severity: "warn",
      title: "总览拍板",
      nodeId: "mac",
      sharedScope: true,
      payload: { kind: "overview_decision", ledgerItem: ledger({ itemId: "shared-l1" }) },
    });
    const sharedProposal = makeItem({
      id: "whoami:shared-p1",
      group: "decisions",
      sourceKind: "whoami_proposal",
      sourceLabel: "画像",
      severity: "info",
      title: "我是谁建议",
      nodeId: "mac",
      sharedScope: true,
      payload: { kind: "whoami_proposal", proposal: proposal({ proposalId: "shared-p1" }) },
    });
    const approvalMac = makeItem({
      id: "approval:mac:a-mac",
      group: "blocked",
      sourceKind: "approval",
      sourceLabel: "审批",
      severity: "critical",
      title: "允许执行 npm install",
      nodeId: "mac",
      payload: { kind: "approval", approval: approval({ approvalId: "a-mac" }) },
    });
    const gavelWsl = makeItem({
      id: "gavel:wsl:g-wsl",
      group: "decisions",
      sourceKind: "gavel",
      sourceLabel: "落槌",
      severity: "warn",
      title: "WSL 落槌",
      nodeId: "wsl",
      payload: { kind: "gavel", gavel: gavel({ id: "g-wsl" }) },
    });
    const quotaMac = makeItem({
      id: "quota:mac:claude",
      group: "reminders",
      sourceKind: "quota",
      sourceLabel: "额度",
      severity: "warn",
      title: "Claude 额度偏低",
      nodeId: "mac",
      timestamp: "2026-12-02T00:00:00.000Z",
      payload: { kind: "quota", quotaSource: quota({ id: "claude", health: "ok", remainingPct: 15 }) },
    });
    const quotaWsl = makeItem({
      id: "quota:wsl:claude",
      group: "blocked",
      sourceKind: "quota",
      sourceLabel: "额度",
      severity: "critical",
      title: "Claude 额度耗尽",
      nodeId: "wsl",
      payload: { kind: "quota", quotaSource: quota({ id: "claude", health: "exhausted", remainingPct: 0 }) },
    });
    const olderWarn = makeItem({
      id: "notification:older",
      group: "reminders",
      sourceKind: "notification",
      sourceLabel: "通知",
      severity: "warn",
      title: "较早提醒",
      nodeId: "mac",
      timestamp: "2026-12-02T00:10:00.000Z",
      payload: { kind: "notification", notification: notification({ notificationId: "older" }) },
    });
    const newerWarn = makeItem({
      id: "notification:newer",
      group: "reminders",
      sourceKind: "notification",
      sourceLabel: "通知",
      severity: "warn",
      title: "较新提醒",
      nodeId: "wsl",
      timestamp: "2026-12-02T01:30:00.000Z",
      payload: { kind: "notification", notification: notification({ notificationId: "newer" }) },
    });
    const criticalReminder = makeItem({
      id: "notification:critical",
      group: "reminders",
      sourceKind: "notification",
      sourceLabel: "通知",
      severity: "critical",
      title: "严重提醒",
      nodeId: "wsl",
      timestamp: "2026-12-02T00:05:00.000Z",
      payload: { kind: "notification", notification: notification({ notificationId: "critical", level: "error" }) },
    });

    const multiInput = {
      primaryNodeId: "mac",
      nodes: [macNode, wslNode],
      now,
      slicesByNode: {
        mac: { inbox: inboxResponse([sharedRenewal, sharedOverview, sharedProposal, approvalMac, quotaMac, olderWarn], "mac") },
        wsl: {
          inbox: inboxResponse(
            [
              { ...sharedRenewal, nodeId: "wsl" },
              { ...sharedOverview, nodeId: "wsl" },
              { ...sharedProposal, nodeId: "wsl" },
              gavelWsl,
              quotaWsl,
              newerWarn,
              criticalReminder,
            ],
            "wsl",
          ),
        },
      },
    };

    const projected = mergeMultiNodeInbox(multiInput);
    expect(projected.counts.total).toBe(10);
    expect(projected.items.filter((i) => i.sourceKind === "renewal")).toHaveLength(1);
    expect(projected.items.find((i) => i.sourceKind === "renewal")?.nodeId).toBe("mac");
    expect(projected.items.filter((i) => i.sourceKind === "quota")).toHaveLength(2);
    expect(projected.grouped.reminders.map((i) => i.id)).toEqual([
      "notification:critical",
      "notification:newer",
      "notification:older",
      "quota:mac:claude",
    ]);

    const attention = summarizeActionableSiteAttentionMultiNode(multiInput);
    expect(attention).toEqual({
      extraTotal: 4,
      extraBlocked: 1,
      extraDecisions: 3,
      reminders: 4,
      distillCount: 0,
    });
  });

  it("summarizeP0BlockersMultiNode 汇总审批/落槌/线程报错与严重续费/统一告警", () => {
    const macNode = node({
      config: { nodeId: "mac", label: "Mac", isLocal: true },
      snapshot: {
        pendingApprovals: [approval()],
        pendingGavels: [gavel({ id: "expired", expiresAt: now - 1 }), gavel({ id: "live", expiresAt: now + 1000 })],
        threads: [thread()],
        notifications: [],
      },
    });
    const summary = summarizeP0BlockersMultiNode({
      primaryNodeId: "mac",
      nodes: [macNode],
      now,
      slicesByNode: {
        mac: {
          inbox: inboxResponse([
            makeItem({
              id: "approval:mac:approval-1",
              group: "blocked",
              sourceKind: "approval",
              sourceLabel: "审批",
              severity: "critical",
              title: "允许执行 npm install",
              nodeId: "mac",
              payload: { kind: "approval", approval: approval() as never },
            }),
            makeItem({
              id: "gavel:mac:live",
              group: "decisions",
              sourceKind: "gavel",
              sourceLabel: "落槌",
              severity: "warn",
              title: "归档这个对话",
              nodeId: "mac",
              payload: { kind: "gavel", gavel: gavel({ id: "live", expiresAt: now + 1000 }) as never },
            }),
            makeItem({
              id: "thread-error:mac:thread-1",
              group: "blocked",
              sourceKind: "thread_error",
              sourceLabel: "报错",
              severity: "critical",
              title: "卡住的对话",
              nodeId: "mac",
              payload: { kind: "thread_error", thread: thread() as never },
            }),
            makeItem({ id: "renewal:r1", group: "decisions", sourceKind: "renewal", severity: "critical", title: "续费红灯", nodeId: "mac" }),
          ]),
          sourceErrors: { alerts: "503" },
        },
      },
    });
    expect(summary.total).toBe(4);
    expect(summary.approvals).toBe(1);
    expect(summary.gavels).toBe(1);
    expect(summary.threadErrors).toBe(1);
    expect(summary.redRenewals).toBe(1);
    expect(summary.hasNodeErrors).toBe(true);
    expect(summary.items.some((i) => i.id.includes("expired"))).toBe(false);
    expect(summary.items.some((i) => i.id.includes("live"))).toBe(true);

    // Without /api/inbox slices, P0 summary never fabricates blockers by re-assembling client snapshot
    const coldFallback = summarizeP0BlockersMultiNode({
      primaryNodeId: "mac",
      nodes: [macNode],
      now,
      slicesByNode: {},
    });
    expect(coldFallback.total).toBe(0);
    expect(coldFallback.approvals).toBe(0);
    expect(coldFallback.gavels).toBe(0);
    expect(coldFallback.threadErrors).toBe(0);
  });

  it("空输入与缺省字段安全降级", () => {
    expect(mergeMultiNodeInbox({ nodes: [], slicesByNode: {} })).toEqual({
      items: [],
      grouped: { blocked: [], decisions: [], reminders: [] },
      counts: { total: 0, blocked: 0, decisions: 0, reminders: 0 },
    });
  });
});

function mount() {
  const el = document.createElement("div");
  document.body.append(el);
  const root: Root = createRoot(el);
  onTestFinished(() => {
    act(() => root.unmount());
    el.remove();
  });
  return {
    el,
    async render(view: ReactElement) {
      await act(async () => root.render(view));
    },
  };
}

function buttonIn(el: ParentNode, text: string) {
  return Array.from(el.querySelectorAll("button")).find((button) => button.textContent?.replace(/\s+/g, " ").trim().includes(text));
}

async function click(element: Element | undefined | null) {
  expect(element).toBeTruthy();
  await act(async () => element!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
}

async function setInput(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

afterEach(() => {
  resetSharedInboxCacheForTest();
  localStorage.clear();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("UnifiedInboxPane", () => {
  it("默认通过 /api/inbox 单源读取并消费监控信息（不再扇出旧 10 路与本地暂闭表）", async () => {
    const loadOverviewSpy = vi.spyOn(wb, "loadOverview");
    const opsAlertsRead = vi.fn();
    const getInbox = vi.fn().mockResolvedValue(
      inboxResponse([
        makeItem({
          id: "ops-alert:backup_failed",
          group: "blocked",
          sourceKind: "ops_alert",
          sourceLabel: "运维",
          severity: "critical",
          title: "备份连续失败",
          summary: "请检查备份任务",
          payload: { kind: "ops_alert", opsAlert: opsAlert() },
        }),
        makeItem({
          id: "failed-schedule:schedule-1",
          group: "blocked",
          sourceKind: "failed_schedule",
          sourceLabel: "定时",
          severity: "warn",
          title: "backup.timer 执行异常",
          summary: "上次执行失败",
          payload: { kind: "failed_schedule", schedule: schedule({ source: "windows-task" }) },
        }),
      ]),
    );
    const client = {
      getInbox,
      opsAlerts: opsAlertsRead,
      opsMonitors: vi.fn().mockResolvedValue(monitoring()),
    };
    vi.spyOn(wb, "governanceClient").mockReturnValue(client as unknown as ReturnType<typeof wb.governanceClient>);
    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [node({ config: { nodeId: "node-1", label: "本机", baseUrl: "http://node-1", token: "token" } })],
        now,
      }),
    );
    await vi.waitFor(() => expect(view.el.textContent).toContain("备份连续失败"));
    expect(getInbox).toHaveBeenCalled();
    expect(loadOverviewSpy).not.toHaveBeenCalled();
    expect(opsAlertsRead).not.toHaveBeenCalled();
    await click(view.el.querySelector('[data-inbox-row="failed-schedule:schedule-1"]'));
    expect(view.el.textContent).toContain("Windows 计划任务");
    expect(view.el.textContent).not.toContain("windows-task");
    expect(localStorage.getItem("syn-ui:todo-snoozed:v1")).toBeNull();
  });

  it("支持三组队列切换并移除旧 HealthStrip", async () => {
    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [node()],
        inbox: inboxResponse([
          makeItem({ id: "approval:node-1:approval-1", group: "blocked", sourceKind: "approval", sourceLabel: "审批", severity: "critical", title: "允许执行 npm install", payload: { kind: "approval", approval: approval() } }),
          makeItem({ id: "gavel:node-1:gavel-1", group: "decisions", sourceKind: "gavel", sourceLabel: "落槌", severity: "warn", title: "归档这个对话", payload: { kind: "gavel", gavel: gavel() } }),
          makeItem({ id: "notification:notice-1", group: "reminders", sourceKind: "notification", sourceLabel: "通知", severity: "warn", title: "备份完成", payload: { kind: "notification", notification: notification() } }),
        ]),
        monitoring: monitoring(),
        now,
      }),
    );
    expect(view.el.querySelector('[data-testid="unified-health-strip"]')).toBeNull();
    expect(view.el.textContent).toContain("卡住了 (1)");
    expect(view.el.textContent).toContain("等你定 (1)");
    expect(view.el.textContent).toContain("提醒 (1)");
    await click(buttonIn(view.el, "提醒 (1)"));
    const rows = Array.from(view.el.querySelectorAll("[data-inbox-row]"));
    expect(rows).toHaveLength(1);
    expect(rows[0].getAttribute("data-source-kind")).toBe("notification");
    await click(buttonIn(view.el, "等你定 (1)"));
    expect(Array.from(view.el.querySelectorAll("[data-inbox-row]"))[0]?.getAttribute("data-source-kind")).toBe("gavel");
  });

  it("原地完成审批直接调用 resolveApprovalOnNode 且不修改全局 selected", async () => {
    let selectedDuringResolve: unknown = "unset";
    const resolveOnNode = vi.spyOn(wb, "resolveApprovalOnNode").mockImplementation(async () => {
      selectedDuringResolve = wb.useWorkbench.getState().selected;
      return undefined as never;
    });
    const resolveLegacy = vi.spyOn(wb, "resolveApproval");
    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [node({ snapshot: { pendingApprovals: [approval()], pendingGavels: [], threads: [thread({ status: "waiting_approval" })], notifications: [] } })],
        inbox: inboxResponse([
          makeItem({ id: "approval:node-1:approval-1", group: "blocked", sourceKind: "approval", sourceLabel: "审批", severity: "critical", title: "允许执行 npm install", payload: { kind: "approval", approval: approval() } }),
        ]),
        monitoring: monitoring(),
        now,
      }),
    );
    expect(view.el.querySelector('[data-approval-id="approval-1"]')).toBeTruthy();
    await click(buttonIn(view.el.querySelector('[data-testid="unified-inbox-detail"]')!, "允许"));
    expect(resolveOnNode).toHaveBeenCalledWith("node-1", "thread-1", "approval-1", { optionId: "allow" });
    expect(resolveLegacy).not.toHaveBeenCalled();
    expect(selectedDuringResolve).toBeUndefined();
    expect(wb.useWorkbench.getState().selected).toBeUndefined();
  });

  it("validExternalUrl 剥离 user:pass@ 凭据并保留安全 http/https 链接", () => {
    expect(validExternalUrl("https://user:pass@kuma.example.com/")).toBe("https://kuma.example.com/");
    expect(validExternalUrl("http://admin:secret@localhost:3001/status")).toBe("http://localhost:3001/status");
    expect(validExternalUrl("javascript:alert(1)")).toBeUndefined();
  });

  it("原地拍板、验收与续费在 kbSync 失败时通过 toastKbWriteOutcome 提示同步失败", async () => {
    const toastError = vi.spyOn(toast, "error");
    // [旧预期：vi.spyOn(wb, "acceptOverviewItem") → 新预期：acceptOverviewItem 已物理删除，验收统一走 decideMorningItem → 依据：波次 2 包 2B 物理删旧]
    vi.spyOn(wb, "decideMorningItem")
      .mockResolvedValueOnce({
        decisionId: "ledger-1",
        changeId: "c1",
        auditId: "a1",
        receipt: {},
        kbSync: { status: "failed", detail: "git push rejected" },
      } as never)
      .mockResolvedValueOnce({
        decisionId: "accept-1",
        changeId: "c2",
        auditId: "a2",
        receipt: {},
        kbSync: { status: "failed", detail: "accept push failed" },
      } as never);
    vi.spyOn(wb, "markRenewalRenewed").mockResolvedValue({
      items: [],
      kbSync: { status: "failed", detail: "renewal push failed" },
    } as never);
    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [node()],
        inbox: inboxResponse([
          makeItem({ id: "overview-decision:ledger-1", group: "decisions", sourceKind: "overview_decision", sourceLabel: "总览", severity: "warn", title: "总览待定事项", payload: { kind: "overview_decision", ledgerItem: ledger() } }),
          makeItem({
            id: "overview-acceptance:accept-1",
            group: "decisions",
            sourceKind: "overview_acceptance",
            sourceLabel: "验收",
            severity: "warn",
            title: "验收事项",
            payload: { kind: "overview_acceptance", ledgerItem: ledger({ itemId: "accept-1", title: "验收事项", category: "decision", overviewStatus: "awaiting_acceptance", deliveryStatus: "ai_claimed_done" }) },
          }),
          makeItem({ id: "renewal:renewal-1", group: "decisions", sourceKind: "renewal", sourceLabel: "续费", severity: "critical", title: "主力服务器", payload: { kind: "renewal", renewal: renewal() } }),
        ]),
        monitoring: monitoring(),
        now,
      }),
    );

    await click(view.el.querySelector('[data-inbox-row^="overview-decision:"]'));
    await setInput(view.el.querySelector('textarea[data-testid="todo-decision-input"]')!, "拍板");
    await click(buttonIn(view.el, "记入知识库"));
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("git push rejected"), expect.anything());

    await click(view.el.querySelector('[data-inbox-row^="overview-acceptance:"]'));
    await click(buttonIn(view.el, "验收通过"));
    expect(view.el.querySelector('[role="alert"]')?.textContent).toContain("accept push failed");

    await click(view.el.querySelector('[data-inbox-row^="renewal:"]'));
    await click(buttonIn(view.el, "标记已续费"));
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("renewal push failed"), expect.anything());
  });

  it("原地完成落槌", async () => {
    const confirm = vi.spyOn(wb, "confirmGavelTicket").mockResolvedValue(undefined);
    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [node({ snapshot: { pendingApprovals: [], pendingGavels: [gavel()], threads: [], notifications: [] } })],
        inbox: inboxResponse([
          makeItem({ id: "gavel:node-1:gavel-1", group: "decisions", sourceKind: "gavel", sourceLabel: "落槌", severity: "warn", title: "归档这个对话", payload: { kind: "gavel", gavel: gavel() } }),
        ]),
        monitoring: monitoring(),
        now,
      }),
    );
    await click(buttonIn(view.el, "批准执行"));
    expect(confirm).toHaveBeenCalledWith("node-1", "gavel-1");
  });

  it("原地完成通知处理并触发刷新", async () => {
    const resolve = vi.spyOn(wb, "resolveNotification").mockResolvedValue(notification({ resolved: true }));
    const reload = vi.fn();
    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [node()],
        inbox: inboxResponse([
          makeItem({ id: "notification:notice-1", group: "reminders", sourceKind: "notification", sourceLabel: "通知", severity: "warn", title: "备份完成", payload: { kind: "notification", notification: notification() } }),
        ]),
        monitoring: monitoring(),
        onReload: reload,
        now,
      }),
    );
    await click(buttonIn(view.el, "提醒 (1)"));
    await click(buttonIn(view.el, "标记已处理"));
    expect(resolve).toHaveBeenCalledWith("node-1", "notice-1");
    expect(reload).toHaveBeenCalled();
  });

  it("屏蔽《我是谁》提案审核流并支持节点级 ackAlert 与 snoozeAlert（无本地暂闭表）", async () => {
    const ackAlert = vi.fn().mockResolvedValue({ ok: true });
    const snoozeAlert = vi.fn().mockResolvedValue({ ok: true });
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      opsMonitors: vi.fn().mockResolvedValue(monitoring()),
      getInbox: vi.fn().mockResolvedValue(
        inboxResponse([
          makeItem({ id: "whoami:proposal-1", group: "decisions", sourceKind: "whoami_proposal", sourceLabel: "画像", severity: "warn", title: "我是谁建议", payload: { kind: "whoami_proposal", proposal: proposal() } }),
          {
            id: "unified:node-1:ua-1",
            group: "decisions",
            sourceKind: "unified_alert",
            sourceLabel: "运维",
            severity: "warn",
            title: "磁盘剩余不足",
            summary: "可用空间低于 10%",
            nodeId: "node-1",
            timestamp: iso,
            alertId: "ua-1",
            status: "active",
            payload: { kind: "unified_alert", alert: { id: "ua-1", source: "ops", title: "磁盘剩余不足", summary: "可用空间低于 10%", severity: "warn", status: "active", firstSeenAt: iso, lastSeenAt: iso } },
          },
          {
            id: "unified:node-1:ua-2",
            group: "decisions",
            sourceKind: "unified_alert",
            sourceLabel: "运维",
            severity: "warn",
            title: "证书即将过期",
            summary: "7 天内过期",
            nodeId: "node-1",
            timestamp: iso,
            alertId: "ua-2",
            status: "active",
            payload: { kind: "unified_alert", alert: { id: "ua-2", source: "ops", title: "证书即将过期", summary: "7 天内过期", severity: "warn", status: "active", firstSeenAt: iso, lastSeenAt: iso } },
          },
          {
            id: "unified:node-1:ua-3",
            group: "decisions",
            sourceKind: "unified_alert",
            sourceLabel: "运维",
            severity: "warn",
            title: "备份任务延迟",
            summary: "超过 24 小时未同步",
            nodeId: "node-1",
            timestamp: iso,
            alertId: "ua-3",
            status: "active",
            payload: { kind: "unified_alert", alert: { id: "ua-3", source: "ops", title: "备份任务延迟", summary: "超过 24 小时未同步", severity: "warn", status: "active", firstSeenAt: iso, lastSeenAt: iso } },
          },
        ]),
      ),
      ackAlert,
      snoozeAlert,
    } as never);
    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [node({ config: { nodeId: "node-1", label: "本机", baseUrl: "http://node-1", token: "token" } })],
        now,
      }),
    );
    await vi.waitFor(() => expect(view.el.querySelector('[data-testid="alert-ack-btn"]')).toBeTruthy());
    expect(view.el.textContent).not.toContain("- 旧内容");
    expect(view.el.textContent).not.toContain("+ 新内容");
    expect(buttonIn(view.el, "同意采用")).toBeUndefined();
    expect(buttonIn(view.el, "拒绝建议")).toBeUndefined();
    expect(view.el.textContent).toContain("磁盘剩余不足");

    await click(view.el.querySelector('[data-testid="alert-snooze-1d-btn"]'));
    expect(snoozeAlert).toHaveBeenCalledWith("ua-1", { duration: "1d" });
    await click(view.el.querySelector('[data-testid="alert-snooze-7d-btn"]'));
    expect(snoozeAlert).toHaveBeenCalledWith("ua-2", { duration: "7d" });
    await click(view.el.querySelector('[data-testid="alert-ack-btn"]'));
    expect(ackAlert).toHaveBeenCalledWith("ua-3");
    expect(localStorage.getItem("syn-ui:todo-snoozed:v1")).toBeNull();
  });

  it("原地完成晨报拍板", async () => {
    const decide = vi.spyOn(wb, "decideMorningItem").mockResolvedValue({ decisionId: "morning-1", changeId: "change", auditId: "audit", receipt: {} } as never);
    const reload = vi.fn();
    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [node()],
        inbox: inboxResponse([
          makeItem({ id: "morning-decision:morning-1", group: "decisions", sourceKind: "morning_decision", sourceLabel: "晨报", severity: "warn", title: "晨报待定事项", payload: { kind: "morning_decision", morningItem: morningItem(), morningReport: morningReport() } }),
        ]),
        monitoring: monitoring(),
        onReload: reload,
        now,
      }),
    );
    await click(view.el.querySelector('[data-inbox-row="morning-decision:morning-1"]'));
    await setInput(view.el.querySelector('textarea[data-testid="todo-decision-input"]')!, "就按方案 A 做");
    await click(buttonIn(view.el, "记入知识库"));
    expect(decide).toHaveBeenCalledWith("node-1", {
      source: "overview_md",
      decisionId: "morning-1",
      decision: "就按方案 A 做",
      expectedFileHash: "hash-1",
    });
    expect(reload).toHaveBeenCalled();
  });

  it("原地完成续费快捷续费和到期日备注保存", async () => {
    const renew = vi.spyOn(wb, "markRenewalRenewed").mockResolvedValue({ items: [] } as never);
    const update = vi.spyOn(wb, "updateRenewal").mockResolvedValue({ items: [] } as never);
    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [node()],
        inbox: inboxResponse([
          makeItem({ id: "renewal:renewal-1", group: "decisions", sourceKind: "renewal", sourceLabel: "续费", severity: "critical", title: "主力服务器", payload: { kind: "renewal", renewal: renewal() } }),
        ]),
        monitoring: monitoring(),
        now,
      }),
    );
    await setInput(view.el.querySelector('input[aria-label="下次到期日"]')!, "2027-01-01");
    await setInput(view.el.querySelector('textarea[aria-label="续费备注"]')!, "已联系客服");
    await click(buttonIn(view.el, "保存到期日与备注"));
    expect(update).toHaveBeenCalledWith("node-1", "renewal-1", { nextDueDate: "2027-01-01", notes: "已联系客服" });
    await click(buttonIn(view.el, "标记已续费"));
    expect(renew).toHaveBeenCalledWith("node-1", "renewal-1", { expectedDueDate: "2026-12-03" });
  });

  it("原地拍板总览事项与验收事项", async () => {
    // [旧预期：验收走已删 wb.acceptOverviewItem → 新预期：统一走 wb.decideMorningItem(kind: "accept_artifact") → 依据：波次 2 包 2B 物理删旧]
    const decideMorning = vi.spyOn(wb, "decideMorningItem").mockResolvedValue({ decisionId: "ledger-1", changeId: "change", auditId: "audit", receipt: {} } as never);
    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [node()],
        inbox: inboxResponse([
          makeItem({ id: "overview-decision:ledger-1", group: "decisions", sourceKind: "overview_decision", sourceLabel: "总览", severity: "warn", title: "总览待定事项", payload: { kind: "overview_decision", ledgerItem: ledger() } }),
          makeItem({
            id: "overview-acceptance:accept-1",
            group: "decisions",
            sourceKind: "overview_acceptance",
            sourceLabel: "验收",
            severity: "warn",
            title: "验收事项",
            payload: { kind: "overview_acceptance", ledgerItem: ledger({ itemId: "accept-1", title: "验收事项", category: "decision", overviewStatus: "awaiting_acceptance", deliveryStatus: "ai_claimed_done" }) },
          }),
        ]),
        monitoring: monitoring(),
        now,
      }),
    );
    await click(view.el.querySelector('[data-inbox-row^="overview-decision:"]'));
    await setInput(view.el.querySelector('textarea[data-testid="todo-decision-input"]')!, "确认方向");
    await click(buttonIn(view.el, "记入知识库"));
    expect(decideMorning).toHaveBeenCalledWith("node-1", { source: "overview_md", decisionId: "ledger-1", projectName: "Syn", decision: "确认方向" });
    await click(view.el.querySelector('[data-inbox-row^="overview-acceptance:"]'));
    await click(buttonIn(view.el, "验收通过"));
    expect(decideMorning).toHaveBeenNthCalledWith(2, "node-1", expect.objectContaining({
      source: "overview_md",
      decisionId: "accept-1",
      projectName: "Syn",
      kind: "accept_artifact",
      decision: "验收通过",
    }));
  });

  it("带晨报验收字段的总览验收卡通过与驳回均提交 companion 决定", async () => {
    const decideMorning = vi.spyOn(wb, "decideMorningItem").mockResolvedValue({
      decisionId: "dec-final-cut-v2",
      changeId: "change",
      auditId: "audit",
      receipt: {},
    } as never);
    // [旧预期：spy acceptOverviewItem/rejectOverviewItem 断言未被调用 → 新预期：两个废弃 410 包装已物理删除 → 依据：波次 2 包 2B 物理删旧]
    expect("acceptOverviewItem" in wb).toBe(false);
    expect("rejectOverviewItem" in wb).toBe(false);
    const morningAcceptance = {
      decisionId: "dec-final-cut-v2",
      reportDate: "2026-12-17",
      artifactVersion: "v2",
    };
    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [node()],
        inbox: inboxResponse([
          makeItem({
            id: "overview-acceptance:accept-v2",
            group: "decisions",
            sourceKind: "overview_acceptance",
            sourceLabel: "验收",
            severity: "warn",
            title: "成片终稿 v2 验收通过",
            payload: {
              kind: "overview_acceptance",
              ledgerItem: ledger({ itemId: "accept-v2", title: "成片终稿 v2 验收通过", category: "decision", overviewStatus: "awaiting_acceptance", deliveryStatus: "ai_claimed_done" }),
              morningAcceptance,
            } as never,
          }),
          makeItem({
            id: "overview-acceptance:reject-v2",
            group: "decisions",
            sourceKind: "overview_acceptance",
            sourceLabel: "验收",
            severity: "warn",
            title: "成片终稿 v2 验收驳回",
            payload: {
              kind: "overview_acceptance",
              ledgerItem: ledger({ itemId: "reject-v2", title: "成片终稿 v2 验收驳回", category: "decision", overviewStatus: "awaiting_acceptance", deliveryStatus: "ai_claimed_done" }),
              morningAcceptance,
            } as never,
          }),
        ]),
        monitoring: monitoring(),
        now,
      }),
    );

    await click(view.el.querySelector('[data-inbox-row="overview-acceptance:accept-v2"]'));
    await click(buttonIn(view.el, "验收通过"));
    await click(view.el.querySelector('[data-inbox-row="overview-acceptance:reject-v2"]'));
    await setInput(view.el.querySelector('input[aria-label="驳回意见"]')!, "成片片尾字幕需要修正");
    await click(buttonIn(view.el, "驳回"));

    expect(decideMorning).toHaveBeenCalledTimes(2);
    expect(decideMorning).toHaveBeenNthCalledWith(1, "node-1", expect.objectContaining({
      source: "companion",
      kind: "accept_artifact",
      ...morningAcceptance,
    }));
    expect(decideMorning).toHaveBeenNthCalledWith(2, "node-1", expect.objectContaining({
      source: "companion",
      kind: "reject_artifact",
      ...morningAcceptance,
    }));
  });

  it("运维事项可原地重新扫描", async () => {
    const scan = vi.fn().mockResolvedValue({ failed: [], scanned: [] });
    vi.spyOn(wb, "governanceClient").mockReturnValue({ opsScanRun: scan } as unknown as ReturnType<typeof wb.governanceClient>);
    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [node()],
        inbox: inboxResponse([
          makeItem({ id: "ops-alert:backup_failed", group: "blocked", sourceKind: "ops_alert", sourceLabel: "运维", severity: "critical", title: "备份连续失败", payload: { kind: "ops_alert", opsAlert: opsAlert() } }),
        ]),
        monitoring: monitoring(),
        now,
      }),
    );
    await click(buttonIn(view.el, "立即重新扫描"));
    expect(scan).toHaveBeenCalledOnce();
  });

  it("报错、知识库、体检和额度详情都能原地展示并执行对应动作", async () => {
    const openThread = vi.fn();
    const onOpenUsage = vi.fn();
    const reload = vi.fn();
    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [node({ snapshot: { pendingApprovals: [], pendingGavels: [], threads: [thread()], notifications: [] } })],
        inbox: inboxResponse([
          makeItem({ id: "thread-error:node-1:thread-1", group: "blocked", sourceKind: "thread_error", sourceLabel: "报错", severity: "critical", title: "卡住的对话", payload: { kind: "thread_error", thread: thread() } }),
          makeItem({ id: "kb-sync:node-1", group: "blocked", sourceKind: "kb_sync", sourceLabel: "知识库", severity: "critical", title: "中心仓发布失败", payload: { kind: "kb_sync", kbSyncStatus: kbSync() } }),
          makeItem({ id: "health:0", group: "reminders", sourceKind: "health_issue", sourceLabel: "体检", severity: "info", title: "三个月没动的项目", payload: { kind: "health_issue", healthEntry: { heading: "没动的", entry: "三个月没动的项目", index: 0 } } }),
          makeItem({ id: "quota:claude", group: "reminders", sourceKind: "quota", sourceLabel: "额度", severity: "warn", title: "Claude 额度偏低", payload: { kind: "quota", quotaSource: quota({ health: "ok", remainingPct: 12 }) } }),
        ]),
        monitoring: monitoring(),
        onOpenThread: openThread,
        onOpenUsage,
        onReload: reload,
        now,
      }),
    );
    await click(view.el.querySelector('[data-inbox-row^="thread-error:"]'));
    expect(view.el.querySelector('[data-inbox-detail-kind="thread_error"]')).toBeTruthy();
    await click(buttonIn(view.el.querySelector('[data-testid="unified-inbox-detail"]')!, "去对话恢复"));
    expect(openThread).toHaveBeenCalledWith("node-1", "thread-1");

    await click(view.el.querySelector('[data-inbox-row^="kb-sync:"]'));
    expect(view.el.querySelector('[data-inbox-detail-kind="kb_sync"]')).toBeTruthy();
    await click(buttonIn(view.el, "立即刷新"));
    expect(reload).toHaveBeenCalled();

    await click(view.el.querySelector('[data-inbox-row^="health:"]'));
    expect(view.el.querySelector('[data-inbox-detail-kind="health_issue"]')).toBeTruthy();
    expect(view.el.textContent).toContain("三个月没动的项目");

    await click(view.el.querySelector('[data-inbox-row^="quota:"]'));
    expect(view.el.querySelector('[data-inbox-detail-kind="quota"]')).toBeTruthy();
    await click(buttonIn(view.el, "去用量与额度"));
    expect(onOpenUsage).toHaveBeenCalledWith("node-1");
  });

  it("异常来源读取失败时展示报错横幅且不伪装为空态", async () => {
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      opsMonitors: vi.fn().mockResolvedValue(monitoring()),
      getInbox: vi.fn().mockRejectedValue(new Error("inbox 503")),
    } as never);
    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [node({ config: { nodeId: "node-1", label: "本机", baseUrl: "http://node-1", token: "token" } })],
        now,
      }),
    );
    await vi.waitFor(() => expect(view.el.querySelector('[data-testid="inbox-read-error-banner"]')).toBeTruthy());
    expect(view.el.textContent).toContain("待办读取失败，暂无法确认是否清空");
    expect(view.el.textContent).not.toContain("现在没有要你处理的异常");
  });

  it("界面没有稍后提醒和原生 select，且使用统一 AlertBanner", async () => {
    const view = mount();
    await view.render(
      h(UnifiedInboxPane, {
        nodeId: "node-1",
        nodes: [node()],
        inbox: inboxResponse([
          makeItem({ id: "notification:notice-1", group: "reminders", sourceKind: "notification", sourceLabel: "通知", severity: "warn", title: "备份完成", payload: { kind: "notification", notification: notification() } }),
        ]),
        monitoring: monitoring(),
        now,
      }),
    );
    expect(view.el.textContent).not.toContain("稍后提醒");
    expect(view.el.querySelector("select")).toBeNull();
  });
});
