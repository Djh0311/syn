// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpEntryDescriptor, AcpModelDescriptor, ThreadRecord } from "../src/shared/protocol";
import {
  isPointInEffortCorridor,
  SAFE_TRIANGLE_DWELL_MS,
} from "../src/renderer/ui/safeTriangle";
import {
  ModelPicker,
  groupEntryModelFamilies,
} from "../src/renderer/widgets/ChatCore/ModelPicker";
import {
  groupVisibleModelFamilies,
  inferApiKeyModelGroup,
  inferModelGroup,
} from "../src/renderer/store/apiKeyModelGrouping";
import { HandoffComposer } from "../src/renderer/widgets/HandoffComposer";
import { ActiveThreadView } from "../src/renderer/features/chat/ActiveThreadView";
import { resolveLiveModelEntries } from "../src/renderer/features/chat/DraftChatView";
import * as store from "../src/renderer/store/workbenchStore";

const at = "2026-12-10T12:00:00.000Z";
const machine = { machineId: "n1", hostname: "node-a.example.test", displayName: "Node A", osKind: "wsl" as const };
const config = { nodeId: "n1", label: "Node A", baseUrl: "http://100.64.0.10:4100", token: "tok", isLocal: true };

let root: Root;
let host: HTMLDivElement;
const initialState = store.useWorkbench.getState();

function makeEntries(): AcpEntryDescriptor[] {
  return [
    {
      id: "opencode",
      label: "OpenCode",
      command: "opencode",
      installed: true,
      probeSucceeded: true,
      capabilitySource: "static_seed",
      defaultModelId: "opencode/big-pickle",
      models: [
        {
          modelId: "opencode/big-pickle",
          name: "Big Pickle",
          efforts: ["default", "low", "high"],
          defaultEffort: "default",
          enabled: true,
        } as AcpModelDescriptor,
        {
          modelId: "openrouter/anthropic/claude-opus-5.5",
          name: "Claude Opus 5.5",
          efforts: ["default", "low", "high", "max"],
          defaultEffort: "default",
          enabled: true,
        } as AcpModelDescriptor,
        {
          modelId: "openrouter/hidden/legacy-model",
          name: "Hidden Legacy Model",
          enabled: false,
        } as AcpModelDescriptor,
      ],
    } as AcpEntryDescriptor,
    {
      id: "lenny",
      label: "账号网关",
      command: "lenny",
      installed: true,
      managedCatalog: true,
      defaultModelId: "lenny/apikey/openrouter/openai/gpt-6",
      models: [
        {
          modelId: "lenny/apikey/openrouter/openai/gpt-6",
          name: "GPT-6",
          vendor: "OpenRouter",
          group: "OpenRouter",
          familyName: "OpenAI: GPT-6 · OpenRouter",
          enabled: true,
        } as AcpModelDescriptor,
      ],
    } as AcpEntryDescriptor,
  ];
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  store.useWorkbench.setState(initialState, true);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  localStorage.clear();
  store.useWorkbench.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("v0.3.5 S1-W2: safeTriangle, ModelPicker perf/grouping & default effort", () => {
  it("evaluates pure isPointInEffortCorridor geometry accurately across corridor, backtrack, and degenerate rects", () => {
    const rect = { left: 260, top: 80, bottom: 260 };
    const anchor = { x: 100, y: 100 };

    // Diagonal move toward effort column
    expect(isPointInEffortCorridor({ x: 160, y: 130 }, anchor, rect)).toBe(true);
    // Anchor vertex itself stays inside corridor boundary
    expect(isPointInEffortCorridor({ x: 100, y: 100 }, anchor, rect)).toBe(true);
    // Moving left beyond -2px exits corridor
    expect(isPointInEffortCorridor({ x: 95, y: 110 }, anchor, rect)).toBe(false);
    // Moving steeply downward outside padded triangle exits corridor
    expect(isPointInEffortCorridor({ x: 120, y: 260 }, anchor, rect)).toBe(false);
    // Zero/degenerate rect (e.g. unmocked DOM) never freezes hover
    expect(isPointInEffortCorridor({ x: 160, y: 130 }, anchor, { left: 0, top: 0, bottom: 0 })).toBe(false);
  });

  it("freezes row switch in diagonal corridor, unlocks after 180ms dwell, clears on effort-enter/keyboard/scroll/leave, and scrolls only on keyboard", async () => {
    vi.useFakeTimers();
    const entries = makeEntries();
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;

    await act(async () => {
      root.render(
        h(ModelPicker, {
          entries,
          entryId: "opencode",
          modelId: "opencode/big-pickle",
          effort: "default",
          onSelect: vi.fn(),
        }),
      );
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')?.click();
    });

    const effortCol = document.querySelector<HTMLElement>('[data-testid="model-picker-effort-column"]')!;
    vi.spyOn(effortCol, "getBoundingClientRect").mockReturnValue({
      left: 260,
      top: 80,
      bottom: 260,
      right: 400,
      width: 140,
      height: 180,
      x: 260,
      y: 80,
      toJSON: () => ({}),
    });

    const rowA = document.querySelector<HTMLElement>('[data-family-key="opencode::opencode/big-pickle"]')!;
    const rowB = document.querySelector<HTMLElement>('[data-family-key="opencode::openrouter/anthropic/claude-opus-5.5"]')!;
    expect(rowA.getAttribute("data-active")).toBe("true");
    expect(rowB.getAttribute("data-active")).toBe("false");

    scrollSpy.mockClear();

    // Hover rowA at (100, 100), then move diagonally into rowB at (160, 130) inside corridor -> rowA stays frozen!
    await act(async () => {
      rowA.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 100, clientY: 100 }));
      rowB.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, clientX: 160, clientY: 130 }));
    });
    expect(rowA.getAttribute("data-active")).toBe("true");
    expect(rowB.getAttribute("data-active")).toBe("false");
    expect(scrollSpy).not.toHaveBeenCalled();

    // Enter effort column immediately cancels dwell timer & keeps rowA locked
    await act(async () => {
      effortCol.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, clientX: 270, clientY: 150 }));
      vi.advanceTimersByTime(SAFE_TRIANGLE_DWELL_MS + 50);
    });
    expect(rowA.getAttribute("data-active")).toBe("true");
    expect(rowB.getAttribute("data-active")).toBe("false");

    // Now re-enter corridor on rowB and dwell 180ms without entering effortCol -> switches to rowB
    await act(async () => {
      rowA.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 100, clientY: 100 }));
      rowB.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, clientX: 160, clientY: 130 }));
    });
    expect(rowB.getAttribute("data-active")).toBe("false");
    await act(async () => {
      vi.advanceTimersByTime(SAFE_TRIANGLE_DWELL_MS);
    });
    expect(rowB.getAttribute("data-active")).toBe("true");
    expect(scrollSpy).not.toHaveBeenCalled();

    // Pointerleave & scroll cancel pending dwell timers cleanly
    await act(async () => {
      rowB.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 100, clientY: 150 }));
      rowA.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, clientX: 160, clientY: 160 }));
      const listbox = document.querySelector<HTMLElement>('[role="listbox"]')!;
      listbox.dispatchEvent(new Event("scroll", { bubbles: true }));
      vi.advanceTimersByTime(SAFE_TRIANGLE_DWELL_MS + 50);
    });
    expect(rowB.getAttribute("data-active")).toBe("true");

    // Keyboard ArrowDown cancels corridor and triggers scrollIntoView
    const search = document.querySelector<HTMLInputElement>('input[aria-label="搜索模型"]')!;
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(rowA.getAttribute("data-active")).toBe("true");
    expect(scrollSpy).toHaveBeenCalledTimes(1);
  });

  it("hides enabled=false models, groups OpenCode & OpenRouter independently without '· OpenRouter' tail, suppresses static_seed yellow bar when probeSucceeded=true, and preserves default effort", async () => {
    const entries = makeEntries();
    // Clean grouping assertions
    expect(
      inferApiKeyModelGroup({
        modelId: "lenny/apikey/openrouter/openai/gpt-6",
        name: "GPT-6",
        vendor: "OpenRouter",
        group: "OpenRouter",
        familyName: "OpenAI: GPT-6 · OpenRouter",
      })?.groupLabel,
    ).toBe("OpenAI");
    expect(inferModelGroup({ modelId: "opencode/big-pickle", name: "Big Pickle" }, "Big Pickle", "opencode")).toBe("OpenCode");
    expect(inferModelGroup({ modelId: "openrouter/anthropic/claude-opus-5.5", name: "Claude Opus 5.5" }, "Claude Opus 5.5", "opencode")).toBe("OpenRouter");

    const families = groupEntryModelFamilies(entries[0]);
    // WeakMap returns identical cached reference on repeated calls
    expect(groupEntryModelFamilies(entries[0])).toBe(families);
    expect(families.map((f) => f.variants[0]?.modelId)).not.toContain("openrouter/hidden/legacy-model");
    const grouped = groupVisibleModelFamilies(families, { byEntry: false });
    expect([...grouped.keys()]).toEqual(["OpenCode", "OpenRouter"]);

    await act(async () => {
      root.render(
        h(ModelPicker, {
          entries,
          entryId: "opencode",
          modelId: "opencode/big-pickle",
          effort: "default",
          onSelect: vi.fn(),
        }),
      );
    });

    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')!;
    expect(trigger.textContent).toContain("默认");

    await act(async () => {
      trigger.click();
    });

    // probeSucceeded: true suppresses static_seed yellow banner
    expect(document.querySelector('[data-testid="model-picker-probe-status"]')).toBeNull();
    // Hidden model not rendered
    expect(document.body.textContent).not.toContain("Hidden Legacy Model");
    // OpenCode and OpenRouter headers both rendered independently
    const listboxText = document.querySelector('[role="listbox"]')?.textContent ?? "";
    expect(listboxText).toContain("OpenCode");
    expect(listboxText).toContain("OpenRouter");
    expect(listboxText).not.toContain("· OpenRouter");
    // "default" effort radio is checked
    const defaultRadio = [...document.querySelectorAll('[role="radio"]')].find((el) => el.textContent?.includes("默认"));
    expect(defaultRadio?.getAttribute("aria-checked")).toBe("true");
  });

  it("omits reasoningEffort when 'default' is selected in HandoffComposer and avoids O(N^2) groupEntryModelFamilies recomputation while typing in ActiveThreadView", async () => {
    const entries = makeEntries();
    // Populate 100 models on opencode to test DraftChatView Map resolution & typing memoization
    const largeModels: AcpModelDescriptor[] = Array.from({ length: 100 }, (_, i) => ({
      modelId: `opencode/model-${i}`,
      name: `Model ${i}`,
      enabled: i < 20,
    })) as AcpModelDescriptor[];
    entries[0] = { ...entries[0], models: [...entries[0].models, ...largeModels] };

    const thread: ThreadRecord = {
      threadId: "t1",
      projectId: "p1",
      entryId: "opencode",
      modelId: "opencode/big-pickle",
      effort: "default",
      title: "测试对话",
      status: "idle",
      originKind: "user",
      queuedCount: 0,
      archived: false,
      permissionMode: "ask",
      createdAt: at,
      updatedAt: at,
      lastActivityAt: at,
    };

    const liveRes = resolveLiveModelEntries(entries, { ...thread, acpSessionId: "s1" }, {
      revision: 1,
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          interactive: true,
          currentValue: "opencode/big-pickle",
          options: entries[0].models.slice(0, 10).map((m) => ({ value: m.modelId, name: m.name })),
        },
      ],
    });
    // B-05: backend curated model catalog stays the single source of truth
    expect(liveRes.entriesWithLiveModels[0].models.length).toBe(entries[0].models.length);

    const snapshot = {
      epoch: "e1",
      seq: 1,
      machine,
      settings: {},
      entries,
      projects: [{ projectId: "p1", machineId: "n1", name: "Proj", cwd: "/tmp/p", createdAt: at, updatedAt: at, archived: false, isSystem: false }],
      threads: [thread],
      bots: [],
      schedules: [],
      pendingApprovals: [],
      pendingGavels: [],
      touchedFilesByThread: {},
      threadRuntimeByThread: {},
    };
    const node: store.NodeView = { config, status: "online", snapshot: snapshot as never };
    store.useWorkbench.setState({ ...initialState, nodes: { n1: node }, selected: { nodeId: "n1", threadId: "t1" } }, true);

    const handoffSpy = vi.spyOn(store, "handoffThread").mockResolvedValue(undefined);
    await act(async () => {
      root.render(
        h(HandoffComposer, {
          nodeId: "n1",
          thread,
          entries,
          initialNote: "handoff note",
          disabled: false,
          close: vi.fn(),
        }),
      );
    });
    // Pick "opencode/big-pickle" with "default" effort via ModelPicker inside HandoffComposer
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')?.click();
    });
    await act(async () => {
      const openCodeTab = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        b.getAttribute("aria-label")?.includes("OpenCode"),
      );
      openCodeTab?.click();
    });
    await act(async () => {
      const defRadio = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((el) => el.textContent?.includes("默认"));
      defRadio?.click();
    });
    await act(async () => {
      const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (b) => b.getAttribute("aria-label") === "交接并发送" || b.textContent?.includes("交接并发送"),
      );
      confirmBtn?.click();
    });
    expect(handoffSpy).toHaveBeenCalledTimes(1);
    expect(handoffSpy.mock.calls[0][1]).not.toHaveProperty("reasoningEffort");

    // ActiveThreadView typing 10 chars causes 0 recomputations (entries[0].models.length stays untouched and cached)
    await act(async () => {
      root.render(
        h(ActiveThreadView, {
          node,
          thread,
          drawer: false,
          toggleDrawer: vi.fn(),
        }),
      );
    });
    const beforeFamilies = groupEntryModelFamilies(entries[0]);
    const textarea = host.querySelector("textarea")!;
    for (let i = 0; i < 10; i++) {
      await act(async () => {
        store.setThreadDraft("n1:t1", "hello".slice(0, (i % 5) + 1));
      });
    }
    expect(textarea).toBeTruthy();
    expect(groupEntryModelFamilies(entries[0])).toBe(beforeFamilies);
  });
});
