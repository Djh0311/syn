// @vitest-environment happy-dom
import { act, createElement as h, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelSnapshot, type AcpConfigOption, type AcpEntryDescriptor } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import {
  ModelPicker,
  compactTriggerModelName,
  effortMetaFor,
  groupEntryModelFamilies,
  normalizePickerEffort,
  resolveTriggerModelDisplay,
  splitPickerModelEffort,
} from "../src/renderer/widgets/ChatCore/ModelPicker";
import {
  AcpConfigOptionsBar,
  localizeConfigChoiceLabel,
  localizeConfigOptionName,
} from "../src/renderer/widgets/ChatCore/AcpConfigOptionsBar";
import { ChatComposer } from "../src/renderer/widgets/ChatCore/ChatComposer";
import { PermissionPicker } from "../src/renderer/widgets/ChatCore/PermissionPicker";
import { ActiveThreadView } from "../src/renderer/features/chat/ActiveThreadView";
import { ensureTestStorage } from "./testStorage";

const nowIso = "2026-12-12T09:00:00.000Z";
const initialState = store.useWorkbench.getState();

let host: HTMLDivElement;
let root: Root;

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    cb();
    return 1;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  store.useWorkbench.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("v0.3.7 chat UX polish fixes (#1-#5)", () => {
  it("#1 locks ModelPicker popover height when openAbove to eliminate HandoffModal hover oscillation", async () => {
    Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
    Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true });

    const handoffEntry: AcpEntryDescriptor = {
      id: "codex",
      label: "Codex",
      command: "codex-acp",
      installed: true,
      automationAllowed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      defaultModelId: "gpt-5-fixed",
      models: [
        { modelId: "gpt-5-fixed", name: "GPT-5 Fixed" },
        {
          modelId: "gpt-6.3-astra",
          name: "GPT-6.3 Astra",
          efforts: ["low", "medium", "high", "xhigh", "persistent"],
          defaultEffort: "high",
        },
      ],
    };

    await act(async () =>
      root.render(
        h(ModelPicker, {
          entries: [handoffEntry],
          entryId: "codex",
          modelId: "gpt-5-fixed",
          onSelect: vi.fn(),
        }),
      ),
    );

    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')!;
    trigger.getBoundingClientRect = () =>
      ({ top: 500, bottom: 528, left: 220, right: 380, width: 160, height: 28, x: 220, y: 500, toJSON: () => ({}) }) as DOMRect;

    await act(async () => trigger.click());
    await flush();

    const popover = document.body.querySelector<HTMLElement>('[data-testid="unified-model-picker-popover"]')!;
    expect(popover).toBeTruthy();
    expect(popover.style.bottom).toBeTruthy();
    expect(popover.style.top).toBe("");
    const initialHeight = popover.style.height;
    const initialMaxHeight = popover.style.maxHeight;
    const initialBottom = popover.style.bottom;
    expect(initialHeight).toBe("380px");
    expect(initialMaxHeight).toBe(initialHeight);
    expect(popover.innerHTML).not.toContain("max-h-[332px]");

    // Hover between 5-effort flagship model (sorted first!) and single-effort older model -> locked height & bottom NEVER jump!
    const rows = [...popover.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("GPT-6.3 Astra");
    expect(rows[1].textContent).toContain("GPT-5 Fixed");
    await act(async () => {
      rows[0].dispatchEvent(new PointerEvent("pointerover", { bubbles: true, clientX: 280, clientY: 180 }));
    });
    expect(popover.querySelectorAll('[role="radio"]')).toHaveLength(5);
    expect(popover.style.height).toBe(initialHeight);
    expect(popover.style.bottom).toBe(initialBottom);

    await act(async () => {
      rows[1].dispatchEvent(new PointerEvent("pointerover", { bubbles: true, clientX: 280, clientY: 220 }));
    });
    expect(popover.querySelectorAll('[role="radio"]')).toHaveLength(0);
    expect(popover.style.height).toBe(initialHeight);
    expect(popover.style.bottom).toBe(initialBottom);
  });

  it("#2 supports persistent and arbitrary dynamic unknown thinking effort tiers cleanly", async () => {
    // Known levels keep exact labels and ranks
    expect(effortMetaFor("low")).toMatchObject({ id: "low", label: "低", rank: 2 });
    expect(effortMetaFor("high")).toMatchObject({ id: "high", label: "高", rank: 4 });
    expect(effortMetaFor("xhigh")).toMatchObject({ id: "xhigh", label: "超高", rank: 5 });
    expect(effortMetaFor("max")).toMatchObject({ id: "max", label: "极限", rank: 6 });
    expect(effortMetaFor("ultra")).toMatchObject({ id: "ultra", label: "极致", rank: 7 });

    // Persistent + dynamic unknown efforts
    expect(normalizePickerEffort("persistent")).toBe("persistent");
    expect(effortMetaFor("persistent")).toEqual({ id: "persistent", label: "持久", shortLabel: "持久", rank: 65 });
    expect(normalizePickerEffort("quantum")).toBe("quantum");
    expect(effortMetaFor("quantum", 70)).toEqual({ id: "quantum", label: "Quantum", shortLabel: "Quantum", rank: 70 });
    expect(normalizePickerEffort("deep")).toBe("deep");
    expect(effortMetaFor("deep", 71)).toEqual({ id: "deep", label: "Deep", shortLabel: "Deep", rank: 71 });

    // Context window bracket tags like [1m] / [200k] are NOT mistaken for effort tiers
    expect(normalizePickerEffort("1m")).toBeUndefined();
    expect(normalizePickerEffort("200k")).toBeUndefined();
    expect(splitPickerModelEffort("claude-fable-5-2[1m]")).toEqual({ modelId: "claude-fable-5-2[1m]" });
    expect(splitPickerModelEffort("gpt-6.3-astra[persistent]")).toEqual({ modelId: "gpt-6.3-astra", effort: "persistent" });
    expect(splitPickerModelEffort("gpt-6.3-astra[quantum]")).toEqual({ modelId: "gpt-6.3-astra", effort: "quantum" });

    // Bracket-based Codex catalog groups all tiers under one family and sorts known -> persistent -> dynamic
    const codexEntry: AcpEntryDescriptor = {
      id: "codex",
      label: "Codex",
      command: "codex-acp",
      installed: true,
      automationAllowed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      defaultModelId: "gpt-6.3-astra[high]",
      models: [
        { modelId: "gpt-6.3-astra[quantum]", name: "GPT-6.3 Astra (quantum)" },
        { modelId: "gpt-6.3-astra[low]", name: "GPT-6.3 Astra (low)" },
        { modelId: "gpt-6.3-astra[persistent]", name: "GPT-6.3 Astra (persistent)" },
        { modelId: "gpt-6.3-astra[deep]", name: "GPT-6.3 Astra (deep)" },
        { modelId: "gpt-6.3-astra[high]", name: "GPT-6.3 Astra (high)" },
      ],
    };
    const families = groupEntryModelFamilies(codexEntry);
    expect(families).toHaveLength(1);
    expect(families[0].baseName).toBe("GPT-6.3 Astra");
    expect(families[0].variants.map((v) => v.effort?.label)).toEqual(["低", "高", "持久", "Quantum", "Deep"]);

    // Orthogonal explicit efforts array also preserves dynamic rank 70 + idx
    const orthoEntry: AcpEntryDescriptor = {
      ...codexEntry,
      models: [
        {
          modelId: "gpt-6.3-astra",
          name: "GPT-6.3 Astra",
          efforts: ["quantum", "low", "persistent", "deep", "high"],
          defaultEffort: "high",
        },
      ],
    };
    const orthoFam = groupEntryModelFamilies(orthoEntry)[0];
    expect(orthoFam.variants.map((v) => [v.effort?.id, v.effort?.label])).toEqual([
      ["low", "低"],
      ["high", "高"],
      ["persistent", "持久"],
      ["quantum", "Quantum"],
      ["deep", "Deep"],
    ]);

    // End-to-end ModelPicker selection of [persistent] and [quantum]
    const onSelect = vi.fn();
    function Harness() {
      const [sel, setSel] = useState<{ modelId: string; effort?: string }>({
        modelId: "gpt-6.3-astra[high]",
        effort: "high",
      });
      return h(ModelPicker, {
        entries: [codexEntry],
        entryId: "codex",
        modelId: sel.modelId,
        effort: sel.effort,
        onSelect: (e, m, ef) => {
          onSelect(e, m, ef);
          setSel({ modelId: m, effort: ef });
        },
      });
    }
    await act(async () => root.render(h(Harness)));
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')!;
    await act(async () => trigger.click());
    const persistentRadio = [...document.body.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) =>
      b.textContent?.includes("持久"),
    )!;
    expect(persistentRadio).toBeTruthy();
    await act(async () => persistentRadio.click());
    expect(onSelect).toHaveBeenCalledWith("codex", "gpt-6.3-astra[persistent]", "persistent");
    expect(trigger.textContent).toContain("GPT-6.3 Astra");
    expect(trigger.textContent).toContain("持久");

    await act(async () => trigger.click());
    const quantumRadio = [...document.body.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) =>
      b.textContent?.includes("Quantum"),
    )!;
    expect(quantumRadio).toBeTruthy();
    await act(async () => quantumRadio.click());
    expect(onSelect).toHaveBeenCalledWith("codex", "gpt-6.3-astra[quantum]", "quantum");
    expect(trigger.textContent).toContain("Quantum");
  });

  it("#3 keeps thinking effort visible on cold entries and while waiting for WebSocket snapshot sync in ActiveThreadView", async () => {
    // Root cause 1: cold/unprobed entry with empty exact.efforts MUST still show requestedEffort
    const coldEntry: AcpEntryDescriptor = {
      id: "codex",
      label: "Codex",
      command: "codex-acp",
      installed: true,
      automationAllowed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      models: [{ modelId: "gpt-6.3-astra", name: "GPT-6.3 Astra" }],
    };
    expect(resolveTriggerModelDisplay(coldEntry, "gpt-6.3-astra", "persistent")).toMatchObject({
      name: "GPT-6.3 Astra",
      effort: "持久",
    });
    // Non-empty exact.efforts that explicitly omits an effort does NOT show the omitted effort
    const probedEntry: AcpEntryDescriptor = {
      ...coldEntry,
      probeSucceeded: true,
      models: [{ modelId: "gpt-6.3-astra", name: "GPT-6.3 Astra", efforts: ["low", "medium"], defaultEffort: "medium" }],
    };
    expect(resolveTriggerModelDisplay(probedEntry, "gpt-6.3-astra", "xhigh")).toMatchObject({
      name: "GPT-6.3 Astra",
      effort: "低",
    });

    // Root cause 2: ActiveThreadView retains selected effortChoice after HTTP resolves until snapshot catches up
    vi.spyOn(store, "governanceClient").mockReturnValue({
      getWorkflows: async () => ({ items: [] }),
      getMemoryState: async () => ({ startupContext: { content: "hi", charCount: 2, verificationHint: "hint" } }),
      getThreadContextState: async () => ({ enabled: true, applied: false }),
      getQueuedMessages: async () => [],
      getProjectGitInfo: async () => ({ isGitRepo: false, worktreeAllowed: false }),
    } as never);

    const makeSnap = (effortVal: string, threadId = "t-effort-1") =>
      KernelSnapshot.parse({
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
              {
                modelId: "lenny/claude-opus-4-6",
                name: "Claude Opus 4.6",
                efforts: ["low", "medium", "high"],
                defaultEffort: "medium",
              },
            ],
          },
        ],
        projects: [{ projectId: "p-1", machineId: "n1", name: "Proj", cwd: "/tmp/p1", createdAt: nowIso, updatedAt: nowIso }],
        bots: [],
        threads: [
          {
            threadId,
            projectId: "p-1",
            entryId: "lenny",
            modelId: "lenny/claude-opus-4-6",
            acpSessionId: "sid-1",
            effort: effortVal,
            title: "测试对话",
            status: "idle",
            archived: false,
            originKind: "user",
            queuedCount: 0,
            createdAt: nowIso,
            updatedAt: nowIso,
            lastActivityAt: nowIso,
          },
        ],
        pendingApprovals: [],
        touchedFilesByThread: {},
        threadRuntimeByThread: {
          [threadId]: {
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
                currentValue: effortVal,
                options: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
              },
            ],
          },
        },
      });

    const snapBefore = makeSnap("medium");
    const nodeBefore: store.NodeView = {
      config: { nodeId: "n1", label: "N1", baseUrl: "http://127.0.0.1:18999", token: "", isLocal: true },
      status: "online",
      snapshot: snapBefore,
    };
    store.useWorkbench.setState({
      nodes: { n1: nodeBefore },
      selected: { nodeId: "n1", threadId: "t-effort-1" },
      items: [{ type: "user", itemId: "u1", threadId: "t-effort-1", text: "hi", createdAt: nowIso }],
    });

    // HTTP calls resolve BEFORE WS snapshot updates store.nodes.n1.snapshot!
    const setCfgSpy = vi.spyOn(store, "setThreadConfigOption").mockResolvedValue({
      runtime: snapBefore.threadRuntimeByThread?.["t-effort-1"],
      thread: snapBefore.threads[0],
    } as never);
    const updateThreadSpy = vi.spyOn(store, "updateThread").mockResolvedValue({
      ...snapBefore.threads[0],
      effort: "high",
    } as never);

    await act(async () =>
      root.render(
        h(ActiveThreadView, {
          node: nodeBefore,
          thread: snapBefore.threads[0],
          drawer: false,
          toggleDrawer: vi.fn(),
        }),
      ),
    );
    await flush();

    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')!;
    expect(trigger.textContent).toContain("中");

    await act(async () => trigger.click());
    const highRadio = [...document.body.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) =>
      b.textContent?.includes("高"),
    )!;
    expect(highRadio).toBeTruthy();
    await act(async () => highRadio.click());
    await flush();

    expect(setCfgSpy).toHaveBeenCalledWith("n1", "t-effort-1", "reasoning_effort", "high");
    expect(updateThreadSpy).toHaveBeenCalledWith("n1", "t-effort-1", {
      modelId: "lenny/claude-opus-4-6",
      effort: "high",
    });
    // Even after HTTP resolved with stale snapshot, trigger MUST still display "高"!
    expect(trigger.textContent).toContain("高");

    // Once delayed WS snapshot arrives with effort="high", UI seamlessly stays on "高"
    const snapSynced = makeSnap("high");
    const nodeSynced: store.NodeView = { ...nodeBefore, snapshot: snapSynced };
    store.useWorkbench.setState({ nodes: { n1: nodeSynced } });
    await act(async () =>
      root.render(
        h(ActiveThreadView, {
          node: nodeSynced,
          thread: snapSynced.threads[0],
          drawer: false,
          toggleDrawer: vi.fn(),
        }),
      ),
    );
    await flush();
    expect(trigger.textContent).toContain("高");

    // Switching thread resets optimistic effortChoice immediately
    const snapOther = makeSnap("low", "t-effort-2");
    const nodeOther: store.NodeView = { ...nodeBefore, snapshot: snapOther };
    store.useWorkbench.setState({ nodes: { n1: nodeOther }, selected: { nodeId: "n1", threadId: "t-effort-2" } });
    await act(async () =>
      root.render(
        h(ActiveThreadView, {
          node: nodeOther,
          thread: snapOther.threads[0],
          drawer: false,
          toggleDrawer: vi.fn(),
        }),
      ),
    );
    await flush();
    expect(trigger.textContent).toContain("低");

    // Failed HTTP call rolls back optimistic effortChoice cleanly
    setCfgSpy.mockRejectedValueOnce(new Error("boom"));
    await act(async () => trigger.click());
    const highRadio2 = [...document.body.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) =>
      b.textContent?.includes("高"),
    )!;
    await act(async () => highRadio2.click());
    await flush();
    expect(trigger.textContent).toContain("低");
  });

  it("#4 strips verbose plan prefixes in ModelPicker trigger (keeping full tooltip) and wraps narrow running composer without clipping Stop", async () => {
    expect(compactTriggerModelName("Google AI Ultra plan / Gemini 4 Neon")).toBe("Gemini 4 Neon");
    expect(compactTriggerModelName("Google AI Pro plan / Gemini 3 Pro")).toBe("Gemini 3 Pro");
    expect(compactTriggerModelName("Google AI Plus plan / Gemini 3 Flash")).toBe("Gemini 3 Flash");
    expect(compactTriggerModelName("OpenRouter / Claude Opus 4.6")).toBe("Claude Opus 4.6");
    expect(compactTriggerModelName("Anthropic / Claude Sonnet 4.6")).toBe("Claude Sonnet 4.6");
    expect(compactTriggerModelName("OpenAI / GPT-5.4")).toBe("GPT-5.4");

    const opencodeEntry: AcpEntryDescriptor = {
      id: "opencode",
      label: "OpenCode",
      command: "opencode",
      installed: true,
      automationAllowed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      defaultModelId: "google/gemini-4-neon",
      models: [
        {
          modelId: "google/gemini-4-neon",
          name: "Google AI Ultra plan / Gemini 4 Neon",
          efforts: ["low", "high", "xhigh"],
          defaultEffort: "xhigh",
        },
      ],
    };

    await act(async () =>
      root.render(
        h(
          "div",
          { style: { width: "312px" } },
          h(ChatComposer, {
            value: "跟进一下",
            onChange: vi.fn(),
            onSend: vi.fn(),
            onStop: vi.fn(),
            running: true,
            stopReady: true,
            canSend: true,
            canRunAction: true,
            modelSlot: h(ModelPicker, {
              entries: [opencodeEntry],
              entryId: "opencode",
              modelId: "google/gemini-4-neon",
              effort: "xhigh",
              onSelect: vi.fn(),
            }),
            permissionSlot: h(PermissionPicker, {
              value: "ask",
              change: vi.fn(),
            }),
          }),
        ),
      ),
    );

    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')!;
    expect(trigger.textContent).toContain("Gemini 4 Neon");
    expect(trigger.textContent).toContain("超高");
    expect(trigger.textContent).not.toContain("Google AI Ultra plan");
    expect(trigger.getAttribute("title")).toContain("Google AI Ultra plan / Gemini 4 Neon");

    const toolbar = host.querySelector<HTMLElement>('[data-testid="composer-toolbar"]')!;
    expect(toolbar.className).toContain("flex-wrap");
    expect(toolbar.className).toContain("gap-y-1.5");
    expect(toolbar.className).not.toContain("flex-nowrap");

    const rightBar = host.querySelector<HTMLElement>('[data-testid="composer-bottom-right"]')!;
    expect(rightBar.className).toContain("max-w-full");
    expect(rightBar.className).toContain("flex-wrap");
    expect(rightBar.className).toContain("justify-end");
    expect(rightBar.className).toContain("gap-1");
    expect(rightBar.className).not.toContain("flex-nowrap");

    const runActions = host.querySelector<HTMLElement>('[data-testid="running-send-actions"]')!;
    expect(runActions.className).toContain("gap-1");
    const queueBtn = [...runActions.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("改为排队"),
    )!;
    const steerBtn = [...runActions.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("直接插话"),
    )!;
    const stopBtn = runActions.querySelector<HTMLButtonElement>('button[aria-label="停止"]')!;
    expect(queueBtn.className).toContain("px-2");
    expect(steerBtn.className).toContain("px-2");
    expect(stopBtn).toBeTruthy();
  });

  it("#5 localizes OpenCode Build/Plan mode and common ACP config options cleanly without leaking raw English", async () => {
    expect(localizeConfigOptionName({ id: "mode", name: "Mode" })).toBe("工作模式");
    expect(localizeConfigOptionName({ id: "agent", name: "Agent" })).toBe("工作模式");
    expect(localizeConfigOptionName({ id: "preset", name: "Preset" })).toBe("预设");
    expect(localizeConfigOptionName({ id: "reasoning_effort", name: "Reasoning Effort" })).toBe("思考深度");
    expect(localizeConfigOptionName({ id: "effort", name: "Effort" })).toBe("思考深度");
    expect(localizeConfigOptionName({ id: "reasoning", name: "Reasoning" })).toBe("思考深度");
    expect(localizeConfigOptionName({ id: "thought_level", name: "思考档位" })).toBe("思考档位");

    // Mode choice labels
    for (const [val, expected] of [
      ["build", "构建"],
      ["plan", "规划"],
      ["ask", "问答"],
      ["chat", "对话"],
      ["code", "编码"],
      ["agent", "代理"],
      ["architect", "架构"],
      ["edit", "编辑"],
      ["debug", "调试"],
      ["review", "审查"],
      ["research", "调研"],
      ["auto", "自动"],
      ["default", "默认"],
      ["general", "通用"],
      ["explore", "探索"],
      ["bypass", "跳过确认"],
    ] as const) {
      expect(localizeConfigChoiceLabel("mode", val, val.toUpperCase())).toBe(expected);
      expect(localizeConfigChoiceLabel("agent", val, val)).toBe(expected);
    }

    // Generic choice labels
    expect(localizeConfigChoiceLabel("reasoning_effort", "persistent", "Persistent")).toBe("持久");
    expect(localizeConfigChoiceLabel("reasoning_effort", "minimal", "Minimal")).toBe("极简");
    expect(localizeConfigChoiceLabel("reasoning_effort", "none", "None")).toBe("关闭");
    expect(localizeConfigChoiceLabel("reasoning_effort", "off", "Off")).toBe("关闭");
    expect(localizeConfigChoiceLabel("reasoning_effort", "ultra", "Ultra")).toBe("极致");
    expect(localizeConfigChoiceLabel("reasoning_effort", "max", "Max")).toBe("最大");
    expect(localizeConfigChoiceLabel("preset", "fast", "Fast")).toBe("快速");
    expect(localizeConfigChoiceLabel("preset", "deep", "Deep")).toBe("深度");

    const opencodeModeOpt: AcpConfigOption = {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      interactive: true,
      currentValue: "build",
      options: [
        { value: "build", name: "Build" },
        { value: "plan", name: "Plan" },
        { value: "ask", name: "Ask" },
      ],
    };

    await act(async () =>
      root.render(
        h(AcpConfigOptionsBar, {
          nodeId: "n1",
          threadId: "t-opencode-1",
          entryId: "opencode",
          configOptions: [opencodeModeOpt],
        }),
      ),
    );

    const bar = host.querySelector('[data-testid="acp-config-options-bar"]')!;
    expect(bar.textContent).toContain("模式：");
    expect(bar.textContent).toContain("构建");
    expect(bar.textContent).not.toContain("Build");

    const modeTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="工作模式"]')!;
    expect(modeTrigger).toBeTruthy();
    modeTrigger.getBoundingClientRect = () =>
      ({ top: 40, bottom: 64, left: 40, right: 120, width: 80, height: 24, x: 40, y: 40, toJSON: () => ({}) }) as DOMRect;
    await act(async () => modeTrigger.click());
    const menuTexts = [...document.body.querySelectorAll('[role="option"]')].map((el) => el.textContent ?? "");
    expect(menuTexts.some((t) => t.includes("构建"))).toBe(true);
    expect(menuTexts.some((t) => t.includes("规划"))).toBe(true);
    expect(menuTexts.some((t) => t.includes("问答"))).toBe(true);
    expect(menuTexts.some((t) => /\b(Build|Plan|Ask)\b/.test(t))).toBe(false);
  });
});

it("keeps a verified variant name on family readback and catalog refresh without substituting other providers", async () => {
  const entry: AcpEntryDescriptor = {
    id:"codex",label:"Codex",command:"codex-acp",installed:true,automationAllowed:true,
    capabilities:{nativeCompact:false,mcp:false,loadSession:true,cancel:true},
    defaultModelId:"unrelated",
    models:[{modelId:"unrelated", name:"Other"}, ...["low","high"].map(variantEffort=>({
      modelId:`gpt-6.3-astra[${variantEffort}]`, familyId:"gpt-6.3-astra", familyName:"6.3 Astra",
      name:`6.3 Astra (${variantEffort})`, variantEffort,
    }))],
  };
  const show = async (e:AcpEntryDescriptor, modelId:string, refreshing = false) => {
    await act(async () => root.render(h(ModelPicker,{entries:[e],entryId:e.id,modelId,effort:"high",refreshing,onSelect:vi.fn()})));
    return host.querySelector('[data-testid="unified-model-picker-trigger"]')?.textContent;
  };
  const picked = await show(entry,"gpt-6.3-astra[high]");
  expect(picked).toContain("6.3 Astra");
  expect(await show(entry,"gpt-6.3-astra")).toBe(picked);
  expect(await show({...entry,models:[]},"gpt-6.3-astra",true)).toBe(picked);
  expect(await show({...entry,id:"another",models:[]},"gpt-6.3-astra",true)).not.toContain("6.3 Astra");
  expect(await show(entry,"unknown-id")).toContain("unknown-id");
  expect(await show(entry,"unrelated")).toContain("Other");
});

it("lets the picker browse while a selection is pending, then accepts exactly one new choice",async()=>{
 const entry:AcpEntryDescriptor={id:"codex", label:"Codex", command:"codex", installed:true,automationAllowed:true,
   capabilities:{nativeCompact:false,mcp:false,loadSession:true,cancel:true},
   models:[{modelId:"m1",name:"First"},{modelId:"m2",name:"Second"}]};
 const select=vi.fn();
 const render=async(selectionPending:boolean)=>act(async()=>root.render(h(ModelPicker,{entries:[entry],entryId:entry.id,modelId:"m1",selectionPending,onSelect:select})));
 await render(true);
 await act(async()=>host.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')!.click());
 const opt=()=>[...document.querySelectorAll<HTMLElement>('[role="option"]')].find(e=>e.textContent?.includes("Second"))!;
 await act(async()=>opt().click());
 expect(select).not.toHaveBeenCalled();
 expect(opt().getAttribute("aria-disabled")).toBe("true");
 await render(false);
 await act(async()=>opt().click());
 expect(select).toHaveBeenCalledTimes(1);
 expect(select.mock.calls[0][1]).toBe("m2");
});
