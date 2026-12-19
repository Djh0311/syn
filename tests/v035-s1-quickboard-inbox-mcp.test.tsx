// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as P from "../src/shared/protocol";
import type { ApiKeyProviderPublic } from "../src/shared/contracts/apiKeyProviders";
import * as store from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { summarizeP0BlockersMultiNode } from "../src/renderer/store/unifiedInbox";
import { ModelSwitchboardView } from "../src/renderer/features/usage/ModelSwitchboardView";
import { UnifiedAccountQuickBoard } from "../src/renderer/features/usage/UnifiedAccountQuickBoard";
import { UnifiedInboxPane } from "../src/renderer/features/todo/UnifiedInboxPane";
import { FloatingActionCard } from "../src/renderer/widgets/AppShell/FloatingActionCard";
import { LiveRoutingFeed } from "../src/renderer/features/usage/LiveRoutingFeed";
import { GatewayMcpRow, classifyMcpCategory } from "../src/renderer/features/capabilities/McpPanel";
import { ensureTestStorage } from "./testStorage";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

const nowIso = "2026-12-10T10:00:00.000Z";
const machine = { machineId: "m1", displayName: "主机 A", hostname: "node-a.example.test", osKind: "linux" as const };

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  clearResourceStore();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  clearResourceStore();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("v0.3.5 S1 ModelSwitchboard, QuickBoard, Inbox/FloatingCard, LiveRoutingFeed, and MCP Banner", () => {
  it("ModelSwitchboardView manages direct ACP entries (OpenCode/AGY/Codex, skipping lenny), per-vendor group enable, reset curated, and API Key userToggled", async () => {
    const opencodeEntry = {
      id: "opencode",
      label: "OpenCode",
      command: "opencode",
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [
        { modelId: "opencode/big-pickle-free", name: "Big Pickle (Free)", enabled: true },
        { modelId: "zhipu/glm-4.5", name: "GLM 4.5", vendor: "Zhipu", enabled: false },
        { modelId: "zhipu/glm-4.6", name: "GLM 4.6", vendor: "Zhipu", enabled: false },
      ],
    };
    const agyEntry = {
      id: "agy",
      label: "AGY",
      command: "agy",
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [{ modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", vendor: "Google", enabled: true }],
    };
    const lennyEntry = {
      id: "lenny",
      label: "Syn 网关",
      command: "lenny",
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [{ modelId: "lenny/claude-opus-5-5", name: "Claude Opus 5.5" }],
    };

    const providers: ApiKeyProviderPublic[] = [
      {
        providerId: "openrouter",
        displayName: "OpenRouter",
        baseUrl: "https://openrouter.ai/api/v1",
        enabled: true,
        hasApiKey: true,
        keyHint: "sk-o...99",
        models: [{ id: "deepseek/deepseek-r1", displayName: "DeepSeek R1", enabled: false }],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ];

    store.useWorkbench.setState({
      nodes: {
        n1: {
          config: { nodeId: "n1", label: "WSL", baseUrl: "http://100.64.0.1:4100", token: "tok", isLocal: true },
          status: "online",
          snapshot: {
            ...P.KernelSnapshot.parse({
              epoch: "e1",
              seq: 1,
              machine,
              entries: [],
              projects: [],
              threads: [],
              pendingApprovals: [],
              touchedFilesByThread: {},
            }),
            entries: [opencodeEntry, agyEntry, lennyEntry] as P.AcpEntryDescriptor[],
          },
        },
      },
    });

    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue({
      at: nowIso,
      machine,
      revision: "r1",
      canChange: true,
      canArrangeAccounts: true,
      claudeNote: "",
      routingLabels: {},
      affinityLabels: {},
      agy: { strategy: "", accounts: [] },
      codex: { strategy: "", accounts: [] },
      lenny: { routing: "", affinity: "session", groups: 0, multi: 0, mixed: false, sources: [] },
      models: [],
      mcpConnections: [],
    } as unknown as P.GatewayRoutingResponse);

    const invokeSpy = vi.spyOn(store, "invokeCapability").mockImplementation(async (_nid, cap, input = {}) => {
      if (cap === "gateway_apikey_providers_list") return { result: { providers }, idempotentReplay: false };
      if (cap === "entry_model_visibility_get") {
        return { result: { entries: { opencode: { overrides: { "zhipu/glm-4.5": false } } } }, idempotentReplay: false };
      }
      if (cap === "entry_model_visibility_update") {
        const body = input as { entryId: string; updates?: Array<{ modelId: string; enabled: boolean }>; resetToDefault?: boolean };
        const overrides = body.resetToDefault
          ? {}
          : Object.fromEntries((body.updates ?? []).map((u) => [u.modelId, u.enabled]));
        return { result: { ok: true, entryId: body.entryId, overrides }, idempotentReplay: false };
      }
      if (cap === "gateway_apikey_provider_upsert") {
        const p = input as { providerId: string; models?: ApiKeyProviderPublic["models"] };
        return { result: { provider: { ...providers[0], models: p.models ?? providers[0].models } }, idempotentReplay: false };
      }
      throw new Error(`Unexpected cap ${cap}`);
    });

    await act(async () => root.render(h(ModelSwitchboardView, { nodeId: "n1" })));
    await flush();

    // Direct entry tabs exist for opencode & agy, NOT lenny
    expect(host.querySelector('[data-testid="switchboard-source-entry:opencode"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="switchboard-source-entry:agy"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="switchboard-source-entry:lenny"]')).toBeNull();

    // Select OpenCode tab, then Zhipu vendor -> shows 0/2 and enables whole vendor via 本组全开
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="switchboard-source-entry:opencode"]')!.click());
    await flush();
    const zhipuBtn = host.querySelector<HTMLButtonElement>('[data-testid="switchboard-vendor-Zhipu"]')!;
    expect(zhipuBtn.textContent).toContain("0/2");
    await act(async () => zhipuBtn.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="switchboard-enable-group"]')!.click());
    await flush();
    expect(invokeSpy).toHaveBeenCalledWith("n1", "entry_model_visibility_update", {
      entryId: "opencode",
      updates: [
        { modelId: "zhipu/glm-4.5", enabled: true },
        { modelId: "zhipu/glm-4.6", enabled: true },
      ],
    });

    // Click 恢复默认精选
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="switchboard-reset-curated"]')!.click());
    await flush();
    expect(invokeSpy).toHaveBeenCalledWith("n1", "entry_model_visibility_update", {
      entryId: "opencode",
      resetModelIds: ["zhipu/glm-4.5", "zhipu/glm-4.6"],
    });

    // Toggle API Key model -> sets userToggled: true
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="switchboard-source-apikey:openrouter"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="switchboard-toggle-apikey:openrouter::deepseek/deepseek-r1"]')!.click());
    await flush();
    expect(invokeSpy).toHaveBeenCalledWith(
      "n1",
      "gateway_apikey_provider_upsert",
      expect.objectContaining({
        providerId: "openrouter",
        models: [expect.objectContaining({ id: "deepseek/deepseek-r1", enabled: true, userToggled: true })],
      }),
    );
  });

  it("UnifiedAccountQuickBoard filters poolRemoved, stopped, and state=off accounts and links OpenCode", async () => {
    const sources: P.QuotaSource[] = [
      {
        id: "agy",
        name: "AGY",
        kind: "agent",
        health: "ok",
        remainingPct: 80,
        bottleneckPct: 80,
        pools: [],
        accounts: [
          { id: "active@example.test", label: "Active", state: "ready", available: true, windows: [] },
          { id: "removed@example.test", label: "Removed", state: "ready", available: true, windows: [] },
          { id: "stopped@example.test", label: "Stopped", state: "ready", effectiveState: "stopped", available: false, windows: [] },
          { id: "off@example.test", label: "Off", state: "off", available: false, windows: [] },
        ],
      } as unknown as P.QuotaSource,
    ];
    const accounts = [
      { agent: "antigravity", email: "active@example.test", poolRemoved: false, canManage: true },
      { agent: "antigravity", email: "removed@example.test", poolRemoved: true, canManage: true },
    ] as never;

    const onSelectChannel = vi.fn();
    await act(async () =>
      root.render(h(UnifiedAccountQuickBoard, { sources, accounts, onSelectChannel })),
    );
    await flush();

    const rows = [...host.querySelectorAll('[data-testid="quick-board-channel-row"]')];
    expect(rows).toHaveLength(11);
    expect(rows.map((r) => r.getAttribute("data-channel"))).toEqual([
      "agy",
      "devin",
      "codex",
      "cursor",
      "factory",
      "warp",
      "claude",
      "opencode",
      "omp",
      "apikey",
      "pure-labor",
    ]);
    expect(rows.some(r => r.getAttribute("data-channel") === "omp")).toBe(true);
    expect(rows.some(r => r.getAttribute("data-channel") === "pure-labor")).toBe(true);
    const agyRow = rows.find((r) => r.getAttribute("data-channel") === "agy");
    expect(agyRow?.textContent).toContain("1 号");
    expect(host.textContent).toContain("OpenCode");
    expect(host.textContent).toContain("纯苦力池");
    expect(host.textContent).not.toContain("Hermes");
  });

  it("summarizeP0BlockersMultiNode honors loaded inbox ack/snooze and filters superseded persistent bot threads", () => {
    const oldBotThread = {
      threadId: "t-bot-old",
      projectId: "p1",
      entryId: "agy",
      botId: "bot-1",
      title: "旧助手报错",
      status: "error" as const,
      archived: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastActivityAt: nowIso,
    };
    const activeBotThread = {
      ...oldBotThread,
      threadId: "t-bot-new",
      title: "当前助手新会话",
      status: "idle" as const,
    };
    const userErrorThread = {
      ...oldBotThread,
      threadId: "t-user-err",
      botId: undefined,
      title: "用户对话报错",
    };

    const nodeEntry = {
      config: { nodeId: "n1", label: "WSL" },
      status: "online",
      snapshot: {
        threads: [oldBotThread, activeBotThread, userErrorThread] as never,
        bots: [{ botId: "bot-1", mode: "persistent", activeThreadId: "t-bot-new" }],
        pendingApprovals: [],
        pendingGavels: [],
      },
    };

    // 1. Before inbox loads, P0 summary never fabricates blockers from snapshot.threads; once /api/inbox arrives, superseded bot thread is filtered out while userErrorThread is kept
    const preInbox = summarizeP0BlockersMultiNode({
      primaryNodeId: "n1",
      nodes: [nodeEntry],
      slicesByNode: {},
    });
    expect(preInbox.threadErrors).toBe(0);
    expect(preInbox.items).toEqual([]);

    const liveInbox = summarizeP0BlockersMultiNode({
      primaryNodeId: "n1",
      nodes: [nodeEntry],
      slicesByNode: {
        n1: {
          inbox: {
            revision: "rev-0",
            generatedAt: nowIso,
            nodeId: "n1",
            items: [
              {
                id: "thread-error:n1:t-user-err",
                group: "blocked",
                sourceKind: "thread_error",
                sourceLabel: "报错",
                severity: "critical",
                title: "用户对话报错",
                summary: "失败",
                nodeId: "n1",
                timestamp: nowIso,
                payload: { kind: "thread_error", thread: userErrorThread as never },
              },
            ],
            counts: { total: 1, blocked: 1, decisions: 0, reminders: 0, critical: 1, warn: 0, info: 0 },
            sourceErrors: [],
          },
        },
      },
    });
    expect(liveInbox.threadErrors).toBe(1);
    expect(liveInbox.items.map((i) => i.threadId)).toEqual(["t-user-err"]);

    // 2. After inbox loads with userErrorThread acked (absent from inbox.items): P0 threadErrors drops to 0!
    const postAckInbox = summarizeP0BlockersMultiNode({
      primaryNodeId: "n1",
      nodes: [nodeEntry],
      slicesByNode: {
        n1: {
          inbox: {
            revision: "rev-1",
            generatedAt: nowIso,
            nodeId: "n1",
            items: [],
            counts: { total: 0, blocked: 0, decisions: 0, reminders: 0, critical: 0, warn: 0, info: 0 },
            sourceErrors: [],
          },
        },
      },
    });
    expect(postAckInbox.threadErrors).toBe(0);
    expect(postAckInbox.total).toBe(0);
  });

  it("UnifiedInboxPane ThreadErrorDetail archive-clears and FloatingActionCard dismisses non-gate P0 items only", async () => {
    const updateThreadSpy = vi.spyOn(store, "updateThread").mockResolvedValue({} as never);
    const ackNodeAlertSpy = vi.spyOn(store, "ackNodeAlert").mockResolvedValue({ ok: true } as never);
    const onJumpP0 = vi.fn();

    // Non-gate P0 item (only thread_error) -> shows dismiss button
    await act(async () =>
      root.render(
        h(FloatingActionCard, {
          onJumpP0,
          p0Summary: {
            total: 1,
            threadErrors: 1,
            approvals: 0,
            gavels: 0,
            redRenewals: 0,
            items: [{ id: "thread-error:n1:t-err", kind: "thread_error", title: "旧报错", nodeId: "n1", threadId: "t-err" }],
          },
        }),
      ),
    );
    await flush();

    const syncEvents: string[] = [];
    const syncListener = () => syncEvents.push("syn:inbox-sync");
    window.addEventListener("syn:inbox-sync", syncListener);

    const dismissBtn = host.querySelector<HTMLButtonElement>('[data-testid="floating-p0-dismiss-btn"]')!;
    expect(dismissBtn).toBeTruthy();
    expect(dismissBtn.title).toBe("忽略/归档当前非门禁报错提醒");
    await act(async () => dismissBtn.click());
    await flush();

    expect(onJumpP0).not.toHaveBeenCalled();
    expect(updateThreadSpy).toHaveBeenCalledWith("n1", "t-err", { archived: true });
    expect(ackNodeAlertSpy).toHaveBeenCalledWith("n1", "thread-error:n1:t-err");
    expect(syncEvents.length).toBeGreaterThanOrEqual(1);
    window.removeEventListener("syn:inbox-sync", syncListener);

    // Gate P0 item (approvals > 0) -> MUST NOT show dismiss button
    await act(async () =>
      root.render(
        h(FloatingActionCard, {
          onJumpP0,
          p0Summary: {
            total: 2,
            threadErrors: 1,
            approvals: 1,
            gavels: 0,
            redRenewals: 0,
            items: [
              { id: "thread-error:n1:t-err", kind: "thread_error", title: "旧报错", nodeId: "n1", threadId: "t-err" },
              { id: "approval:n1:a1", kind: "approval", title: "审批", nodeId: "n1", threadId: "t-1" },
            ],
          },
        }),
      ),
    );
    await flush();
    expect(host.querySelector('[data-testid="floating-p0-dismiss-btn"]')).toBeNull();

    // UnifiedInboxPane ThreadErrorDetail renders 归档并清除 and triggers updateThread + ackAlert
    const ackAlert = vi.fn().mockResolvedValue({ ok: true });
    vi.spyOn(store, "governanceClient").mockReturnValue({ ackAlert } as never);
    store.useWorkbench.setState({
      nodes: {
        n1: {
          config: { nodeId: "n1", label: "WSL", baseUrl: "http://100.64.0.1:4100", token: "tok", isLocal: true },
          status: "online",
          snapshot: P.KernelSnapshot.parse({
            epoch: "e1",
            seq: 1,
            machine,
            entries: [],
            projects: [],
            threads: [],
            pendingApprovals: [],
            touchedFilesByThread: {},
          }),
        },
      },
    });
    const inboxResp: P.InboxResponse = {
      revision: "rev-2",
      generatedAt: nowIso,
      nodeId: "n1",
      items: [
        {
          id: "thread-error:n1:t-err",
          group: "blocked",
          sourceKind: "thread_error",
          sourceLabel: "报错",
          severity: "critical",
          title: "出错会话",
          summary: "运行出错",
          nodeId: "n1",
          timestamp: nowIso,
          payload: {
            kind: "thread_error",
            thread: {
              threadId: "t-err",
              projectId: "p1",
              entryId: "agy",
              title: "出错会话",
              status: "error",
              archived: false,
              originKind: "user",
              queuedCount: 0,
              permissionMode: "ask",
              createdAt: nowIso,
              updatedAt: nowIso,
              lastActivityAt: nowIso,
              errorMessage: "boom",
            },
          },
        },
      ],
      counts: { total: 1, blocked: 1, decisions: 0, reminders: 0, critical: 1, warn: 0, info: 0 },
      sourceErrors: [],
    };
    await act(async () =>
      root.render(
        h(UnifiedInboxPane, {
          slicesByNode: { n1: { inbox: inboxResp } },
          openThread: vi.fn(),
          openMemory: vi.fn(),
          openRenewals: vi.fn(),
          openOps: vi.fn(),
          openUsage: vi.fn(),
          openOverview: vi.fn(),
        }),
      ),
    );
    await flush();
    const archiveClearBtn = host.querySelector<HTMLButtonElement>('[data-testid="inbox-archive-clear-btn"]')!;
    expect(archiveClearBtn.textContent).toContain("归档并清除");
    await act(async () => archiveClearBtn.click());
    await flush();
    expect(updateThreadSpy).toHaveBeenCalledWith("n1", "t-err", { archived: true });
    expect(ackAlert).toHaveBeenCalledWith("thread-error:n1:t-err");
  });

  it("LiveRoutingFeed polls every 60s and McpPanel classifies box as infra + aligns transportConflict", async () => {
    vi.useFakeTimers();
    const liveFeedFn = vi.fn().mockResolvedValue({ events: [] });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayLiveFeed: liveFeedFn,
    } as never);
    store.useWorkbench.setState({
      nodes: {
        n1: {
          config: { nodeId: "n1", label: "WSL", baseUrl: "http://100.64.0.1:4100", token: "tok", isLocal: true },
          status: "online",
          snapshot: P.KernelSnapshot.parse({
            epoch: "e1",
            seq: 1,
            machine,
            entries: [],
            projects: [],
            threads: [],
            pendingApprovals: [],
            touchedFilesByThread: {},
          }),
        },
      },
    });

    await act(async () => root.render(h(LiveRoutingFeed, { nodeId: "n1" })));
    await flush();
    expect(liveFeedFn).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[title="每 60 秒自动更新"]')).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(25_000);
    });
    expect(liveFeedFn).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(35_000);
    });
    await flush();
    expect(liveFeedFn).toHaveBeenCalledTimes(2);
    vi.useRealTimers();

    // McpPanel category alignment for box
    expect(classifyMcpCategory({ id: "box", name: "Simular Box", description: "Simular Box 云端桌面与沙箱算力" })).toBe("infra");

    // McpTransportConflictBanner renders inside GatewayMcpRow and invokes gateway_mcp_align_remote
    const invokeSpy = vi.spyOn(store, "invokeCapability").mockResolvedValue({ result: { ok: true }, idempotentReplay: false });
    const refresh = vi.fn();
    const conflictConn = {
      id: "runway",
      name: "Runway",
      transport: "stdio" as const,
      enabled: true,
      status: "connected" as const,
      authType: "none" as const,
      authenticated: false,
      custom: false,
      hasHeaders: false,
      hasEnv: false,
      transportConflict: {
        localTransport: "stdio" as const,
        remoteTransport: "http" as const,
        remoteUrl: "https://mcp.example.test/runway",
        remoteEnabled: true,
        updatedAt: nowIso,
      },
    } as unknown as P.GatewayMcpConnection;

    await act(async () =>
      root.render(h(GatewayMcpRow, { nodeId: "n1", connection: conflictConn, available: true, refresh })),
    );
    await flush();

    const alignBtn = host.querySelector<HTMLButtonElement>('[data-testid="mcp-align-remote-runway"]')!;
    expect(alignBtn.textContent).toContain("两端传输方式不同 · 一键对齐为远端 HTTP");
    await act(async () => alignBtn.click());
    await flush();
    expect(invokeSpy).toHaveBeenCalledWith("n1", "gateway_mcp_align_remote", { id: "runway" });
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
