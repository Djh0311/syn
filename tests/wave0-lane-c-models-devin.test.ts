import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ensureTestStorage } from "./testStorage";
import { describe as describeEntry, type Entry } from "../src/kernel/acpEntries";
import {
  normalizeConfigOptions,
  projectModelsFromConfigOptions,
} from "../src/kernel/agent/configOptions";
import {
  acpModelSelection,
  applyDevinCatalogEfforts,
  negotiateTurnModelAndEffort,
  probeDevinModelsQuick,
  probeEntry,
} from "../src/kernel/agent/modelCatalog";
import {
  applyEntryModelVisibility,
  updateEntryModelVisibility,
} from "../src/kernel/agent/opencodeAuth";
import type { EngineHost, Session } from "../src/kernel/agent/types";
import { AuditStore } from "../src/kernel/auditStore";
import { createAutomationDomain } from "../src/kernel/domains/automationDomain";
import { EventBus } from "../src/kernel/eventBus";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import {
  assertEntryModelEnabled,
  isEntryModelDisabled,
} from "../src/kernel/gateway/modelEnablementGuard";
import { IndexDb } from "../src/kernel/db";
import { createContextFreeAcpRunner } from "../src/kernel/modules/memory";
import { SettingsManager } from "../src/kernel/settingsManager";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { ModuleRegistry } from "../src/kernel/moduleRegistry";
import {
  groupEntryModelFamilies,
  resolveTriggerModelDisplay,
} from "../src/renderer/widgets/ChatCore/modelPickerHelpers";
import { EntryFields, NodeForm } from "../src/renderer/widgets/NodeForm";
import { useWorkbench, type NodeView } from "../src/renderer/store/workbenchStore";
import {
  KernelSnapshot,
  type AcpEntryDescriptor,
  type AcpModelDescriptor,
  type CreateNotificationRequest,
} from "../src/shared/protocol";
import { fixture } from "./kernelFixture";

function makeTempDir(prefix = "syn-wave0-c-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExecutable(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Wave0 Lane C: Model Enablement Enforcement & Devin 5-tier Thinking", () => {
  it("1. GatewayService.getRealtimeState strictly filters disabled models while management descriptors retain them", async () => {
    const dir = makeTempDir();
    const disabled48: AcpModelDescriptor[] = Array.from({ length: 48 }, (_, i) => ({
      modelId: `openrouter/vendor/disabled-${i + 1}`,
      name: `Disabled ${i + 1}`,
      enabled: false,
    }));
    const enabled2: AcpModelDescriptor[] = [
      { modelId: "openrouter/anthropic/claude-opus-5-5", name: "Claude Opus 5.5", enabled: true },
      { modelId: "opencode/big-pickle", name: "Big Pickle", enabled: true },
    ];
    const allModels = [...disabled48, ...enabled2];

    const entryDescriptor: AcpEntryDescriptor = {
      id: "opencode",
      label: "OpenCode",
      command: "opencode",
      installed: true,
      authState: "ready",
      probeSucceeded: true,
      automationAllowed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: allModels,
    };

    // Owner's switchboard descriptors still retain all 50 models (48 disabled + 2 enabled)
    const managementView = describeEntry({
      ...entryDescriptor,
      models: applyEntryModelVisibility(dir, "opencode", allModels),
    });
    expect(managementView.models.length).toBeGreaterThanOrEqual(50);
    expect(managementView.models.some((m) => m.enabled === false)).toBe(true);

    const svc = new GatewayService({
      backend: {
        kind: "own",
        probeStatus: async () => ({ running: true, mcpRunning: true, port: 3460 }),
        ensureRunning: async () => ({ running: true, mcpRunning: true, port: 3460 }),
        dispose: async () => {},
        getEnabledLennyModels: async () => [
          { modelId: "lenny/claude-opus-5-5", name: "Claude Opus 5.5", enabled: true },
          { modelId: "lenny/disabled-in-lenny", name: "Disabled", enabled: false },
        ],
        getQuotas: async () => ({ at: new Date().toISOString(), sources: [] }) as never,
        getRouting: async () => ({ revision: "r1", models: [], mcpConnections: [] }) as never,
        setRoutingStrategy: async () => ({}) as never,
        setAccountOrder: async () => ({}) as never,
        updateModels: async () => ({}) as never,
        listMcpConnections: async () => [],
      } as never,
      dataDir: dir,
      magpieConfigDir: dir,
      lennyDir: dir,
      machine: { machineId: "test-m", displayName: "Test", hostname: "test", osKind: "linux" },
      claudeStatusProvider: async () => ({ installed: true, loggedIn: false }),
    });

    const realtime = await svc.getRealtimeState([entryDescriptor]);
    const opencodeRealtime = realtime.entries.find((e) => e.id === "opencode")!;
    expect(opencodeRealtime.models).toEqual([
      "openrouter/anthropic/claude-opus-5-5",
      "opencode/big-pickle",
    ]);
    for (const d of disabled48) {
      expect(opencodeRealtime.models).not.toContain(d.modelId);
    }

    const lennyCatalog = await svc.modelCatalog([]);
    expect(lennyCatalog?.map((m) => m.modelId)).toEqual(["lenny/claude-opus-5-5"]);
  });

  it("2a. modelEnablementGuard normalizes variants, prefixes, casing, and throws httpError(400)", () => {
    const dir = makeTempDir();
    const codexEntry: Entry = {
      id: "codex",
      label: "Codex",
      command: "codex-acp",
      installed: true,
      capabilities: { nativeCompact: true, mcp: true, loadSession: true, cancel: true },
      models: [
        { modelId: "gpt-6.3-astra[low]", name: "GPT-6.3 Astra (low)", familyId: "gpt-6.3-astra", variantEffort: "low", enabled: true },
        { modelId: "gpt-6.3-astra[high]", name: "GPT-6.3 Astra (high)", familyId: "gpt-6.3-astra", variantEffort: "high", enabled: false },
        { modelId: "gpt-6.2-sol", name: "GPT-6.2 Sol", enabled: false },
      ],
    };

    expect(isEntryModelDisabled(codexEntry, "gpt-6.3-astra[high]")).toBe(true);
    expect(isEntryModelDisabled(codexEntry, "GPT-6.3-ASTRA[HIGH]")).toBe(true);
    expect(isEntryModelDisabled(codexEntry, "gpt-6.3-astra", { effort: "high" })).toBe(true);
    expect(isEntryModelDisabled(codexEntry, "gpt-6.3-astra[low]")).toBe(false);
    expect(isEntryModelDisabled(codexEntry, "gpt-6.2-sol[high]")).toBe(true);

    let thrown: (Error & { status?: number; code?: string }) | undefined;
    try {
      assertEntryModelEnabled(codexEntry, "gpt-6.3-astra[high]", { dir });
    } catch (err) {
      thrown = err as Error & { status?: number; code?: string };
    }
    expect(thrown).toBeDefined();
    expect(thrown?.status).toBe(400);
    expect(thrown?.code).toBe("model_not_found");
    expect(thrown?.message).toContain("停用");
    expect(thrown?.message).toContain("gpt-6.3-astra[low]");

    const lennyEntry: Entry = {
      id: "lenny",
      label: "Lenny",
      command: "lenny-acp",
      installed: true,
      managedCatalog: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [{ modelId: "lenny/claude-opus-5-5", name: "Claude Opus 5.5", enabled: true }],
    };
    updateEntryModelVisibility(dir, {
      entryId: "lenny",
      updates: [{ modelId: "lenny/claude-opus-5-5", enabled: false }],
    });
    expect(isEntryModelDisabled(lennyEntry, "lenny:model/claude-opus-5-5", { dir })).toBe(true);
    expect(isEntryModelDisabled(lennyEntry, "LENNY/CLAUDE-OPUS-5-5[high]", { dir })).toBe(true);
  });

  it("2b. Active session with existing s.sid STILL enforces model enablement on subsequent turns & setConfigOption", async () => {
    const dir = makeTempDir();
    const stateFile = path.join(dir, "acp-state.json");
    fs.writeFileSync(stateFile, JSON.stringify({ promptCalls: 0, configSetCalls: [] }), "utf8");
    const mockBin = writeExecutable(
      path.join(dir, "mock-opencode"),
      `#!/usr/bin/env node
const fs = require("fs");
const rl = require("readline").createInterface({ input: process.stdin });
const stateFile = ${JSON.stringify(stateFile)};
let curModel = "m-allowed";
let curEffort = "medium";
function writeState(fn) {
  const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  fn(s);
  fs.writeFileSync(stateFile, JSON.stringify(s));
}
function opts() {
  return [
    { id: "model", name: "Model", category: "model", type: "select", interactive: true, currentValue: curModel, options: [{ value: "m-allowed", name: "Allowed" }, { value: "m-disabled", name: "Disabled" }] },
    { id: "thought_level", name: "Thought", category: "thought_level", type: "select", interactive: true, currentValue: curEffort, options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
  ];
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }) + "\\n");
  } else if (msg.method === "session/new" || msg.method === "session/load") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sid-active-1", configOptions: opts() } }) + "\\n");
  } else if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "model") curModel = msg.params.value;
    if (msg.params.configId === "thought_level") curEffort = msg.params.value;
    writeState((s) => s.configSetCalls.push(msg.params));
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { configOptions: opts() } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    writeState((s) => { s.promptCalls += 1; });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sid-active-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
    );

    const customEntry: Entry = {
      id: "opencode",
      label: "OpenCode",
      command: mockBin,
      args: [],
      installed: true,
      probeSucceeded: true,
      capabilitySource: "session_verified",
      defaultModelId: "m-allowed",
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [
        { modelId: "m-allowed", name: "Allowed", enabled: true, efforts: ["medium", "high"] },
        { modelId: "m-disabled", name: "Disabled", enabled: false, efforts: ["medium", "high"] },
      ],
    };

    const f = await fixture({ entries: [customEntry] });
    await f.client.probeEntry("opencode");
    await f.client.invokeCapability("entry_model_visibility_update", {
      entryId: "opencode",
      updates: [
        { modelId: "m-allowed", enabled: true },
        { modelId: "m-disabled", enabled: false },
      ],
    });
    const proj = await f.client.createProject({ name: "Test", cwd: dir });
    const thread = await f.client.createThread({
      projectId: proj.projectId,
      entryId: "opencode",
      modelId: "m-allowed",
    });

    // Turn 1: allowed -> opens active s.sid and runs prompt #1
    await f.client.sendMessage(thread.threadId, {
      text: "turn 1",
      requestId: randomUUID(),
      creationSource: "user",
    });
    await f.client.waitThreads({ threadIds: [thread.threadId], timeoutMs: 5000 });
    expect((await f.client.getThreadDetail(thread.threadId)).thread.status).toBe("idle");
    expect(JSON.parse(fs.readFileSync(stateFile, "utf8")).promptCalls).toBe(1);

    // In-session setConfigOption to disabled model must be blocked with 400 before RPC
    await expect(
      f.client.setThreadConfigOption(thread.threadId, { configId: "model", value: "m-disabled" }),
    ).rejects.toThrow(/已停用/);
    const setCallsAfterBlockedSwitch = JSON.parse(fs.readFileSync(stateFile, "utf8")).configSetCalls;
    expect(setCallsAfterBlockedSwitch.some((c: { value: string }) => c.value === "m-disabled")).toBe(false);

    // Now boss disables m-allowed on the live entry while s.sid is STILL active!
    await f.client.invokeCapability("entry_model_visibility_update", {
      entryId: "opencode",
      updates: [{ modelId: "m-allowed", enabled: false }],
    });

    // Turn 2 on the SAME active s.sid session MUST be rejected pre-mutation with 400 and 0 extra promptCalls!
    await expect(
      f.client.sendMessage(thread.threadId, {
        text: "turn 2 must be blocked",
        requestId: randomUUID(),
        creationSource: "user",
      }),
    ).rejects.toThrow(/已停用/);
    const detailAfterDisable = await f.client.getThreadDetail(thread.threadId);
    expect(detailAfterDisable.thread.status).toBe("idle");
    expect(JSON.parse(fs.readFileSync(stateFile, "utf8")).promptCalls).toBe(1);

    // Re-enable m-allowed -> Turn 3 succeeds, and explicit m-disabled / m-disabled[high] / m-disabled[high][low] are all blocked on the existing s.sid session!
    await f.client.invokeCapability("entry_model_visibility_update", {
      entryId: "opencode",
      updates: [{ modelId: "m-allowed", enabled: true }],
    });
    for (const badModel of ["m-disabled", "m-disabled[high]", "m-disabled[high][low]"]) {
      await expect(
        f.client.sendMessage(thread.threadId, {
          text: `blocked ${badModel}`,
          modelId: badModel,
          requestId: randomUUID(),
          creationSource: "user",
        }),
      ).rejects.toThrow(/已停用/);
    }
    expect(JSON.parse(fs.readFileSync(stateFile, "utf8")).promptCalls).toBe(1);

    await f.client.sendMessage(thread.threadId, {
      text: "turn 3 allowed again",
      modelId: "m-allowed",
      requestId: randomUUID(),
      creationSource: "user",
    });
    await f.client.waitThreads({ threadIds: [thread.threadId], timeoutMs: 5000 });
    expect((await f.client.getThreadDetail(thread.threadId)).thread.status).toBe("idle");
    expect(JSON.parse(fs.readFileSync(stateFile, "utf8")).promptCalls).toBe(2);
  });

  it("2d. P0-1 & P1-4: double-effort disabled models are blocked in negotiateTurnModelAndEffort on existing s.sid, and steer rejects before cancelling active task", async () => {
    const dir = makeTempDir();
    const entry: Entry = {
      id: "opencode",
      label: "OpenCode",
      command: "mock",
      installed: true,
      defaultModelId: "m-allowed",
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [
        { modelId: "m-allowed", name: "Allowed", enabled: true, efforts: ["low", "high"] },
        { modelId: "m-disabled", name: "Disabled", enabled: false, efforts: ["low", "high"] },
      ],
    };

    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    const makeSession = (curModel = "m-allowed"): Session => {
      let liveModel = curModel;
      let liveEffort = "medium";
      return {
        sid: "sid-existing-double-effort",
        cwd: dir,
        model: curModel,
        modelConfigId: "model",
        effortConfigId: "thought_level",
        modelOptions: new Set(["m-allowed", "m-disabled"]),
        effortOptions: new Set(["low", "high"]),
        advertisedModels: new Set(["m-allowed", "m-disabled"]),
        closing: false,
        rpc: {
          call: async (method: string, params: { configId?: string; value?: string }) => {
            rpcCalls.push({ method, params });
            if (method === "session/set_config_option") {
              if (params.configId === "model" && params.value) liveModel = params.value;
              if (params.configId === "thought_level" && params.value) liveEffort = params.value;
              return {
                configOptions: [
                  {
                    id: "model",
                    category: "model",
                    type: "select",
                    interactive: true,
                    currentValue: liveModel,
                    options: [{ value: "m-allowed" }, { value: "m-disabled" }],
                  },
                  {
                    id: "thought_level",
                    category: "thought_level",
                    type: "select",
                    interactive: true,
                    currentValue: liveEffort,
                    options: [{ value: "low" }, { value: "high" }],
                  },
                ],
              };
            }
            return {};
          },
        },
      } as unknown as Session;
    };

    const host = {
      dir,
      getResolveManagedModel: () => undefined,
      meta: { read: () => ({ threads: {} }), runtime: () => ({}) },
      bus: { emit: () => {} },
    } as unknown as EngineHost;

    for (const badModel of ["m-disabled", "m-disabled[high]", "m-disabled[high][low]"]) {
      const s = makeSession();
      await expect(
        negotiateTurnModelAndEffort(
          host,
          new Map(),
          "t-1",
          {
            threadId: "t-1",
            projectId: "p-1",
            entryId: "opencode",
            modelId: badModel,
            title: "T",
            status: "idle",
            createdAt: new Date().toISOString(),
            lastActivityAt: new Date().toISOString(),
            queuedCount: 0,
            archived: false,
          } as never,
          entry,
          s,
          undefined,
        ),
      ).rejects.toThrow(/已停用/);
    }
    expect(rpcCalls).toHaveLength(0);

    const sOk = makeSession("m-disabled");
    await negotiateTurnModelAndEffort(
      host,
      new Map(),
      "t-1",
      {
        threadId: "t-1",
        projectId: "p-1",
        entryId: "opencode",
        modelId: "m-allowed",
        title: "T",
        status: "idle",
        createdAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
        queuedCount: 0,
        archived: false,
      } as never,
      entry,
      sOk,
      "high",
    );
    expect(rpcCalls.some((c) => c.method === "session/set_config_option")).toBe(true);
    expect(sOk.model).toBe("m-allowed");

    // P1-4: steerMessage with disabled model rejects with 400 BEFORE cancelling the active running task
    const f = await fixture({ mockModelIds: ["m-allowed", "m-disabled"] });
    const mockEntry = (await f.client.snapshot()).entries.find((e) => e.id === "mock");
    expect(mockEntry).toBeDefined();
    updateEntryModelVisibility(f.dataDir, {
      entryId: "mock",
      updates: [
        { modelId: "m-allowed", enabled: true },
        { modelId: "m-disabled", enabled: false },
      ],
    });
    const proj = await f.project();
    const thread = await f.client.createThread({ projectId: proj.projectId, entryId: "mock", modelId: "m-allowed" });
    await f.message(thread.threadId, "segments");
    await expect.poll(() => f.calls().at(-1)?.method).toBe("session/prompt");

    await expect(
      f.client.steerMessage(thread.threadId, {
        text: "steer with disabled double-effort",
        modelId: "m-disabled[high][low]",
        requestId: randomUUID(),
        creationSource: "user",
      }),
    ).rejects.toThrow(/已停用/);
    // Active task was NOT cancelled; finish it cleanly and confirm no session/cancel was sent!
    expect(f.calls().some((c) => c.method === "session/cancel")).toBe(false);
    fs.writeFileSync(path.join(f.root, "finish"), "");
    await f.done(thread.threadId);
    expect((await f.client.getThreadDetail(thread.threadId)).thread.status).toBe("idle");
  });

  it("2c. automationDomain & memory createContextFreeAcpRunner block disabled models", async () => {
    const dir = makeTempDir();
    const db = new IndexDb(dir);
    onTestFinished(() => db.sql.close());
    const bus = new EventBus(() => {});
    const settings = new SettingsManager(dir);
    settings.update({ defaultScheduleEntryId: "opencode", defaultScheduleModelId: "openrouter/disabled-default" } as never);
    const audit = new AuditStore(dir);
    const store = new TranscriptStore(dir);
    const commands = new ModuleRegistry();
    const notifications: CreateNotificationRequest[] = [];
    const proj = db.createProject("m1", "P1", dir);

    const stateFile = path.join(dir, "mem-acp-state.json");
    fs.writeFileSync(stateFile, JSON.stringify({ promptCalls: 0, selectedModels: [] }), "utf8");
    const mockBin = writeExecutable(
      path.join(dir, "mock-mem-acp"),
      `#!/usr/bin/env node
const fs = require("fs");
const rl = require("readline").createInterface({ input: process.stdin });
const stateFile = ${JSON.stringify(stateFile)};
let curModel = "openrouter/disabled-default";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "mem-s1", configOptions: [{ id: "model", category: "model", type: "select", interactive: true, currentValue: curModel, options: [{ value: "openrouter/disabled-default" }, { value: "opencode/big-pickle" }] }] } }) + "\\n");
  } else if (msg.method === "session/set_config_option") {
    curModel = msg.params.value;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "model", category: "model", type: "select", interactive: true, currentValue: curModel, options: [{ value: "openrouter/disabled-default" }, { value: "opencode/big-pickle" }] }] } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    s.promptCalls += 1;
    s.selectedModels.push(curModel);
    fs.writeFileSync(stateFile, JSON.stringify(s));
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "mem-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "distilled" } } } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
    );

    const entryMap = new Map<string, Entry>([
      [
        "opencode",
        {
          id: "opencode",
          label: "OpenCode",
          command: mockBin,
          args: [],
          installed: true,
          automationAllowed: true,
          defaultModelId: "openrouter/disabled-default",
          capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
          models: [
            { modelId: "openrouter/disabled-default", name: "Disabled Default", enabled: false },
            { modelId: "opencode/big-pickle", name: "Big Pickle", enabled: true },
          ],
        },
      ],
    ]);

    const sendMessageSpy = vi.fn(async () => ({ thread: db.createThread(proj.projectId, "opencode", "s", "opencode/big-pickle") }));
    const auto = createAutomationDomain({
      db,
      dir,
      bus,
      machine: { machineId: "m1", displayName: "M1", hostname: "m1", osKind: "linux" },
      host: { eventBus: { emit: async () => {} } } as never,
      audit,
      settings,
      commands,
      definitions: [],
      catalog: () => entryMap,
      entry: (id) => entryMap.get(id)!,
      notify: (n) => notifications.push(n),
      getEngine: () =>
        ({
          busy: () => false,
          meta: { read: () => ({ threads: {} }), setEffort: () => {}, setThread: () => {}, setWorktree: () => {}, removeAndOrphan: () => {} },
          routeBinding: { delete: () => {} },
          sendMessage: sendMessageSpy,
          queueMessage: sendMessageSpy,
          update: () => {},
        }) as never,
      getStore: () => store,
      getDeleting: () => new Set(),
      archiveThread: async () => {},
      tryReconcileMemoryJobs: () => {},
    });

    // Disabled defaultScheduleModelId is NOT selected as default!
    const createdSched = auto.scheduler.create({
      projectId: proj.projectId,
      name: "Daily",
      cron: "0 9 * * *",
      entryId: "opencode",
      prompt: "check",
    });
    expect(createdSched.modelId).toBeNull();

    // Schedule create/update with disabled model -> throws 400
    expect(() =>
      auto.scheduler.create({
        projectId: proj.projectId,
        name: "Bad",
        cron: "0 9 * * *",
        entryId: "opencode",
        modelId: "openrouter/disabled-default",
        prompt: "check",
      }),
    ).toThrow(/已停用/);
    expect(() =>
      auto.scheduler.update(createdSched.scheduleId, { modelId: "openrouter/disabled-default" }),
    ).toThrow(/已停用/);

    // Bot create/update/sendMessage with disabled model -> throws 400
    expect(() =>
      auto.bots.create({
        name: "BadBot",
        mode: "oneshot",
        entryId: "opencode",
        modelId: "openrouter/disabled-default",
      }),
    ).toThrow(/已停用/);

    const goodBot = auto.bots.create({
      name: "GoodBot",
      mode: "oneshot",
      entryId: "opencode",
      modelId: "opencode/big-pickle",
      projectId: proj.projectId,
    });
    expect(() => auto.bots.update(goodBot.botId, { modelId: "openrouter/disabled-default" })).toThrow(/已停用/);

    // Memory runner: explicit disabled model -> rejected before spawning child!
    const ac = new AbortController();
    const blockedRunner = createContextFreeAcpRunner(
      dir,
      () => ({ entry: entryMap.get("opencode"), modelId: "openrouter/disabled-default" }),
      ac.signal,
    );
    const blockedRes = await blockedRunner.runPrompt({ prompt: "summarize" });
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.error).toContain("已停用");
    expect(JSON.parse(fs.readFileSync(stateFile, "utf8")).promptCalls).toBe(0);

    // Memory runner: null modelId when entry default is disabled -> switches to enabled opencode/big-pickle!
    const fallbackRunner = createContextFreeAcpRunner(
      dir,
      () => ({ entry: entryMap.get("opencode"), modelId: null }),
      ac.signal,
    );
    const okRes = await fallbackRunner.runPrompt({ prompt: "summarize" });
    expect(okRes.ok).toBe(true);
    const memState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    expect(memState.promptCalls).toBe(1);
    expect(memState.selectedModels).toEqual(["opencode/big-pickle"]);
  });

  it("3. NodeForm blocks saving disabled/delisted models on both direct and managed entries with dismissible={false}", () => {
    const win = new Window({ url: "http://localhost/" });
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", win.document);
    vi.stubGlobal("HTMLElement", win.HTMLElement);
    vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
    vi.stubGlobal("HTMLFormElement", win.HTMLFormElement);
    vi.stubGlobal("FormData", win.FormData);
    vi.stubGlobal("Node", win.Node);
    vi.stubGlobal("Element", win.Element);
    vi.stubGlobal("DOMRect", win.DOMRect);
    vi.stubGlobal("Event", win.Event);
    vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
    vi.stubGlobal("localStorage", win.localStorage);
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    win.document.body.innerHTML = '<div id="test"></div>';
    vi.spyOn(win.HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new win.DOMRect(16, 16, 120, 24));
    const domRoot: Root = createRoot(win.document.querySelector("#test")! as unknown as Element);
    const dir = makeTempDir();
    const at = "2026-01-01T00:00:00.000Z";
    const snap = KernelSnapshot.parse({
      epoch: "e1",
      seq: 1,
      machine: { machineId: "n1", hostname: "h1", displayName: "Node 1", osKind: "linux" },
      entries: [
        {
          id: "opencode",
          label: "OpenCode",
          command: "opencode",
          installed: true,
          probeSucceeded: true,
          automationAllowed: true,
          capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
          models: [
            { modelId: "openrouter/disabled-model", name: "Disabled Model", enabled: false },
            { modelId: "opencode/big-pickle", name: "Big Pickle", enabled: true },
          ],
        },
      ],
      projects: [{ projectId: "p1", machineId: "n1", name: "P1", cwd: dir, createdAt: at, updatedAt: at, lastActivityAt: at }],
      threads: [],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    const node: NodeView = {
      config: { nodeId: "n1", label: "Node 1", baseUrl: "http://127.0.0.1:0", token: "test-token", isLocal: true },
      status: "online",
      snapshot: snap,
    };
    const oldNodes = useWorkbench.getState().nodes;
    useWorkbench.setState({ nodes: { n1: node } });
    try {
      const save = vi.fn().mockResolvedValue(undefined);
      act(() => {
        domRoot.render(
          h(NodeForm, {
            title: "编辑任务",
            nodeId: "n1",
            save,
            close: vi.fn(),
            children: (n) => h(EntryFields, { node: n, entryId: "opencode", modelId: "openrouter/disabled-model", automationOnly: true }),
          }),
        );
      });

      const banner = win.document.querySelector("[data-entry-error]");
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain("已关闭");
      // AlertBanner must be dismissible={false} -> no close/dismiss button inside banner!
      expect(banner?.querySelector("button")).toBeNull();

      // Submit button must be disabled
      const submitBtn = win.document.querySelector('button[type="submit"]') as unknown as { disabled?: boolean } | null;
      expect(submitBtn?.disabled).toBe(true);

      // Even if someone removes [data-entry-error] from DOM and submits, NodeForm.onSubmit hard validation STILL blocks!
      banner?.remove();
      act(() => {
        win.document.querySelector("form")!.requestSubmit();
      });
      expect(save).not.toHaveBeenCalled();
    } finally {
      act(() => domRoot.unmount());
      act(() => useWorkbench.setState({ nodes: oldNodes }));
      void win.close();
    }
  });

  it("4. Devin non-fusion models (including -medium/-high/-priority) expand 5 efforts on UI & send exact wire modelId + thought_level", async () => {
    const dir = makeTempDir();
    const stateFile = path.join(dir, "devin-mock-state.json");
    fs.writeFileSync(stateFile, JSON.stringify({ configCalls: [], promptCalls: 0 }), "utf8");
    const mockDevin = writeExecutable(
      path.join(dir, "devin"),
      `#!/usr/bin/env node
const fs = require("fs");
if (process.argv[2] === "models" && process.argv[3] === "list") {
  process.exit(1); // Exercise deterministic ACP probe + fallback 5-tier path
}
const rl = require("readline").createInterface({ input: process.stdin });
const stateFile = ${JSON.stringify(stateFile)};
let curModel = "swe-2-high";
let curThought = "high";
const modelList = [
  { value: "adaptive", name: "Adaptive" },
  { value: "swe-2-1-medium", name: "SWE-2.1 Medium" },
  { value: "swe-2-1-priority", name: "SWE-2.1 Priority" },
  { value: "swe-2-high", name: "SWE-2 High" },
  { value: "swe-2-medium-priority", name: "SWE-2 Medium Priority" },
  { value: "claude-opus-5-5-medium", name: "Claude Opus 5.5" },
  { value: "gpt-6-3-astra-medium", name: "GPT-6.3 Astra" },
  { value: "fusion-claude-opus-5-5-medium-sidekick-claude-haiku-5-5-medium", name: "Fusion (Claude Opus 5.5 Medium + Claude Haiku 5.5 Medium)" },
];
function thoughtOpts() {
  if (curModel === "adaptive") return [];
  return [
    { id: "thought_level", name: "Thought", category: "thought_level", type: "select", interactive: true, currentValue: curThought, options: ["low", "medium", "high", "xhigh", "max"].map((v) => ({ value: v, name: v })) },
  ];
}
function allOpts() {
  return [
    { id: "model", name: "Model", category: "model", type: "select", interactive: true, currentValue: curModel, options: modelList },
    ...thoughtOpts(),
  ];
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { version: "3000.16.16" }, agentCapabilities: { loadSession: true } } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "devin-s1", configOptions: allOpts() } }) + "\\n");
  } else if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "model") {
      curModel = msg.params.value;
      const m = /-(low|medium|high|xhigh|max)$/i.exec(curModel);
      curThought = m ? m[1].toLowerCase() : "medium";
    } else if (msg.params.configId === "thought_level") {
      curThought = msg.params.value;
    }
    const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    s.configCalls.push({ configId: msg.params.configId, value: msg.params.value });
    fs.writeFileSync(stateFile, JSON.stringify(s));
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { configOptions: allOpts() } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    s.promptCalls += 1;
    fs.writeFileSync(stateFile, JSON.stringify(s));
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "devin-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "devin-ok" } } } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
    );

    const devinEntry: Entry = {
      id: "devin",
      label: "Devin（官方 CLI）",
      command: mockDevin,
      args: [],
      installed: true,
      isolated: true,
      automationAllowed: false,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    };
    const host = {
      dir,
      servers: [],
      probes: new Set(),
      getResolveManagedModel: () => undefined,
      setClaudeAccountLabel: () => {},
      setDevinAccountLabel: () => {},
    } as unknown as EngineHost;

    const probed = await probeEntry(host, new Map(), devinEntry, dir);
    const byId = new Map(probed.models.map((m) => [m.modelId, m]));

    // Non-fusion models (including -medium, -high, -priority) get 5 effort tiers!
    for (const mid of [
      "swe-2-1-medium",
      "swe-2-1-priority",
      "swe-2-high",
      "swe-2-medium-priority",
      "claude-opus-5-5-medium",
      "gpt-6-3-astra-medium",
    ]) {
      expect(byId.get(mid)?.efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
      expect(byId.get(mid)?.variantEffort).toBeUndefined();
    }
    // adaptive and fusion-* must NOT expand 5 efforts!
    expect(byId.get("adaptive")?.efforts).toBeUndefined();
    expect(byId.get("fusion-claude-opus-5-5-medium-sidekick-claude-haiku-5-5-medium")?.efforts).toBeUndefined();

    // Enable all probed models for UI picker family grouping check
    const enabledDevinDescriptor = describeEntry({
      ...probed,
      models: probed.models.map((m) => ({ ...m, enabled: true })),
    });
    const families = groupEntryModelFamilies(enabledDevinDescriptor);
    const opusFam = families.find((f) => f.key === "devin::claude-opus-5-5-medium");
    expect(opusFam?.baseName).toBe("Claude Opus 5.5");
    expect(opusFam?.variants.map((v) => v.effort?.id)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(opusFam?.variants.every((v) => v.modelId === "claude-opus-5-5-medium")).toBe(true);

    const swePriorityFam = families.find((f) => f.key === "devin::swe-2-medium-priority");
    expect(swePriorityFam?.baseName).toBe("SWE-2 Priority");
    expect(swePriorityFam?.variants.map((v) => v.effort?.id)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(swePriorityFam?.variants.every((v) => v.modelId === "swe-2-medium-priority")).toBe(true);

    const fusionFam = families.find((f) => f.key.includes("fusion-claude-opus-5-5-medium"));
    expect(fusionFam?.variants).toHaveLength(1);

    expect(resolveTriggerModelDisplay(enabledDevinDescriptor, "claude-opus-5-5-medium", "xhigh")).toMatchObject({
      name: "Claude Opus 5.5",
      effort: "超高",
    });

    // Also test probeDevinModelsQuick + applyDevinCatalogEfforts when CLI JSON is available
    const cliFamilies = await probeDevinModelsQuick({
      bin: "devin",
      execFileImpl: async () => ({
        stdout: JSON.stringify({
          families: [
            {
              variants: [
                { model_uid: "swe-2-1-priority", max_context_tokens: 262144 },
                { model_uid: "swe-2-1-low-priority" },
                { model_uid: "swe-2-1-medium-priority" },
                { model_uid: "swe-2-1-high-priority" },
                { model_uid: "swe-2-1-xhigh-priority" },
                { model_uid: "swe-2-1-max-priority" },
              ],
            },
          ],
        }),
        stderr: "",
      }),
    });
    const cliApplied = applyDevinCatalogEfforts(
      [
        { modelId: "swe-2-1-priority", name: "SWE-2.1 Priority" },
        { modelId: "fusion-claude-opus-5-5-medium-sidekick-claude-haiku-5-5-medium", name: "Fusion" },
      ],
      { devinFamilies: cliFamilies },
    );
    expect(cliApplied[0].efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(cliApplied[0].contextWindow).toBe(262144);
    expect(cliApplied[1].efforts).toBeUndefined();

    // Backend acpModelSelection + negotiateTurnModelAndEffort wire consistency:
    // Selecting claude-opus-5-5-medium + xhigh must send BOTH model="claude-opus-5-5-medium" AND thought_level="xhigh"!
    const mockSess: Pick<Session, "modelConfigId" | "effortConfigId" | "modelOptions" | "advertisedModels"> = {
      modelConfigId: "model",
      effortConfigId: "thought_level",
      modelOptions: new Set(["swe-2-high", "claude-opus-5-5-medium", "swe-2-1-priority"]),
    };
    expect(acpModelSelection(mockSess, "claude-opus-5-5-medium", "xhigh")).toMatchObject({
      configModel: "claude-opus-5-5-medium",
      desiredEffort: "xhigh",
      isPrebakedAdvertised: false,
    });
    expect(acpModelSelection(mockSess, "swe-2-1-priority", "max")).toMatchObject({
      configModel: "swe-2-1-priority",
      desiredEffort: "max",
      isPrebakedAdvertised: false,
    });

    // End-to-end turn execution against mocked devin acp verifying wire configCalls
    const f = await fixture({ entries: [devinEntry] });
    await f.client.probeEntry("devin");
    await f.client.invokeCapability("entry_model_visibility_update", {
      entryId: "devin",
      updates: [{ modelId: "claude-opus-5-5-medium", enabled: true }],
    });
    const proj = await f.client.createProject({ name: "DevinProj", cwd: dir });
    const thread = await f.client.createThread({
      projectId: proj.projectId,
      entryId: "devin",
      modelId: "claude-opus-5-5-medium",
      effort: "xhigh",
    });
    await f.client.sendMessage(thread.threadId, {
      text: "run with xhigh",
      requestId: randomUUID(),
      creationSource: "user",
    });
    await f.client.waitThreads({ threadIds: [thread.threadId], timeoutMs: 5000 });
    expect((await f.client.getThreadDetail(thread.threadId)).thread.status).toBe("idle");
    const devinState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    expect(devinState.promptCalls).toBe(1);
    expect(devinState.configCalls).toEqual([
      { configId: "model", value: "claude-opus-5-5-medium" },
      { configId: "thought_level", value: "xhigh" },
    ]);

    // Also verify projectModelsFromConfigOptions leaves standalone -medium without bogus variantEffort
    const projectedStandalone = projectModelsFromConfigOptions(
      normalizeConfigOptions([
        {
          id: "model",
          category: "model",
          type: "select",
          currentValue: "claude-opus-5-5-medium",
          options: [
            { value: "claude-opus-5-5-medium", name: "Claude Opus 5.5" },
            { value: "adaptive", name: "Adaptive" },
          ],
        },
        {
          id: "thought_level",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }, { value: "max" }],
        },
      ]),
    );
    const opusProjected = projectedStandalone.models?.find((m) => m.modelId === "claude-opus-5-5-medium");
    expect(opusProjected?.variantEffort).toBeUndefined();
    expect(opusProjected?.efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);

    // Verify negotiateTurnModelAndEffort directly works on subsequent switch to swe-2-1-priority + max
    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    const directSession: Session = {
      sid: "direct-s1",
      cwd: dir,
      closing: false,
      restorable: false,
      lastActiveAt: Date.now(),
      modelConfigId: "model",
      effortConfigId: "thought_level",
      model: "claude-opus-5-5-medium",
      effort: "xhigh",
      modelOptions: new Set(["claude-opus-5-5-medium", "swe-2-1-priority"]),
      effortOptions: new Set(["low", "medium", "high", "xhigh", "max"]),
      rpc: {
        call: async (method: string, params: unknown) => {
          rpcCalls.push({ method, params });
          return {
            configOptions: [
              {
                id: "model",
                category: "model",
                type: "select",
                interactive: true,
                currentValue: "swe-2-1-priority",
                options: [{ value: "claude-opus-5-5-medium" }, { value: "swe-2-1-priority" }],
              },
              {
                id: "thought_level",
                category: "thought_level",
                type: "select",
                interactive: true,
                currentValue: method === "session/set_config_option" && (params as { configId: string }).configId === "thought_level" ? "max" : "low",
                options: ["low", "medium", "high", "xhigh", "max"].map((v) => ({ value: v })),
              },
            ],
          };
        },
      } as never,
    };
    const directHost = {
      dir,
      getResolveManagedModel: () => undefined,
      meta: { runtime: () => ({}), read: () => ({ threads: {} }) },
      bus: { emit: () => {} },
    } as unknown as EngineHost;
    await negotiateTurnModelAndEffort(
      directHost,
      new Map(),
      "t-direct",
      { threadId: "t-direct", projectId: "p1", entryId: "devin", title: "T", modelId: "swe-2-1-priority", status: "idle", createdAt: "", updatedAt: "", lastActivityAt: "" } as never,
      { ...probed, models: probed.models.map((m) => ({ ...m, enabled: true })) },
      directSession,
      "max",
    );
    expect(rpcCalls).toEqual([
      { method: "session/set_config_option", params: { sessionId: "direct-s1", configId: "model", value: "swe-2-1-priority" } },
      { method: "session/set_config_option", params: { sessionId: "direct-s1", configId: "thought_level", value: "max" } },
    ]);
  });

  it("5. Astra R2 P1-4: thread with null modelId & no req.modelId checks live session s.model BEFORE cancelling or mutating", async () => {
    const f = await fixture({ mockModelIds: ["m-live", "m-other"] });
    await f.client.probeEntry("mock");
    const t = await f.thread("mock");
    // Ensure thread.modelId is null so it uses entry default ("dynamic") or live s.model
    await f.client.updateThread(t.threadId, { modelId: "m-live" });
    await f.message(t.threadId, "hello");
    await f.done(t.threadId);
    // Clear thread.modelId back to null while live session s.model remains "m-live"
    await f.client.updateThread(t.threadId, { modelId: null });
    // Now disable "m-live" via visibility override
    updateEntryModelVisibility(f.dataDir, { entryId: "mock", updates: [{ modelId: "m-live", enabled: false }] });
    const beforeDetail = await f.client.getThreadDetail(t.threadId);
    const beforeItemsCount = beforeDetail.items.length;
    await expect(
      f.client.sendMessage(t.threadId, { requestId: randomUUID(), text: "should block preflight", creationSource: "user" }),
    ).rejects.toMatchObject({ status: 400 });
    const afterDetail = await f.client.getThreadDetail(t.threadId);
    expect(afterDetail.thread.status).toBe("idle");
    expect(afterDetail.items).toHaveLength(beforeItemsCount);
  });
});
