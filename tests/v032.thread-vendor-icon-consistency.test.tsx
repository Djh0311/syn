// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AcpEntryDescriptor,
  BotRecord,
  ProjectRecord,
  ScheduleRecord,
  ThreadRecord,
} from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import {
  AntigravityIcon,
  ApiKeyBrandIcon,
  ClaudeIcon,
  CursorIcon,
  DeepSeekIcon,
  DevinIcon,
  GatewayIcon,
  LegacyHermesIcon,
  ModelVendorIcon,
  OpenAIIcon,
  OpenCodeIcon,
  ThreadBrandIcon,
} from "../src/renderer/widgets/BrandIcons";
import { BotsDirectoryView } from "../src/renderer/features/bots/BotsDirectoryView";
import { ComposerPopover } from "../src/renderer/widgets/ChatCore/ComposerPopover";
import { Sidebar } from "../src/renderer/widgets/AppShell/Sidebar";
import {
  RECENT_DEFAULT_COUNT,
  SidebarThreadRow,
  type ChatActiveStore,
} from "../src/renderer/widgets/AppShell/SidebarSections";
import { CollapsedThreadTray, collectCollapsedTrayThreads } from "../src/renderer/widgets/AppShell/CollapsedThreadTray";
import { projectEvent } from "../src/renderer/store/projection";
import { ArchivedView } from "../src/renderer/features/archived/ArchivedView";
import { SubagentPanel } from "../src/renderer/widgets/AppShell/SubagentPanel";
import { BotSidebarPane } from "../src/renderer/features/bots/BotSidebarPane";
import { ScheduleSidebarPane } from "../src/renderer/features/schedules/SchedulesView";

const at = "2026-12-09T12:00:00.000Z";
const machine = { machineId: "n1", hostname: "dev-wsl", displayName: "台式机 · WSL", osKind: "wsl" as const };
const config = { nodeId: "n1", label: "台式机", baseUrl: "http://127.0.0.1:4100", token: "tok", isLocal: true };

const baseEntries: AcpEntryDescriptor[] = [
  {
    id: "agy",
    label: "Antigravity",
    installed: true,
    defaultModelId: "gemini-4-neon-high",
    models: [
      { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon High" },
      { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 High" },
    ],
  } as AcpEntryDescriptor,
  {
    id: "lenny",
    label: "Lenny 网关",
    installed: true,
    defaultModelId: "lenny/claude-opus-5-5",
    models: [
      { modelId: "lenny/claude-opus-5-5", name: "Claude Opus 5.5" },
      { modelId: "lenny/gemini-4-neon", name: "Gemini 4 Neon" },
    ],
  } as AcpEntryDescriptor,
];

const baseProject: ProjectRecord = {
  projectId: "p1",
  machineId: "n1",
  name: "主项目",
  cwd: "/tmp/proj",
  createdAt: at,
  updatedAt: at,
  archived: false,
  isSystem: false,
};

function makeThread(overrides: Partial<ThreadRecord> & { threadId: string; title: string }): ThreadRecord {
  return {
    projectId: "p1",
    entryId: "agy",
    status: "idle",
    originKind: "user",
    queuedCount: 0,
    archived: false,
    permissionMode: "ask",
    createdAt: at,
    updatedAt: at,
    lastActivityAt: at,
    ...overrides,
  };
}

function makeChatActiveStore(initial = true): ChatActiveStore {
  let active = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => active,
    set: (next: boolean) => {
      active = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

let root: Root;
let host: HTMLDivElement;
const initialState = store.useWorkbench.getState();

function mountNode(snapshotOverrides: Partial<{
  threads: ThreadRecord[];
  projects: ProjectRecord[];
  entries: AcpEntryDescriptor[];
  bots: BotRecord[];
  schedules: ScheduleRecord[];
}> = {}) {
  const snapshot = {
    epoch: "e1",
    seq: 1,
    machine,
    settings: {},
    entries: snapshotOverrides.entries ?? baseEntries,
    projects: snapshotOverrides.projects ?? [baseProject],
    threads: snapshotOverrides.threads ?? [],
    bots: snapshotOverrides.bots ?? [],
    schedules: snapshotOverrides.schedules ?? [],
    pendingApprovals: [],
    pendingGavels: [],
    touchedFilesByThread: {},
    threadRuntimeByThread: {},
  };
  const node: store.NodeView = {
    config,
    status: "online",
    snapshot: snapshot as never,
  };
  store.useWorkbench.setState(
    {
      ...initialState,
      nodes: { n1: node },
      optimisticArchivedIds: {},
      selected: undefined,
    },
    true,
  );
  return node;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  mountNode();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  localStorage.clear();
  store.useWorkbench.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("v0.3.2 -> v0.3.5 Thread Entry & API Key Vendor Icon Consistency", () => {
  it("keeps row model defaults stable across a runtime refresh and updates icons on entry changes", () => {
    const thread = makeThread({ threadId: "active", title: "跟随入口默认模型", entryId: "lenny", status: "running", modelId: undefined });
    const entry = { ...baseEntries[1]!, defaultModelId: "lenny/apikey/openrouter/openai/gpt-6" };
    const node = mountNode({ threads: [thread], entries: [entry] });
    const initial = node.snapshot!;
    const defaults = (snapshot: typeof initial) =>
      collectCollapsedTrayThreads([{ ...node, snapshot }], {})[0]!.defaultModelByEntry;
    const icon = (snapshot: typeof initial) => renderToStaticMarkup(h(ThreadBrandIcon, {
      entryId: thread.entryId, defaultModelByEntry: defaults(snapshot),
    }));
    const refreshed = projectEvent(initial, {
      type: "thread-runtime-updated", threadId: thread.threadId, runtime: { revision: 1 },
    });
    expect(refreshed).not.toBe(initial);
    expect(defaults(refreshed)).toBe(defaults(initial));
    expect(icon(refreshed)).toContain('data-brand-icon="openai"');
    const changed = projectEvent(refreshed, {
      type: "entries-updated",
      entries: [{ ...entry, defaultModelId: "lenny/apikey/openrouter/anthropic/claude-opus-5.5" }],
    });
    expect(icon(changed)).toContain('data-brand-icon="claude"');
    expect(icon(initial)).toContain('data-brand-icon="openai"');
  });

  it("prioritizes API Key vendor group before entryId, maps entry icons cleanly, and renders LegacyHermesIcon for hermes", () => {
    const defaultModelByEntry = { agy: "gemini-4-neon-high", opencode: "opencode/big-pickle" };

    // Priority 1: API Key models resolve to upstream vendor group even under entryId="lenny"
    expect(
      renderToStaticMarkup(h(ThreadBrandIcon, { entryId: "lenny", modelId: "lenny/apikey/openrouter/anthropic/claude-opus-5.5" })),
    ).toContain('data-brand-icon="claude"');
    expect(
      renderToStaticMarkup(h(ThreadBrandIcon, { entryId: "lenny", modelId: "lenny/apikey/openrouter/openai/gpt-6" })),
    ).toContain('data-brand-icon="openai"');
    expect(
      renderToStaticMarkup(h(ThreadBrandIcon, { entryId: "lenny", modelId: "lenny/apikey/openrouter/google/gemini-4" })),
    ).toContain("syn-gemini-grad-");
    expect(
      renderToStaticMarkup(h(ThreadBrandIcon, { entryId: "lenny", modelId: "lenny/apikey/deepseek/deepseek-chat" })),
    ).toContain('data-brand-icon="deepseek"');
    expect(
      renderToStaticMarkup(h(ThreadBrandIcon, { entryId: "apikey", modelId: "apikey/zhipu/glm-5" })),
    ).toContain('data-brand-icon="apikey"');

    // Priority 2-8: Entry-first mapping
    expect(
      renderToStaticMarkup(h(ThreadBrandIcon, { entryId: "opencode", modelId: "openrouter/anthropic/claude-opus-5.5", defaultModelByEntry })),
    ).toContain('data-brand-icon="opencode"');
    expect(
      renderToStaticMarkup(h(ThreadBrandIcon, { entryId: "agy", modelId: "gemini-4-neon-high", defaultModelByEntry })),
    ).toContain('data-brand-icon="agy"');
    expect(
      renderToStaticMarkup(h(ThreadBrandIcon, { entryId: "antigravity", modelId: undefined, defaultModelByEntry })),
    ).toContain('data-brand-icon="agy"');
    expect(
      renderToStaticMarkup(h(ThreadBrandIcon, { entryId: "agy", modelId: "claude-opus-5-5-high", defaultModelByEntry })),
    ).toContain('data-brand-icon="agy"');
    expect(
      renderToStaticMarkup(h(ThreadBrandIcon, { entryId: "codex", modelId: "gpt-6" })),
    ).toContain('data-brand-icon="openai"');
    expect(
      renderToStaticMarkup(h(ThreadBrandIcon, { entryId: "claude", modelId: "claude-sonnet-5-5" })),
    ).toContain('data-brand-icon="claude"');
    expect(
      renderToStaticMarkup(h(ThreadBrandIcon, { entryId: "devin", modelId: "devin-swe" })),
    ).toContain('data-brand-icon="devin"');
    expect(
      renderToStaticMarkup(h(ThreadBrandIcon, { entryId: "hermes", modelId: "claude-opus-5-5" })),
    ).toContain('data-brand-icon="hermes"');
    expect(
      renderToStaticMarkup(h(ThreadBrandIcon, { entryId: "hermes:legacy", modelId: undefined })),
    ).toContain('data-brand-icon="hermes"');

    // Priority 9: custom / cursor entries & ModelVendorIcon o1/o3/o4 support
    expect(
      renderToStaticMarkup(h(ThreadBrandIcon, { entryId: "cursor", modelId: "auto" })),
    ).toContain('data-brand-icon="cursor"');
    expect(
      renderToStaticMarkup(h(ThreadBrandIcon, { entryId: "custom-agent", modelId: "claude-opus-5" })),
    ).toContain('data-brand-icon="claude"');
    expect(ModelVendorIcon({ modelId: "o3-mini" }).type).toBe(OpenAIIcon);
    expect(renderToStaticMarkup(h(OpenCodeIcon))).toContain('data-brand-icon="opencode"');
    expect(renderToStaticMarkup(h(LegacyHermesIcon))).toContain('data-brand-icon="hermes"');
    expect(renderToStaticMarkup(h(ApiKeyBrandIcon))).toContain('data-brand-icon="apikey"');
    expect(renderToStaticMarkup(h(AntigravityIcon))).toContain('data-brand-icon="agy"');
    expect(renderToStaticMarkup(h(DeepSeekIcon))).toContain('data-brand-icon="deepseek"');
    expect(renderToStaticMarkup(h(DevinIcon))).toContain('data-brand-icon="devin"');
    expect(renderToStaticMarkup(h(CursorIcon))).toContain('data-brand-icon="cursor"');
  });

  it("renders Lenny π GatewayIcon for non-API-Key Lenny gateway threads regardless of underlying model vendor", () => {
    const cases: Array<{ entryId?: string; modelId?: string }> = [
      { entryId: "lenny", modelId: "lenny/claude-opus-5-5" },
      { entryId: "lenny", modelId: "lenny/gemini-4-neon" },
      { entryId: "lenny", modelId: undefined },
      { entryId: "plugin:lenny", modelId: "claude-opus-5-5" },
      { entryId: "custom", modelId: "lenny/claude-opus-5-5" },
      { entryId: "custom", modelId: "lenny:model/gemini-4-neon" },
    ];

    for (const c of cases) {
      const html = renderToStaticMarkup(
        h(ThreadBrandIcon, {
          entryId: c.entryId,
          modelId: c.modelId,
          defaultModelByEntry: { lenny: "lenny/claude-opus-5-5" },
        }),
      );
      expect(html).toContain('data-brand-icon="gateway"');
      expect(html).not.toContain('data-brand-icon="claude"');
      expect(html).not.toContain("syn-gemini-grad-");
    }

    // ModelVendorIcon itself stays untouched for ModelPicker / ModelSwitchboardView
    expect(ModelVendorIcon({ modelId: "lenny/claude-opus-5-5", fallbackEntryId: "lenny" }).type).toBe(ClaudeIcon);
    expect(renderToStaticMarkup(h(GatewayIcon))).toContain('data-brand-icon="gateway"');
  });

  it("renders consistent Gemini/Claude/Lenny-π icons inside SidebarThreadRow", async () => {
    const defaultModelByEntry = { agy: "gemini-4-neon-high", lenny: "lenny/claude-opus-5-5" };
    const chatActiveStore = makeChatActiveStore(true);
    const threads = [
      makeThread({ threadId: "t-agy-explicit", entryId: "agy", modelId: "gemini-4-neon-high", title: "AGY 显式 Gemini" }),
      makeThread({ threadId: "t-agy-legacy", entryId: "agy", modelId: undefined, title: "AGY 旧会话" }),
      makeThread({ threadId: "t-agy-claude", entryId: "agy", modelId: "claude-opus-5-5-high", title: "AGY Claude" }),
      makeThread({ threadId: "t-lenny-claude", entryId: "lenny", modelId: "lenny/claude-opus-5-5", title: "Lenny Claude" }),
      makeThread({ threadId: "t-lenny-gemini", entryId: "lenny", modelId: "lenny/gemini-4-neon", title: "Lenny Gemini" }),
      makeThread({ threadId: "t-lenny-empty", entryId: "lenny", modelId: undefined, title: "Lenny 默认" }),
    ];
    mountNode({ threads });

    await act(async () => {
      root.render(
        h(
          "div",
          null,
          ...threads.map((t) =>
            h(SidebarThreadRow, {
              key: t.threadId,
              nodeId: "n1",
              nodeOnline: true,
              t,
              defaultModelByEntry,
              chatActiveStore,
              isUnread: false,
              isRenaming: false,
              renameValue: "",
              hasPendingApproval: false,
              minuteNow: Date.parse(at),
              renameInputRef: { current: null },
              submittingRenameRef: { current: false },
              onOpen: vi.fn(),
              onArchive: vi.fn(),
              onBeginRename: vi.fn(),
              onContextMenu: vi.fn(),
              onRenameChange: vi.fn(),
              onCommitRename: vi.fn(),
              onCancelRename: vi.fn(),
            }),
          ),
        ),
      );
    });

    const explicitSvg = host.querySelector('[data-thread-id="t-agy-explicit"] svg')!;
    const legacySvg = host.querySelector('[data-thread-id="t-agy-legacy"] svg')!;
    const claudeSvg = host.querySelector('[data-thread-id="t-agy-claude"] svg')!;
    const lennyClaudeSvg = host.querySelector('[data-thread-id="t-lenny-claude"] svg')!;
    const lennyGeminiSvg = host.querySelector('[data-thread-id="t-lenny-gemini"] svg')!;
    const lennyEmptySvg = host.querySelector('[data-thread-id="t-lenny-empty"] svg')!;

    expect(explicitSvg.getAttribute("data-brand-icon")).toBe("agy");
    expect(legacySvg.getAttribute("data-brand-icon")).toBe("agy");
    expect(claudeSvg.getAttribute("data-brand-icon")).toBe("agy");
    expect(lennyClaudeSvg.getAttribute("data-brand-icon")).toBe("gateway");
    expect(lennyGeminiSvg.getAttribute("data-brand-icon")).toBe("gateway");
    expect(lennyEmptySvg.getAttribute("data-brand-icon")).toBe("gateway");
  });

  it("renders Lenny π GatewayIcon across CollapsedThreadTray, ArchivedView, SubagentPanel, and BotSidebarPane", async () => {
    const runningLenny = makeThread({
      threadId: "t-run-lenny",
      entryId: "lenny",
      modelId: "lenny/claude-opus-5-5",
      title: "Lenny 运行中",
      status: "running",
    });
    const archivedLenny = makeThread({
      threadId: "t-arch-lenny",
      entryId: "lenny",
      modelId: "lenny/gemini-4-neon",
      title: "Lenny 已归档",
      archived: true,
    });
    const rootParent = makeThread({
      threadId: "t-parent",
      entryId: "agy",
      modelId: "gemini-4-neon-high",
      title: "主管对话",
    });
    const lennyChild = makeThread({
      threadId: "t-sub-lenny",
      parentThreadId: "t-parent",
      entryId: "lenny",
      modelId: "lenny/claude-opus-5-5",
      title: "Lenny 子代理",
    });
    const lennyBot: BotRecord = {
      botId: "b-lenny",
      name: "Lenny 巡检助手",
      entryId: "lenny",
      modelId: "lenny/claude-opus-5-5",
      mode: "persistent",
      recipeFile: "lenny.md",
      allowedCommands: [],
      maxNativeCompacts: 2,
      nativeCompactCount: 0,
      compactTriggerRatio: 0.6,
      postCompactRolloverRatio: 0.58,
      fallbackRolloverRatio: 0.65,
      status: "idle",
      createdAt: at,
      updatedAt: at,
    };
    const lennySchedule: ScheduleRecord = {
      scheduleId: "s-lenny",
      name: "Lenny 定时巡检",
      projectId: "p1",
      entryId: "lenny",
      modelId: "lenny/gemini-4-neon",
      cron: "0 9 * * *",
      cronText: "每天 09:00",
      prompt: "每日巡检",
      autoArchiveOnSuccess: true,
      enabled: true,
      createdAt: at,
      updatedAt: at,
    };

    const agyLegacyBot: BotRecord = {
      ...lennyBot,
      botId: "b-agy-legacy",
      name: "AGY 默认模型助手",
      entryId: "agy",
      modelId: undefined,
    };
    const agyLegacySchedule: ScheduleRecord = {
      ...lennySchedule,
      scheduleId: "s-agy-legacy",
      name: "AGY 默认模型定时任务",
      entryId: "agy",
      modelId: undefined,
    };

    const node = mountNode({
      threads: [runningLenny, archivedLenny, rootParent, lennyChild],
      bots: [lennyBot, agyLegacyBot],
      schedules: [lennySchedule, agyLegacySchedule],
    });

    // 1. CollapsedThreadTray
    await act(async () => {
      root.render(h(CollapsedThreadTray, { openThread: vi.fn() }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="collapsed-thread-tray-toggle"]')?.click();
    });
    const trayItemSvg = host.querySelector('[data-testid="collapsed-tray-item"] svg')!;
    expect(trayItemSvg.getAttribute("data-brand-icon")).toBe("gateway");

    // 2. ArchivedView
    await act(async () => {
      root.render(h(ArchivedView, { openThread: vi.fn() }));
    });
    const archivedSvg = host.querySelector('[data-archived-thread="t-arch-lenny"] svg')!;
    expect(archivedSvg.getAttribute("data-brand-icon")).toBe("gateway");

    // 3. SubagentPanel
    await act(async () => {
      root.render(h(SubagentPanel, { node, thread: rootParent, openThread: vi.fn() }));
    });
    const subagentSvg = host.querySelector('[data-testid="subagent-card-t-sub-lenny"] svg')!;
    expect(subagentSvg.getAttribute("data-brand-icon")).toBe("gateway");

    // 4. BotSidebarPane (bots) & ScheduleSidebarPane (schedules)
    await act(async () => {
      root.render(
        h(
          "div",
          null,
          h(BotSidebarPane, {
            onSelectBot: vi.fn(),
            onSelectSchedule: vi.fn(),
          }),
          h(ScheduleSidebarPane, {
            onSelectSchedule: vi.fn(),
          }),
        ),
      );
    });
    const botSvg = host.querySelector('[data-bot-row="b-lenny"] svg')!;
    const schedSvg = host.querySelector('[data-schedule-row="n1:s-lenny"] svg')!;
    const agyBotSvg = host.querySelector('[data-bot-row="b-agy-legacy"] svg')!;
    const agySchedSvg = host.querySelector('[data-schedule-row="n1:s-agy-legacy"] svg')!;
    expect(botSvg.getAttribute("data-brand-icon")).toBe("gateway");
    expect(schedSvg.getAttribute("data-brand-icon")).toBe("gateway");
    expect(agyBotSvg.getAttribute("data-brand-icon")).toBe("agy");
    expect(agySchedSvg.getAttribute("data-brand-icon")).toBe("agy");
  });

  it("routes BotsDirectoryView and ComposerPopover through ThreadBrandIcon (no ModelVendorIcon bypass)", async () => {
    const bot: BotRecord = {
      botId: "b-opencode",
      name: "OpenCode 助手",
      entryId: "opencode",
      modelId: "openrouter/anthropic/claude-opus-5.5",
      mode: "persistent",
      recipeFile: "opencode.md",
      allowedCommands: [],
      maxNativeCompacts: 2,
      nativeCompactCount: 0,
      compactTriggerRatio: 0.6,
      postCompactRolloverRatio: 0.58,
      fallbackRolloverRatio: 0.65,
      status: "idle",
      createdAt: at,
      updatedAt: at,
    };
    const job: ScheduleRecord = {
      scheduleId: "s-agy-claude",
      name: "AGY 定时",
      projectId: "p1",
      entryId: "agy",
      modelId: "claude-opus-5-5-high",
      cron: "0 9 * * *",
      cronText: "每天 09:00",
      prompt: "巡检",
      autoArchiveOnSuccess: true,
      enabled: true,
      createdAt: at,
      updatedAt: at,
    };
    const mentionedThread = makeThread({
      threadId: "t-mention-oc",
      entryId: "opencode",
      modelId: "openrouter/anthropic/claude-opus-5.5",
      title: "OpenCode 对话",
    });
    const node = mountNode({ bots: [bot], schedules: [job], threads: [mentionedThread] });

    await act(async () => {
      root.render(
        h(
          "div",
          null,
          h(BotsDirectoryView, { onSelectBot: vi.fn(), onSelectSchedule: vi.fn() }),
          h(ScheduleSidebarPane, { onSelectSchedule: vi.fn() }),
        ),
      );
    });
    expect(host.querySelector('[data-testid="bots-view-row"] svg')?.getAttribute("data-brand-icon")).toBe("opencode");
    expect(host.querySelector('[data-schedule-row="n1:s-agy-claude"] svg')?.getAttribute("data-brand-icon")).toBe("agy");

    await act(async () => {
      root.render(
        h(ComposerPopover, {
          snapshot: node.snapshot!,
          nodeId: "n1",
          projectId: "p1",
          refs: [],
          changeRefs: vi.fn(),
          command: vi.fn(),
          value: "@",
          changeText: vi.fn(),
        }),
      );
    });
    const mentionBtn = document.querySelector('[data-mention-kind="thread"][data-thread-id="t-mention-oc"]');
    expect(mentionBtn?.querySelector("svg")?.getAttribute("data-brand-icon")).toBe("opencode");
  });
});

describe("v0.3.2 Sidebar Archive Zero-Jump", () => {
  it("immediately refills RecentThreadsSection to RECENT_DEFAULT_COUNT on optimistic archive with zero height dip and zero bounce on server confirm", async () => {
    const threads = Array.from({ length: 6 }, (_, idx) =>
      makeThread({
        threadId: `t-${idx + 1}`,
        title: `对话 #${idx + 1}`,
        entryId: idx === 0 ? "lenny" : "agy",
        modelId: idx === 0 ? "lenny/claude-opus-5-5" : "gemini-4-neon-high",
        // t-1 is newest, t-6 is oldest
        lastActivityAt: new Date(Date.now() - idx * 60_000).toISOString(),
      }),
    );
    mountNode({ threads });

    await act(async () => {
      root.render(
        h(Sidebar, {
          view: "chat",
          setView: vi.fn(),
          onNewChat: vi.fn(),
          openDialog: vi.fn(),
        }),
      );
    });

    // Scroll container disables Chromium scroll anchoring
    const scrollContainer = host.querySelector<HTMLDivElement>("#workbench-sidebar .overflow-y-auto")!;
    expect(scrollContainer).toBeTruthy();
    expect(scrollContainer.style.overflowAnchor).toBe("none");

    const getRecentIds = () =>
      [...host.querySelectorAll('[data-testid="recent-thread-row"]')].map((el) =>
        el.getAttribute("data-recent-thread-id"),
      );

    // Initially renders RECENT_DEFAULT_COUNT (3) visible rows: t-1, t-2, t-3
    expect(getRecentIds()).toEqual(["t-1", "t-2", "t-3"].slice(0, RECENT_DEFAULT_COUNT));
    expect(host.querySelector('[data-testid="sidebar-recent-toggle"]')?.textContent).toContain(
      `+ 还有 ${6 - RECENT_DEFAULT_COUNT} 个`,
    );

    // Optimistically archive top thread t-1 (before server snapshot confirms)
    await act(async () => {
      store.setOptimisticArchived("n1", "t-1", true);
    });

    // MUST immediately render RECENT_DEFAULT_COUNT (3) rows (t-2, t-3, t-4) — NOT shrink to 2!
    const afterOptimistic = getRecentIds();
    expect(afterOptimistic).toHaveLength(RECENT_DEFAULT_COUNT);
    expect(afterOptimistic).toEqual(["t-2", "t-3", "t-4"].slice(0, RECENT_DEFAULT_COUNT));
    expect(host.querySelector('[data-thread-id="t-1"]')).toBeNull();
    expect(host.querySelector('[data-testid="sidebar-recent-toggle"]')?.textContent).toContain(
      `+ 还有 ${5 - RECENT_DEFAULT_COUNT} 个`,
    );

    // Server confirms archived: true & optimistic flag clears -> exact same rows, zero bounce!
    await act(async () => {
      const curNode = store.useWorkbench.getState().nodes.n1;
      store.useWorkbench.setState({
        nodes: {
          n1: {
            ...curNode,
            snapshot: {
              ...curNode.snapshot!,
              threads: threads.map((t) => (t.threadId === "t-1" ? { ...t, archived: true } : t)),
            },
          },
        },
        optimisticArchivedIds: {},
      });
    });

    const afterConfirm = getRecentIds();
    expect(afterConfirm).toEqual(afterOptimistic);
    expect(afterConfirm).toHaveLength(RECENT_DEFAULT_COUNT);
  });
});
