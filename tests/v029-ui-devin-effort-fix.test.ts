// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelSnapshot, type ErrorEnvelope } from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import * as store from "../src/renderer/store/workbenchStore";
import * as nodeConn from "../src/renderer/store/nodeConnectionStore";
import { isEffortConfigOptionId } from "../src/renderer/store/agyEffortHint";
import { ActiveThreadView } from "../src/renderer/features/chat/ActiveThreadView";
import { applyActiveThreadModelSelect, resolveLiveModelEntries } from "../src/renderer/features/chat/DraftChatView";
import { AcpConfigOptionsBar } from "../src/renderer/widgets/ChatCore/AcpConfigOptionsBar";
import { RightPanelContext } from "../src/renderer/ui";
import {
  ThreadAccountSwitchRow,
  isThreadAccountSwitchEligible,
  maskAccountDisplay,
} from "../src/renderer/widgets/AppShell/ThreadAccountSwitchRow";
import { routeLabel } from "../src/renderer/widgets/ChatCore/RouteMetadata";
import { humanizeError } from "../src/renderer/store/errorHumanize";
import { ensureTestStorage } from "./testStorage";

const nowIso = "2026-12-08T15:00:00.000Z";

function makeThread(overrides: Partial<KernelSnapshot["threads"][number]> = {}): KernelSnapshot["threads"][number] {
  return {
    threadId: "t-1",
    projectId: "p-1",
    entryId: "agy",
    title: "测试对话",
    status: "idle",
    archived: false,
    originKind: "user",
    queuedCount: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
    lastActivityAt: nowIso,
    ...overrides,
  };
}

describe("v0.2.9 UI Devin & effort absorption fixes", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    ensureTestStorage();
    localStorage.clear();
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    if (root) {
      const r = root;
      act(() => r.unmount());
      root = null;
    }
    host.remove();
    document.querySelectorAll('[role="menu"]').forEach((el) => el.closest("div")?.remove());
    vi.restoreAllMocks();
  });

  async function renderEl(el: React.ReactElement) {
    if (!root) root = createRoot(host);
    await act(async () => {
      root!.render(el);
    });
  }

  async function clickEl(el: Element | null) {
    expect(el).toBeTruthy();
    await act(async () => {
      el!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  it("1. isEffortConfigOptionId & resolveLiveModelEntries absorb effort even without acpSessionId or when status=error", () => {
    expect(isEffortConfigOptionId("thought_level")).toBe(true);
    expect(isEffortConfigOptionId("reasoning_effort")).toBe(true);
    expect(isEffortConfigOptionId("effort")).toBe(true);
    expect(isEffortConfigOptionId("opt_x", "thought_level")).toBe(true);
    expect(isEffortConfigOptionId("opt_y", "reasoning_effort")).toBe(true);
    expect(isEffortConfigOptionId("mode", "mode")).toBe(false);

    const entries: KernelSnapshot["entries"] = [
      {
        id: "agy",
        label: "AGY",
        command: "agy",
        installed: true,
        automationAllowed: true,
        capabilities: { nativeCompact: true, mcp: true, loadSession: true, cancel: true },
        models: [
          {
            modelId: "gemini-4-hydrogen-high",
            name: "Gemini 4 Hydrogen (High)",
            familyId: "gemini-4-hydrogen",
            variantEffort: "high",
          },
        ],
      },
      {
        id: "devin",
        label: "Devin",
        command: "devin",
        installed: true,
        automationAllowed: false,
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        models: [
          {
            modelId: "swe-2",
            name: "SWE-2",
            efforts: ["low", "medium", "high"],
          },
        ],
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
      {
        id: "lenny",
        label: "账号网关",
        command: "lenny-acp",
        installed: true,
        automationAllowed: true,
        capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
        models: [{ modelId: "swe-2", name: "SWE-2", efforts: ["low", "high"] }],
      },
    ];

    const agyRuntime: NonNullable<KernelSnapshot["threadRuntimeByThread"]>[string] = {
      configOptions: [
        {
          id: "effort",
          name: "Effort",
          category: "reasoning_effort",
          type: "select",
          interactive: true,
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ],
    };

    // acpSessionId cleared after account switch & status === "error" still absorb effort
    const agyAfterSwitch = resolveLiveModelEntries(
      entries,
      makeThread({ entryId: "agy", acpSessionId: undefined, status: "error" }),
      agyRuntime,
    );
    expect(agyAfterSwitch.liveEffortOption?.id).toBe("effort");
    expect(agyAfterSwitch.absorbEffortInModelPicker).toBe(true);

    // Devin model declaring efforts absorbs live effort even without active acpSessionId
    const devinRes = resolveLiveModelEntries(
      entries,
      makeThread({ entryId: "devin", acpSessionId: undefined, status: "idle" }),
      agyRuntime,
    );
    expect(devinRes.absorbEffortInModelPicker).toBe(true);

    // Thread with explicit thread.effort absorbs even when entry models lack efforts array
    const codexWithThreadEffort = resolveLiveModelEntries(
      entries,
      makeThread({ entryId: "codex", acpSessionId: undefined, effort: "high" }),
      agyRuntime,
    );
    expect(codexWithThreadEffort.absorbEffortInModelPicker).toBe(true);

    // Lenny also absorbs live effort into ModelPicker, while keeping its C3 catalog intact
    const lennyRuntimeWithModel: NonNullable<KernelSnapshot["threadRuntimeByThread"]>[string] = {
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          interactive: true,
          currentValue: "raw-upstream-model",
          options: [{ value: "raw-upstream-model", name: "Raw Upstream" }],
        },
        ...agyRuntime.configOptions!,
      ],
    };
    const lennyRes = resolveLiveModelEntries(
      entries,
      makeThread({ entryId: "lenny", acpSessionId: "s-1", effort: "high" }),
      lennyRuntimeWithModel,
    );
    expect(lennyRes.absorbEffortInModelPicker).toBe(true);
    expect(lennyRes.entriesWithLiveModels.find((e) => e.id === "lenny")?.models.map((m) => m.modelId)).toEqual(["swe-2"]);
  });

  it("2. ThreadAccountSwitchRow supports devin/devin-cli, masks email preserving suffix, and normalizes base email for isCurrent", async () => {
    expect(isThreadAccountSwitchEligible({ threadId: "t1", entryId: "devin", isDraft: false })).toBe(true);
    expect(isThreadAccountSwitchEligible({ threadId: "t1", entryId: "devin-cli", isDraft: false })).toBe(true);
    expect(isThreadAccountSwitchEligible({ threadId: "t1", entryId: "devin", isDraft: true })).toBe(false);
    expect(isThreadAccountSwitchEligible({ threadId: "t1", entryId: "claude", isDraft: false })).toBe(false);

    expect(maskAccountDisplay("user-alpha@example.test · OrgAlpha")).toBe("us***a@example.test · OrgAlpha");
    expect(maskAccountDisplay("user-alpha@example.test")).toBe("us***a@example.test");

    const quotasSpy = vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({
      at: nowIso,
      machine: { machineId: "n1", hostname: "n1", displayName: "N1", osKind: "linux" },
      sources: [
        {
          id: "devin",
          canonicalBrandId: "devin",
          name: "Devin",
          kind: "agent",
          health: "ok",
          remainingPct: 80,
          pools: [],
          accounts: [
            {
              id: "user-alpha@example.test · OrgAlpha",
              label: "user-alpha@example.test · OrgAlpha",
              available: true,
              state: "ready",
              servablePct: 75,
              windows: [],
            },
            {
              id: "other@example.com · TeamB",
              label: "other@example.com · TeamB",
              available: true,
              state: "ready",
              servablePct: 90,
              windows: [],
            },
          ],
        },
      ],
    });
    vi.spyOn(nodeConn, "client").mockReturnValue({
      switchThreadAccount: vi.fn().mockResolvedValue({
        thread: makeThread({ threadId: "t-devin", entryId: "devin" }),
        previousAccount: "user-alpha@example.test",
        account: "other@example.com · TeamB",
        mode: "clean_session_bootstrap",
        bootstrapChars: 128,
      }),
    } as unknown as RemoteKernelClient);

    // Base email currentAccount matches "email · suffix" candidate on devin-cli & devin
    await renderEl(
      h(ThreadAccountSwitchRow, {
        nodeId: "n1",
        threadId: "t-devin",
        entryId: "devin-cli",
        threadStatus: "idle",
        currentAccount: "user-alpha@example.test",
      }),
    );

    await clickEl(host.querySelector('[data-testid="thread-account-switch-btn"]'));
    await vi.waitFor(() => expect(quotasSpy).toHaveBeenCalledWith("n1"));
    await vi.waitFor(() => expect(document.body.textContent).toContain("us***a@example.test · OrgAlpha"));

    const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    const currentItem = items.find((b) => b.textContent?.includes("us***a@example.test · OrgAlpha"))!;
    const otherItem = items.find((b) => b.textContent?.includes("ot***r@example.com · TeamB"))!;
    expect(currentItem.textContent).toContain("当前");
    expect(currentItem.disabled).toBe(true);
    expect(otherItem.textContent).not.toContain("当前");
    expect(otherItem.disabled).toBe(false);

    // Close menu and test vice versa: "email · suffix" currentAccount matches base-email candidate
    await clickEl(host.querySelector('[data-testid="thread-account-switch-btn"]'));
    quotasSpy.mockResolvedValueOnce({
      at: nowIso,
      machine: { machineId: "n1", hostname: "n1", displayName: "N1", osKind: "linux" },
      sources: [
        {
          id: "devin",
          canonicalBrandId: "devin",
          name: "Devin",
          kind: "agent",
          health: "ok",
          remainingPct: 80,
          pools: [],
          accounts: [
            {
              id: "user-alpha@example.test",
              label: "user-alpha@example.test",
              available: true,
              state: "ready",
              servablePct: 75,
              windows: [],
            },
            {
              id: "user-alpha@example.test · OtherOrg",
              label: "user-alpha@example.test · OtherOrg",
              available: true,
              state: "ready",
              servablePct: 60,
              windows: [],
            },
          ],
        },
      ],
    });
    await renderEl(
      h(ThreadAccountSwitchRow, {
        nodeId: "n1",
        threadId: "t-devin",
        entryId: "devin",
        threadStatus: "idle",
        currentAccount: "user-alpha@example.test · OrgAlpha",
      }),
    );
    await clickEl(host.querySelector('[data-testid="thread-account-switch-btn"]'));
    await vi.waitFor(() => expect(quotasSpy).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(document.body.textContent).toContain("us***a@example.test · OtherOrg"));

    const items2 = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    const baseItem = items2.find((b) => b.textContent?.includes("us***a@example.test") && !b.textContent?.includes("OtherOrg"))!;
    const otherOrgItem = items2.find((b) => b.textContent?.includes("us***a@example.test · OtherOrg"))!;
    expect(baseItem.textContent).toContain("当前");
    expect(otherOrgItem.textContent).not.toContain("当前");
  });

  it("3. routeLabel shows real Devin email on official-cli while preserving fallback for generic labels", () => {
    expect(
      routeLabel({
        source: "devin",
        account: "user-alpha@example.test",
        alias: "Devin（官方 CLI）",
        why: "官方直连",
        cliVersion: "3000.14.30821",
        accessMode: "official-cli",
      }),
    ).toBe("Devin · user-alpha@example.test");

    expect(
      routeLabel({
        source: "devin-cli",
        account: "user-alpha@example.test · OrgAlpha",
        alias: null,
        why: null,
        accessMode: "official-cli",
      }),
    ).toBe("Devin · user-alpha@example.test · OrgAlpha");

    expect(
      routeLabel({
        source: "devin",
        account: "Devin CLI",
        alias: "Devin（官方 CLI）",
        why: "官方直连",
        cliVersion: "3000.14.30821",
        accessMode: "official-cli",
      }),
    ).toBe("Devin（官方 CLI） · v3000.14.30821");

    expect(
      routeLabel({
        source: "devin",
        account: "devin",
        alias: null,
        why: null,
        accessMode: "official-cli",
      }),
    ).toBe("Devin（官方 CLI）");
  });

  it("4. humanizeError translates pending-question image errors into clear Chinese", () => {
    const plain = humanizeError("Images can't answer a pending question. Please answer with text.");
    expect(plain.headline).toBe("当前智能体正在等待文字回复问题");
    expect(plain.guidance).toBe("请先用文字回答上方问题，再发送图片或截图。");

    const env: ErrorEnvelope = {
      callId: "call-img-1",
      category: "local_error",
      action: "retry",
      source: "upstream",
      redactedText: "Image can’t answer pending question",
    };
    const withEnv = humanizeError("Image can’t answer pending question", env);
    expect(withEnv.headline).toBe("当前智能体正在等待文字回复问题");
    expect(withEnv.guidance).toBe("请先用文字回答上方问题，再发送图片或截图。");
  });

  it("5. Lenny absorbs reasoning_effort in ModelPicker, hides duplicate AcpConfigOptionsBar dropdown, and sends setThreadConfigOption on effort change", async () => {
    const entries: KernelSnapshot["entries"] = [
      {
        id: "lenny",
        label: "账号网关",
        command: "lenny-acp",
        installed: true,
        automationAllowed: true,
        capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
        models: [
          {
            modelId: "lenny/claude-opus-4-6",
            name: "Claude Opus 4.6",
            efforts: ["low", "medium", "high"],
            defaultEffort: "medium",
          },
        ],
      },
    ];
    const lennyThread = makeThread({
      threadId: "t-lenny-1",
      entryId: "lenny",
      modelId: "lenny/claude-opus-4-6",
      acpSessionId: "sid-lenny-1",
      effort: "medium",
    });
    const lennyRuntime: NonNullable<KernelSnapshot["threadRuntimeByThread"]>[string] = {
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          interactive: true,
          currentValue: "claude-opus-4-6",
          options: [{ value: "claude-opus-4-6", name: "Claude Opus 4.6" }],
        },
        {
          id: "reasoning_effort",
          name: "Reasoning Effort",
          category: "reasoning_effort",
          type: "select",
          interactive: true,
          currentValue: "medium",
          options: [
            { value: "low", name: "低" },
            { value: "medium", name: "中" },
            { value: "high", name: "高" },
          ],
        },
      ],
    };

    const resolved = resolveLiveModelEntries(entries, lennyThread, lennyRuntime);
    expect(resolved.absorbEffortInModelPicker).toBe(true);
    expect(resolved.liveEffortOption?.id).toBe("reasoning_effort");
    // C3 catalog stays untouched on Lenny
    expect(resolved.entriesWithLiveModels[0].models.map((m) => m.modelId)).toEqual(["lenny/claude-opus-4-6"]);

    // AcpConfigOptionsBar omits the absorbed effort dropdown (no duplicate "低 v")
    await renderEl(
      h(AcpConfigOptionsBar, {
        nodeId: "n1",
        threadId: lennyThread.threadId,
        configOptions: lennyRuntime.configOptions,
        absorbedEffortId: resolved.absorbEffortInModelPicker ? resolved.liveEffortOption?.id : undefined,
        entryId: "lenny",
        hasActiveSession: true,
      }),
    );
    expect(host.querySelector('[data-testid="acp-config-option-reasoning_effort"]')).toBeNull();
    expect(host.querySelector('[data-testid="acp-config-options-bar"]')).toBeNull();

    // Selecting a new effort in ModelPicker calls setThreadConfigOption + updateThread cleanly
    const setCfgSpy = vi.spyOn(store, "setThreadConfigOption").mockResolvedValue({
      runtime: {
        ...lennyRuntime,
        configOptions: lennyRuntime.configOptions!.map((o) =>
          o.id === "reasoning_effort" ? { ...o, currentValue: "high" } : o,
        ),
      },
      thread: { ...lennyThread, effort: "high" },
    } as never);
    const updateThreadSpy = vi.spyOn(store, "updateThread").mockResolvedValue({ ...lennyThread, effort: "high" } as never);
    const setEntry = vi.fn();
    const setModel = vi.fn();
    const setEffortChoice = vi.fn();

    applyActiveThreadModelSelect({
      nodeId: "n1",
      thread: lennyThread,
      entryId: "lenny",
      model: "lenny/claude-opus-4-6",
      runtime: lennyRuntime,
      liveModelOption: resolved.liveModelOption,
      liveEffortOption: resolved.liveEffortOption,
      hasActiveSessionForLiveModels: resolved.hasActiveSessionForLiveModels,
      activeEntryForLive: resolved.activeEntryForLive,
      hasStarted: true,
      running: false,
      online: true,
      nextEntryId: "lenny",
      nextModelId: "lenny/claude-opus-4-6",
      nextEffort: "high",
      setEntry,
      setModel,
      setEffortChoice,
    });

    await vi.waitFor(() =>
      expect(setCfgSpy).toHaveBeenCalledWith("n1", "t-lenny-1", "reasoning_effort", "high"),
    );
    await vi.waitFor(() =>
      expect(updateThreadSpy).toHaveBeenCalledWith("n1", "t-lenny-1", {
        modelId: "lenny/claude-opus-4-6",
        effort: "high",
      }),
    );
    expect(setEffortChoice).toHaveBeenCalledWith("high");
    await vi.waitFor(() => expect(setEffortChoice).toHaveBeenLastCalledWith(undefined));

    // Also works when liveModelOption is absent altogether (e.g. thought_level only)
    setCfgSpy.mockClear();
    updateThreadSpy.mockClear();
    const thoughtOnlyRuntime: NonNullable<KernelSnapshot["threadRuntimeByThread"]>[string] = {
      configOptions: [
        {
          id: "thought_level",
          name: "Thought Level",
          category: "thought_level",
          type: "select",
          interactive: true,
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ],
    };
    const resolvedThoughtOnly = resolveLiveModelEntries(entries, lennyThread, thoughtOnlyRuntime);
    expect(resolvedThoughtOnly.absorbEffortInModelPicker).toBe(true);
    applyActiveThreadModelSelect({
      nodeId: "n1",
      thread: lennyThread,
      entryId: "lenny",
      model: "lenny/claude-opus-4-6",
      runtime: thoughtOnlyRuntime,
      liveModelOption: resolvedThoughtOnly.liveModelOption,
      liveEffortOption: resolvedThoughtOnly.liveEffortOption,
      hasActiveSessionForLiveModels: resolvedThoughtOnly.hasActiveSessionForLiveModels,
      activeEntryForLive: resolvedThoughtOnly.activeEntryForLive,
      hasStarted: true,
      running: false,
      online: true,
      nextEntryId: "lenny",
      nextModelId: "lenny/claude-opus-4-6",
      nextEffort: "low",
      setEntry,
      setModel,
      setEffortChoice,
    });
    await vi.waitFor(() =>
      expect(setCfgSpy).toHaveBeenCalledWith("n1", "t-lenny-1", "thought_level", "low"),
    );
  });

  it("6. ActiveThreadView displays thread.modelId (NOT Lenny global defaultModelId) when liveModelOption is present", async () => {
    const initialStore = store.useWorkbench.getState();
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
      cb();
      return 1;
    });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      getWorkflows: async () => ({ items: [] }),
      getMemoryState: async () => ({ startupContext: { content: "hi", charCount: 2, verificationHint: "hint" } }),
      getThreadContextState: async () => ({ enabled: true, applied: false }),
      getQueuedMessages: async () => [],
      getProjectGitInfo: async () => ({ isGitRepo: false, worktreeAllowed: false }),
    } as never);

    const lennyThread = makeThread({
      threadId: "t-lenny-display",
      projectId: "p-1",
      entryId: "lenny",
      modelId: "lenny/gpt-5.4",
      acpSessionId: "sid-lenny-display",
      effort: "high",
      status: "idle",
    });
    const snap = KernelSnapshot.parse({
      epoch: "e1",
      seq: 1,
      machine: { machineId: "n1", hostname: "n1", displayName: "N1", osKind: "linux" },
      settings: { defaultAgent: "lenny", defaultModel: "lenny/claude-opus-4-6" },
      entries: [
        {
          id: "lenny",
          label: "账号网关",
          command: "lenny-acp",
          installed: true,
          automationAllowed: true,
          defaultModelId: "lenny/claude-opus-4-6",
          capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
          models: [
            { modelId: "lenny/claude-opus-4-6", name: "Claude Opus 4.6", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
            { modelId: "lenny/gpt-5.4", name: "GPT-5.4", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
          ],
        },
      ],
      projects: [{ projectId: "p-1", machineId: "n1", name: "Proj", cwd: "/tmp/p1", createdAt: nowIso, updatedAt: nowIso }],
      bots: [],
      threads: [lennyThread],
      pendingApprovals: [],
      touchedFilesByThread: {},
      threadRuntimeByThread: {
        "t-lenny-display": {
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              interactive: true,
              currentValue: "claude-opus-4-6",
              options: [{ value: "claude-opus-4-6", name: "Claude Opus 4.6" }],
            },
            {
              id: "reasoning_effort",
              name: "Reasoning Effort",
              category: "reasoning_effort",
              type: "select",
              interactive: true,
              currentValue: "high",
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            },
          ],
        },
      },
    });
    const node: store.NodeView = {
      config: { nodeId: "n1", label: "N1", baseUrl: "http://127.0.0.1:18999", token: "", isLocal: true },
      status: "online",
      snapshot: snap,
    };
    store.useWorkbench.setState({
      nodes: { n1: node },
      selected: { nodeId: "n1", threadId: lennyThread.threadId },
      items: [{ type: "user", itemId: "u1", threadId: lennyThread.threadId, text: "hello", createdAt: nowIso }],
    });

    try {
      await renderEl(
        h(
          RightPanelContext.Provider,
          { value: { open: false, toggle: vi.fn(), openSearch: vi.fn(), openHistoryUndo: vi.fn() } },
          h(ActiveThreadView, {
            node,
            thread: lennyThread,
            drawer: false,
            toggleDrawer: vi.fn(),
          }),
        ),
      );
      const trigger = host.querySelector('[data-testid="unified-model-picker-trigger"]');
      expect(trigger?.textContent).toContain("GPT-5.4");
      expect(trigger?.textContent).not.toContain("Claude Opus 4.6");
    } finally {
      store.useWorkbench.setState(initialStore, true);
      vi.unstubAllGlobals();
    }
  });

  it("7. Switching to a different Lenny model does NOT call setThreadConfigOption on the old live model, only calls updateThread", async () => {
    const entries: KernelSnapshot["entries"] = [
      {
        id: "lenny",
        label: "账号网关",
        command: "lenny-acp",
        installed: true,
        automationAllowed: true,
        capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
        models: [
          { modelId: "lenny/claude-opus-4-6", name: "Claude Opus 4.6", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
          { modelId: "lenny/gpt-5.4", name: "GPT-5.4", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
        ],
      },
    ];
    const lennyThread = makeThread({
      threadId: "t-lenny-switch",
      entryId: "lenny",
      modelId: "lenny/claude-opus-4-6",
      acpSessionId: "sid-lenny-switch",
      effort: "medium",
    });
    const lennyRuntime: NonNullable<KernelSnapshot["threadRuntimeByThread"]>[string] = {
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          interactive: true,
          currentValue: "claude-opus-4-6",
          options: [{ value: "claude-opus-4-6", name: "Claude Opus 4.6" }],
        },
        {
          id: "reasoning_effort",
          name: "Reasoning Effort",
          category: "reasoning_effort",
          type: "select",
          interactive: true,
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ],
    };
    const resolved = resolveLiveModelEntries(entries, lennyThread, lennyRuntime);
    const setCfgSpy = vi.spyOn(store, "setThreadConfigOption").mockResolvedValue({} as never);
    const updateThreadSpy = vi.spyOn(store, "updateThread").mockResolvedValue({ ...lennyThread, modelId: "lenny/gpt-5.4", effort: "high" } as never);
    const setEntry = vi.fn();
    const setModel = vi.fn();
    const setEffortChoice = vi.fn();

    applyActiveThreadModelSelect({
      nodeId: "n1",
      thread: lennyThread,
      entryId: "lenny",
      model: "lenny/claude-opus-4-6",
      runtime: lennyRuntime,
      liveModelOption: resolved.liveModelOption,
      liveEffortOption: resolved.liveEffortOption,
      hasActiveSessionForLiveModels: resolved.hasActiveSessionForLiveModels,
      activeEntryForLive: resolved.activeEntryForLive,
      hasStarted: true,
      running: false,
      online: true,
      nextEntryId: "lenny",
      nextModelId: "lenny/gpt-5.4",
      nextEffort: "high",
      setEntry,
      setModel,
      setEffortChoice,
    });

    await vi.waitFor(() =>
      expect(updateThreadSpy).toHaveBeenCalledWith("n1", "t-lenny-switch", {
        modelId: "lenny/gpt-5.4",
        effort: "high",
      }),
    );
    expect(setCfgSpy).not.toHaveBeenCalled();
  });

  it("8. Non-prebaked active model without catalog efforts projects liveEffortOption onto ONLY active model (F-038) and gates absorption cleanly", () => {
    const entries: KernelSnapshot["entries"] = [
      {
        id: "codex",
        label: "Codex",
        command: "codex",
        installed: true,
        automationAllowed: true,
        capabilities: { nativeCompact: true, mcp: true, loadSession: true, cancel: true },
        models: [
          { modelId: "gpt-5.4", name: "GPT-5.4" },
          { modelId: "o3", name: "O3" },
        ],
      },
      {
        id: "lenny",
        label: "账号网关",
        command: "lenny-acp",
        installed: true,
        automationAllowed: true,
        capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
        models: [
          { modelId: "lenny/plain-model", name: "Plain Model" },
          { modelId: "lenny/effort-model", name: "Effort Model", efforts: ["low", "high"] },
        ],
      },
    ];
    const runtimeWithModelAndEffort: NonNullable<KernelSnapshot["threadRuntimeByThread"]>[string] = {
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          interactive: true,
          currentValue: "gpt-5.4",
          options: [
            { value: "gpt-5.4", name: "GPT-5.4" },
            { value: "o3", name: "O3" },
          ],
        },
        {
          id: "reasoning_effort",
          name: "Reasoning Effort",
          category: "reasoning_effort",
          type: "select",
          interactive: true,
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ],
    };

    const res = resolveLiveModelEntries(
      entries,
      makeThread({ entryId: "codex", modelId: "gpt-5.4", acpSessionId: "s-codex-1", status: "idle" }),
      runtimeWithModelAndEffort,
    );
    expect(res.absorbEffortInModelPicker).toBe(true);
    const codexModels = res.entriesWithLiveModels.find((e) => e.id === "codex")!.models;
    const activeGpt = codexModels.find((m) => m.modelId === "gpt-5.4")!;
    const otherO3 = codexModels.find((m) => m.modelId === "o3")!;
    expect(activeGpt.efforts).toEqual(["low", "medium", "high"]);
    expect(activeGpt.defaultEffort).toBe("medium");
    expect(otherO3.efforts).toBeUndefined();
    expect(otherO3.defaultEffort).toBeUndefined();

    // Active session without liveModelOption and without catalog efforts on active model must NOT absorb effort (never lose control)
    const effortOnlyRuntime: NonNullable<KernelSnapshot["threadRuntimeByThread"]>[string] = {
      configOptions: [runtimeWithModelAndEffort.configOptions![1]],
    };
    const codexNoModelOpt = resolveLiveModelEntries(
      entries,
      makeThread({ entryId: "codex", modelId: "gpt-5.4", acpSessionId: "s-codex-2", effort: "high", status: "idle" }),
      effortOnlyRuntime,
    );
    expect(codexNoModelOpt.absorbEffortInModelPicker).toBe(false);

    // Lenny active model without catalog efforts does NOT falsely absorb effort even if liveModelOption is present
    const lennyPlain = resolveLiveModelEntries(
      entries,
      makeThread({ entryId: "lenny", modelId: "lenny/plain-model", acpSessionId: "s-lenny-plain", status: "idle" }),
      runtimeWithModelAndEffort,
    );
    expect(lennyPlain.absorbEffortInModelPicker).toBe(false);
  });
});
