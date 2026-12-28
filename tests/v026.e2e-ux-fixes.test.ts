// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpModelDescriptor, type AcpConfigOption, type ErrorEnvelope } from "../src/shared/protocol";
import { normalizeConfigOptions, projectModelsFromConfigOptions } from "../src/kernel/acpEngine";
import { humanizeError, humanizeToastError, extractConciseReason } from "../src/renderer/store/errorHumanize";
import { ErrorEnvelopeView } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import { AcpConfigOptionsBar } from "../src/renderer/widgets/ChatCore/AcpConfigOptionsBar";
import { CapabilitiesView } from "../src/renderer/features/capabilities/CapabilitiesView";
import { ArchivedView } from "../src/renderer/features/archived/ArchivedView";
import { App } from "../src/renderer/App";
import { KernelSnapshot } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { listMcpTools } from "../src/mcp/synMcpServer";
import { ensureTestStorage } from "./testStorage";

const activeRoots: Array<{ root: ReturnType<typeof createRoot>; container: HTMLElement }> = [];

function mount(node: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  activeRoots.push({ root, container });
  return container;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  ensureTestStorage();
  localStorage.clear();
});

afterEach(() => {
  while (activeRoots.length) {
    const entry = activeRoots.pop()!;
    try {
      act(() => entry.root.unmount());
    } catch {
      /* ignore */
    }
    entry.container.remove();
  }
  vi.restoreAllMocks();
});

describe("v0.2.6 product E2E fixes (#1-#5)", () => {
  it("Issue #5: projectModelsFromConfigOptions strips null description/efforts/supportsImages so Zod parsing succeeds (WSL lenny 42-model probe)", () => {
    const normalized = normalizeConfigOptions([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "claude-opus-4-6",
        options: [
          {
            value: "claude-opus-4-6",
            name: "Claude Opus 4.6",
            description: null,
            efforts: null,
            supportsImages: null,
          },
          {
            value: "gpt-5.4",
            name: "GPT-5.4",
            description: "   ",
          },
          {
            value: "gemini-4-neon-high",
            name: "Gemini 4 Neon (high)",
            description: "High reasoning variant",
          },
        ],
      },
    ]);
    const projected = projectModelsFromConfigOptions(normalized);
    expect(projected.models).toHaveLength(3);
    const parsed = AcpModelDescriptor.array().parse(projected.models);
    expect(parsed[0]).toMatchObject({ modelId: "claude-opus-4-6", name: "Claude Opus 4.6" });
    expect(parsed[0].description).toBeUndefined();
    expect(parsed[1].description).toBeUndefined();
    expect(parsed[2].description).toBe("High reasoning variant");

    // Also guard direct unclean select options passed directly to projectModelsFromConfigOptions
    const dirty = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        interactive: true,
        currentValue: "m1",
        options: [{ value: "m1", name: "M1", description: null, meta: { efforts: null, supportsImages: null } }],
      },
    ] as unknown as AcpConfigOption[];
    expect(() => AcpModelDescriptor.array().parse(projectModelsFromConfigOptions(dirty).models)).not.toThrow();
  });

  it("Issue #2: errorHumanize converts raw gateway/RPC/all_candidates_failed errors to plain Chinese and collapses technical details in ErrorEnvelopeView", () => {
    const allFailed: ErrorEnvelope = {
      callId: "call-11111111-2222-3333-4444-555555555555",
      category: "all_candidates_failed",
      action: "switch_account",
      source: "gateway",
      status: 502,
      redactedText: '{"error":"all_candidates_failed","detail":"2 candidates exhausted"}',
      attempts: [
        {
          source: "codex",
          accountKey: "acc-a@example.com",
          cause: {
            category: "quota_exhausted",
            action: "switch_account",
            source: "gateway",
            status: 429,
            redactedText: "usage limit exceeded",
          },
        },
        {
          source: "codex",
          accountKey: "acc-b@example.com",
          cause: {
            category: "quota_exhausted",
            action: "switch_account",
            source: "gateway",
            status: 429,
            redactedText: "quota exhausted",
          },
        },
      ],
    };

    const hRes = humanizeError("all candidates failed", allFailed);
    expect(hRes.headline).toContain("已尝试 2 个候选账号");
    expect(hRes.headline).toContain("额度均已用尽");
    expect(hRes.hasRawDetails).toBe(true);

    // Raw JSON / RPC dump is never surfaced verbatim by humanizeToastError
    const toastMsg = humanizeToastError(
      'ACP session/prompt failed (-32603): {"error":{"type":"overloaded_error"}} ECONNREFUSED 127.0.0.1:3460',
    );
    expect(toastMsg).not.toContain("ECONNREFUSED");
    expect(toastMsg).not.toContain("overloaded_error");
    expect(toastMsg).not.toContain("{");

    // Concise single-line non-technical reason IS preserved when safe, while JSON/RPC is rejected
    expect(
      extractConciseReason({
        callId: "call-1",
        category: "unsupported_effort",
        action: "choose_effort",
        source: "upstream",
        redactedText: "Ultrafast speed requires active Max concurrency slot",
      }),
    ).toBe("Ultrafast speed requires active Max concurrency slot");
    expect(
      extractConciseReason({
        callId: "call-2",
        category: "local_error",
        action: "retry",
        source: "gateway",
        redactedText: '{"error":"ECONNREFUSED"}',
      }),
    ).toBeUndefined();

    // ErrorEnvelopeView renders plain-Chinese headline first and puts raw text + attempts inside default-collapsed <details>
    const container = mount(
      h(ErrorEnvelopeView, {
        message: "gateway failed",
        envelope: allFailed,
        actions: h("button", { type: "button" }, "查看分流与换号"),
      }),
    );
    const rootEl = container.querySelector('[data-error-envelope="true"]');
    expect(rootEl?.getAttribute("data-error-category")).toBe("all_candidates_failed");
    expect(container.querySelector('[data-error-headline]')?.textContent).toContain("已尝试 2 个候选账号");
    const details = container.querySelector('[data-error-raw-details]') as HTMLDetailsElement | null;
    expect(details).toBeTruthy();
    expect(details?.open).toBe(false);
    expect(details?.querySelector('[data-error-redacted-text]')?.textContent).toContain("all_candidates_failed");
    expect(details?.querySelector('[data-error-attempts]')?.textContent).toContain("acc-a@example.com");
  });

  it("Issue #3: AcpConfigOptionsBar hides absorbedEffortId while keeping other config options interactive", () => {
    const opts: AcpConfigOption[] = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        interactive: true,
        currentValue: "gemini-4-neon",
        options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
      },
      {
        id: "thought_level",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        interactive: true,
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra High" },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        interactive: true,
        currentValue: "code",
        options: [
          { value: "code", name: "Code" },
          { value: "plan", name: "Plan" },
        ],
      },
    ];

    const container = mount(
      h(AcpConfigOptionsBar, {
        nodeId: "local",
        threadId: "t-agy-1",
        configOptions: opts,
        absorbedEffortId: "thought_level",
      }),
    );

    expect(container.querySelector('[data-testid="acp-config-option-thought_level"]')).toBeNull();
    expect(container.querySelector('[data-testid="acp-config-option-mode"]')).toBeTruthy();

    // If ONLY model + absorbed thought_level exist, AcpConfigOptionsBar renders nothing (no redundant clutter!)
    const emptyContainer = mount(
      h(AcpConfigOptionsBar, {
        nodeId: "local",
        threadId: "t-agy-2",
        configOptions: opts.slice(0, 2),
        absorbedEffortId: "thought_level",
      }),
    );
    expect(emptyContainer.querySelector('[data-testid="acp-config-options-bar"]')).toBeNull();
  });

  it("Step 2 (Syn MCP Toolbox ergonomics): listMcpTools advertises registered Toolbox tools in run_tool/list_tools description", async () => {
    const tools = await listMcpTools(async () => ({
      url: "http://127.0.0.1:18940",
      local: true,
      client: {
        listCapabilities: async () => [
          {
            id: "list_tools",
            moduleId: "toolbox",
            title: "list_tools",
            description: "列出工具箱工具",
            mutating: false,
            permission: "normal",
            inputSchema: { type: "object", properties: {} },
          },
          {
            id: "run_tool",
            moduleId: "toolbox",
            title: "run_tool",
            description: "运行工具",
            mutating: true,
            permission: "normal",
            inputSchema: { type: "object", properties: { toolId: { type: "string" } } },
          },
        ],
        listTools: async () => [
          {
            toolId: "11111111-2222-3333-4444-555555555555",
            name: "Syn 全链路演练场",
            purpose: "全链路双机产品体检",
            kind: "oneshot",
            cwd: "/tmp",
            command: "node scripts/syn-playground-e2e.mjs",
            status: "stopped",
          },
        ],
      } as never,
    }));
    const runTool = tools.find((t) => t.name === "run_tool");
    expect(runTool?.description).toContain("Syn 全链路演练场");
    expect(runTool?.description).toContain("支持直接传 toolId 或工具名");
  });

  it("Phase 2 IA: Capabilities Center has zero search boxes across all 4 tabs, ArchivedView switches threads/projects, and App auto-collapses sidebar on non-chat/bot views", async () => {
    const at = new Date().toISOString();
    const times = { createdAt: at, updatedAt: at, lastActivityAt: at };
    const snap = KernelSnapshot.parse({
      epoch: "e-p2",
      seq: 1,
      machine: { machineId: "n1", hostname: "local", displayName: "本机", osKind: "linux" },
      entries: [
        {
          id: "claude",
          label: "Claude Code",
          command: "claude",
          installed: true,
          automationAllowed: true,
          capabilities: { mcp: true, loadSession: true, cancel: true },
          models: [{ modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
        },
      ],
      projects: [
        { projectId: "p1", machineId: "n1", name: "主项目", cwd: "/tmp/p1", isSystem: false, archived: false, ...times },
        { projectId: "p-arch", machineId: "n1", name: "旧项目", cwd: "/tmp/p-arch", isSystem: false, archived: true, ...times },
        { projectId: "sys", machineId: "n1", name: "系统", cwd: "/tmp/sys", isSystem: true, ...times },
      ],
      threads: [
        { threadId: "t1", projectId: "p1", entryId: "claude", title: "进行中会话", status: "idle", archived: false, ...times },
        { threadId: "t-arch", projectId: "p1", entryId: "claude", title: "旧对话", status: "idle", archived: true, ...times },
      ],
      bots: [
        {
          botId: "b1",
          name: "总控助理",
          mode: "persistent",
          entryId: "claude",
          modelId: "claude-sonnet-4-6",
          status: "idle",
          activeThreadId: null,
          previousThreadId: null,
          recipeFile: "recipe.md",
          allowedCommands: [],
          nativeCompactCount: 0,
          maxNativeCompacts: 2,
          compactTriggerRatio: 0.85,
          postCompactRolloverRatio: 0.6,
          fallbackRolloverRatio: 0.85,
          lastRatio: null,
          createdAt: at,
          updatedAt: at,
        },
      ],
      tools: [
        { toolId: "tl1", name: "演练场", purpose: "全链路检查", kind: "oneshot", cwd: "/tmp/p1", command: "echo ok", status: "stopped", createdAt: at, updatedAt: at },
      ],
      schedules: [],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });

    const prevState = store.useWorkbench.getState();
    store.useWorkbench.setState(
      {
        ...prevState,
        nodes: { n1: { config: { nodeId: "n1", label: "本机", baseUrl: "http://127.0.0.1:1", token: "tok", isLocal: true }, status: "online", snapshot: snap } },
        selected: { nodeId: "n1", threadId: "t1" },
        pageNodeChoice: "n1",
      },
      true,
    );
    vi.spyOn(store, "bootstrap").mockResolvedValue();
    vi.spyOn(store, "getWorkflows").mockResolvedValue({
      items: [{ id: "w1", title: "发布前核查", source: "团队规范", body: "1. 跑测试", updatedAt: at }],
    } as never);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      listMcpConnectionRecords: vi.fn().mockResolvedValue([
        { id: "notion", name: "notion", transport: "http", managedBy: "gateway", enabled: true, status: "connected", toolCount: 10 },
        { id: "github", name: "github", transport: "http", managedBy: "gateway", enabled: true, status: "connected", toolCount: 12 },
        { id: "linear", name: "linear", transport: "http", managedBy: "gateway", enabled: true, status: "needs_auth" },
        { id: "figma", name: "figma", transport: "http", managedBy: "gateway", enabled: true, status: "connected", toolCount: 6 },
        { id: "supabase", name: "supabase", transport: "http", managedBy: "gateway", enabled: true, status: "connected", toolCount: 8 },
      ]),
      getMcpHubUrl: vi.fn().mockResolvedValue({ url: "http://127.0.0.1:3450/mcp/hub", running: true }),
      gatewayRealtimeState: vi.fn().mockResolvedValue({ gatewayRunning: true, mcpRunning: true, sources: [], entries: [], modelPermissions: [] }),
      listCapabilityCatalog: vi.fn().mockResolvedValue({ localMachine: "local", summary: { total: 1, availableCount: 1, mutatingCount: 0 }, items: [], warnings: [] }),
      getSettings: vi.fn().mockResolvedValue({}),
    } as never);
    const updateProjectSpy = vi.spyOn(store, "updateProject").mockResolvedValue(undefined as never);

    try {
      // 1) CapabilitiesView preserves fixed 4-tab order (MCP | 工作流 | 工具箱 | 续费) with clean SearchInput and zero native select/datalist
      const capContainer = mount(
        h(CapabilitiesView, {
          onNewChat: vi.fn(),
          openChat: vi.fn(),
          openMachines: vi.fn(),
          openTrash: vi.fn(),
        }),
      );
      // 2026-12-16 能力中心新增只读「Skill」独立页（旧：5 项无 capabilities-tab-skills → 新：6 项含 capabilities-tab-skills，同样校验 0 原生 <select>/<datalist>）
      const tabBtns = [...capContainer.querySelectorAll('[data-testid="capabilities-tabs"] [role="tab"]')];
      expect(tabBtns.map((b) => b.getAttribute("data-testid"))).toEqual([
        "capabilities-tab-mcp",
        "capabilities-tab-workflows",
        "capabilities-tab-skills",
        "capabilities-tab-harness",
        "capabilities-tab-toolbox",
        "capabilities-tab-renewals",
      ]);
      for (const tabId of ["mcp", "workflows", "skills", "harness", "toolbox", "renewals"]) {
        const btn = tabBtns.find((b) => b.getAttribute("data-testid") === `capabilities-tab-${tabId}`);
        expect(btn).toBeTruthy();
        await act(async () => (btn as HTMLElement).click());
        expect(capContainer.querySelectorAll("select, datalist")).toHaveLength(0);
      }

      // 2) Unified ArchivedView switches to 已归档项目 and restores archived project
      const archContainer = mount(h(ArchivedView, { openThread: vi.fn() }));
      expect(archContainer.textContent).toContain("旧对话");
      const projTab = [...archContainer.querySelectorAll("button")].find((b) => b.textContent?.startsWith("项目"))!;
      await act(async () => projTab.click());
      expect(archContainer.textContent).toContain("旧项目");
      // [旧预期: 按钮文案"取消归档" → 新预期: 三 Tab 统一文案"恢复" → 依据: v0.3.19 L3-03]
      const unarchiveBtn = [...archContainer.querySelectorAll("button")].find((b) => b.textContent?.includes("恢复"))!;
      await act(async () => unarchiveBtn.click());
      expect(updateProjectSpy).toHaveBeenCalledWith("n1", "p-arch", { archived: false });

      // 3) App auto-collapses 256px sidebar on non-chat/non-bot views, and switches Layer 2 to BotSidebarPane on 机器人
      const appContainer = mount(h(App));
      const sidebarAside = () => appContainer.querySelector<HTMLElement>("#workbench-sidebar")!;
      expect(sidebarAside().hidden).toBe(false);
      expect(sidebarAside().textContent).not.toContain("对话列表");
      expect(sidebarAside().textContent).not.toContain("按项目分组");
      expect(sidebarAside().textContent).not.toContain("已归档项目");
      expect(sidebarAside().querySelector('button[aria-label="新建项目"]')).toBeTruthy();
      expect(sidebarAside().querySelector('[data-testid="floating-quota-rings"]')).toBeNull();
      expect(appContainer.querySelector('#work-panel [data-testid="floating-quota-rings"]')).toBeTruthy();

      // Switch to 资源 -> sidebar auto-collapses
      await act(async () => appContainer.querySelector<HTMLButtonElement>('button[aria-label="资源"]')!.click());
      expect(sidebarAside().hidden).toBe(true);

      // Switch to 助手 -> sidebar auto-restores with BotSidebarPane + direct BotDraftChatView on right
      await act(async () => appContainer.querySelector<HTMLButtonElement>('button[aria-label="助手"]')!.click());
      expect(sidebarAside().hidden).toBe(false);
      expect(sidebarAside().querySelector('[data-testid="bot-sidebar-pane"]')).toBeTruthy();
      expect(sidebarAside().textContent).toContain("总控助理");
      expect(appContainer.querySelector('[data-testid="bot-draft-chat-view"]')).toBeTruthy();
    } finally {
      store.useWorkbench.setState(prevState, true);
    }
  });
});
