// @vitest-environment happy-dom
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveAlignRemoteTarget } from "../src/account-gateway/mcpRemoteSync";
import { writeLocalMcpCatalogSnapshot, getMcpTransportConflicts } from "../src/infra/gateway/mcpRemoteSyncStore";
import { describe as describeEntry, type Entry } from "../src/kernel/acpEntries";
import {
  applyEntryModelVisibility,
  readEntryModelVisibilityMap,
  registerOpenCodeAuthCapabilities,
} from "../src/kernel/agent/opencodeAuth";
import { AlertStateStore } from "../src/kernel/alerts/alertStateStore";
import { buildInboxReadModel } from "../src/kernel/alerts/inboxReadModel";
import { BotManager } from "../src/kernel/botManager";
import type { CapabilityDefinition } from "../src/kernel/capabilityRegistry";
import { mergeCredentialSyncEnvelope } from "../src/kernel/credentialSync";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { ChatComposer } from "../src/renderer/widgets/ChatCore/ChatComposer";
import { FloatingActionCard } from "../src/renderer/widgets/AppShell/FloatingActionCard";
import { McpTransportConflictBanner } from "../src/renderer/features/capabilities/McpTransportConflictBanner";
import { ModelPicker, groupEntryModelFamilies } from "../src/renderer/widgets/ChatCore/ModelPicker";
import {
  clearVisibleDelta,
  deriveThreadDisplayActivity,
  recordVisibleDelta,
} from "../src/renderer/store/threadActivityState";
import { summarizeP0BlockersMultiNode } from "../src/renderer/store/unifiedInbox";
import * as workbenchApi from "../src/renderer/store/workbenchStore";
import { curateLiveModels } from "../src/shared/liveModelCurator";
import * as P from "../src/shared/protocol";
import { ensureTestStorage } from "./testStorage";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

const nowIso = "2026-12-10T10:00:00.000Z";
const machine = {
  machineId: "m1",
  displayName: "主机 A",
  hostname: "node-a.example.test",
  osKind: "linux" as const,
};

let root: Root;
let host: HTMLDivElement;

function makeTempDir(prefix = "syn-v035-seam-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  clearVisibleDelta("n1");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("v0.3.5-S1 cross-station seams (no intermediate mocks)", () => {
  it("Seam 1 (W1->W2): curateLiveModels + registerOpenCodeAuthCapabilities -> groupEntryModelFamilies + ModelPicker persists userToggled across refreshes", async () => {
    const dataDir = makeTempDir("syn-seam-opencode-");
    const rawInputs = [
      { id: "opencode/big-pickle-free", displayName: "Big Pickle (Free)" },
      { id: "anthropic/claude-opus-4-5", displayName: "Claude Opus 4.5" },
      { id: "anthropic/claude-opus-4-6", displayName: "Claude Opus 4.6" },
      { id: "openai/gpt-5.1", displayName: "GPT 5.1" },
      { id: "openai/gpt-5.2", displayName: "GPT 5.2" },
      { id: "google/gemini-2.5-pro", displayName: "Gemini 2.5 Pro" },
      { id: "google/gemini-3-pro", displayName: "Gemini 3 Pro" },
      { id: "meta-llama/llama-3.3-70b", displayName: "Llama 3.3 70B" },
      { id: "meta-llama/llama-4-maverick", displayName: "Llama 4 Maverick" },
      { id: "z-ai/glm-4.5", displayName: "GLM 4.5", vendor: "Zhipu", pricing: { prompt: "0.001", completion: "0.002" } },
      { id: "z-ai/glm-4.6", displayName: "GLM 4.6", vendor: "Zhipu", pricing: { prompt: "0.002", completion: "0.004" } },
    ];

    // Real curateLiveModels hides Zhipu paid items, keeps free & Big4 latest
    const initialCurated = curateLiveModels(rawInputs);
    expect(initialCurated.find((m) => m.id === "opencode/big-pickle-free")?.enabled).toBe(true);
    expect(initialCurated.find((m) => m.id === "anthropic/claude-opus-4-6")?.enabled).toBe(true);
    expect(initialCurated.find((m) => m.id === "anthropic/claude-opus-4-5")?.enabled).toBe(false);
    expect(initialCurated.find((m) => m.id === "z-ai/glm-4.5")?.enabled).toBe(false);

    const buildOpenCodeEntry = (): Entry => ({
      id: "opencode",
      label: "OpenCode",
      command: "opencode",
      args: ["acp"],
      installed: true,
      capabilitySource: "session_verified",
      probeSucceeded: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: applyEntryModelVisibility(
        dataDir,
        "opencode",
        rawInputs.map((m) => ({
          modelId: m.id,
          name: m.displayName,
          ...(m.vendor ? { vendor: m.vendor } : {}),
        })),
      ),
    });

    const catalog = new Map<string, Entry>([["opencode", buildOpenCodeEntry()]]);
    const initialDescribed = describeEntry(catalog.get("opencode")!);
    const initialFamilies = groupEntryModelFamilies(initialDescribed);
    expect(initialFamilies.some((f) => f.baseName === "Big Pickle (Free)")).toBe(true);
    expect(initialFamilies.some((f) => f.baseName === "Claude Opus 4.6")).toBe(true);
    expect(initialFamilies.some((f) => f.baseName === "GLM 4.5")).toBe(false);

    await act(async () =>
      root.render(
        h(ModelPicker, {
          entries: [initialDescribed],
          entryId: "opencode",
          modelId: "opencode/big-pickle-free",
          onSelect: vi.fn(),
        }),
      ),
    );
    await flush();

    // Open ModelPicker popover and verify default curated set
    await act(async () => {
      host.querySelector<HTMLButtonElement>("button[aria-haspopup='listbox']")!.click();
    });
    await flush();
    let popover = document.querySelector('[data-testid="unified-model-picker-popover"]')!;
    expect(popover).toBeTruthy();
    expect(popover.textContent).toContain("Big Pickle (Free)");
    expect(popover.textContent).toContain("Claude Opus 4.6");
    expect(popover.textContent).not.toContain("GLM 4.5");

    // Register real OpenCode capabilities and invoke entry_model_visibility_update to enable Zhipu GLM 4.5
    const definitions: CapabilityDefinition[] = [];
    const emitted: P.WsServerMessage[] = [];
    const bus = new EventBus((ev) => emitted.push(ev));
    registerOpenCodeAuthCapabilities({
      definitions,
      dir: dataDir,
      getCatalog: () => catalog,
      describeEntry,
      bus,
    });
    const updateCap = definitions.find((d) => d.id === "entry_model_visibility_update")!;
    const updateRes = (await updateCap.handler(
      { entryId: "opencode", updates: [{ modelId: "z-ai/glm-4.5", enabled: true }] },
      {} as never,
    )) as { ok: boolean; entry: P.AcpEntryDescriptor };

    expect(updateRes.ok).toBe(true);
    expect(fs.existsSync(path.join(dataDir, "modules", "entries", "model-visibility.json"))).toBe(true);
    expect(readEntryModelVisibilityMap(dataDir).entries.opencode?.overrides["z-ai/glm-4.5"]).toBe(true);
    expect(emitted.some((f) => f.type === "event" && f.event.type === "entries-updated")).toBe(true);

    // Re-render ModelPicker with updated entry: GLM 4.5 appears immediately
    await act(async () =>
      root.render(
        h(ModelPicker, {
          entries: [updateRes.entry],
          entryId: "opencode",
          modelId: "opencode/big-pickle-free",
          onSelect: vi.fn(),
        }),
      ),
    );
    await flush();
    popover = document.querySelector('[data-testid="unified-model-picker-popover"]')!;
    expect(popover.textContent).toContain("GLM 4.5");
    expect(popover.textContent).not.toContain("GLM 4.6");

    // Simulate a second probe/catalog refresh: overrides & userToggled survive intact
    const refreshed = applyEntryModelVisibility(
      dataDir,
      "opencode",
      rawInputs.map((m) => ({
        modelId: m.id,
        name: m.displayName,
        ...(m.vendor ? { vendor: m.vendor } : {}),
      })),
    );
    const glmAfterRefresh = refreshed.find((m) => m.modelId === "z-ai/glm-4.5") as P.AcpModelDescriptor & {
      enabled?: boolean;
      userToggled?: boolean;
    };
    expect(glmAfterRefresh.enabled).toBe(true);
    expect(glmAfterRefresh.userToggled).toBe(true);
    expect(
      (refreshed.find((m) => m.modelId === "z-ai/glm-4.6") as (P.AcpModelDescriptor & { enabled?: boolean }) | undefined)
        ?.enabled,
    ).toBe(false);
  });

  it("Seam 2 (W1->W2): P.ThreadRecord.parse -> deriveThreadDisplayActivity + ChatComposer toggles queue/steer & backgroundWaiting", async () => {
    const baseThread = {
      threadId: "t-seam-2",
      projectId: "p1",
      entryId: "agy",
      title: "Stream & Wait",
      status: "running",
      archived: false,
      originKind: "user",
      queuedCount: 0,
      permissionMode: "ask",
      createdAt: nowIso,
      updatedAt: nowIso,
      lastActivityAt: nowIso,
    };

    // Phase A: active streamingOutput window -> Enter queues + "立刻打断" button
    const streamingThread = P.ThreadRecord.parse({
      ...baseThread,
      streamingOutput: true,
      backgroundWaiting: false,
    });
    const streamingActivity = deriveThreadDisplayActivity({ nodeId: "n1", thread: streamingThread });
    expect(streamingActivity).toEqual({
      running: true,
      streamingOutput: true,
      backgroundWaiting: false,
      unifiedStatus: "running",
      backgroundWait: null,
    });

    const onSendA = vi.fn();
    await act(async () =>
      root.render(
        h(ChatComposer, {
          value: "follow up while streaming",
          onChange: vi.fn(),
          onSend: onSendA,
          onStop: vi.fn(),
          canSend: true,
          running: streamingActivity.running,
          streamingOutput: streamingActivity.streamingOutput,
          backgroundWaiting: streamingActivity.backgroundWaiting,
        }),
      ),
    );
    await flush();

    expect(host.textContent).toContain("立刻打断");
    expect(host.textContent).toContain("排队等说完发");
    const textareaA = host.querySelector("textarea")!;
    await act(async () => {
      textareaA.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onSendA).toHaveBeenCalledWith({ queued: true });

    // Phase B: silent > 4s + Run schedule in_progress -> switches back to direct steer + "改为排队" + "后台等待中"
    const nowMs = Date.parse(nowIso) + 10_000;
    recordVisibleDelta("n1", baseThread.threadId, nowMs - 6_000);
    const waitingThread = P.ThreadRecord.parse({
      ...baseThread,
      streamingOutput: false,
      backgroundWaiting: true,
    });
    const waitingActivityExplicit = deriveThreadDisplayActivity({
      nodeId: "n1",
      thread: waitingThread,
      now: nowMs,
    });
    expect(waitingActivityExplicit).toEqual({
      running: true,
      streamingOutput: false,
      backgroundWaiting: true,
      unifiedStatus: "background_waiting",
      backgroundWait: null,
    });

    // Transcript tool names alone do not infer background waiting; require the explicit runtime state.
    const derivedFromItems = deriveThreadDisplayActivity({
      nodeId: "n1",
      thread: P.ThreadRecord.parse({ ...baseThread, streamingOutput: false }),
      items: [
        { type: "user", itemId: "u1", threadId: baseThread.threadId, createdAt: nowIso, text: "start" },
        {
          type: "assistant",
          itemId: "a1",
          threadId: baseThread.threadId,
          createdAt: nowIso,
          text: "Waiting for timer",
          status: "completed",
        },
        {
          type: "tool_call",
          itemId: "tc1",
          threadId: baseThread.threadId,
          createdAt: nowIso,
          toolCallId: "sched-1",
          title: "Run schedule",
          status: "in_progress",
        },
      ],
      now: nowMs,
    });
    expect(derivedFromItems).toEqual({
      running: true,
      streamingOutput: false,
      backgroundWaiting: false,
      unifiedStatus: "running",
      backgroundWait: null,
    });

    const onSendB = vi.fn();
    await act(async () =>
      root.render(
        h(ChatComposer, {
          value: "nudge agent",
          onChange: vi.fn(),
          onSend: onSendB,
          onStop: vi.fn(),
          canSend: true,
          running: waitingActivityExplicit.running,
          streamingOutput: waitingActivityExplicit.streamingOutput,
          backgroundWaiting: waitingActivityExplicit.backgroundWaiting,
        }),
      ),
    );
    await flush();

    expect(host.textContent).toContain("直接插话");
    expect(host.textContent).toContain("改为排队");
    const textareaB = host.querySelector("textarea")!;
    expect(textareaB.placeholder).toContain("后台定时任务等待中");
    await act(async () => {
      textareaB.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onSendB).toHaveBeenCalledWith({ queued: false });
  });

  it("Seam 3 (W1->W3): IndexDb + BotManager + AlertStateStore + buildInboxReadModel -> summarizeP0BlockersMultiNode + FloatingActionCard", async () => {
    const dir = makeTempDir("syn-seam-inbox-");
    const db = new IndexDb(dir);
    onTestFinished(() => db.sql.close());
    const store = new TranscriptStore(dir);
    const bus = new EventBus(() => {});

    const botProject = db.createProject("m1", "Bots", dir, true);
    const userProject = db.createProject("m1", "App", dir);
    const bot = db.createBot({
      name: "Helper",
      mode: "persistent",
      entryId: "mock",
      modelId: "dynamic",
      maxNativeCompacts: 1,
      compactTriggerRatio: 0.5,
      postCompactRolloverRatio: 0.5,
      fallbackRolloverRatio: 0.55,
      recipeFile: "helper.md",
      nativeCompactCount: 0,
      status: "idle",
      allowedCommands: [],
    });
    const oldBotErr = db.createThread(botProject.projectId, "mock", "Old Bot Crash", "dynamic", {
      originKind: "bot",
      originId: bot.botId,
      botId: bot.botId,
    });
    db.update(oldBotErr.threadId, { status: "error", errorMessage: "stale bot error" });
    const activeBotThread = db.createThread(botProject.projectId, "mock", "Current Bot", "dynamic", {
      originKind: "bot",
      originId: bot.botId,
      botId: bot.botId,
    });
    db.updateBot(bot.botId, { activeThreadId: activeBotThread.threadId });

    const manager = new BotManager(db, bus, store, dir, {
      machineId: "m1",
      getEntry: () => ({
        id: "mock",
        label: "Mock",
        command: "mock",
        installed: true,
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        models: [],
      }),
      pickDefaultEntry: () => ({ entryId: "mock", modelId: "dynamic" }),
      isThreadBusy: () => false,
      startThreadTurn: async () => ({ runId: "r1" }),
      enqueueThreadTurn: async () => ({ runId: "r2" }),
      archiveThread: async (id) => {
        db.update(id, { archived: true });
      },
      runNativeCompact: async () => ({ ok: false }),
    });
    // BotManager auto-archives old superseded bot error thread on initDefaults
    manager.initDefaults(false);
    expect(db.thread(oldBotErr.threadId).archived).toBe(true);

    // Active user thread error
    const activeUserErr = db.createThread(userProject.projectId, "mock", "Active User Error", "dynamic");
    db.update(activeUserErr.threadId, { status: "error", errorMessage: "upstream failure" });

    const inboxCtx = {
      dir,
      machine,
      db,
      bots: manager,
      engine: { pending: () => [] },
      gavel: { listTickets: () => [] },
      healthy: () => false,
    } as never;

    const buildNodeEntry = () => ({
      config: { nodeId: "m1", label: "主机 A", isLocal: true },
      status: "online",
      snapshot: {
        threads: db.threads(),
        bots: manager.list().map((b) => ({ botId: b.botId, mode: b.mode, activeThreadId: b.activeThreadId })),
        pendingApprovals: [],
        pendingGavels: [],
      },
    });

    // 1. Real buildInboxReadModel -> real summarizeP0BlockersMultiNode -> real FloatingActionCard
    const inboxBeforeAck = await buildInboxReadModel(inboxCtx);
    expect(inboxBeforeAck.items.some((i) => i.id.includes(oldBotErr.threadId))).toBe(false);
    const activeErrItem = inboxBeforeAck.items.find((i) => i.id === `thread-error:m1:${activeUserErr.threadId}`);
    expect(activeErrItem).toBeDefined();

    const p0BeforeAck = summarizeP0BlockersMultiNode({
      primaryNodeId: "m1",
      nodes: [buildNodeEntry()],
      slicesByNode: { m1: { inbox: inboxBeforeAck } },
    });
    expect(p0BeforeAck.total).toBe(1);
    expect(p0BeforeAck.threadErrors).toBe(1);

    await act(async () =>
      root.render(
        h(FloatingActionCard, {
          p0Summary: p0BeforeAck,
          onJumpP0: vi.fn(),
        }),
      ),
    );
    await flush();
    expect(host.querySelector('[data-testid="floating-p0-blockers"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="floating-p0-blockers"]')?.textContent).toContain("1 项阻塞");

    // 2. Real AlertStateStore.seedInboxItem + ack -> rebuild inbox -> P0 drops to 0 and FloatingActionCard hides blocker bar
    const alertStore = new AlertStateStore(dir);
    alertStore.seedInboxItem(activeErrItem!, activeErrItem!.id);
    const acked = alertStore.ack(activeErrItem!.id);
    expect(acked?.status).toBe("acked");

    const inboxAfterAck = await buildInboxReadModel(inboxCtx);
    expect(inboxAfterAck.items.some((i) => i.id === activeErrItem!.id)).toBe(false);

    const p0AfterAck = summarizeP0BlockersMultiNode({
      primaryNodeId: "m1",
      nodes: [buildNodeEntry()],
      slicesByNode: { m1: { inbox: inboxAfterAck } },
    });
    expect(p0AfterAck.total).toBe(0);
    expect(p0AfterAck.threadErrors).toBe(0);

    await act(async () =>
      root.render(
        h(FloatingActionCard, {
          p0Summary: p0AfterAck,
          onJumpP0: vi.fn(),
        }),
      ),
    );
    await flush();
    expect(host.querySelector('[data-testid="floating-p0-blockers"]')).toBeNull();
  });

  it("Seam 4 (W1->W3): mcpRemoteSyncStore + mergeCredentialSyncEnvelope -> GatewayMcpConnection.parse -> McpTransportConflictBanner aligns remote", async () => {
    const dataDir = makeTempDir("syn-seam-mcp-");

    // 1. Real mcpRemoteSyncStore records local stdio runway service
    writeLocalMcpCatalogSnapshot(dataDir, [
      {
        id: "runway",
        source: "disk",
        transport: "stdio",
        name: "Runway",
        enabled: true,
      },
    ]);

    // 2. Real mergeCredentialSyncEnvelope receives remote http runway -> records transportConflict
    const mergeRes = mergeCredentialSyncEnvelope(dataDir, {
      version: 1,
      sourceMachineId: "remote-mac",
      exportedAt: nowIso,
      apiKeyProviders: [],
      mcpSecrets: [],
      mcpRemoteServices: [
        {
          serviceId: "runway",
          name: "Runway",
          transport: "http",
          url: "https://mcp.example.test/runway",
          enabled: true,
          updatedAt: "2026-12-10T10:05:00.000Z",
        },
      ],
    });
    expect(mergeRes.mcpConflicts).toBe(1);

    const conflicts = getMcpTransportConflicts(dataDir);
    expect(conflicts.runway).toMatchObject({
      localTransport: "stdio",
      remoteTransport: "http",
      remoteUrl: "https://mcp.example.test/runway",
      remoteEnabled: true,
    });

    // 3. Real P.GatewayMcpConnection.parse preserves transportConflict
    const parsedConn = P.GatewayMcpConnection.parse({
      id: "runway",
      name: "Runway",
      transport: "stdio",
      enabled: true,
      status: "connected",
      toolCount: 3,
      detail: "已连接",
      transportConflict: conflicts.runway,
    });
    expect(parsedConn.transportConflict?.remoteTransport).toBe("http");

    // 4. Real McpTransportConflictBanner renders exact Chinese message and invokes gateway_mcp_align_remote
    const invokeSpy = vi.spyOn(workbenchApi, "invokeCapability").mockImplementation(async (nid, cap, input) => {
      if (nid === "n1" && cap === "gateway_mcp_align_remote") {
        const target = resolveAlignRemoteTarget(dataDir, (input as { id: string }).id);
        return { result: { ok: true, target }, idempotentReplay: false };
      }
      throw new Error(`Unexpected capability: ${cap}`);
    });
    const onAligned = vi.fn();

    await act(async () =>
      root.render(
        h(McpTransportConflictBanner, {
          nodeId: "n1",
          connection: parsedConn,
          available: true,
          onAligned,
        }),
      ),
    );
    await flush();

    const banner = host.querySelector('[data-testid="mcp-transport-conflict-runway"]')!;
    expect(banner).toBeTruthy();
    expect(banner.textContent).toContain("两端传输方式不同：本机为本地命令（stdio），另一端为远端 HTTP（mcp.example.test/runway）");

    const alignBtn = host.querySelector<HTMLButtonElement>('[data-testid="mcp-align-remote-runway"]')!;
    expect(alignBtn.textContent).toContain("两端传输方式不同 · 一键对齐为远端 HTTP");

    await act(async () => {
      alignBtn.click();
    });
    await flush();

    expect(invokeSpy).toHaveBeenCalledWith("n1", "gateway_mcp_align_remote", { id: "runway" });
    expect(onAligned).toHaveBeenCalledTimes(1);
  });
});
