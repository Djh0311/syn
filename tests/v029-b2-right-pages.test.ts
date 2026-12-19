// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelSnapshot } from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { uiMetaEntry } from "../src/kernel/uiMetaStore";
import { metaSchema } from "../src/renderer/store/uiMetaClient";
import * as store from "../src/renderer/store/workbenchStore";
import * as nodeConn from "../src/renderer/store/nodeConnectionStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { FloatingActionCard } from "../src/renderer/widgets/AppShell/FloatingActionCard";
import { ERROR_ACTION_LABELS } from "../src/shared/errorEnvelope";
import { BrowserPanel } from "../src/renderer/widgets/BrowserPanel/BrowserPanel";
import { ThreadAccountSwitchRow } from "../src/renderer/widgets/AppShell/ThreadAccountSwitchRow";
import { QuotaContext } from "../src/renderer/widgets/AppShell/SidebarQuotaStrip";
import { FileDrawer } from "../src/renderer/widgets/FileDrawer";
import { BotsView } from "../src/renderer/features/bots/BotsView";
import { BotSidebarPane } from "../src/renderer/features/bots/BotSidebarPane";
import { ScheduleSidebarPane } from "../src/renderer/features/schedules/SchedulesView";
import { CapabilitiesView } from "../src/renderer/features/capabilities/CapabilitiesView";
import { RightPanelContext } from "../src/renderer/ui";
import { ensureTestStorage } from "./testStorage";

const nowIso = new Date().toISOString();
const twoHoursAgoIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
const times = { createdAt: nowIso, updatedAt: nowIso, lastActivityAt: twoHoursAgoIso };

function makeNode(
  nodeId: string,
  label: string,
  osKind: "mac" | "wsl" | "linux" | "win",
  extra: Partial<ReturnType<typeof KernelSnapshot.parse>> = {},
): store.NodeView {
  const snap = KernelSnapshot.parse({
    epoch: "e1",
    seq: 1,
    machine: { machineId: nodeId, hostname: nodeId, displayName: label, osKind },
    settings: { defaultAgent: "agy", defaultModel: "gemini-4-hydrogen-high", defaultPermissionMode: "ask" },
    entries: [
      {
        id: "agy",
        label: "AGY",
        command: "agy",
        installed: true,
        automationAllowed: true,
        capabilities: { nativeCompact: true, mcp: true, loadSession: true, cancel: true },
        models: [{ modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen High" }],
      },
      {
        id: "codex",
        label: "Codex",
        command: "codex",
        installed: true,
        automationAllowed: true,
        capabilities: { nativeCompact: true, mcp: true, loadSession: true, cancel: true },
        models: [{ modelId: "gpt-5.4", name: "GPT-5.4" }],
      },
    ],
    projects: [{ projectId: "p1", machineId: nodeId, name: "syn-v2", cwd: "/tmp/syn-v2", isSystem: false, ...times }],
    threads: [],
    bots: [],
    schedules: [],
    tools: [],
    terminals: [],
    pendingApprovals: [],
    notifications: [],
    touchedFilesByThread: {},
    ...extra,
  });
  return {
    config: { nodeId, label, baseUrl: `http://127.0.0.1:4100`, token: "tok", isLocal: osKind === "wsl" },
    status: "online",
    snapshot: snap,
  };
}

let host: HTMLDivElement;
let root: Root;

async function renderEl(el: React.ReactElement) {
  await act(async () => {
    root.render(el);
  });
}

async function clickEl(el: Element | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
}

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  clearResourceStore();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  store.useWorkbench.setState({ nodes: {}, selected: undefined, draftChat: undefined, draftBotChat: undefined });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  clearResourceStore();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("v0.2.9 B2 right dock, FileDrawer, BotsView, CapabilitiesView, and schema compat", () => {
  it("B2.4: FloatingActionCard has 4 buttons, dual collapse controls, 4-col quota rings, P0 blockers at bottom, and BrowserPanel", async () => {
    const toggle = vi.fn();
    const openRightMode = vi.fn();
    const onCollapsedChange = vi.fn();
    const sources = [
      { id: "agy", kind: "agent" as const, name: "AGY", health: "ok" as const, remainingPct: 80, pools: [], accounts: [] },
      { id: "codex", kind: "agent" as const, name: "Codex", health: "ok" as const, remainingPct: 70, pools: [], accounts: [] },
      { id: "claude", kind: "claude" as const, name: "Claude", health: "ok" as const, remainingPct: 90, pools: [], accounts: [] },
      { id: "cursor", kind: "lenny" as const, name: "Cursor", health: "ok" as const, remainingPct: 60, pools: [], accounts: [] },
      { id: "factory", kind: "lenny" as const, name: "Factory", health: "ok" as const, remainingPct: 50, pools: [], accounts: [] },
      { id: "devin", kind: "lenny" as const, name: "Devin", health: "ok" as const, remainingPct: 40, pools: [], accounts: [] },
      { id: "warp", kind: "lenny" as const, name: "Warp", health: "ok" as const, remainingPct: 95, pools: [], accounts: [] },
    ];

    await renderEl(
      h(
        QuotaContext.Provider,
        {
          value: {
            fallback: false,
            sources,
            onlineNodes: [],
            targetNode: undefined,
            busy: false,
            fetchError: "",
            stale: false,
            generatedAt: nowIso,
            fetchQuota: vi.fn(),
          },
        },
        h(
          RightPanelContext.Provider,
          {
            value: {
              open: true,
              toggle,
              rightMode: "browser",
              openRightMode,
              filesAvailable: true,
            },
          },
          h(FloatingActionCard, {
            panelExpanded: false,
            onCollapsedChange,
            p0Summary: { total: 2, threadErrors: 1, approvals: 1, gavels: 0, redRenewals: 0, items: [] },
            threadInfo: {
              nodeId: "n1",
              threadId: "t1",
              entryId: "agy",
              threadStatus: "idle",
              currentAccount: "alice@example.com",
              isDraft: false,
              touchedFiles: 1,
              onlineNodeCount: 1,
              totalNodeCount: 1,
            },
          }),
        ),
      ),
    );

    // 2026-12-16 #wave2-b 需求变更：旧预期顶排 4 钮为 files/bot/subagent/browser 且向下箭头(floating-drawer-toggle)开关右侧抽屉 → 本人新定顶排改为 files/bot/project/browser（「项目」占原子代理位），子代理移入向下箭头展开的“更多入口”(floating-more-entries-toggle)，抽屉改由再点当前激活顶排钮收起（出处：syn-evolution-2026-12-13.md#wave2-b）
    for (const id of ["files", "bot", "project", "browser"]) {
      expect(host.querySelector(`[data-testid="top-right-mode-${id}"]`)).toBeTruthy();
    }
    expect(host.querySelector('[data-testid="top-right-mode-subagent"]')).toBeNull();
    expect(host.querySelector('[data-testid="top-right-mode-kanban"]')).toBeNull();
    expect(host.querySelector('[data-testid="top-right-mode-history"]')).toBeNull();

    // More-entries toggle (down arrow) + card collapse control
    const moreToggle = host.querySelector<HTMLButtonElement>('[data-testid="floating-more-entries-toggle"]')!;
    const cardCollapse = host.querySelector<HTMLButtonElement>('[data-testid="floating-card-collapse-btn"]')!;
    expect(moreToggle).toBeTruthy();
    expect(cardCollapse).toBeTruthy();
    expect(moreToggle.getAttribute("aria-expanded")).toBe("false");
    const moreSvgCollapsed = moreToggle.querySelector("svg")!;
    expect(moreSvgCollapsed.getAttribute("class")).toContain("lucide-chevron-down");
    expect(moreSvgCollapsed.getAttribute("class")).not.toContain("rotate-180");
    await clickEl(moreToggle);
    expect(toggle).not.toHaveBeenCalled();
    expect(onCollapsedChange).not.toHaveBeenCalled();
    expect(moreToggle.getAttribute("aria-expanded")).toBe("true");
    expect(moreToggle.querySelector("svg")?.getAttribute("class")).toContain("rotate-180");
    expect(host.querySelector('[data-testid="floating-more-entries-row"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="top-right-mode-subagent"]')).toBeTruthy();
    // Clicking active top-row mode button triggers openRightMode (toggles/collapses drawer in App)
    await clickEl(host.querySelector<HTMLButtonElement>('[data-testid="top-right-mode-browser"]')!);
    expect(openRightMode).toHaveBeenCalledWith("browser");
    await clickEl(cardCollapse);
    expect(onCollapsedChange).toHaveBeenCalledWith(true);

    // P0 blockers bar is placed at the very bottom of the card content area
    const card = host.querySelector('[data-testid="floating-action-card"]')!;
    const bodyChildren = [...card.children[card.children.length - 1].children];
    expect(bodyChildren[bodyChildren.length - 1].getAttribute("data-testid")).toBe("floating-p0-blockers");

    // 4-per-row quota rings
    const ringsWrap = host.querySelector('[data-testid="floating-quota-rings"] .grid-cols-4');
    expect(ringsWrap).toBeTruthy();
    expect(host.querySelectorAll('[data-testid="floating-quota-ring"]')).toHaveLength(7);

    // 2026-12-16 #wave2-b 需求变更：旧预期 panelExpanded=true 时向下箭头旋转 180° → 本人新定向下箭头仅在“更多入口”展开或子代理模式激活时展开并旋转 180°（出处：syn-evolution-2026-12-13.md#wave2-b）
    await renderEl(
      h(
        RightPanelContext.Provider,
        {
          value: {
            open: true,
            toggle,
            rightMode: "subagent",
            openRightMode,
            filesAvailable: true,
          },
        },
        h(FloatingActionCard, { panelExpanded: true }),
      ),
    );
    const moreToggleExpanded = host.querySelector<HTMLButtonElement>('[data-testid="floating-more-entries-toggle"]')!;
    expect(moreToggleExpanded.getAttribute("aria-expanded")).toBe("true");
    const moreSvgExpanded = moreToggleExpanded.querySelector("svg")!;
    expect(moreSvgExpanded.getAttribute("class")).toContain("lucide-chevron-down");
    expect(moreSvgExpanded.getAttribute("class")).toContain("rotate-180");
    expect(host.querySelector('[data-testid="top-right-mode-subagent"]')?.getAttribute("aria-pressed")).toBe("true");

    // Production browser shows a preview outside Electron
    await renderEl(h(BrowserPanel, { active: true }));
    expect(host.textContent).toContain("内置多 Space 隔离浏览器");
    expect(host.textContent).toContain("非 Electron 预览模式");
  });

  it("B2.4: ThreadAccountSwitchRow shows only for persisted agy/codex/devin/lenny threads, switches via gateway API, and hides on claude/draft", async () => {
    // Hidden on claude and drafts
    await renderEl(
      h("div", null,
        h(ThreadAccountSwitchRow, { nodeId: "n1", threadId: "t1", entryId: "claude", threadStatus: "idle" }),
        h(ThreadAccountSwitchRow, { nodeId: "n1", threadId: "t3", entryId: "agy", isDraft: true, threadStatus: "idle" }),
        h(ThreadAccountSwitchRow, { nodeId: "n1", entryId: "agy", threadStatus: "idle" }),
      ),
    );
    expect(host.querySelector('[data-testid="thread-account-switch-row"]')).toBeNull();

    // Shown on persisted devin threads
    await renderEl(
      h(ThreadAccountSwitchRow, { nodeId: "n1", threadId: "t2", entryId: "devin", threadStatus: "idle", currentAccount: "user-alpha@example.test · OrgAlpha" }),
    );
    expect(host.querySelector('[data-testid="thread-account-switch-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="thread-current-account"]')?.textContent).toBe("us***a@example.test · OrgAlpha");

    // Disabled when running
    await renderEl(
      h(ThreadAccountSwitchRow, {
        nodeId: "n1",
        threadId: "t-agy",
        entryId: "agy",
        threadStatus: "running",
        currentAccount: "alice@example.com",
      }),
    );
    const runningBtn = host.querySelector<HTMLButtonElement>('[data-testid="thread-account-switch-btn"]')!;
    expect(runningBtn.disabled).toBe(true);
    expect(host.querySelector('[data-testid="thread-current-account"]')?.textContent).toBe("al***e@example.com");

    // Interactive switch on idle persisted AGY thread
    const agyNode = makeNode("n1", "WSL", "wsl", {
      threads: [
        {
          threadId: "t-agy",
          projectId: "p1",
          entryId: "agy",
          title: "老对话",
          status: "idle",
          archived: false,
          originKind: "user",
          queuedCount: 0,
          ...times,
        },
      ],
    });
    store.useWorkbench.setState({ nodes: { n1: agyNode } });

    const quotasSpy = vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({
      at: nowIso,
      machine: agyNode.snapshot!.machine,
      sources: [
        {
          id: "agy",
          canonicalBrandId: "agy",
          name: "AGY",
          kind: "agent",
          health: "ok",
          remainingPct: 80,
          pools: [],
          accounts: [
            { id: "alice@example.com", label: "alice@example.com", available: true, state: "ready", servablePct: 20, windows: [] },
            { id: "bob@example.com", label: "bob@example.com", available: true, state: "ready", servablePct: 92, windows: [] },
          ],
        },
      ],
    });
    const switchClientMethod = vi.fn().mockResolvedValue({
      thread: {
        ...agyNode.snapshot!.threads[0],
        lastRouteAttribution: { source: "agy", account: "bob@example.com", alias: null, why: null },
      },
      previousAccount: "alice@example.com",
      account: "bob@example.com",
      mode: "clean_session_bootstrap",
      bootstrapChars: 512,
    });
    vi.spyOn(nodeConn, "client").mockReturnValue({
      switchThreadAccount: switchClientMethod,
    } as unknown as RemoteKernelClient);
    const onSwitched = vi.fn();

    await renderEl(
      h(ThreadAccountSwitchRow, {
        nodeId: "n1",
        threadId: "t-agy",
        entryId: "agy",
        threadStatus: "idle",
        currentAccount: "alice@example.com",
        onSwitched,
      }),
    );

    await clickEl(host.querySelector('[data-testid="thread-account-switch-btn"]'));
    await vi.waitFor(() => expect(quotasSpy).toHaveBeenCalledWith("n1"));
    await vi.waitFor(() => expect(document.body.textContent).toContain("bo***b@example.com"));

    const bobItem = [...document.querySelectorAll('[role="menuitem"]')].find((b) =>
      b.textContent?.includes("bo***b@example.com"),
    );
    await clickEl(bobItem);
    await vi.waitFor(() =>
      expect(switchClientMethod).toHaveBeenCalledWith("t-agy", { account: "bob@example.com" }, undefined),
    );
    expect(onSwitched).toHaveBeenCalledWith("bob@example.com");
    expect(store.useWorkbench.getState().nodes.n1?.snapshot?.threads[0]?.lastRouteAttribution?.account).toBe("bob@example.com");
  });

  it("B2.4 FileDrawer: fuzzy search hits and real git status including deleted file diff without ENOENT", async () => {
    const node = makeNode("n1", "WSL", "wsl", {
      threads: [
        {
          threadId: "t1",
          projectId: "p1",
          entryId: "agy",
          title: "文件测试",
          status: "idle",
          archived: false,
          originKind: "user",
          queuedCount: 0,
          ...times,
        },
      ],
    });
    vi.spyOn(store, "loadProjectFiles").mockResolvedValue({ dir: "", entries: [{ name: "README.md", relPath: "README.md", isDir: false, sizeBytes: 120 }] });
    const searchSpy = vi.spyOn(store, "searchProjectFiles").mockResolvedValue({
      query: "FloatingActionCard",
      truncated: false,
      matches: [{ relPath: "src/renderer/components/FloatingActionCard.tsx", name: "FloatingActionCard.tsx", dir: "src/renderer/components", sizeBytes: 4096, score: 100 }],
    });
    const gitStatusSpy = vi.spyOn(store, "loadProjectGitStatus").mockResolvedValue({
      isGitRepo: true,
      cwd: "/tmp/syn-v2",
      branch: "w/b2-right-pages",
      truncated: false,
      files: [
        { relPath: "src/renderer/App.tsx", status: "M", staged: false, unstaged: true },
        { relPath: "src/renderer/components/SessionHistoryDrawer.tsx", status: "D", staged: true, unstaged: false },
      ],
    });
    const previewSpy = vi.spyOn(store, "loadFilePreview").mockResolvedValue({
      relPath: "src/renderer/components/FloatingActionCard.tsx",
      kind: "text",
      sizeBytes: 4096,
      contentText: "export function FloatingActionCard() {}",
      truncated: false,
      mimeType: "text/plain",
    });
    const diffSpy = vi.spyOn(store, "loadFileDiff").mockResolvedValue({
      relPath: "src/renderer/components/SessionHistoryDrawer.tsx",
      isGitRepo: true,
      hasDiff: true,
      unifiedDiff: "--- a/src/renderer/components/SessionHistoryDrawer.tsx\n+++ /dev/null\n@@ -1 +0,0 @@\n-export function SessionHistoryDrawer() {}",
      truncated: false,
      lines: [{ kind: "del", oldLine: 1, newLine: null, text: "export function SessionHistoryDrawer() {}" }],
    });

    await renderEl(h(FileDrawer, { node, thread: node.snapshot!.threads[0] }));
    await vi.waitFor(() => expect(gitStatusSpy).toHaveBeenCalled());

    // Fuzzy search
    vi.useFakeTimers();
    const input = host.querySelector<HTMLInputElement>('input[aria-label="项目相对路径"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "FloatingActionCard");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    vi.useRealTimers();
    await vi.waitFor(() => expect(searchSpy).toHaveBeenCalled());
    const hitBtn = host.querySelector('[data-search-file="src/renderer/components/FloatingActionCard.tsx"]')!;
    expect(hitBtn.textContent).toContain("FloatingActionCard.tsx");
    expect(hitBtn.textContent).toContain("src/renderer/components");
    await clickEl(hitBtn);
    await vi.waitFor(() => expect(previewSpy).toHaveBeenCalledWith("n1", "p1", "src/renderer/components/FloatingActionCard.tsx", expect.any(AbortSignal), undefined));
    await clickEl([...host.querySelectorAll("button")].find((b) => b.textContent?.includes("返回")));

    // Switch to changes tab & open deleted file diff without calling loadFilePreview (no ENOENT)
    await clickEl([...host.querySelectorAll("button")].find((b) => b.textContent?.includes("本轮改动")));
    expect(host.textContent).toContain("w/b2-right-pages");
    expect(host.querySelector('[data-testid="git-status-list"]')?.textContent).toContain("src/renderer/App.tsx");
    expect(host.querySelector('[data-git-status="D"]')).toBeTruthy();

    previewSpy.mockClear();
    await clickEl(host.querySelector('[data-git-changed="src/renderer/components/SessionHistoryDrawer.tsx"]'));
    await vi.waitFor(() => expect(diffSpy).toHaveBeenCalledWith("n1", "p1", "src/renderer/components/SessionHistoryDrawer.tsx", expect.any(AbortSignal), undefined));
    expect(previewSpy).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("ENOENT");
    expect(host.querySelector('[data-testid="file-diff-view"]')?.textContent).toContain("SessionHistoryDrawer");
  });

  it("B2.5 BotsView: 全部/Mac/WSL filter, Mira 2-line rows, and clean vendor icons", async () => {
    const macNode = makeNode("mac-1", "MacBook Pro", "mac", {
      bots: [
        {
          botId: "b-mac",
          name: "Mac 巡检助手",
          mode: "persistent",
          entryId: "agy",
          modelId: "gemini-4-hydrogen-high",
          allowedCommands: [],
          maxNativeCompacts: 1,
          compactTriggerRatio: 0.7,
          postCompactRolloverRatio: 0.5,
          fallbackRolloverRatio: 0.8,
          recipeFile: "b-mac.md",
          nativeCompactCount: 0,
          status: "idle",
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
    });
    const wslNode = makeNode("wsl-1", "WSL 主力机", "wsl", {
      bots: [
        {
          botId: "b-wsl",
          name: "WSL 代码审查",
          mode: "oneshot",
          entryId: "codex",
          modelId: "gpt-5.4",
          allowedCommands: [],
          maxNativeCompacts: 1,
          compactTriggerRatio: 0.7,
          postCompactRolloverRatio: 0.5,
          fallbackRolloverRatio: 0.8,
          recipeFile: "b-wsl.md",
          nativeCompactCount: 0,
          status: "idle",
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
    });
    store.useWorkbench.setState({ nodes: { "mac-1": macNode, "wsl-1": wslNode } });

    await renderEl(h(BotsView));
    expect(host.textContent).toContain("全部");
    expect(host.textContent).toContain("Mac");
    expect(host.textContent).toContain("WSL");
    expect(host.querySelectorAll('[data-testid="bots-view-row"]')).toHaveLength(2);
    expect(host.querySelector('[data-brand-icon="agy"]')).toBeTruthy();
    expect(host.querySelector('[data-brand-icon="openai"]')).toBeTruthy();

    await clickEl([...host.querySelectorAll("button")].find((b) => b.textContent === "Mac"));
    expect(host.querySelectorAll('[data-testid="bots-view-row"]')).toHaveLength(1);
    expect(host.textContent).toContain("Mac 巡检助手");
    expect(host.textContent).not.toContain("WSL 代码审查");

    await clickEl([...host.querySelectorAll("button")].find((b) => b.textContent === "WSL"));
    expect(host.querySelectorAll('[data-testid="bots-view-row"]')).toHaveLength(1);
    expect(host.textContent).toContain("WSL 代码审查");
    expect(host.textContent).not.toContain("Mac 巡检助手");
  });

  it("B2.6 CapabilitiesView: underline tabs, 手动添加 ▾ menu, 2-col 核心内置 cards, 3-col MCP/Toolbox cards, and kanbanColumn schema compat", async () => {
    const node = makeNode("n1", "WSL", "wsl", {
      tools: [
        {
          toolId: "tool-1",
          name: "sync-docs",
          purpose: "同步知识库文档",
          kind: "oneshot",
          cwd: "/tmp/syn-v2",
          command: "echo ok",
          status: "stopped",
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
    });
    store.useWorkbench.setState({ nodes: { n1: node } });

    const mockClient = {
      listMcpConnectionRecords: vi.fn().mockResolvedValue([
        { id: "notion", name: "notion", transport: "sse", managedBy: "gateway", enabled: true, status: "connected", toolCount: 8 },
        { id: "github", name: "github", transport: "stdio", managedBy: "gateway", enabled: true, status: "connected", toolCount: 15 },
      ]),
      getMcpHubUrl: vi.fn().mockResolvedValue({ url: "http://127.0.0.1:3450/mcp/hub", running: true }),
      getWorkflows: vi.fn().mockResolvedValue({ docPath: "工作流.md", items: [] }),
      getRenewals: vi.fn().mockResolvedValue({ initialized: true, docPath: "续费.md", updatedAt: nowIso, summary: { monthlyFixedCny: 0, monthlyFixedUsd: 0, activeCreditUsd: 0, activeCreditCny: 0, redCount: 0, yellowCount: 0, greenCount: 0, missingP0Count: 0, totalCount: 0 }, redAlerts: [], yellowWindow: [], greenAudit: [], parseAnomalies: [], items: [] }),
      gatewayRealtimeState: vi.fn().mockResolvedValue({ gatewayRunning: true, mcpRunning: true, sources: [], entries: [], modelPermissions: [] }),
      listCapabilityCatalog: vi.fn().mockResolvedValue({ localMachine: "n1", summary: { total: 0, availableCount: 0, mutatingCount: 0 }, items: [], warnings: [] }),
    } as unknown as RemoteKernelClient;
    vi.spyOn(nodeConn, "client").mockReturnValue(mockClient);
    vi.spyOn(store, "governanceClient").mockReturnValue(mockClient);

    await renderEl(
      h(CapabilitiesView, {
        onNewChat: vi.fn(),
        openChat: vi.fn(),
        openMachines: vi.fn(),
        openTrash: vi.fn(),
      }),
    );

    // Underline tabs（2026-12-16 能力中心新增只读 Skill 标签页，旧：5 项无 capabilities-tab-skills → 新：6 项含 capabilities-tab-skills）
    const tabs = [...host.querySelectorAll('[data-testid="capabilities-tabs"] [role="tab"]')];
    expect(tabs.map((t) => t.getAttribute("data-testid"))).toEqual([
      "capabilities-tab-mcp",
      "capabilities-tab-workflows",
      "capabilities-tab-skills",
      "capabilities-tab-harness",
      "capabilities-tab-toolbox",
      "capabilities-tab-renewals",
    ]);

    // Stage 3: BuiltinCoreCapabilitiesGrid removed; Manus integrated into MCP knowledge group
    expect(host.querySelector('[data-testid="resource-builtin-grid"]')).toBeNull();
    expect(host.querySelector('[data-mcp-id="manus"]')).toBeTruthy();

    // 4-col compact MCP grid
    await vi.waitFor(() => expect(host.querySelectorAll('[data-testid="mcp-row"]').length).toBeGreaterThanOrEqual(2));
    const mcpGrid = host.querySelector('[data-testid="mcp-group-knowledge"] .grid')!;
    expect(mcpGrid.className).toContain("xl:grid-cols-4");

    // + 添加 MCP button opens modal
    const addMcpBtn = host.querySelector('[data-testid="mcp-add-btn"]')!;
    expect(addMcpBtn.textContent).toContain("添加 MCP");
    await clickEl(addMcpBtn);
    expect(document.querySelector('[role="dialog"][aria-label="添加外部 MCP 服务"]')).toBeTruthy();
    await clickEl(document.querySelector('button[aria-label="关闭"]'));

    // Switch to toolbox tab & check 2-col toolbox grid + add tool modal
    await clickEl(host.querySelector('[data-testid="capabilities-tab-toolbox"]'));
    await clickEl(host.querySelector('button[aria-label="添加工具"]') ?? [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("手动添加工具")));
    expect(document.querySelector('[role="dialog"]')).toBeTruthy();

    // Backward-compatible ui-meta.json kanbanColumn schema check
    expect(uiMetaEntry.parse({ pinned: true, unread: false, kanbanColumn: "doing" }).kanbanColumn).toBe("doing");
    expect(metaSchema.parse({ t1: { pinned: true, kanbanColumn: "done" } }).t1.kanbanColumn).toBe("done");
  });

  it("BotSidebarPane renders 全部/Mac/WSL filter, top bar without pl-7 + collapse btn, ModelVendorIcon, and two-line Mira rows", async () => {
    const macNode = makeNode("n-mac", "MacBook", "mac", {
      bots: [
        {
          botId: "b-mac",
          name: "Mac 巡检助手",
          entryId: "agy",
          modelId: "gemini-4-hydrogen-high",
          mode: "persistent",
          recipeFile: "mac.md",
          allowedCommands: [],
          maxNativeCompacts: 2,
          nativeCompactCount: 0,
          compactTriggerRatio: 0.6,
          postCompactRolloverRatio: 0.58,
          fallbackRolloverRatio: 0.65,
          status: "idle",
          activeThreadId: "t-mac-1",
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      threads: [
        {
          threadId: "t-mac-1",
          projectId: "p1",
          entryId: "agy",
          botId: "b-mac",
          originKind: "bot",
          title: "晨间巡检摘要",
          status: "idle",
          archived: false,
          queuedCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
          lastActivityAt: twoHoursAgoIso,
        },
      ],
    });
    const wslNode = makeNode("n-wsl", "WSL Ubuntu", "wsl", {
      schedules: [
        {
          scheduleId: "s-wsl",
          name: "夜间构建巡检",
          projectId: "p1",
          entryId: "codex",
          modelId: "gpt-5.4",
          cron: "0 2 * * *",
          cronText: "每天 02:00",
          prompt: "检查夜间测试失败原因",
          autoArchiveOnSuccess: true,
          enabled: true,
          lastRunAt: twoHoursAgoIso,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
    });
    store.useWorkbench.setState({ nodes: { "n-mac": macNode, "n-wsl": wslNode } });

    const onCollapse = vi.fn();
    await renderEl(
      h(BotSidebarPane, {
        mac: true,
        collapsed: false,
        onCollapse,
        onSelectBot: vi.fn(),
        onSelectSchedule: vi.fn(),
      }),
    );

    const topBar = host.querySelector('[data-testid="sidebar-top-bar"]')!;
    expect(topBar.className).not.toContain("pl-7");
    const collapseBtn = topBar.querySelector<HTMLButtonElement>('[data-testid="sidebar-collapse-btn"]')!;
    expect(collapseBtn).toBeTruthy();
    expect(collapseBtn.getAttribute("aria-label")).toBe("收起侧栏");
    await clickEl(collapseBtn);
    expect(onCollapse).toHaveBeenCalledTimes(1);

    // Top bar: single + 新建助手 action + collapse btn
    const newBotBtn = host.querySelector<HTMLButtonElement>('button[aria-label="新建助手"]')!;
    expect(newBotBtn).toBeTruthy();
    expect(newBotBtn.parentElement).toBe(topBar);
    expect(host.querySelector('button[aria-label="新建定时任务"]')).toBeNull();

    const filterGroup = host.querySelector('[data-testid="bot-sidebar-node-filter"]')!;
    expect([...filterGroup.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["全部", "WSL", "Mac"]);

    // Bot row: ModelVendorIcon + two-line preview (最近对话：...) + meta wrapper fades on hover/focus
    const botRow = host.querySelector('[data-bot-row="b-mac"]')!;
    expect(botRow.querySelector("svg")).toBeTruthy();
    expect(botRow.textContent).toContain("Mac 巡检助手");
    expect(botRow.textContent).toContain("最近对话：晨间巡检摘要");
    expect(botRow.querySelector("button")?.className).not.toContain("border-l-2");
    const botMeta = botRow.querySelector("[data-bot-row-meta]")!;
    expect(botMeta).toBeTruthy();
    expect(botMeta.className).toContain("group-hover/row:opacity-0");
    expect(botMeta.className).toContain("group-focus-within/row:opacity-0");
    expect(botMeta.textContent).toContain("MacBook");
    const botHoverActions = botRow.querySelector('button[aria-label="编辑助手 Mac 巡检助手"]')?.parentElement;
    expect(botHoverActions?.className).toContain("pointer-events-none");
    expect(botHoverActions?.className).toContain("group-hover/row:pointer-events-auto");

    // Filter switching on BotSidebarPane: Mac vs WSL vs 全部
    await clickEl([...filterGroup.querySelectorAll("button")].find((b) => b.textContent === "Mac"));
    expect(host.querySelector('[data-bot-row="b-mac"]')).toBeTruthy();
    await clickEl([...filterGroup.querySelectorAll("button")].find((b) => b.textContent === "WSL"));
    expect(host.querySelector('[data-bot-row="b-mac"]')).toBeNull();
    await clickEl([...filterGroup.querySelectorAll("button")].find((b) => b.textContent === "全部"));
    expect(host.querySelector('[data-bot-row="b-mac"]')).toBeTruthy();

    // ScheduleSidebarPane: top bar with 新建定时任务 + collapse btn, 全部/WSL/Mac filter, two-line schedule row
    await renderEl(
      h(ScheduleSidebarPane, {
        mac: true,
        collapsed: false,
        onCollapse,
        onSelectSchedule: vi.fn(),
      }),
    );
    const schedTopBar = host.querySelector('[data-testid="sidebar-top-bar"]')!;
    expect(schedTopBar.className).not.toContain("pl-7");
    const newSchedBtn = host.querySelector<HTMLButtonElement>('button[aria-label="新建定时任务"]')!;
    expect(newSchedBtn).toBeTruthy();
    expect(newSchedBtn.parentElement).toBe(schedTopBar);

    const schedFilterGroup = host.querySelector('[data-testid="schedule-sidebar-node-filter"]')!;
    expect([...schedFilterGroup.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["全部", "WSL", "Mac"]);

    const schedRow = host.querySelector('[data-schedule-row="n-wsl:s-wsl"]')!;
    expect(schedRow.querySelector("svg")).toBeTruthy();
    expect(schedRow.textContent).toContain("夜间构建巡检");
    expect(schedRow.textContent).toContain("已启用");
    expect(schedRow.textContent).toContain("每天 02:00 · 检查夜间测试失败原因");
    expect(schedRow.querySelector("button")?.className).not.toContain("border-l-2");
    const schedMeta = schedRow.querySelector("[data-schedule-row-meta]")!;
    expect(schedMeta).toBeTruthy();
    expect(schedMeta.className).toContain("group-hover/row:opacity-0");
    expect(schedMeta.className).toContain("group-focus-within/row:opacity-0");
    expect(schedMeta.textContent).toContain("已启用");
    expect(schedRow.textContent).toContain("WSL Ubuntu");

    await clickEl([...schedFilterGroup.querySelectorAll("button")].find((b) => b.textContent === "Mac"));
    expect(host.querySelector('[data-schedule-row="n-wsl:s-wsl"]')).toBeNull();

    await clickEl([...schedFilterGroup.querySelectorAll("button")].find((b) => b.textContent === "WSL"));
    expect(host.querySelector('[data-schedule-row="n-wsl:s-wsl"]')).toBeTruthy();

    await clickEl([...schedFilterGroup.querySelectorAll("button")].find((b) => b.textContent === "全部"));
    expect(host.querySelector('[data-schedule-row="n-wsl:s-wsl"]')).toBeTruthy();
  });

  it("P2 regression: collapsed FloatingActionCard is immediately visible with valid numeric left/top before async bounds measurement, and ERROR_ACTION_LABELS.inspect has no dangling copy", async () => {
    // Hold requestAnimationFrame so async bounds measurement has NOT resolved on first paint
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
    const cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    try {
      await renderEl(h(FloatingActionCard, { collapsed: true }));
      const pill = host.querySelector<HTMLButtonElement>('button[data-testid="floating-action-card"][aria-expanded="false"]')!;
      expect(pill).toBeTruthy();
      expect(pill.style.visibility).not.toBe("hidden");
      expect(pill.style.left).toMatch(/^\d+(\.\d+)?px$/);
      expect(pill.style.top).toMatch(/^\d+(\.\d+)?px$/);
      expect(Number.isFinite(Number.parseFloat(pill.style.left))).toBe(true);
      expect(Number.isFinite(Number.parseFloat(pill.style.top))).toBe(true);
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }

    expect(ERROR_ACTION_LABELS.inspect.trim().length).toBeGreaterThan(0);
    expect(ERROR_ACTION_LABELS.inspect).not.toContain("上方脱敏原文");
  });
});
