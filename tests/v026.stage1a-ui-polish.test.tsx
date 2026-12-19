// @vitest-environment happy-dom
import { act, createElement as h, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelSnapshot, type QuotaSource, type TranscriptItem } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { ChatTranscript } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import { FloatingQuotaRings, QuotaProvider } from "../src/renderer/widgets/AppShell/SidebarQuotaStrip";
import { visibleQuotaSources } from "../src/renderer/store/quotaDisplay";
import { BotDraftChatView, ChatView } from "../src/renderer/features/chat/ChatView";
import { BotShortcut } from "../src/renderer/widgets/AppShell/BotShortcut";
import { RightPanelContext } from "../src/renderer/ui";
import { ensureTestStorage } from "./testStorage";
import { clearResourceStore } from "../src/renderer/store/resourceStore";

const at = "2026-12-04T10:00:00.000Z";
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };
const machine = { machineId: "n1", hostname: "host", displayName: "本机", osKind: "linux" as const };
const config = { nodeId: "n1", label: "本机", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true };

const entries = [
  {
    id: "claude",
    label: "Claude",
    command: "claude",
    installed: true,
    automationAllowed: true,
    authState: "ready" as const,
    models: [{ modelId: "claude-sonnet", name: "Claude Sonnet" }],
    capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
  },
  {
    id: "agy",
    label: "AGY",
    command: "agy",
    installed: true,
    automationAllowed: true,
    models: [{ modelId: "gemini-pro-orchestrator-neon", name: "Gemini Pro" }],
    capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
  },
];

function bot(overrides: Record<string, unknown> = {}) {
  return {
    botId: "b1",
    name: "总控助理",
    mode: "persistent" as const,
    entryId: "claude",
    modelId: "claude-sonnet",
    recipeFile: "recipes/b1.md",
    allowedCommands: [],
    maxNativeCompacts: 2,
    nativeCompactCount: 0,
    compactTriggerRatio: 0.85,
    postCompactRolloverRatio: 0.8,
    fallbackRolloverRatio: 0.85,
    activeThreadId: "bt",
    previousThreadId: null,
    status: "error" as const,
    lastError: "模型目录读取失败",
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

function snapshot(overrides: Record<string, unknown> = {}) {
  return KernelSnapshot.parse({
    epoch: "e1",
    seq: 1,
    machine,
    entries,
    projects: [
      { projectId: "sys", machineId: "n1", name: "机器人内部会话", cwd: "/tmp/sys", isSystem: true, ...times },
      { projectId: "p1", machineId: "n1", name: "项目", cwd: "/tmp/p1", ...times },
    ],
    threads: [
      { threadId: "bt", title: "机器人会话", projectId: "sys", entryId: "claude", modelId: "claude-sonnet", status: "idle", archived: false, originKind: "bot", originId: "b1", botId: "b1", ...times },
    ],
    bots: [bot()],
    schedules: [],
    pendingApprovals: [],
    touchedFilesByThread: {},
    ...overrides,
  });
}

function nodeWith(snap: KernelSnapshot): store.NodeView {
  return { config, status: "online", snapshot: snap };
}

let root: Root;
let host: HTMLDivElement;
const initial = store.useWorkbench.getState();

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  clearResourceStore();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  vi.spyOn(store, "getWorkflows").mockResolvedValue({ items: [] } as never);
  vi.spyOn(store, "loadBotThreadDetail").mockResolvedValue(undefined as never);
  vi.spyOn(store, "governanceClient").mockReturnValue({
    getQueuedMessages: async () => [],
    listMcpConnectionRecords: async () => [],
  } as never);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  store.useWorkbench.setState(initial, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(el: ReactNode) {
  await act(async () => root.render(el));
  await act(async () => Promise.resolve());
}
const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => (el as HTMLElement).click());
  await act(async () => Promise.resolve());
};
const rightPanelValue = { open: false, toggle: vi.fn(), rightMode: "bot" as const, openRightMode: vi.fn(), filesAvailable: false };

describe("v026 stage1a UI polish closure", () => {
  it("ChatTranscript avoids nested markdown, separates process visually, and preserves final footer/actions", async () => {
    const items: TranscriptItem[] = [
      { type: "user", threadId: "t", itemId: "u1", text: "请修复", createdAt: at },
      { type: "tool_call", threadId: "t", itemId: "tc1", toolCallId: "c1", title: "读取文件", status: "completed", createdAt: at } as never,
      {
        type: "assistant",
        threadId: "t",
        itemId: "a1",
        text: "第一段\n\n第二段",
        contentBlocks: [{ type: "text", text: "第一段" }, { type: "text", text: "第二段" }],
        status: "completed",
        createdAt: at,
        durationMs: 1200,
        turnUsage: { usageStatus: "measured", totalTokens: 128, durationMs: 1200 } as never,
      },
    ];
    await render(h(ChatTranscript, { items, onFork: vi.fn() }));

    expect(document.querySelector('[data-assistant-blocks="true"]')?.classList.contains("markdown")).toBe(false);
    expect(document.querySelector(".markdown .markdown")).toBeNull();
    const process = document.querySelector<HTMLElement>("[data-chat-process]")!;
    expect(process).toBeTruthy();
    for (const cls of ["rounded-xl", "border-border/75", "bg-card/85", "dark:bg-card/60", "dark:border-white/10"]) {
      expect(process.className, cls).toContain(cls);
    }
    const footerRow = document.querySelector('[data-testid="assistant-footer-row"]')!;
    expect(footerRow.querySelector('[data-testid="reply-footer-meta"]')).toBeTruthy();
    expect(footerRow.querySelector('[aria-label="复制全文"]')).toBeTruthy();
    expect(footerRow.querySelector('[aria-label="从此处分叉"]')).toBeTruthy();
  });

  it("quota rings distinguish unread, expired-login unread, zero and full concentric rings", async () => {
    const snap = snapshot();
    store.useWorkbench.setState({ nodes: { n1: nodeWith(snap) }, selected: { nodeId: "n1", threadId: "bt" } });
    const account = (state: string) => ({ id: state, label: state, state, available: state === "ready", windows: [] });
    const source = (id: string, health: string, pct: number | null, extra: Partial<QuotaSource> = {}) => ({
      id,
      name: id,
      kind: id === "claude" ? "claude" : "lenny",
      health,
      remainingPct: pct,
      pools: [],
      accounts: [account(health === "needsLogin" ? "needsLogin" : pct === null ? "unknown" : pct === 0 ? "exhausted" : "ready")],
      summaryWindows: [{ id: id + "-window", label: "额度", leftPct: pct, resetExpired: false }],
      ...extra,
    }) as QuotaSource;
    const quotas = {
      at,
      machine,
      sources: [
        source("claude", "ok", 100, {
          summaryWindows: [
            { id: "five_hour", label: "5 小时", leftPct: 100, resetExpired: false },
            { id: "seven_day", label: "7 天", leftPct: 100, resetExpired: false },
          ],
        }),
        source("cursor", "needsLogin", null),
        source("warp", "exhausted", 0),
        source("factory", "unknown", null),
      ],
    };
    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue(quotas as never);
    await render(h(QuotaProvider, null, h(FloatingQuotaRings)));
    await act(async () => Promise.resolve());

    const claude = document.querySelector('[data-testid="floating-quota-ring"][data-source="claude"]')!;
    const claudeArcs = [...claude.querySelectorAll('circle[pathLength="100"]')];
    expect(claudeArcs).toHaveLength(2);
    expect(claudeArcs.map((c) => c.getAttribute("strokeLinecap") ?? c.getAttribute("stroke-linecap"))).toEqual(["butt", "butt"]);
    expect(claudeArcs[0].getAttribute("strokeWidth") ?? claudeArcs[0].getAttribute("stroke-width")).toBe("2.7");
    expect(claudeArcs[1].getAttribute("strokeWidth") ?? claudeArcs[1].getAttribute("stroke-width")).toBe("2.2");
    expect(claudeArcs[1].getAttribute("class")).toContain("stroke-foreground/55");

    const expired = document.querySelector('[data-testid="floating-quota-ring"][data-source="cursor"]')!;
    expect(expired.querySelector("circle")?.getAttribute("class")).toContain("stroke-warn/45");
    const zero = document.querySelector('[data-testid="floating-quota-ring"][data-source="warp"]')!;
    expect(zero.querySelector("circle")?.getAttribute("class")).toContain("stroke-destructive/35");
    expect(zero.querySelector('circle[pathLength="100"]')?.getAttribute("strokeDasharray") ?? zero.querySelector('circle[pathLength="100"]')?.getAttribute("stroke-dasharray")).toBe("1.5 100");
    const unread = document.querySelector('[data-testid="floating-quota-ring"][data-source="factory"]')!;
    expect(unread.querySelector("circle")?.getAttribute("class")).toContain("stroke-foreground/25");
    expect(unread.querySelector("circle")?.getAttribute("class")).toContain("dark:stroke-foreground/30");
    expect(unread.querySelector('circle[pathLength="100"]')).toBeNull();
  });

  it("hides only dead stopped Claude quota sources while preserving live or logged-in Claude", () => {
    const dead = {
      id: "claude", name: "Claude", kind: "claude", health: "paused", accounts: [], pools: [], summaryWindows: [],
    };
    const live = {
      ...dead, health: "unknown",
      summaryWindows: [{ id: "five_hour", label: "5 小时", leftPct: 80 }],
    };
    const loggedIn = {
      ...dead, health: "ok", accounts: [{ state: "ready", windows: [] }],
    };
    expect(visibleQuotaSources([dead]).sources).toHaveLength(0);
    expect(visibleQuotaSources([dead]).hiddenSources).toEqual(["Claude"]);
    expect(visibleQuotaSources([live]).sources).toHaveLength(1);
    expect(visibleQuotaSources([loggedIn]).sources).toHaveLength(1);
  });

  it("BotDraftChatView and main ChatView expose calm bot recovery and stopped-Claude copy", async () => {
    const snap = snapshot();
    const node = nodeWith(snap);
    store.useWorkbench.setState({ nodes: { n1: node }, selected: { nodeId: "n1", threadId: "bt" } });
    const refresh = vi.spyOn(store, "refreshModels").mockResolvedValue(entries[0] as never);
    const resetSpy = vi.fn(async () => bot({ activeThreadId: null, previousThreadId: null, status: "idle", lastError: null }));
    vi.spyOn(store, "governanceClient").mockReturnValue({ request: resetSpy } as never);

    await render(h(RightPanelContext.Provider, { value: rightPanelValue },
      h(BotDraftChatView, { draft: { nodeId: "n1", botId: "b1", text: "" } })));
    let recovery = document.querySelector('[data-testid="bot-error-recovery"]')!;
    expect(recovery.textContent).toContain("模型目录读取失败");
    expect(recovery.textContent).toContain("刷新模型");
    expect(recovery.textContent).toContain("新开会话");
    await click([...recovery.querySelectorAll("button")].find((b) => b.textContent === "刷新模型"));
    expect(refresh).toHaveBeenCalledWith("n1", "claude");
    await click([...recovery.querySelectorAll("button")].find((b) => b.textContent === "新开会话"));
    expect(resetSpy).toHaveBeenCalledWith(
      "/api/bots/b1/reset",
      expect.anything(),
      expect.objectContaining({ method: "POST", body: JSON.stringify({ clearPrevious: true }) }),
    );

    await render(h(RightPanelContext.Provider, { value: rightPanelValue },
      h(ChatView, { node, thread: snap.threads[0], drawer: false, toggleDrawer: vi.fn() })));
    recovery = document.querySelector('[data-testid="bot-error-recovery"]')!;
    expect(recovery.textContent).toContain("模型目录读取失败");
    expect(recovery.textContent).toContain("刷新模型");
    expect(recovery.textContent).toContain("新开会话");

    const loggedOutSnap = snapshot({
      entries: [{ ...entries[0], authState: "logged_out" }, entries[1]],
      bots: [bot({ status: "idle", lastError: null })],
    });
    const loggedOutNode = nodeWith(loggedOutSnap);
    await render(h(RightPanelContext.Provider, { value: rightPanelValue },
      h(ChatView, { node: loggedOutNode, thread: loggedOutSnap.threads[0], drawer: false, toggleDrawer: vi.fn() })));
    expect(document.body.textContent).toContain("Claude 官方订阅已停用（未登录），请切换其他模型或在终端重新登录");
    expect(document.body.textContent).not.toContain("Claude 还没登录，需要你本人在终端里登录一次");
  });

  it("BotShortcut blends into the right panel and serializes repeated model refreshes", async () => {
    const snap = snapshot();
    store.useWorkbench.setState({ nodes: { n1: nodeWith(snap) }, botItemsByThread: {} });
    let resolveRefresh!: (value: unknown) => void;
    const refresh = vi.spyOn(store, "refreshModels").mockImplementation(
      () => new Promise((resolve) => { resolveRefresh = resolve; }) as never,
    );
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await render(h(BotShortcut, { open: true, setOpen: vi.fn(), openFull: vi.fn(), fullHeight: true }));

    const panel = document.querySelector('[aria-label="机器人常驻面板"]')!;
    expect(panel.className).not.toContain("bg-sidebar");
    const toolbar = document.querySelector('[data-testid="bot-shortcut-toolbar"]')!;
    expect(toolbar.className).toContain("h-9");
    expect(toolbar.className).not.toContain("border-b");

    const refreshButton = [...document.querySelectorAll("button")].find((b) => b.textContent === "刷新模型")!;
    await act(async () => {
      for (let i = 0; i < 10; i++) refreshButton.click();
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveRefresh(entries[0]);
      await Promise.resolve();
    });
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });
});
