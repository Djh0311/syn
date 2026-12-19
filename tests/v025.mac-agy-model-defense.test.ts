// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelSnapshot, type AcpEntryDescriptor } from "../src/shared/protocol";
import { legacySetModelFallback, normalizeConfigOptions, projectModelsFromConfigOptions, sanitizeAcpModelId } from "../src/kernel/acpEngine";
import {
  groupEntryModelFamilies,
  hasPrebakedEffortModelId,
  resolveTriggerModelDisplay,
} from "../src/renderer/widgets/ChatCore/ModelPicker";
import { ChatView, DraftChatView } from "../src/renderer/features/chat/ChatView";
import {
  draftDefaults,
  isEntryModelAvailable,
  isPoisonedDoubleEffortModelId,
  loadLastModelChoice,
  sanitizePoisonedModelId,
  saveLastModelChoice,
  useWorkbench,
  type NodeView,
} from "../src/renderer/store/workbenchStore";
import { ensureTestStorage } from "./testStorage";

const at = "2026-01-01T00:00:00.000Z";
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };

const activeRoots: Array<{ root: ReturnType<typeof createRoot>; container: HTMLElement }> = [];
beforeEach(() => {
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

describe("Mac AGY thinking-suffix 3-layer frontend defense", () => {
  it("Layer 1 (ModelPicker): NEVER appends [effort] onto models with variantEffort or prebaked -<level>/[...] suffixes", () => {
    const macAgyEntry: AcpEntryDescriptor = {
      id: "agy",
      label: "Antigravity",
      command: "agy-acp",
      installed: true,
      defaultModelId: "gemini-4-neon-xhigh",
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [
        // Prebaked hyphenated Mac AGY models — even if dirty catalog attaches `efforts` or `variantEffort`!
        {
          modelId: "gemini-4-neon-low",
          name: "Gemini 4 Neon (low)",
          familyId: "gemini-4-neon",
          familyName: "Gemini 4 Neon",
          variantEffort: "low",
          efforts: ["low", "high", "xhigh"],
        },
        {
          modelId: "gemini-4-neon-high",
          name: "Gemini 4 Neon (high)",
          familyId: "gemini-4-neon",
          familyName: "Gemini 4 Neon",
          variantEffort: "high",
          efforts: ["low", "high", "xhigh"],
        },
        {
          modelId: "gemini-4-neon-xhigh",
          name: "Gemini 4 Neon (xhigh)",
          familyId: "gemini-4-neon",
          familyName: "Gemini 4 Neon",
          variantEffort: "xhigh",
          efforts: ["low", "high", "xhigh"],
        },
        // Prebaked hyphenated WITHOUT variantEffort but WITH dirty efforts
        {
          modelId: "claude-sonnet-high",
          name: "Claude Sonnet High",
          efforts: ["low", "high"],
        },
        // Already bracketed model WITH dirty efforts
        {
          modelId: "gpt-5[high]",
          name: "GPT-5 (high)",
          efforts: ["low", "high"],
        },
        // Clean base model WITHOUT prebaked suffix -> SHOULD still synthesize [effort] variants!
        {
          modelId: "claude-opus-4-6",
          name: "Claude Opus 4.6",
          efforts: ["low", "medium", "high"],
        },
        // Standalone model ending in -max with no siblings -> stays standalone without double-suffix!
        {
          modelId: "qwen-3-max",
          name: "Qwen 3 Max",
        },
      ],
    };

    expect(hasPrebakedEffortModelId("gemini-4-neon-xhigh")).toBe(true);
    expect(hasPrebakedEffortModelId("gpt-5[high]")).toBe(true);
    expect(hasPrebakedEffortModelId("claude-opus-4-6")).toBe(false);

    const families = groupEntryModelFamilies(macAgyEntry);
    const allVariantIds = families.flatMap((f) => f.variants.map((v) => v.modelId));

    // ZERO double-suffixed IDs anywhere!
    for (const id of allVariantIds) {
      expect(isPoisonedDoubleEffortModelId(id)).toBe(false);
      expect(id).not.toMatch(/-(?:none|minimal|low|medium|high|xhigh|max|ultra)\[/i);
      expect(id).not.toMatch(/\[[^\]]+\]\[[^\]]+\]/);
    }

    // Mac AGY gemini-4-neon grouped into ONE family with literal prebaked model IDs!
    const neonFamily = families.find((f) => f.key === "agy::gemini-4-neon");
    expect(neonFamily).toBeTruthy();
    expect(neonFamily!.variants.map((v) => v.modelId)).toEqual([
      "gemini-4-neon-low",
      "gemini-4-neon-high",
      "gemini-4-neon-xhigh",
    ]);

    // Clean base model claude-opus-4-6 keeps clean modelId + orthogonal effort metadata (F-038: never synthesizes model[effort])
    const opusFamily = families.find((f) => f.key === "agy::claude-opus-4-6");
    expect(opusFamily?.variants.map((v) => v.modelId)).toEqual([
      "claude-opus-4-6",
      "claude-opus-4-6",
      "claude-opus-4-6",
    ]);
    expect(opusFamily?.variants.map((v) => v.effort?.id)).toEqual(["low", "medium", "high"]);

    // Standalone qwen-3-max stays intact
    expect(families.some((f) => f.key === "agy::qwen-3-max" && f.variants[0]?.modelId === "qwen-3-max")).toBe(true);

    // resolveTriggerModelDisplay flags poisoned gemini-4-neon-xhigh[xhigh] as unavailable
    const display = resolveTriggerModelDisplay(macAgyEntry, "gemini-4-neon-xhigh[xhigh]");
    expect(display?.unavailable).toBe(true);
  });

  it("Layer 2 (workbenchStore): draftDefaults checks !m.variantEffort, isolates last model by nodeId, and auto-heals poisoned localStorage", () => {
    // 1. Poisoned sanitization helpers
    expect(isPoisonedDoubleEffortModelId("gemini-4-neon-xhigh[xhigh]")).toBe(true);
    expect(isPoisonedDoubleEffortModelId("gemini-4-neon-xhigh[high]")).toBe(true);
    expect(isPoisonedDoubleEffortModelId("claude-opus[high][high]")).toBe(true);
    expect(isPoisonedDoubleEffortModelId("claude-opus[high]")).toBe(false);
    expect(isPoisonedDoubleEffortModelId("gemini-4-neon-xhigh")).toBe(false);
    expect(sanitizePoisonedModelId("gemini-4-neon-xhigh[xhigh]")).toBe("gemini-4-neon-xhigh");
    expect(sanitizePoisonedModelId("gemini-4-neon-xhigh[xhigh][high]")).toBe("gemini-4-neon-xhigh");
    expect(sanitizePoisonedModelId("claude-opus[high][high]")).toBe("claude-opus[high]");
    expect(sanitizePoisonedModelId("claude-opus[high]")).toBe("claude-opus[high]");

    // 2. isEntryModelAvailable / draftDefaults reject [effort] on a model with variantEffort or prebaked suffix!
    const macSnap = KernelSnapshot.parse({
      epoch: "mac-e1",
      seq: 1,
      machine: { machineId: "mac-node", hostname: "mac", displayName: "Mac", osKind: "mac" },
      entries: [
        {
          id: "agy",
          label: "AGY",
          command: "agy-acp",
          installed: true,
          defaultModelId: "gemini-4-neon-xhigh",
          capabilities: { mcp: true, loadSession: true, cancel: true },
          models: [
            {
              modelId: "gemini-4-neon-xhigh",
              name: "Gemini 4 Neon (xhigh)",
              variantEffort: "xhigh",
              efforts: ["low", "high", "xhigh"],
            },
            {
              modelId: "clean-variant",
              name: "Clean Variant",
              variantEffort: "high",
              efforts: ["low", "high"],
            },
            {
              modelId: "clean-base",
              name: "Clean Base",
              efforts: ["low", "high"],
            },
          ],
        },
      ],
      projects: [{ projectId: "p-mac", machineId: "mac-node", name: "MacProj", cwd: "/Users/mac/p", ...times }],
      threads: [],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    const agyEntry = macSnap.entries[0];
    expect(isEntryModelAvailable(agyEntry, "gemini-4-neon-xhigh[xhigh]")).toBe(false);
    expect(isEntryModelAvailable(agyEntry, "clean-variant[high]")).toBe(false); // MUST fail because m.variantEffort is set!
    expect(isEntryModelAvailable(agyEntry, "clean-base[high]")).toBe(true);
    expect(isEntryModelAvailable(agyEntry, "gemini-4-neon-xhigh")).toBe(true);

    // 3. Legacy poisoned v1 localStorage is auto-healed on read!
    localStorage.setItem("syn-last-model-v1", JSON.stringify({ entryId: "agy", modelId: "gemini-4-neon-xhigh[xhigh]" }));
    expect(loadLastModelChoice("mac-node")).toEqual({ entryId: "agy", modelId: "gemini-4-neon-xhigh" });
    expect(JSON.parse(localStorage.getItem("syn-last-model-v1")!)).toEqual({
      entryId: "agy",
      modelId: "gemini-4-neon-xhigh",
    });

    // 4. Per-node isolation in v2 localStorage (Mac node NEVER poisons WSL node!)
    saveLastModelChoice("agy", "gemini-4-neon-xhigh[xhigh]", "mac-node");
    expect(loadLastModelChoice("mac-node")).toEqual({ entryId: "agy", modelId: "gemini-4-neon-xhigh" });
    expect(loadLastModelChoice("wsl-node")).toEqual({});

    // Direct poisoned write into v2 localStorage is also auto-healed on read!
    localStorage.setItem(
      "syn-last-model-by-node-v2",
      JSON.stringify({ "mac-node": { entryId: "agy", modelId: "gemini-4-neon-xhigh[xhigh]" } }),
    );
    expect(loadLastModelChoice("mac-node")).toEqual({ entryId: "agy", modelId: "gemini-4-neon-xhigh" });
    expect(JSON.parse(localStorage.getItem("syn-last-model-by-node-v2")!)["mac-node"].modelId).toBe("gemini-4-neon-xhigh");

    // 5. draftDefaults cleans poisoned defaultModel and isolates per nodeId
    const wslSnap = KernelSnapshot.parse({
      epoch: "wsl-e1",
      seq: 1,
      machine: { machineId: "wsl-node", hostname: "wsl", displayName: "WSL", osKind: "linux" },
      entries: [
        {
          id: "agy",
          label: "AGY",
          command: "agy-acp",
          installed: true,
          defaultModelId: "claude-opus-4-6",
          capabilities: { mcp: true, loadSession: true, cancel: true },
          models: [{ modelId: "claude-opus-4-6", name: "Claude Opus 4.6", efforts: ["high"] }],
        },
      ],
      projects: [{ projectId: "p-wsl", machineId: "wsl-node", name: "WslProj", cwd: "/home/wsl/p", ...times }],
      threads: [],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    expect(draftDefaults(macSnap, undefined, undefined, "mac-node")).toEqual({
      entryId: "agy",
      modelId: "gemini-4-neon-xhigh",
    });
    expect(draftDefaults(wslSnap, undefined, undefined, "wsl-node")).toEqual({
      entryId: "agy",
      modelId: "claude-opus-4-6",
    });
  });

  it("Layer 3 (ChatView): auto-cleans poisoned double-suffix in DraftChatView & ChatView and recomputes clean defaults on cross-node switch", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const macSnap = KernelSnapshot.parse({
      epoch: "mac-e1",
      seq: 1,
      machine: { machineId: "mac-node", hostname: "mac", displayName: "Mac", osKind: "mac" },
      entries: [
        {
          id: "agy",
          label: "AGY",
          command: "agy-acp",
          installed: true,
          defaultModelId: "gemini-4-neon-xhigh",
          capabilities: { mcp: true, loadSession: true, cancel: true },
          models: [
            {
              modelId: "gemini-4-neon-xhigh",
              name: "Gemini 4 Neon (xhigh)",
              variantEffort: "xhigh",
              efforts: ["low", "high", "xhigh"],
            },
          ],
        },
      ],
      projects: [{ projectId: "p-mac", machineId: "mac-node", name: "MacProj", cwd: "/Users/mac/p", ...times }],
      threads: [
        {
          threadId: "t-mac-poisoned",
          title: "Poisoned Mac Thread",
          projectId: "p-mac",
          entryId: "agy",
          modelId: "gemini-4-neon-xhigh[xhigh]",
          status: "idle",
          archived: false,
          ...times,
        },
      ],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    const wslSnap = KernelSnapshot.parse({
      epoch: "wsl-e1",
      seq: 1,
      machine: { machineId: "wsl-node", hostname: "wsl", displayName: "WSL", osKind: "linux" },
      entries: [
        {
          id: "agy",
          label: "AGY",
          command: "agy-acp",
          installed: true,
          defaultModelId: "claude-sonnet-4",
          capabilities: { mcp: true, loadSession: true, cancel: true },
          models: [{ modelId: "claude-sonnet-4", name: "Claude Sonnet 4", efforts: ["high"] }],
        },
      ],
      projects: [{ projectId: "p-wsl", machineId: "wsl-node", name: "WslProj", cwd: "/home/wsl/p", ...times }],
      threads: [],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    const macNode: NodeView = {
      config: { nodeId: "mac-node", label: "Mac", baseUrl: "http://mac.test", token: "", isLocal: false },
      status: "online",
      snapshot: macSnap,
    };
    const wslNode: NodeView = {
      config: { nodeId: "wsl-node", label: "WSL", baseUrl: "http://wsl.test", token: "", isLocal: true },
      status: "online",
      snapshot: wslSnap,
    };

    // 1. DraftChatView auto-cleans poisoned draft.modelId on mount!
    useWorkbench.setState({
      nodes: { "mac-node": macNode, "wsl-node": wslNode },
      draftChat: {
        draftId: "d-1",
        nodeId: "mac-node",
        projectId: "p-mac",
        entryId: "agy",
        modelId: "gemini-4-neon-xhigh[xhigh]",
        modelPicked: true,
        text: "",
      },
      selected: undefined,
      items: [],
    });
    const draftContainer = document.body.appendChild(document.createElement("div"));
    const draftRoot = createRoot(draftContainer);
    activeRoots.push({ root: draftRoot, container: draftContainer });
    function DraftHost() {
      const draft = useWorkbench((s) => s.draftChat)!;
      return h(DraftChatView, { draft });
    }
    await act(async () => draftRoot.render(h(DraftHost)));
    expect(useWorkbench.getState().draftChat?.modelId).toBe("gemini-4-neon-xhigh");
    expect(draftContainer.textContent).not.toContain("[xhigh]");

    // 2. Switching project/node from Mac -> WSL via SelectMenu clears Mac model and loads clean WSL node defaults!
    const projectTrigger = draftContainer.querySelector<HTMLButtonElement>("button[aria-label='目标项目']");
    expect(projectTrigger).toBeTruthy();
    vi.spyOn(projectTrigger!, "getBoundingClientRect").mockReturnValue({
      top: 40, bottom: 72, left: 20, right: 200, width: 180, height: 32, x: 20, y: 40, toJSON: () => ({}),
    } as DOMRect);
    await act(async () => {
      projectTrigger!.click();
    });
    const wslOption = [...document.querySelectorAll<HTMLElement>("[role='option'], button")].find((el) =>
      el.textContent?.includes("WslProj"),
    );
    expect(wslOption).toBeTruthy();
    await act(async () => {
      wslOption!.click();
    });
    expect(useWorkbench.getState().draftChat?.nodeId).toBe("wsl-node");
    expect(useWorkbench.getState().draftChat?.modelId).toBe("claude-sonnet-4");

    // 3. Existing ChatView with historical poisoned thread.modelId displays & resolves sanitized ID without double suffix!
    useWorkbench.setState({
      selected: { nodeId: "mac-node", threadId: "t-mac-poisoned" },
      items: [],
      loading: false,
      detailError: false,
    });
    const chatContainer = document.body.appendChild(document.createElement("div"));
    const chatRoot = createRoot(chatContainer);
    activeRoots.push({ root: chatRoot, container: chatContainer });
    await act(async () =>
      chatRoot.render(h(ChatView, { node: macNode, thread: macSnap.threads[0], drawer: false, toggleDrawer: vi.fn() })),
    );
    expect(chatContainer.textContent).not.toContain("gemini-4-neon-xhigh[xhigh]");
    expect(chatContainer.textContent).toContain("Gemini 4 Neon");
  });
});


describe("Mac AGY thinking-suffix backend double-insurance", () => {
  it("projects the real Mac agy-acp CLI shape without duplicate families or second effort suffixes", () => {
    // Shape observed from macOS agy-acp: legacy availableModels carries pre-baked
    // hyphen variants while configOptions independently exposes model + thinking_level.
    const legacyModels = {
      currentModelId: "gemini-4-neon-xhigh",
      availableModels: [
        { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (low)" },
        { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (high)" },
        { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (xhigh)" },
        { modelId: "gemini-pro-orchestrator-neon", name: "Gemini Pro Orchestrator Neon" },
      ],
    };
    const configOptions = normalizeConfigOptions([
      {
        id: "model", type: "select", category: "model", currentValue: "gemini-4-neon-xhigh",
        options: [
          { value: "gemini-4-neon-low", name: "Gemini 4 Neon (low)" },
          { value: "gemini-4-neon-high", name: "Gemini 4 Neon (high)" },
          { value: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (xhigh)" },
          { value: "gemini-pro-orchestrator-neon", name: "Gemini Pro Orchestrator Neon" },
        ],
      },
      {
        id: "thinking_level", type: "select", category: "thought_level", currentValue: "xhigh",
        options: [{ value: "low" }, { value: "high" }, { value: "xhigh" }],
      },
    ]);
    const projected = projectModelsFromConfigOptions(configOptions, legacyModels);
    expect(projected.defaultModelId).toBe("gemini-4-neon-xhigh");
    const ids = projected.models?.map((m) => m.modelId) ?? [];
    expect(ids).toEqual([
      "gemini-4-neon-low",
      "gemini-4-neon-high",
      "gemini-4-neon-xhigh",
      "gemini-pro-orchestrator-neon",
    ]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain("gemini-4-neon");
    for (const model of projected.models ?? []) {
      expect(model.modelId).not.toMatch(/\[[^\]]+\]$/u);
      expect(model.modelId).not.toMatch(/-(?:none|minimal|low|medium|high|xhigh|max|ultra)\[/iu);
      if (/gemini-4-neon-/u.test(model.modelId)) expect(model.efforts).toBeUndefined();
    }
    expect(projected.models?.find((m) => m.modelId === "gemini-pro-orchestrator-neon")?.efforts).toBeUndefined();
  });

  it("cleans historical poison and never falls back to an unknown bracket concatenation", () => {
    expect(sanitizeAcpModelId("gemini-4-neon-xhigh[xhigh]")).toBe("gemini-4-neon-xhigh");
    expect(sanitizeAcpModelId("gemini-pro-orchestrator-neon[xhigh]", new Set(["gemini-pro-orchestrator-neon"]))).toBe("gemini-pro-orchestrator-neon");
    expect(sanitizeAcpModelId("claude-opus[high][high]")).toBe("claude-opus[high]");
    expect(legacySetModelFallback("gemini-4-neon-xhigh[xhigh]", new Set(["gemini-4-neon-xhigh"]))).toBe("gemini-4-neon-xhigh");
    expect(legacySetModelFallback("claude-opus[high]", new Set(["claude-opus-high"]))).toBe("claude-opus-high");
    expect(legacySetModelFallback("claude-opus[high]", new Set(["claude-opus"]))).toBe("claude-opus");
  });

  it("mixed catalogs attach efforts per model instead of globally poisoning or globally suppressing them", () => {
    const projected = projectModelsFromConfigOptions(
      normalizeConfigOptions([
        { id: "model", type: "select", category: "model", currentValue: "base", options: [{ value: "base" }, { value: "pre-xhigh" }] },
        { id: "thinking_level", type: "select", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
      ]),
      { availableModels: [{ modelId: "base", name: "Base" }, { modelId: "pre-xhigh", name: "Pre XHigh" }] },
    );
    expect(projected.models?.find((m) => m.modelId === "base")?.efforts).toEqual(["low", "high"]);
    expect(projected.models?.find((m) => m.modelId === "pre-xhigh")?.efforts).toBeUndefined();
  });
});
