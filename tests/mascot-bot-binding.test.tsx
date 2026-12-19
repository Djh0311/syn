// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import {
  DEFAULT_MASCOT_STATE,
  MASCOT_BOT_TEMPLATE,
  parseBoundBotKey,
  pickMascotBoundBot,
  sanitizeBoundBotKey,
  sanitizeMascotState,
  type MascotRuntimeView,
  type SpotlightQuoteSeed,
} from "../src/shared/contracts/mascot";
import type { BotRecord, KernelSnapshot, ThreadRecord } from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import * as store from "../src/renderer/store/workbenchStore";
import { useComposerEnhancements } from "../src/renderer/store/composerEnhancements";
import { useBotChatController, type BotChatController } from "../src/renderer/store/useBotChatController";
import { SpotlightApp } from "../src/renderer/SpotlightApp";
import { BotShortcut } from "../src/renderer/widgets/AppShell/BotShortcut";
import { BotDraftChatView } from "../src/renderer/features/chat/BotDraftChatView";
import { MascotSettingsBlock } from "../src/renderer/features/settings/MascotSettingsBlock";
import { clearDraftAttachments, getDraftAttachments, writeDraftEntries } from "../src/renderer/widgets/ChatCore/ContextBadge";

const at = "2026-12-15T06:00:00.000Z";

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    botId: "master-assistant",
    name: "总控助理",
    mode: "persistent",
    entryId: "agy",
    modelId: "gemini-4-carbon-high",
    effort: "high",
    enabled: true,
    supportsMessagePermission: true,
    isProjectAssistant: false,
    allowedCommands: [],
    maxNativeCompacts: 2,
    compactTriggerRatio: 0.35,
    postCompactRolloverRatio: 0.35,
    fallbackRolloverRatio: 0.35,
    recipeFile: "/tmp/master.md",
    activeThreadId: null,
    previousThreadId: null,
    nativeCompactCount: 0,
    lastRatio: null,
    lastUsed: null,
    lastSize: null,
    status: "idle",
    lastError: null,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

function makeThread(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    threadId: "t-bot-1",
    projectId: "p-sys",
    botId: "master-assistant",
    originKind: "bot",
    title: "总控助理",
    entryId: "agy",
    modelId: "gemini-4-carbon-high",
    effort: "high",
    status: "idle",
    queuedCount: 0,
    archived: false,
    createdAt: at,
    updatedAt: at,
    lastActivityAt: at,
    acpSessionId: "acp-1",
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<KernelSnapshot> = {}): KernelSnapshot {
  return {
    protocolVersion: 1,
    epoch: "e1",
    seq: 1,
    version: "0.3.8",
    machine: { machineId: "m1", displayName: "台式机", osKind: "wsl", hostname: "wsl", wslDistro: "Ubuntu", wslUser: "u" },
    projects: [
      { projectId: "p-sys", name: "系统", cwd: "/tmp/sys", isSystem: true, archived: false, createdAt: at, updatedAt: at },
      { projectId: "p1", name: "syn-v2", cwd: "/tmp/syn", isSystem: false, archived: false, createdAt: at, updatedAt: at },
    ],
    entries: [
      {
        id: "agy",
        label: "AGY",
        installed: true,
        available: true,
        models: [{ id: "gemini-4-carbon-high", label: "Gemini 4 Carbon", provider: "google" }],
      },
    ],
    threads: [],
    bots: [makeBot()],
    schedules: [],
    tools: [],
    terminals: [],
    pendingApprovals: [],
    pendingQuestions: [],
    pendingGavels: [],
    settings: { theme: "dark", defaultAgent: "agy", defaultModel: "gemini-4-carbon-high" },
    ...overrides,
  } as unknown as KernelSnapshot;
}

function makeMascotView(statePatch: Partial<MascotRuntimeView["state"]> = {}): MascotRuntimeView {
  return {
    state: { ...DEFAULT_MASCOT_STATE, ...statePatch },
    windowSize: 104,
    attachAngleDeg: 90,
    upsideDown: false,
    tucked: false,
    patrolling: false,
    menuOpen: false,
    platform: "linux",
  };
}

async function typeIntoTextarea(ta: HTMLTextAreaElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(ta, value);
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function selectPermissionOption(host: HTMLElement, label: string) {
  const trigger = host.querySelector<HTMLButtonElement>('[aria-label="对话权限模式"]');
  expect(trigger).toBeTruthy();
  await act(async () => {
    trigger!.click();
  });
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
    el.textContent?.includes(label),
  );
  expect(option).toBeTruthy();
  await act(async () => {
    option!.click();
  });
}

describe("Mascot persistent bot binding & unified bot chat controller", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 300, 320, 400));
    useComposerEnhancements.setState({ entries: {}, failedDraftsByKey: {} });
    clearDraftAttachments();
    store.useWorkbench.setState({
      nodes: {},
      botItemsByThread: {},
      selectedWorkflowIdsByKey: {},
      referencedIdsByKey: {},
      draftBotChat: undefined,
      selected: undefined,
      items: [],
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    vi.spyOn(store, "bootstrap").mockResolvedValue(undefined);
    vi.spyOn(store, "disableDesktopNotifications").mockImplementation(() => {});
    vi.spyOn(store, "loadMemoryState").mockResolvedValue({} as never);
    vi.spyOn(store, "loadBotThreadDetail").mockResolvedValue(undefined as never);
    vi.spyOn(store, "getWorkflows").mockResolvedValue({ items: [] } as never);
    vi.spyOn(store, "retainBotView").mockReturnValue(() => {});
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    delete (window as unknown as { synDesktop?: unknown }).synDesktop;
    vi.restoreAllMocks();
  });

  it("sanitizes boundBotKey, strictly honors explicit binding without jumping on offline/missing, and prefers non-project persistent bots in auto mode", () => {
    expect(sanitizeBoundBotKey("n1:master-assistant")).toBe("n1:master-assistant");
    expect(parseBoundBotKey("n1:master-assistant")).toEqual({ nodeId: "n1", botId: "master-assistant" });
    expect(sanitizeBoundBotKey("   ")).toBeUndefined();
    expect(sanitizeBoundBotKey("no-colon")).toBeUndefined();
    expect(sanitizeBoundBotKey("n1:bad\nkey")).toBeUndefined();
    expect(sanitizeMascotState({ boundBotKey: "n1:b-mascot" }).boundBotKey).toBe("n1:b-mascot");
    expect(sanitizeMascotState({ boundBotKey: "" }).boundBotKey).toBeUndefined();

    const master = { key: "n1:master-assistant", isLocal: true, bot: { botId: "master-assistant", name: "总控助理", mode: "persistent", enabled: true, isProjectAssistant: false } };
    const mascot = { key: "n1:b-pet", isLocal: true, bot: { botId: "b-pet", name: "桌宠助理", mode: "persistent", enabled: true, isProjectAssistant: false } };
    const general = { key: "n2:b-general", isLocal: false, bot: { botId: "b-general", name: "随手助手", mode: "persistent", enabled: true, isProjectAssistant: false } };
    const projAssistant = { key: "n2:b-other", isLocal: false, bot: { botId: "b-other", name: "项目助手", mode: "persistent", enabled: true, isProjectAssistant: true } };

    // Auto mode priority: 桌宠助理 > 总控助理 > general persistent (!isProjectAssistant) > project assistant
    expect(pickMascotBoundBot([projAssistant, general], undefined)?.key).toBe("n2:b-general");
    expect(pickMascotBoundBot([projAssistant, master], undefined)?.key).toBe("n1:master-assistant");
    expect(pickMascotBoundBot([projAssistant, master, mascot], undefined)?.key).toBe("n1:b-pet");
    // Explicit binding resolves exact match
    expect(pickMascotBoundBot([projAssistant, master, mascot], "n2:b-other")?.key).toBe("n2:b-other");
    // Redline 1: explicit binding offline or deleted MUST return undefined, NEVER silently switch to another bot/node
    expect(pickMascotBoundBot([projAssistant, master], "n1:deleted-bot")).toBeUndefined();
    expect(pickMascotBoundBot([master], "nA:botA")).toBeUndefined();
  });

  it("RemoteKernelClient.resetBot sends typed POST /api/bots/:id/reset with clearPrevious and parses BotRecord", async () => {
    const bot = makeBot({ botId: "bot/1", activeThreadId: null, previousThreadId: null });
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const client = new RemoteKernelClient("http://127.0.0.1:18940", {
      token: "tok",
      fetch: async (url, init) => {
        calls.push({ url: String(url), method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
        return Response.json(bot);
      },
    });
    const res = await client.resetBot("bot/1");
    expect(res.botId).toBe("bot/1");
    expect(res.activeThreadId).toBeNull();
    expect(calls).toEqual([
      {
        url: "http://127.0.0.1:18940/api/bots/bot%2F1/reset",
        method: "POST",
        body: JSON.stringify({ clearPrevious: true }),
      },
    ]);
  });

  it("SpotlightApp binds to persistent bot, loads bot history, carries mascot quote, and never creates ordinary threads", async () => {
    let quoteCb: ((q: SpotlightQuoteSeed) => void) | undefined;
    const transferSpy = vi.fn().mockResolvedValue(undefined);
    const updateMascotSpy = vi.fn().mockImplementation(async (patch) => makeMascotView(patch));
    (window as unknown as { synDesktop?: Record<string, unknown> }).synDesktop = {
      mascotGetState: vi.fn().mockResolvedValue(makeMascotView()),
      mascotUpdateState: updateMascotSpy,
      onMascotState: vi.fn(() => () => {}),
      onSpotlightSeedQuote: vi.fn((cb: (q: SpotlightQuoteSeed) => void) => {
        quoteCb = cb;
        return () => {};
      }),
      transferSpotlight: transferSpy,
      hideSpotlight: vi.fn().mockResolvedValue(undefined),
      readSpotlightClipboard: vi.fn().mockResolvedValue({ text: "" }),
    };

    const masterBot = makeBot({ activeThreadId: "t-master-1" });
    const secondBot = makeBot({ botId: "b-syn", name: "syn助理", activeThreadId: null });
    const masterThread = makeThread({ threadId: "t-master-1", botId: "master-assistant" });
    const snap = makeSnapshot({ bots: [masterBot, secondBot], threads: [masterThread] });

    store.useWorkbench.setState({
      nodes: { n1: { config: { nodeId: "n1", label: "台式机", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true }, status: "online", snapshot: snap } },
      botItemsByThread: {
        "n1:t-master-1": [{ type: "assistant", itemId: "a1", threadId: "t-master-1", text: "之前的总控回复", status: "completed", createdAt: at }],
      },
      selected: undefined,
      items: [],
    });

    const createThreadSpy = vi.spyOn(store, "createThread");
    const submitBotSpy = vi.spyOn(store, "submitBotMessage").mockResolvedValue({
      bot: masterBot,
      thread: masterThread,
      runId: "r-1",
    } as never);

    await act(async () => {
      root.render(h(SpotlightApp));
    });

    expect(host.textContent).toContain("之前的总控回复");

    await act(async () => {
      quoteCb?.({ title: "网页摘录", text: "重要数据 123" });
    });
    expect(host.textContent).toContain("网页摘录");

    const ta = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await typeIntoTextarea(ta, "帮我整理一下");
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
    });

    expect(createThreadSpy).not.toHaveBeenCalled();
    expect(submitBotSpy).toHaveBeenCalledWith(
      "n1",
      "master-assistant",
      "帮我整理一下\n\n引用 · 网页摘录\n重要数据 123",
      undefined,
      "high",
    );

    const transferBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("转入主窗口"))!;
    await act(async () => {
      transferBtn.click();
    });
    expect(transferSpy).toHaveBeenCalledWith({ nodeId: "n1", threadId: "t-master-1" });
  });

  it("Redline 1: explicit bound node going offline preserves draft/quote, shows offline, blocks send (never jumps to node B), and ignores localStorage shadow", async () => {
    // Seed a conflicting stale localStorage shadow — Spotlight MUST ignore it and honor mascotGetState() solely.
    localStorage.setItem("syn.mascot.boundBotKey", "nB:bot-b");
    let quoteCb: ((q: SpotlightQuoteSeed) => void) | undefined;
    (window as unknown as { synDesktop?: Record<string, unknown> }).synDesktop = {
      mascotGetState: vi.fn().mockResolvedValue(makeMascotView({ boundBotKey: "nA:bot-a" })),
      mascotUpdateState: vi.fn().mockImplementation(async (patch) => makeMascotView(patch)),
      onMascotState: vi.fn(() => () => {}),
      onSpotlightSeedQuote: vi.fn((cb: (q: SpotlightQuoteSeed) => void) => {
        quoteCb = cb;
        return () => {};
      }),
      hideSpotlight: vi.fn().mockResolvedValue(undefined),
    };

    const botA = makeBot({ botId: "bot-a", name: "台式桌宠" });
    const botB = makeBot({ botId: "bot-b", name: "笔记本助理" });
    const snapA = makeSnapshot({ bots: [botA] });
    const snapB = makeSnapshot({ bots: [botB] });

    store.useWorkbench.setState({
      nodes: {
        nA: { config: { nodeId: "nA", label: "台式机A", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true }, status: "online", snapshot: snapA },
        nB: { config: { nodeId: "nB", label: "笔记本B", baseUrl: "http://127.0.0.1:18941", token: "", isLocal: false }, status: "online", snapshot: snapB },
      },
    });

    const submitBotSpy = vi.spyOn(store, "submitBotMessage").mockResolvedValue({
      bot: botA,
      thread: makeThread({ threadId: "t-a", botId: "bot-a" }),
      runId: "r-a",
    } as never);

    await act(async () => {
      root.render(h(SpotlightApp));
    });

    // Draft + quote on nA:bot-a while online
    await act(async () => {
      quoteCb?.({ title: "敏感剪藏", text: "只能发给台式机A" });
    });
    const ta = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await typeIntoTextarea(ta, "发给A的未发送草稿");

    // Node A drops offline while Node B stays online!
    await act(async () => {
      store.useWorkbench.setState((s) => ({
        nodes: {
          ...s.nodes,
          nA: { ...s.nodes.nA!, status: "offline" },
        },
      }));
    });

    const offlineBanner = host.querySelector('[data-testid="mascot-bound-offline-banner"]');
    expect(offlineBanner).toBeTruthy();
    expect(offlineBanner?.textContent).toContain("台式桌宠");
    expect(offlineBanner?.textContent).toContain("离线");
    // Draft & quote stay intact
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("发给A的未发送草稿");
    expect(host.textContent).toContain("敏感剪藏");

    // Attempt to send via button & Enter — MUST NOT send to nB:bot-b!
    const sendBtn = host.querySelector<HTMLButtonElement>('button[aria-label="发送"]');
    expect(sendBtn?.disabled).toBe(true);
    await act(async () => {
      sendBtn?.click();
      host.querySelector<HTMLTextAreaElement>("textarea")?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(submitBotSpy).not.toHaveBeenCalled();

    // Node A reconnects — preserved draft & quote immediately send to nA:bot-a
    await act(async () => {
      store.useWorkbench.setState((s) => ({
        nodes: {
          ...s.nodes,
          nA: { ...s.nodes.nA!, status: "online" },
        },
      }));
    });
    expect(host.querySelector('[data-testid="mascot-bound-offline-banner"]')).toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("发给A的未发送草稿");
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
    });
    expect(submitBotSpy).toHaveBeenCalledTimes(1);
    expect(submitBotSpy).toHaveBeenCalledWith(
      "nA",
      "bot-a",
      "发给A的未发送草稿\n\n引用 · 敏感剪藏\n只能发给台式机A",
      undefined,
      "high",
    );
  });

  it("Redline 2: SpotlightApp can create and bind a dedicated persistent 桌宠助理 with one click", async () => {
    const updateMascotSpy = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { synDesktop?: Record<string, unknown> }).synDesktop = {
      mascotGetState: vi.fn().mockResolvedValue(makeMascotView()),
      mascotUpdateState: updateMascotSpy,
      onMascotState: vi.fn(() => () => {}),
      onSpotlightSeedQuote: vi.fn(() => () => {}),
      hideSpotlight: vi.fn().mockResolvedValue(undefined),
    };
    const snap = makeSnapshot({ bots: [] });
    store.useWorkbench.setState({
      nodes: { n1: { config: { nodeId: "n1", label: "台式机", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true }, status: "online", snapshot: snap } },
      botItemsByThread: {},
    });
    const createdBot = makeBot({ botId: "b-new-pet", name: MASCOT_BOT_TEMPLATE.name });
    const createBotSpy = vi.spyOn(store, "createBot").mockResolvedValue(createdBot);

    await act(async () => {
      root.render(h(SpotlightApp));
    });
    const createBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("一键创建「桌宠助理」"))!;
    expect(createBtn).toBeTruthy();

    await act(async () => {
      createBtn.click();
    });

    expect(createBotSpy).toHaveBeenCalledWith(
      "n1",
      expect.objectContaining({ name: "桌宠助理", mode: "persistent", entryId: "agy" }),
    );
    expect(updateMascotSpy).toHaveBeenCalledWith({ boundBotKey: "n1:b-new-pet" });
  });

  it("Redline 3: SpotlightApp and BotShortcut submit first-turn permissionMode atomically on plain & workflow sends (never post-send updateThreadPermissionMode)", async () => {
    (window as unknown as { synDesktop?: Record<string, unknown> }).synDesktop = {
      mascotGetState: vi.fn().mockResolvedValue(makeMascotView()),
      mascotUpdateState: vi.fn().mockResolvedValue(makeMascotView()),
      onMascotState: vi.fn(() => () => {}),
      onSpotlightSeedQuote: vi.fn(() => () => {}),
      hideSpotlight: vi.fn().mockResolvedValue(undefined),
    };

    const freshBot = makeBot({ botId: "b-pet", name: "桌宠助理", activeThreadId: null, supportsMessagePermission: true });
    const snap = makeSnapshot({
      bots: [freshBot],
      settings: { theme: "dark", defaultAgent: "agy", defaultModel: "gemini-4-carbon-high", defaultPermissionMode: "bypass" } as never,
    });
    store.useWorkbench.setState({
      nodes: { n1: { config: { nodeId: "n1", label: "台式机", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true }, status: "online", snapshot: snap } },
    });

    const updatePermSpy = vi.spyOn(store, "updateThreadPermissionMode").mockResolvedValue(undefined as never);
    const submitBotSpy = vi.spyOn(store, "submitBotMessage").mockResolvedValue({
      bot: freshBot,
      thread: makeThread({ threadId: "t-new-1", botId: "b-pet" }),
      runId: "r-1",
      queued: false,
      deduplicated: false,
    });
    const sendBotWithExtras = vi.fn().mockResolvedValue({
      bot: freshBot,
      thread: makeThread({ threadId: "t-new-2", botId: "b-pet" }),
      runId: "r-2",
      queued: false,
      deduplicated: false,
    });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      sendBotMessage: sendBotWithExtras,
    } as never);

    // 1. SpotlightApp plain first message with ask permission (default is bypass)
    await act(async () => {
      root.render(h(SpotlightApp));
    });
    await selectPermissionOption(host, "每步都问");
    await typeIntoTextarea(host.querySelector<HTMLTextAreaElement>("textarea")!, "先问我再动文件");
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
    });
    expect(submitBotSpy).toHaveBeenCalledWith("n1", "b-pet", "先问我再动文件", undefined, "high", "ask");
    expect(updatePermSpy).not.toHaveBeenCalled();

    // 2. SpotlightApp first message with workflow ALSO includes permissionMode atomically
    store.setThreadWorkflows("spotlight:n1:b-pet", ["wf-review"]);
    await selectPermissionOption(host, "每步都问");
    await typeIntoTextarea(host.querySelector<HTMLTextAreaElement>("textarea")!, "带工作流首句");
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
    });
    expect(sendBotWithExtras).toHaveBeenCalledWith(
      "b-pet",
      expect.objectContaining({ text: "带工作流首句", workflowIds: ["wf-review"], permissionMode: "ask" }),
    );
    expect(updatePermSpy).not.toHaveBeenCalled();

    // 3. BotShortcut plain first message with ask permission ALSO submits atomically
    submitBotSpy.mockClear();
    await act(async () => {
      root.render(h(BotShortcut, { open: true, setOpen: () => {}, openFull: () => {} }));
    });
    await selectPermissionOption(host, "每步都问");
    await typeIntoTextarea(host.querySelector<HTMLTextAreaElement>("textarea")!, "快捷面板首句");
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
    });
    expect(submitBotSpy).toHaveBeenCalledWith("n1", "b-pet", "快捷面板首句", undefined, "high", "ask");
    expect(updatePermSpy).not.toHaveBeenCalled();

    // 4. Preflight guard: old node without supportsMessagePermission blocks explicit first-turn permission instead of leaking bypass
    submitBotSpy.mockClear();
    const legacyBot = makeBot({
      botId: "b-legacy",
      name: "桌宠助理",
      activeThreadId: null,
      supportsMessagePermission: false,
    });
    store.useWorkbench.setState({
      nodes: {
        n1: {
          config: { nodeId: "n1", label: "台式机", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true },
          status: "online",
          snapshot: makeSnapshot({ bots: [legacyBot] }),
        },
      },
    });
    await act(async () => {
      root.render(h(SpotlightApp));
    });
    await selectPermissionOption(host, "每步都问");
    await typeIntoTextarea(host.querySelector<HTMLTextAreaElement>("textarea")!, "旧节点不该默认放行");
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
    });
    expect(submitBotSpy).not.toHaveBeenCalled();
    expect(host.textContent).toContain("当前设备还不支持为助手首句指定权限");
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("旧节点不该默认放行");
  });

  it("isolates text, quotes, workflows, and permissions per bound bot key when switching bots in SpotlightApp", async () => {
    let quoteCb: ((q: SpotlightQuoteSeed) => void) | undefined;
    (window as unknown as { synDesktop?: Record<string, unknown> }).synDesktop = {
      mascotGetState: vi.fn().mockResolvedValue(makeMascotView({ boundBotKey: "n1:bot-1" })),
      mascotUpdateState: vi.fn().mockImplementation(async (patch) => makeMascotView(patch)),
      onMascotState: vi.fn(() => () => {}),
      onSpotlightSeedQuote: vi.fn((cb: (q: SpotlightQuoteSeed) => void) => {
        quoteCb = cb;
        return () => {};
      }),
      hideSpotlight: vi.fn().mockResolvedValue(undefined),
    };
    const bot1 = makeBot({ botId: "bot-1", name: "助理甲", activeThreadId: null });
    const bot2 = makeBot({ botId: "bot-2", name: "助理乙", activeThreadId: null });
    store.useWorkbench.setState({
      nodes: {
        n1: {
          config: { nodeId: "n1", label: "台式机", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true },
          status: "online",
          snapshot: makeSnapshot({
            bots: [bot1, bot2],
            settings: { theme: "dark", defaultAgent: "agy", defaultModel: "gemini-4-carbon-high", defaultPermissionMode: "bypass" } as never,
          }),
        },
      },
    });

    await act(async () => {
      root.render(h(SpotlightApp));
    });
    await act(async () => {
      quoteCb?.({ title: "甲的剪藏", text: "只属于甲" });
    });
    await typeIntoTextarea(host.querySelector<HTMLTextAreaElement>("textarea")!, "给甲的草稿");
    await selectPermissionOption(host, "每步都问");

    // Switch bound bot to 助理乙 via header SelectMenu
    const botSelect = host.querySelector<HTMLButtonElement>('[aria-label="小桌宠绑定机器人"]')!;
    await act(async () => {
      botSelect.click();
    });
    const opt2 = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.textContent?.includes("助理乙"),
    )!;
    await act(async () => {
      opt2.click();
    });

    // 助理乙 MUST NOT inherit 助理甲's draft, quote, or permission
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("");
    expect(host.textContent).not.toContain("甲的剪藏");
    expect(host.querySelector('[aria-label="对话权限模式"]')?.textContent).toContain("完全访问");

    // Switch back to 助理甲 -> draft, quote, and permission are still intact!
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label="小桌宠绑定机器人"]')!.click();
    });
    const opt1 = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.textContent?.includes("助理甲"),
    )!;
    await act(async () => {
      opt1.click();
    });
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("给甲的草稿");
    expect(host.textContent).toContain("甲的剪藏");
    expect(host.querySelector('[aria-label="对话权限模式"]')?.textContent).toContain("每步都问");
  });

  it("Redline 4 & 5: /new calls typed resetBot, shows clean empty session without resurrecting archived threads, and ignores room subchannels", async () => {
    const transferSpy = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { synDesktop?: Record<string, unknown> }).synDesktop = {
      mascotGetState: vi.fn().mockResolvedValue(makeMascotView()),
      mascotUpdateState: vi.fn().mockResolvedValue(makeMascotView()),
      onMascotState: vi.fn(() => () => {}),
      onSpotlightSeedQuote: vi.fn(() => () => {}),
      transferSpotlight: transferSpy,
      hideSpotlight: vi.fn().mockResolvedValue(undefined),
    };

    const bot = makeBot({ botId: "b-pet", name: "桌宠助理", activeThreadId: "t-primary" });
    const primaryThread = makeThread({
      threadId: "t-primary",
      botId: "b-pet",
      originKind: "bot",
      archived: false,
      lastActivityAt: "2026-12-15T06:00:00.000Z",
    });
    const archivedOldThread = makeThread({
      threadId: "t-archived-old",
      botId: "b-pet",
      originKind: "bot",
      archived: true,
      lastActivityAt: "2026-12-15T07:00:00.000Z",
    });
    const roomSubchannelThread = makeThread({
      threadId: "t-room-sub",
      botId: "b-pet",
      originKind: "room",
      archived: false,
      lastActivityAt: "2026-12-15T08:00:00.000Z",
    });
    const snap = makeSnapshot({
      bots: [bot],
      threads: [primaryThread, archivedOldThread, roomSubchannelThread],
    });

    store.useWorkbench.setState({
      nodes: { n1: { config: { nodeId: "n1", label: "台式机", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true }, status: "online", snapshot: snap } },
      botItemsByThread: {
        "n1:t-primary": [{ type: "assistant", itemId: "a-pri", threadId: "t-primary", text: "一对一主线程记录", status: "completed", createdAt: at }],
        "n1:t-archived-old": [{ type: "assistant", itemId: "a-arc", threadId: "t-archived-old", text: "已归档旧历史不该复活", status: "completed", createdAt: at }],
        "n1:t-room-sub": [{ type: "assistant", itemId: "a-room", threadId: "t-room-sub", text: "讨论组子通道发言不该串味", status: "completed", createdAt: at }],
      },
    });

    const resetBotMock = vi.fn().mockImplementation(async () => {
      // Simulate backend archiving primaryThread and clearing activeThreadId
      store.applyWorkbenchEvent("n1", { type: "thread-updated", thread: { ...primaryThread, archived: true } });
      return { ...bot, activeThreadId: null, previousThreadId: null, status: "idle" as const, lastError: null };
    });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      resetBot: resetBotMock,
    } as never);

    await act(async () => {
      root.render(h(SpotlightApp));
    });

    // Redline 5: stays strictly on 1:1 primary thread, never room subchannel or archived history
    expect(host.textContent).toContain("一对一主线程记录");
    expect(host.textContent).not.toContain("讨论组子通道发言不该串味");
    expect(host.textContent).not.toContain("已归档旧历史不该复活");

    // Redline 4: send /new -> calls typed resetBot -> clean empty session, never resurrects archived or room threads
    await typeIntoTextarea(host.querySelector<HTMLTextAreaElement>("textarea")!, "/new");
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
    });
    expect(resetBotMock).toHaveBeenCalledWith("b-pet", { clearPrevious: true });
    expect(host.textContent).not.toContain("一对一主线程记录");
    expect(host.textContent).not.toContain("已归档旧历史不该复活");
    expect(host.textContent).not.toContain("讨论组子通道发言不该串味");
    const transferBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("转入主窗口")) as HTMLButtonElement;
    expect(transferBtn.disabled).toBe(true);

    // Same clean behavior in BotShortcut when activeThreadId is null despite archived & room threads existing
    await act(async () => {
      root.render(h(BotShortcut, { open: true, setOpen: () => {}, openFull: () => {} }));
    });
    expect(host.textContent).not.toContain("一对一主线程记录");
    expect(host.textContent).not.toContain("已归档旧历史不该复活");
    expect(host.textContent).not.toContain("讨论组子通道发言不该串味");
    expect(host.textContent).toContain("问进度、待办，或让我安排任务");
  });

  it("MascotSettingsBlock renders bound bot selector, shows offline bound warning, and shares create-and-bind action", async () => {
    const updateMascotSpy = vi.fn().mockImplementation(async (patch) => makeMascotView(patch));
    (window as unknown as { synDesktop?: Record<string, unknown> }).synDesktop = {
      mascotGetState: vi.fn().mockResolvedValue(makeMascotView({ boundBotKey: "nOff:b-off" })),
      mascotUpdateState: updateMascotSpy,
      onMascotState: vi.fn(() => () => {}),
    };
    const snap = makeSnapshot({ bots: [makeBot()] });
    const offSnap = makeSnapshot({ bots: [makeBot({ botId: "b-off", name: "离线台式宠" })] });
    store.useWorkbench.setState({
      nodes: {
        n1: { config: { nodeId: "n1", label: "本机", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true }, status: "online", snapshot: snap },
        nOff: { config: { nodeId: "nOff", label: "离线机", baseUrl: "http://127.0.0.1:18942", token: "", isLocal: false }, status: "offline", snapshot: offSnap },
      },
    });
    const createdBot = makeBot({ botId: "b-created-settings", name: MASCOT_BOT_TEMPLATE.name });
    const createBotSpy = vi.spyOn(store, "createBot").mockResolvedValue(createdBot);

    await act(async () => {
      root.render(h(MascotSettingsBlock));
    });
    expect(host.textContent).toContain("绑定机器人");
    expect(host.textContent).toContain("已绑定机器离线");
    expect(host.querySelector('[aria-label="小桌宠绑定机器人"]')).toBeTruthy();

    const createBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("+ 新建桌宠助理"))!;
    expect(createBtn).toBeTruthy();
    await act(async () => {
      createBtn.click();
    });
    expect(createBotSpy).toHaveBeenCalledWith(
      "n1",
      expect.objectContaining({ name: "桌宠助理", mode: "persistent", entryId: "agy" }),
    );
    expect(updateMascotSpy).toHaveBeenCalledWith({ boundBotKey: "n1:b-created-settings" });
  });

  it("P1 #07: Spotlight approval transfer preserves unsent draft, capsules, attachments, workflows, and refs; manual header transfer clears them", async () => {
    let quoteCb: ((q: SpotlightQuoteSeed) => void) | undefined;
    const transferSpy = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { synDesktop?: Record<string, unknown> }).synDesktop = {
      mascotGetState: vi.fn().mockResolvedValue(makeMascotView({ boundBotKey: "n1:master-assistant" })),
      mascotUpdateState: vi.fn().mockImplementation(async (patch) => makeMascotView(patch)),
      onMascotState: vi.fn(() => () => {}),
      onSpotlightSeedQuote: vi.fn((cb: (q: SpotlightQuoteSeed) => void) => {
        quoteCb = cb;
        return () => {};
      }),
      transferSpotlight: transferSpy,
      hideSpotlight: vi.fn().mockResolvedValue(undefined),
    };

    const masterBot = makeBot({ activeThreadId: "t-master-1" });
    const waitingThread = makeThread({ threadId: "t-master-1", botId: "master-assistant", status: "waiting_approval" });
    const scopeKey = "spotlight:n1:master-assistant";
    const fileEntry = { kind: "file" as const, file: new File(["draft-body"], "note.txt", { type: "text/plain" }) };

    store.useWorkbench.setState({
      nodes: {
        n1: {
          config: { nodeId: "n1", label: "台式机", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true },
          status: "online",
          snapshot: makeSnapshot({ bots: [masterBot], threads: [waitingThread] }),
        },
      },
      selectedWorkflowIdsByKey: { [scopeKey]: ["wf-1"] },
      referencedIdsByKey: { [scopeKey]: ["t-ref-1"] },
    });
    writeDraftEntries(scopeKey, [fileEntry]);

    await act(async () => {
      root.render(h(SpotlightApp));
    });
    await act(async () => {
      quoteCb?.({ title: "审批前剪藏", text: "不要弄丢这段草稿引用" });
    });
    await typeIntoTextarea(host.querySelector<HTMLTextAreaElement>("textarea")!, "等审批完马上发这条");

    const approvalBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("需要审批 · 转入主窗口处理"),
    )!;
    expect(approvalBtn).toBeTruthy();
    await act(async () => {
      approvalBtn.click();
    });

    expect(transferSpy).toHaveBeenCalledTimes(1);
    expect(transferSpy).toHaveBeenCalledWith({ nodeId: "n1", threadId: "t-master-1" });
    // Approval navigation MUST preserve draft, quote capsule, attachment, workflows, and references.
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("等审批完马上发这条");
    expect(host.textContent).toContain("审批前剪藏");
    expect(getDraftAttachments(scopeKey)).toEqual([fileEntry]);
    expect(store.useWorkbench.getState().selectedWorkflowIdsByKey[scopeKey]).toEqual(["wf-1"]);
    expect(store.useWorkbench.getState().referencedIdsByKey[scopeKey]).toEqual(["t-ref-1"]);

    // Manual top-bar "转入主窗口" keeps Stage F2-A contract and clears draft + capsules + attachments.
    const manualTransferBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "转入主窗口")!;
    expect(manualTransferBtn).toBeTruthy();
    await act(async () => {
      manualTransferBtn.click();
    });
    expect(transferSpy).toHaveBeenCalledTimes(2);
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("");
    expect(host.textContent).not.toContain("审批前剪藏");
    expect(getDraftAttachments(scopeKey)).toEqual([]);
    expect(store.useWorkbench.getState().selectedWorkflowIdsByKey[scopeKey]).toEqual([]);
    expect(store.useWorkbench.getState().referencedIdsByKey[scopeKey]).toEqual([]);
  });

  it("P1 #08a: BotShortcut keeps explicitly selected bot identity when its node goes offline, blocks send without switching to another bot, and only switches on explicit user action", async () => {
    const botA = makeBot({ botId: "bot-a", name: "台式专属助手", activeThreadId: null });
    const masterB = makeBot({ botId: "master-assistant", name: "总控助理", activeThreadId: null });
    const snapA = makeSnapshot({ bots: [botA] });
    const snapB = makeSnapshot({ bots: [masterB] });
    store.useWorkbench.setState({
      nodes: {
        nA: { config: { nodeId: "nA", label: "台式机A", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true }, status: "online", snapshot: snapA },
        nB: { config: { nodeId: "nB", label: "笔记本B", baseUrl: "http://127.0.0.1:18941", token: "", isLocal: false }, status: "online", snapshot: snapB },
      },
    });
    const submitBotSpy = vi.spyOn(store, "submitBotMessage").mockResolvedValue({
      bot: botA,
      thread: makeThread({ threadId: "t-a", botId: "bot-a" }),
      runId: "r-a",
      queued: false,
      deduplicated: false,
    });

    await act(async () => {
      root.render(h(BotShortcut, { open: true, setOpen: () => {}, openFull: () => {} }));
    });

    // Explicitly select nA:bot-a
    const botSelect = host.querySelector<HTMLButtonElement>('[aria-label="切换机器人"]')!;
    await act(async () => {
      botSelect.click();
    });
    const optA = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.textContent?.includes("台式专属助手"),
    )!;
    await act(async () => {
      optA.click();
    });
    await typeIntoTextarea(host.querySelector<HTMLTextAreaElement>("textarea")!, "只发给台式专属助手");

    // Node A drops offline while Node B (总控助理) remains online!
    await act(async () => {
      store.useWorkbench.setState((s) => ({
        nodes: { ...s.nodes, nA: { ...s.nodes.nA!, status: "offline" } },
      }));
    });

    const offlineBanner = host.querySelector('[data-testid="bot-shortcut-offline-banner"]');
    expect(offlineBanner).toBeTruthy();
    expect(offlineBanner?.textContent).toContain("台式专属助手");
    expect(offlineBanner?.textContent).toContain("离线");
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("只发给台式专属助手");

    // Send is locked and MUST NEVER silently switch to nB:master-assistant
    const sendBtn = host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    expect(sendBtn.disabled).toBe(true);
    await act(async () => {
      sendBtn.click();
      host.querySelector<HTMLTextAreaElement>("textarea")?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(submitBotSpy).not.toHaveBeenCalled();

    // Node A reconnects -> preserved draft sends strictly to nA:bot-a
    await act(async () => {
      store.useWorkbench.setState((s) => ({
        nodes: { ...s.nodes, nA: { ...s.nodes.nA!, status: "online" } },
      }));
    });
    expect(host.querySelector('[data-testid="bot-shortcut-offline-banner"]')).toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("只发给台式专属助手");
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
    });
    expect(submitBotSpy).toHaveBeenCalledTimes(1);
    expect(submitBotSpy).toHaveBeenCalledWith("nA", "bot-a", "只发给台式专属助手", undefined, "high");

    // Node A drops offline again -> user explicitly clicks "恢复自动选择" -> falls back to online 总控助理 on nB
    await act(async () => {
      store.useWorkbench.setState((s) => ({
        nodes: { ...s.nodes, nA: { ...s.nodes.nA!, status: "offline" } },
      }));
    });
    const autoBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("恢复自动选择"))!;
    expect(autoBtn).toBeTruthy();
    await act(async () => {
      autoBtn.click();
    });
    expect(host.querySelector('[data-testid="bot-shortcut-offline-banner"]')).toBeNull();
    expect(host.textContent).toContain("总控助理");
  });

  it("P1 #08b: SpotlightApp enters bindingLoadFailed state on mascotGetState error (no auto-pick, send locked until retry) and rolls back on mascotUpdateState failure", async () => {
    const getMascotSpy = vi
      .fn()
      .mockRejectedValueOnce(new Error("ipc-read-failed"))
      .mockResolvedValueOnce(makeMascotView({ boundBotKey: "n1:bot-2" }));
    const updateMascotSpy = vi.fn().mockRejectedValue(new Error("disk-readonly"));
    (window as unknown as { synDesktop?: Record<string, unknown> }).synDesktop = {
      mascotGetState: getMascotSpy,
      mascotUpdateState: updateMascotSpy,
      onMascotState: vi.fn(() => () => {}),
      onSpotlightSeedQuote: vi.fn(() => () => {}),
      hideSpotlight: vi.fn().mockResolvedValue(undefined),
    };

    const masterBot = makeBot({ botId: "master-assistant", name: "总控助理", activeThreadId: null });
    const dedicatedBot = makeBot({ botId: "bot-2", name: "专属桌宠", activeThreadId: null });
    store.useWorkbench.setState({
      nodes: {
        n1: {
          config: { nodeId: "n1", label: "台式机", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true },
          status: "online",
          snapshot: makeSnapshot({ bots: [masterBot, dedicatedBot] }),
        },
      },
    });
    const submitBotSpy = vi.spyOn(store, "submitBotMessage").mockResolvedValue({
      bot: dedicatedBot,
      thread: makeThread({ threadId: "t-2", botId: "bot-2" }),
      runId: "r-2",
      queued: false,
      deduplicated: false,
    });

    await act(async () => {
      root.render(h(SpotlightApp));
    });

    // Load failed: MUST show failure banner, MUST NOT auto-pick 总控助理, MUST lock send
    const failedBanner = host.querySelector('[data-testid="mascot-binding-load-failed-banner"]');
    expect(failedBanner).toBeTruthy();
    expect(failedBanner?.textContent).toContain("读取桌宠绑定失败");
    expect(host.textContent).not.toContain("已绑定「总控助理」");
    expect(host.querySelector('[aria-label="小桌宠绑定机器人"]')).toBeNull();
    const lockedSendBtn = host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    expect(lockedSendBtn.disabled).toBe(true);
    await act(async () => {
      lockedSendBtn.click();
    });
    expect(submitBotSpy).not.toHaveBeenCalled();

    // Retry succeeds -> binds to confirmed n1:bot-2
    const retryBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("重试读取绑定"))!;
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn.click();
    });
    expect(getMascotSpy).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[data-testid="mascot-binding-load-failed-banner"]')).toBeNull();
    expect(host.textContent).toContain("已绑定「专属桌宠」");

    // Attempt to switch to 总控助理 when mascotUpdateState rejects -> MUST roll back to n1:bot-2
    const selector = host.querySelector<HTMLButtonElement>('[aria-label="小桌宠绑定机器人"]')!;
    await act(async () => {
      selector.click();
    });
    const masterOpt = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.textContent?.includes("总控助理"),
    )!;
    await act(async () => {
      masterOpt.click();
    });

    expect(updateMascotSpy).toHaveBeenCalledWith({ boundBotKey: "n1:master-assistant" });
    expect(host.textContent).toContain("保存桌宠绑定失败");
    expect(host.textContent).toContain("已绑定「专属桌宠」");

    // Sending after rollback MUST still go to confirmed n1:bot-2, never the failed unpersisted target
    await typeIntoTextarea(host.querySelector<HTMLTextAreaElement>("textarea")!, "回滚后继续发给专属桌宠");
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
    });
    expect(submitBotSpy).toHaveBeenCalledTimes(1);
    expect(submitBotSpy).toHaveBeenCalledWith("n1", "bot-2", "回滚后继续发给专属桌宠", undefined, "high");
  });

  it("P1 #09: draft first-turn never converts to steer on cross-window start (preserves draft & permission, refreshes node), and waiting_approval never steers", async () => {
    const bot = makeBot({ botId: "b-race", name: "竞态测试助手", activeThreadId: null, supportsMessagePermission: true });
    const baseSnap = makeSnapshot({
      bots: [bot],
      threads: [],
      settings: { theme: "dark", defaultAgent: "agy", defaultModel: "gemini-4-carbon-high", defaultPermissionMode: "bypass" } as never,
    });
    const nodeCfg = { nodeId: "n1", label: "台式机", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true };
    store.useWorkbench.setState({
      nodes: { n1: { config: nodeCfg, status: "online", snapshot: baseSnap } },
      draftBotChat: { nodeId: "n1", botId: "b-race", text: "" },
    });

    const steerSpy = vi.spyOn(store, "steerMessageToNode").mockResolvedValue(undefined);
    const queueSpy = vi.spyOn(store, "queueMessageToNode").mockResolvedValue(undefined);
    const submitBotSpy = vi.spyOn(store, "submitBotMessage").mockResolvedValue({
      bot,
      thread: makeThread({ threadId: "t-new", botId: "b-race" }),
      runId: "r-new",
      queued: false,
      deduplicated: false,
    });
    const toastInfoSpy = vi.spyOn(toast, "info").mockImplementation(() => "" as never);
    const runningThread = makeThread({ threadId: "t-other-win", botId: "b-race", status: "running" });
    const runningSnap = makeSnapshot({
      seq: 2,
      bots: [{ ...bot, activeThreadId: "t-other-win" }],
      threads: [runningThread],
    });
    let serverSnap = runningSnap;
    const snapshotSpy = vi.fn().mockImplementation(async () => serverSnap);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      snapshot: snapshotSpy,
      sendBotMessage: vi.fn(),
    } as never);

    function DraftHost() {
      const draft = store.useWorkbench((s) => s.draftBotChat);
      return draft ? h(BotDraftChatView, { draft }) : null;
    }

    await act(async () => {
      root.render(h(DraftHost));
    });
    await selectPermissionOption(host, "每步都问");
    await typeIntoTextarea(host.querySelector<HTMLTextAreaElement>("textarea")!, "带ask权限的首句");

    // Simulate another window starting b-race -> activeThreadId becomes running t-other-win
    await act(async () => {
      store.useWorkbench.setState({
        nodes: { n1: { config: nodeCfg, status: "online", snapshot: runningSnap } },
      });
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
    });

    // MUST NOT silently steer (dropping permissionMode), MUST refresh node & keep draft + permission intact
    expect(steerSpy).not.toHaveBeenCalled();
    expect(queueSpy).not.toHaveBeenCalled();
    expect(submitBotSpy).not.toHaveBeenCalled();
    expect(snapshotSpy).toHaveBeenCalled();
    expect(toastInfoSpy).toHaveBeenCalledWith(expect.stringContaining("其他窗口"));
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("带ask权限的首句");
    expect(store.useWorkbench.getState().draftBotChat?.text).toBe("带ask权限的首句");
    expect(host.querySelector('[aria-label="对话权限模式"]')?.textContent).toContain("每步都问");

    // Waiting-approval guard in BotDraftChatView + direct useBotChatController (both waiting_approval and pendingApprovals)
    const waitingThread = makeThread({ threadId: "t-other-win", botId: "b-race", status: "waiting_approval" });
    const waitingSnap = makeSnapshot({
      seq: 3,
      bots: [{ ...bot, activeThreadId: "t-other-win" }],
      threads: [waitingThread],
    });
    serverSnap = waitingSnap;
    await act(async () => {
      store.useWorkbench.setState({
        nodes: { n1: { config: nodeCfg, status: "online", snapshot: waitingSnap } },
      });
    });
    toastInfoSpy.mockClear();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
    });
    expect(steerSpy).not.toHaveBeenCalled();
    expect(submitBotSpy).not.toHaveBeenCalled();
    expect(toastInfoSpy).toHaveBeenCalledWith(expect.stringContaining("审批"));
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("带ask权限的首句");

    // Direct controller check on eagerThreadPermission=true (BotShortcut/Spotlight path) with waiting_approval & pendingApprovals
    let capturedController!: BotChatController;
    function ControllerProbe() {
      const node = store.useWorkbench((s) => s.nodes.n1);
      const b = node?.snapshot?.bots.find((x) => x.botId === "b-race");
      capturedController = useBotChatController({
        scopeKey: "probe:n1:b-race",
        nodeId: "n1",
        node,
        bot: b,
        active: true,
        eagerThreadPermission: true,
      });
      return null;
    }

    await act(async () => {
      root.render(h(ControllerProbe));
    });
    expect(capturedController.needsApproval).toBe(true);
    let waitResult: Awaited<ReturnType<BotChatController["sendMessage"]>> | undefined;
    await act(async () => {
      waitResult = await capturedController.sendMessage({ text: "不该打断审批的插话" });
    });
    expect(waitResult).toMatchObject({ sent: false, blockedReason: "needs_approval" });
    expect(steerSpy).not.toHaveBeenCalled();
    expect(queueSpy).not.toHaveBeenCalled();
    expect(submitBotSpy).not.toHaveBeenCalled();

    // Even if thread.status is "running" while pendingApprovals has a record for the thread, steer MUST still be blocked
    const pendingApprovalSnap = makeSnapshot({
      seq: 4,
      bots: [{ ...bot, activeThreadId: "t-other-win" }],
      threads: [runningThread],
      pendingApprovals: [{ approvalId: "ap-1", threadId: "t-other-win" } as never],
    });
    serverSnap = pendingApprovalSnap;
    await act(async () => {
      store.useWorkbench.setState({
        nodes: { n1: { config: nodeCfg, status: "online", snapshot: pendingApprovalSnap } },
      });
    });
    expect(capturedController.needsApproval).toBe(true);
    await act(async () => {
      waitResult = await capturedController.sendMessage({ text: "有pendingApproval也不能插话" });
    });
    expect(waitResult).toMatchObject({ sent: false, blockedReason: "needs_approval" });
    expect(steerSpy).not.toHaveBeenCalled();
    expect(queueSpy).not.toHaveBeenCalled();
    expect(submitBotSpy).not.toHaveBeenCalled();

    // Eager shell (BotShortcut/Spotlight) with pending uncommitted draft permission MUST NOT skip permission & steer on cross-window start
    serverSnap = baseSnap;
    await act(async () => {
      store.useWorkbench.setState({
        nodes: { n1: { config: nodeCfg, status: "online", snapshot: baseSnap } },
      });
    });
    await act(async () => {
      await capturedController.changePermission("ask");
    });
    serverSnap = runningSnap;
    await act(async () => {
      store.useWorkbench.setState({
        nodes: { n1: { config: nodeCfg, status: "online", snapshot: runningSnap } },
      });
    });
    await act(async () => {
      waitResult = await capturedController.sendMessage({ text: "带未提交首句权限不能隐式插话" });
    });
    expect(waitResult).toMatchObject({ sent: false, blockedReason: "concurrent_active_session" });
    expect(steerSpy).not.toHaveBeenCalled();
    expect(queueSpy).not.toHaveBeenCalled();
    expect(submitBotSpy).not.toHaveBeenCalled();
  });
});
