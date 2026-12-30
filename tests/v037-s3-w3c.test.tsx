// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelSnapshot, type InboxResponse, type KbDoc, type MemoryState, type MorningReport } from "../src/shared/protocol";
import * as wb from "../src/renderer/store/workbenchStore";
import { resetSharedInboxCacheForTest } from "../src/renderer/store/useSiteAttentionCount";
import { TodoInboxView, UnifiedInboxPane } from "../src/renderer/features/todo/UnifiedInboxPane";
import { MemoryPanel, MemoryView } from "../src/renderer/features/memory/MemoryView";
import { DocumentReader } from "../src/renderer/features/memory/MemoryDocumentReader";
import { MorningBriefingView } from "../src/renderer/features/memory/morning/MorningBriefingView";
import { useMorningSessionStore } from "../src/renderer/store/morningSessionStore";
import { ensureTestStorage } from "./testStorage";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const at = "2026-12-11T08:00:00.000Z";
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };

const baseSnap = KernelSnapshot.parse({
  epoch: "e1",
  seq: 1,
  machine: { machineId: "m-local", displayName: "测试节点", hostname: "local.test", osKind: "mac" },
  entries: [
    {
      id: "codex",
      label: "Codex",
      command: "codex",
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    },
  ],
  projects: [{ projectId: "p1", machineId: "m-local", name: "项目一", cwd: "/tmp/p1", ...times }],
  threads: [{ threadId: "t1", projectId: "p1", entryId: "codex", title: "对话1", status: "idle", archived: false, ...times }],
  pendingApprovals: [],
  touchedFilesByThread: {},
});

const baseNode: wb.NodeView = {
  config: { nodeId: "n-frontend", label: "主节点", baseUrl: "http://127.0.0.1:3900", token: "tok", isLocal: true },
  status: "online",
  snapshot: baseSnap,
};

let root: Root;
let host: HTMLDivElement;
const initialWb = wb.useWorkbench.getState();

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  resetSharedInboxCacheForTest();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  wb.useWorkbench.setState({ ...initialWb, nodes: { "n-frontend": baseNode }, selected: { nodeId: "n-frontend", threadId: "t1" } }, true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  localStorage.clear();
  resetSharedInboxCacheForTest();
  wb.useWorkbench.setState(initialWb, true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderEl(el: React.ReactElement) {
  await act(async () => root.render(el));
  await act(async () => {});
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function makeInbox(): InboxResponse {
  const nowMs = Date.parse("2026-12-11T09:00:00.000Z");
  return {
    nodeId: "backend-uuid-should-not-override",
    generatedAt: "2026-12-11T09:00:00.000Z",
    counts: { total: 4, blocked: 1, decisions: 1, reminders: 2 },
    items: [
      {
        id: "gavel-1",
        nodeId: "backend-uuid-should-not-override",
        group: "blocked",
        sourceKind: "gavel",
        sourceLabel: "落槌",
        severity: "critical",
        title: "永久删除过期工作树",
        summary: "释放 4.2 GB 磁盘空间",
        timestamp: nowMs - 60_000,
        payload: {
          kind: "gavel",
          gavel: {
            id: "gv-1",
            category: "destructive_delete",
            capabilityId: "delete_trash_item",
            caller: "desktop",
            summary: "永久删除过期工作树",
            expiresAt: nowMs + 180_000,
            status: "pending",
          },
        },
      },
      {
        id: "dec-1",
        nodeId: "backend-uuid-should-not-override",
        group: "decisions",
        sourceKind: "morning_decision",
        sourceLabel: "等你定",
        severity: "warn",
        title: "是否切换 示例节点 B 节点",
        summary: "网络与 AI 工具",
        timestamp: nowMs - 120_000,
        payload: {
          kind: "morning_decision",
          morningItem: {
            decisionId: "md-1",
            source: "overview_md",
            projectName: "网络与 AI 工具",
            text: "是否把手机与同事 Node 切到 示例节点 B？",
            relPath: "总览.md",
            projectCardPath: "总览.md",
            currentFileHash: "hash-1",
          },
        },
      },
      {
        id: "ren-1",
        nodeId: "backend-uuid-should-not-override",
        group: "reminders",
        sourceKind: "renewal",
        sourceLabel: "续费",
        severity: "warn",
        title: "示例节点 B 月流量到期",
        summary: "13 天后到期",
        timestamp: nowMs - 180_000,
        payload: {
          kind: "renewal",
          renewal: {
            id: "ren-bii",
            name: "example-node-b (示例节点 B)",
            category: "VPS",
            risk: "中",
            method: "手动续费",
            cycle: "月付",
            costRaw: "USD 12",
            nextDueDate: "2026-12-25",
            daysUntil: 13,
            alertLevel: "yellow",
            canQuickRenew: true,
            notes: "",
            purpose: "备选节点",
          },
        },
      },
      {
        id: "alert-1",
        nodeId: "backend-uuid-should-not-override",
        group: "reminders",
        sourceKind: "unified_alert",
        sourceLabel: "运维",
        severity: "info",
        title: "douyin-search 退出码 1280",
        summary: "已合并同源告警",
        timestamp: nowMs - 240_000,
        alertId: "ua-1",
        payload: {
          kind: "unified_alert",
          alert: {
            id: "ua-1",
            source: "ops",
            severity: "info",
            title: "douyin-search 退出码 1280",
            summary: "已合并同源告警",
            status: "active",
          },
        },
      },
    ],
  } as unknown as InboxResponse;
}

describe("v0.3.7 S3 W3-C — Station 3 (todo) & Station 4 (memory)", () => {
  it("1. Todo physically removes InboxQuickActionDrawer, MorningReportCard, and HealthStrip, and hides empty groups", async () => {
    expect(fs.existsSync(path.join(REPO_ROOT, "src/renderer/features/todo/InboxQuickActionDrawer.tsx"))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, "src/renderer/features/todo/MorningReportCard.tsx"))).toBe(false);

    const inbox = makeInbox();
    // Keep only reminders to verify blocked & decisions empty groups are completely hidden
    const onlyReminders: InboxResponse = {
      ...inbox,
      counts: { total: 1, blocked: 0, decisions: 0, reminders: 1, critical: 0, warn: 0, info: 1 },
      items: [inbox.items[3]],
    };

    await renderEl(
      h(TodoInboxView, {
        nodeId: "n-frontend",
        nodes: [baseNode as unknown as never],
        inbox: onlyReminders,
        now: Date.parse("2026-12-11T09:00:00.000Z"),
      }),
    );

    expect(host.querySelector('[data-testid="unified-health-strip"]')).toBeNull();
    expect(host.querySelector('[data-testid="inbox-quick-action-drawer"]')).toBeNull();
    expect(host.querySelector('[data-testid="morning-report-card"]')).toBeNull();

    // Empty groups blocked & decisions must be hidden; only reminders appears
    expect(host.querySelector('[data-inbox-group="blocked"]')).toBeNull();
    expect(host.querySelector('[data-inbox-group="decisions"]')).toBeNull();
    expect(host.querySelector('[data-inbox-group="reminders"]')).toBeTruthy();

    // InboxDetailQuickBar sits directly inside the detail article (not fixed floating)
    const detailArticle = host.querySelector("[data-inbox-detail-kind]");
    const quickBar = detailArticle?.querySelector('[data-testid="todo-ack-snooze-bar"]');
    expect(quickBar).toBeTruthy();
    expect(quickBar?.className).not.toContain("fixed");
  });

  it("2. Todo supports hover quick-ack, keyboard ↑/↓/E/⌘Z undo, and auto-advance with preserved frontend nodeId", async () => {
    const ackAlert = vi.fn().mockResolvedValue({ ok: true });
    vi.spyOn(wb, "governanceClient").mockReturnValue({ ackAlert } as unknown as ReturnType<typeof wb.governanceClient>);

    const inbox = makeInbox();
    await renderEl(
      h(UnifiedInboxPane, {
        nodeId: "n-frontend",
        nodes: [baseNode as unknown as never],
        inbox,
        now: Date.parse("2026-12-11T09:00:00.000Z"),
      }),
    );

    // Initial selection picks critical gavel-1
    expect(host.querySelector('[data-inbox-row="gavel-1"]')?.getAttribute("aria-selected")).toBe("true");
    // Gavel does not show quick-ack button or todo-ack-snooze-bar
    expect(host.querySelector('[data-inbox-row="gavel-1"] [data-testid="inbox-quick-ack-btn"]')).toBeNull();
    expect(host.querySelector('[data-testid="todo-ack-snooze-bar"]')).toBeNull();

    // Press E on gavel -> stays on gavel (not dismissed)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true }));
    });
    expect(host.querySelector('[data-inbox-row="gavel-1"]')).toBeTruthy();

    // ArrowDown -> moves to dec-1
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(host.querySelector('[data-inbox-row="dec-1"]')?.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector('[data-testid="todo-ack-snooze-bar"]')).toBeTruthy();

    // Typing E inside decision textarea must NOT ack the item
    const textarea = host.querySelector<HTMLTextAreaElement>('[data-testid="todo-decision-input"]')!;
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true }));
    });
    expect(ackAlert).not.toHaveBeenCalled();

    // ArrowDown -> moves to ren-1, then press E to quick-ack -> auto-advances to alert-1 & opens undo toast
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(host.querySelector('[data-inbox-row="ren-1"]')?.getAttribute("aria-selected")).toBe("true");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true }));
    });
    await flush();

    expect(ackAlert).toHaveBeenCalledTimes(1);
    expect(wb.governanceClient).toHaveBeenCalledWith("n-frontend");
    expect(host.querySelector('[data-inbox-row="ren-1"]')).toBeNull();
    expect(host.querySelector('[data-inbox-row="alert-1"]')?.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector('[data-testid="todo-undo-toast"]')).toBeTruthy();

    // Hover quick-ack ✓ on alert-1
    const quickAckBtn = host.querySelector<HTMLButtonElement>('[data-quick-ack-item="alert-1"]')!;
    expect(quickAckBtn).toBeTruthy();
    await act(async () => {
      quickAckBtn.click();
    });
    await flush();
    expect(host.querySelector('[data-inbox-row="alert-1"]')).toBeNull();

    // ⌘Z / Ctrl+Z restores alert-1 and re-selects it
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true }));
    });
    await flush();
    expect(host.querySelector('[data-inbox-row="alert-1"]')?.getAttribute("aria-selected")).toBe("true");
  });

  it("3. Todo in-place decision ⌘↵, gavel approve, renewal mark-renewed auto-advance & offline node preservation", async () => {
    const decideMorningItem = vi.fn().mockResolvedValue({ writtenTo: "总览.md", auditId: "aud-1" });
    const confirmGavelTicket = vi.fn().mockResolvedValue({ ok: true });
    const markRenewalRenewed = vi.fn().mockResolvedValue({ ok: true, auditId: "aud-2" });
    const undoAudit = vi.fn().mockResolvedValue({ ok: true });
    vi.spyOn(wb, "decideMorningItem").mockImplementation(decideMorningItem);
    vi.spyOn(wb, "confirmGavelTicket").mockImplementation(confirmGavelTicket);
    vi.spyOn(wb, "markRenewalRenewed").mockImplementation(markRenewalRenewed);
    vi.spyOn(wb, "undoAudit").mockImplementation(undoAudit);

    const offlineNode: wb.NodeView = {
      config: { nodeId: "n-offline", label: "离线节点", baseUrl: "http://127.0.0.1:3901", token: "", isLocal: false },
      status: "offline",
    };

    const inbox = makeInbox();
    await renderEl(
      h(UnifiedInboxPane, {
        nodeId: "n-frontend",
        nodes: [baseNode as unknown as never, offlineNode as unknown as never],
        slicesByNode: {
          "n-frontend": { inbox },
          "n-offline": {
            offline: true,
            readOnly: true,
            inbox: {
              nodeId: "n-offline",
              generatedAt: at,
              counts: { total: 1, blocked: 0, decisions: 0, reminders: 1 },
              items: [
                {
                  id: "off-item",
                  nodeId: "n-offline",
                  group: "reminders",
                  sourceKind: "ops_alert",
                  sourceLabel: "运维",
                  severity: "warn",
                  title: "离线节点保留告警",
                  summary: "离线缓存状态",
                  timestamp: Date.parse("2026-12-11T08:50:00.000Z"),
                  payload: { kind: "ops_alert", opsAlert: { alertKey: "off-1", message: "离线测试" } },
                },
              ],
            } as unknown as InboxResponse,
          },
        },
        now: Date.parse("2026-12-11T09:00:00.000Z"),
      }),
    );

    // Offline node item is preserved in queue
    expect(host.querySelector('[data-inbox-row="off-item"]')).toBeTruthy();

    // Approve gavel-1 -> auto-advances to dec-1
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="gavel-approve-btn"]')?.click();
    });
    await flush();
    expect(confirmGavelTicket).toHaveBeenCalledWith("n-frontend", "gv-1");
    expect(host.querySelector('[data-inbox-row="gavel-1"]')).toBeNull();
    expect(host.querySelector('[data-inbox-row="dec-1"]')?.getAttribute("aria-selected")).toBe("true");

    // Submit decision via ⌘↵ -> auto-advances to ren-1 and opens undo toast
    const ta = host.querySelector<HTMLTextAreaElement>('[data-testid="todo-decision-input"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(ta, "切到 示例节点 B");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
    });
    await flush();
    expect(decideMorningItem).toHaveBeenCalledWith("n-frontend", expect.objectContaining({ decision: "切到 示例节点 B" }));
    expect(host.querySelector('[data-inbox-row="dec-1"]')).toBeNull();
    expect(host.querySelector('[data-inbox-row="ren-1"]')?.getAttribute("aria-selected")).toBe("true");

    // Undo button in bottom-right toast -> calls undoAudit and restores dec-1
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="todo-undo-btn"]')?.click();
    });
    await flush();
    expect(undoAudit).toHaveBeenCalledWith("n-frontend", "aud-1");
    expect(host.querySelector('[data-inbox-row="dec-1"]')?.getAttribute("aria-selected")).toBe("true");

    // Select ren-1 and click 标记已续费 -> calls markRenewalRenewed and auto-advances
    await act(async () => {
      host.querySelector<HTMLElement>('[data-inbox-row="ren-1"]')?.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="todo-mark-renewed-btn"]')?.click();
    });
    await flush();
    expect(markRenewalRenewed).toHaveBeenCalledWith("n-frontend", "ren-bii", { expectedDueDate: "2026-12-25" });
    expect(host.querySelector('[data-inbox-row="ren-1"]')).toBeNull();
    expect(host.querySelector('[data-inbox-row="off-item"]')?.getAttribute("aria-selected")).toBe("true");
  });

  it("4. Memory renders 3 tabs (晨报 | 长期记忆 | 知识库), 3-in-1 dismissible sync banner, and removes MorningDock + duplicate views", async () => {
    expect(fs.existsSync(path.join(REPO_ROOT, "src/renderer/features/memory/morning/MorningDock.tsx"))).toBe(false);

    const memState: MemoryState = {
      startupContext: {
        content: "# 我是谁\n精简内容",
        fullContent: "# 我是谁\n完整内容",
        charCount: 12,
      },
      history: [
        { changeId: "c1", createdAt: "2026-12-11T08:00:00.000Z", by: "user", summary: "更新了我是谁规则", paths: ["我是谁.md"], revertable: true },
        { changeId: "c2", createdAt: "2026-12-11T07:00:00.000Z", by: "daily-summary", summary: "例行同步每日总结", paths: ["每日总结/2026-12-11.md"], revertable: true },
      ],
      kbSyncStatus: {
        healthy: false,
        state: "fetch_failed",
        summary: "far primary unreachable",
        writeMode: "read-only",
        dirtyCount: 0,
        aheadCount: 0,
        behindCount: 0,
        primary: {
          reachable: false,
          offlineSinceAt: "2026-12-11T05:00:00.000Z",
          lastContactAt: "2026-12-11T05:00:00.000Z",
        },
      },
    } as unknown as MemoryState;

    const report: MorningReport = {
      date: "2026-12-11",
      relPath: "总览.md",
      summaryLines: ["## 今日重点", "- 双端健康在线"],
      pendingDecisions: [],
      changes: [
        {
          entryId: "e1",
          category: "whoami",
          categoryLabel: "我是谁",
          relPath: "我是谁.md",
          section: "沟通规则",
          kind: "added",
          summary: "新增自明性原则",
          beforeLines: [],
          afterLines: ["- 汇报具备自明性"],
          contextBefore: [],
          contextAfter: [],
          sourceType: "syn",
          sourceRef: "s1",
          timestamp: at,
          currentFileHash: "h1",
          requiresGavel: false,
          reverted: false,
          canUndo: true,
        },
      ],
      pendingProposals: [],
    };

    vi.spyOn(wb, "loadMemoryState").mockResolvedValue(memState);
    vi.spyOn(wb, "getMorningReport").mockResolvedValue(report);
    vi.spyOn(wb, "listKbShelves").mockResolvedValue([
      { name: "置顶精华", docs: [{ relPath: "总览.md", title: "总览", shelf: "置顶精华", updatedAt: at, sizeBytes: 20 }] },
    ]);
    vi.spyOn(wb, "readKbDoc").mockResolvedValue({
      relPath: "总览.md",
      title: "总览",
      shelf: "置顶精华",
      updatedAt: at,
      sizeBytes: 20,
      content: "# 总览\n测试内容",
    });

    await renderEl(h(MemoryView, { askWithDoc: vi.fn() }));
    await flush();

    // Exactly 3 top-level tabs: 晨报 | 长期记忆 | 知识库
    const subBarBtns = Array.from(host.querySelectorAll('[data-testid="page-sub-bar"] button[aria-pressed]')).map((b) =>
      b.textContent?.trim(),
    );
    expect(subBarBtns).toEqual(["晨报", "长期记忆", "知识库"]);

    // Single hoisted 3-in-1 sync banner with working dismiss × button
    const banners = host.querySelectorAll('[data-testid="kb-sync-alert"]');
    expect(banners.length).toBe(1);
    const dismissBtn = banners[0].querySelector<HTMLButtonElement>('[data-testid="alert-banner-dismiss"]')!;
    expect(dismissBtn).toBeTruthy();
    await act(async () => {
      dismissBtn.click();
    });
    expect(host.querySelectorAll('[data-testid="kb-sync-alert"]').length).toBe(0);

    // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
    // 旧预期：Morning tab 展示「今日总览 | 项目 (1) | 情报」三切页与左右分栏 morning-overview-left/right
    // 新预期：一页纸早报（无 MorningDock、无旧三切页条），1 行报头在变动 >0 时显「记忆变动 (1)」胶囊，0 待批项展示安静日卡片
    expect(host.querySelector('[data-testid="morning-dock"]')).toBeNull();
    expect(host.querySelector('[data-testid="morning-briefing-view"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="morning-masthead"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="morning-memory-changes-pill"]')?.textContent).toContain("记忆变动 (1)");
    expect(host.querySelector('[data-testid="morning-quiet-day-card"]')).toBeTruthy();
    const morningTabs = Array.from(host.querySelectorAll('[data-testid="morning-briefing-view"] header button[aria-pressed]')).map(
      (b) => b.textContent?.trim(),
    );
    expect(morningTabs).toEqual([]);

    // Switch to 长期记忆 tab -> no static migration card, only 2-way filter (核心结论 | 全部含同步)
    const memTabBtn = Array.from(host.querySelectorAll('[data-testid="page-sub-bar"] button')).find(
      (b) => b.textContent?.trim() === "长期记忆",
    ) as HTMLButtonElement;
    await act(async () => {
      memTabBtn.click();
    });
    await flush();

    expect(host.textContent).not.toContain("不再维护第二份想法台账");
    expect(host.querySelector('[data-testid="memory-history-filter-core"]')?.textContent).toContain("核心结论");
    expect(host.querySelector('[data-testid="memory-history-filter-all"]')?.textContent).toContain("全部含同步");
    expect(host.querySelector('[data-testid="memory-history-filter-sync"]')).toBeNull();
    expect(host.querySelector('[data-testid="memory-history-filter-backup"]')).toBeNull();

    // Switch to 知识库 tab -> persists tab state too
    const kbTabBtn = Array.from(host.querySelectorAll('[data-testid="page-sub-bar"] button')).find(
      (b) => b.textContent?.trim() === "知识库",
    ) as HTMLButtonElement;
    await act(async () => {
      kbTabBtn.click();
    });
    await flush();
    expect(localStorage.getItem("syn-ui:memory-tab")).toBe("kb");
  });

  it("5. Knowledge Base DocumentReader supports dismissible kb-hit-banner and full-height split-screen Markdown editor with ⌘S", async () => {
    const requestMock = vi.fn().mockImplementation(async (url: string, _schema: unknown, init?: RequestInit) => {
      if (init?.method === "POST") {
        return {
          relPath: "总览.md",
          title: "总览",
          shelf: "置顶精华",
          updatedAt: at,
          sizeBytes: 30,
          content: "# 总览\n已保存的新内容",
          fileHash: "hash-2",
        };
      }
      return {
        relPath: "总览.md",
        title: "总览",
        shelf: "置顶精华",
        updatedAt: at,
        sizeBytes: 24,
        content: "# 总览\n定位关键词 自明性 所在行",
        fileHash: "hash-1",
      };
    });
    vi.spyOn(wb, "governanceClient").mockReturnValue({ request: requestMock } as unknown as ReturnType<typeof wb.governanceClient>);

    const doc: KbDoc & { fileHash?: string } = {
      relPath: "总览.md",
      title: "总览",
      shelf: "置顶精华",
      updatedAt: at,
      sizeBytes: 24,
      content: "# 总览\n定位关键词 自明性 所在行",
      fileHash: "hash-1",
    };

    const onSaved = vi.fn();
    await renderEl(
      h(DocumentReader, {
        doc,
        nodeId: "n-frontend",
        ask: vi.fn().mockResolvedValue(undefined),
        highlight: { line: 2, query: "自明性", snippet: "定位关键词 自明性 所在行", seq: 1 },
        onSaved,
      }),
    );

    // Hit banner & highlight mark present, and × close button dismisses both
    expect(host.querySelector('[data-testid="kb-hit-banner"]')).toBeTruthy();
    expect(host.querySelector("mark[data-kb-highlight]")).toBeTruthy();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="kb-hit-dismiss-btn"]')?.click();
    });
    expect(host.querySelector('[data-testid="kb-hit-banner"]')).toBeNull();
    expect(host.querySelector("mark[data-kb-highlight]")).toBeNull();

    // Enter full-height editor and switch to 分屏预览
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="kb-doc-edit-btn"]')?.click();
    });
    await flush();

    expect(host.querySelector('[data-testid="kb-full-editor"]')).toBeTruthy();
    const splitBtn = Array.from(host.querySelectorAll('[data-testid="kb-full-editor"] button')).find(
      (b) => b.textContent?.trim() === "分屏预览",
    ) as HTMLButtonElement;
    await act(async () => {
      splitBtn.click();
    });
    expect(host.querySelector('[data-testid="kb-doc-split-preview"]')).toBeTruthy();

    // Edit text and save with ⌘S
    const editor = host.querySelector<HTMLTextAreaElement>('[data-testid="kb-doc-editor"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(editor, "# 总览\n已保存的新内容");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="kb-doc-split-preview"]')?.textContent).toContain("已保存的新内容");

    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true }));
    });
    await flush();

    expect(requestMock).toHaveBeenCalledWith(
      "/api/kb/doc",
      expect.anything(),
      expect.objectContaining({ method: "POST" }),
    );
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("6. MorningBriefingView removes legacy sub-view tabs and persists scroll state", async () => {
    const report: MorningReport = {
      date: "2026-12-11",
      relPath: "总览.md",
      summaryLines: ["## 重点", "- 17/17 健康"],
      pendingDecisions: [],
      changes: [],
      pendingProposals: [],
    };
    await renderEl(h(MorningBriefingView, { nodeId: "n-frontend", report, reload: vi.fn() }));
    // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
    // 旧预期：暴露 3 个子视图切页并持久化 syn-ui:morning-view="intel"
    // 新预期：旧版子视图切页条（overview/intel/ledger/decisions）全部物理移除，通过 morningSessionStore 持久化滚动位置
    expect(host.querySelectorAll("header button[aria-pressed]").length).toBe(0);
    expect(host.querySelector('[data-testid="morning-view-intel"]')).toBeNull();
    expect(host.querySelector('[data-testid="morning-view-ledger"]')).toBeNull();
    expect(host.querySelector('[data-testid="morning-view-decisions"]')).toBeNull();
    expect(host.querySelector('[data-testid="morning-memory-changes-pill"]')).toBeNull();
    const scroller = host.querySelector<HTMLDivElement>('[data-testid="morning-briefing-view"] > div.overflow-y-auto')!;
    await act(async () => {
      scroller.scrollTop = 210;
      scroller.dispatchEvent(new Event("scroll"));
    });
    expect(useMorningSessionStore.getState().sessionsByReportKey["n-frontend:2026-12-11"]?.scrollTop).toBe(210);
  });

  it("7. MemoryPanel persists collapsed and filter state via useUiPersistedState", async () => {
    const memState: MemoryState = {
      startupContext: { content: "精简", fullContent: "全文", charCount: 2 },
      history: [
        { changeId: "c1", createdAt: "2026-12-11T08:00:00.000Z", by: "user", summary: "核心变动", paths: ["我是谁.md"], revertable: true },
        { changeId: "c2", createdAt: "2026-12-11T07:00:00.000Z", by: "daily-summary", summary: "例行同步", paths: ["每日总结/a.md"], revertable: true },
      ],
    } as unknown as MemoryState;
    await renderEl(h(MemoryPanel, { nodeId: "n-frontend", state: memState, reload: vi.fn() }));

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="memory-history-filter-all"]')?.click();
    });
    expect(localStorage.getItem("syn-ui:memory-history-filter")).toBe("all");
    expect(host.querySelectorAll('[data-testid="memory-history-sidebar"] article').length).toBe(2);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="收起记忆变更"]')?.click();
    });
    expect(localStorage.getItem("syn-ui:memory-changes-collapsed")).toBe("true");
  });
});
