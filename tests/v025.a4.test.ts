// @vitest-environment happy-dom
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as P from "../src/shared/protocol";
import { checkSecrets } from "../src/shared/redaction";
import { detectDevinBinary, entries, isOfficialDevinEntry, type Entry } from "../src/kernel/acpEntries";
import { BotManager, automationAllowed } from "../src/kernel/botManager";
import { Scheduler } from "../src/kernel/scheduler";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { runFresh } from "../src/kernel/memory/distiller";
import { startKernel } from "../src/kernel/server";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { RemoteHttpError, RemoteKernelClient } from "../src/shared/remoteClient";
import * as wb from "../src/renderer/store/workbenchStore";
import { AcpConfigOptionsBar } from "../src/renderer/widgets/ChatCore/AcpConfigOptionsBar";
import { ModelPicker, entryDisplayName } from "../src/renderer/widgets/ChatCore/ModelPicker";
import { RouteMetadata, routeLabel } from "../src/renderer/widgets/ChatCore/RouteMetadata";
import { pngBytes } from "./fixtures/v025/imageFixtures";
import { ensureTestStorage } from "./testStorage";

const SECRET_SENTINEL = "sk-proj-A4OfflineSecretSentinel9876543210";

function makeTempDir(prefix = "syn-v2-a4-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeMockDevinScript(root: string): string {
  const scriptPath = path.join(root, "mock-devin-acp.mjs");
  const source = String.raw`#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const stateFile = process.env.MOCK_DEVIN_STATE_FILE;
const callLogFile = process.env.MOCK_DEVIN_CALLS_FILE;
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const reply = (id, result = {}) => send({ id, result });
const emitUpdate = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });

function readDiskState() {
  try {
    if (stateFile && fs.existsSync(stateFile)) return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {}
  return { sessions: {}, failConfigIds: {}, withdrawUltrafast: false };
}

function writeDiskState(s) {
  if (!stateFile) return;
  // A startup probe and a restored session can write concurrently. Never expose
  // a truncated JSON document to the other ACP process.
  const tmp = stateFile + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, stateFile);
}

function buildConfigOptions(sessionState, diskState) {
  const speedChoices = diskState.withdrawUltrafast
    ? [{ value: "standard", name: "Standard", description: "Default throughput" }]
    : [
        { value: "standard", name: "Standard", description: "Default throughput" },
        { value: "ultrafast", name: "Ultrafast", description: "Low-latency fast mode" },
      ];
  return [
    {
      id: "mode",
      name: "Agent Mode",
      category: "mode",
      type: "select",
      currentValue: sessionState.mode ?? "accept-edits",
      options: [
        { value: "accept-edits", name: "Accept Edits" },
        { value: "smart", name: "Smart" },
        { value: "ask", name: "Ask" },
        { value: "plan", name: "Plan" },
        { value: "bypass", name: "Bypass" },
      ],
    },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: sessionState.model ?? "swe-2-high",
      options: [
        {
          value: "swe-2-high",
          name: "SWE-2 (High)",
          _meta: { "cognition.ai/supportsImages": true },
        },
        {
          value: "fusion-gpt-6-2-astra-max-sidekick-swe-2-1-medium",
          name: "Fusion GPT-6.2 Astra Max + SWE-2.1",
          description: "Devin Fusion multi-model harness",
          _meta: { "cognition.ai/supportsImages": true },
        },
        {
          value: "fusion-gpt-6-2-astra-high-sidekick-claude-haiku-5-5-medium",
          name: "Fusion GPT-6.2 Astra High + Haiku 5.5",
          _meta: { "cognition.ai/supportsImages": true },
        },
        {
          value: "swe-text-only-medium",
          name: "SWE Text Only",
          _meta: { "cognition.ai/supportsImages": false },
        },
      ],
    },
    {
      id: "thought_level",
      name: "Thought Level",
      category: "thought_level",
      type: "select",
      currentValue: sessionState.thought_level ?? "high",
      options: [
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "max", name: "Max" },
      ],
    },
    {
      id: "speed",
      name: "Speed",
      category: "model_config",
      type: "select",
      currentValue: diskState.withdrawUltrafast ? "standard" : (sessionState.speed ?? "standard"),
      options: speedChoices,
    },
  ];
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params: p } = msg;
  if (!method) return;
  if (callLogFile) {
    fs.appendFileSync(callLogFile, JSON.stringify({ method, params: p }) + "\n");
  }
  const disk = readDiskState();
  if (method === "initialize") {
    return reply(id, {
      protocolVersion: 1,
      agentInfo: { name: "affogato", title: "Devin Agent", version: "3000.14.30821" },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        mcpCapabilities: { http: true, sse: true },
      },
    });
  }
  if (method === "session/new") {
    if (disk.requireLogin) {
      return send({ id, error: { code: -32000, status: 401, message: "Not logged in. Run devin auth login" } });
    }
    const sid = "devin-sid-" + randomUUID();
    disk.sessions[sid] = {
      mode: "accept-edits",
      model: "swe-2-high",
      thought_level: "high",
      speed: "standard",
    };
    writeDiskState(disk);
    return reply(id, {
      sessionId: sid,
      configOptions: buildConfigOptions(disk.sessions[sid], disk),
    });
  }
  if (method === "session/load") {
    const sid = p.sessionId;
    const saved = disk.sessions[sid] ?? {
      mode: "accept-edits",
      model: "swe-2-high",
      thought_level: "high",
      speed: "standard",
    };
    disk.sessions[sid] = saved;
    writeDiskState(disk);
    return reply(id, {
      sessionId: sid,
      configOptions: buildConfigOptions(saved, disk),
    });
  }
  if (method === "session/set_config_option") {
    const sid = p.sessionId;
    const saved = disk.sessions[sid] ?? {
      mode: "accept-edits",
      model: "swe-2-high",
      thought_level: "high",
      speed: "standard",
    };
    if (disk.failConfigIds?.[p.configId] === p.value) {
      return send({
        id,
        error: {
          code: -32603,
          status: 422,
          message: "Tier restriction: option rejected by Devin runtime",
          data: { details: "Ultrafast speed requires active Max concurrency slot" },
        },
      });
    }
    saved[p.configId] = p.value;
    if (p.configId === "model" && p.value === "swe-text-only-medium") {
      saved.thought_level = "medium";
    }
    disk.sessions[sid] = saved;
    writeDiskState(disk);
    return reply(id, {
      configOptions: buildConfigOptions(saved, disk),
    });
  }
  if (method === "session/prompt") {
    const sid = p.sessionId;
    const saved = disk.sessions[sid] ?? {
      mode: "accept-edits",
      model: "swe-2-high",
      thought_level: "high",
      speed: "standard",
    };
    const userText = p.prompt?.[0]?.text ?? "";
    const hasImageBlock = Array.isArray(p.prompt) && p.prompt.some((b) => b.type === "image");
    if (userText.includes("trigger-async-withdraw")) {
      disk.withdrawUltrafast = true;
      saved.speed = "standard";
      disk.sessions[sid] = saved;
      writeDiskState(disk);
      emitUpdate(sid, {
        sessionUpdate: "config_option_update",
        configOptions: buildConfigOptions(saved, disk),
      });
    }
    if (userText.includes("trigger-plural-update")) {
      saved.thought_level = "max";
      disk.sessions[sid] = saved;
      writeDiskState(disk);
      emitUpdate(sid, {
        sessionUpdate: "config_options_update",
        configOptions: buildConfigOptions(saved, disk),
      });
    }
    emitUpdate(sid, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: JSON.stringify({
          model: saved.model,
          speed: saved.speed,
          thought_level: saved.thought_level,
          mode: saved.mode,
          hasImageBlock,
        }),
      },
    });
    emitUpdate(sid, { sessionUpdate: "usage_update", used: 42, size: 200000 });
    return reply(id, {
      stopReason: "end_turn",
      usage: { inputTokens: 25, outputTokens: 17, totalTokens: 42 },
    });
  }
  reply(id, {});
});
`;
  fs.writeFileSync(scriptPath, source, { mode: 0o755 });
  return scriptPath;
}

function writeMockCustomAcpScript(root: string, secretSentinel: string): string {
  const scriptPath = path.join(root, "mock-custom-acp.mjs");
  const source = String.raw`#!/usr/bin/env node
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const callLogFile = process.env.MOCK_CUSTOM_CALLS_FILE;
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const reply = (id, result = {}) => send({ id, result });
const sessions = new Map();

function optionsFor(s) {
  return [
    {
      id: "sandbox_profile",
      name: "沙盒策略",
      description: "控制外部工具沙盒隔离级别",
      category: "security",
      type: "select",
      currentValue: s.sandbox_profile,
      options: [
        {
          group: "strict",
          name: "严格隔离",
          options: [
            { value: "ro", name: "只读文件系统", description: "禁止写入工作区" },
            { value: "airgap", name: "断网沙盒", description: "阻断外网访问" },
          ],
        },
        {
          group: "workspace",
          name: "工作区读写",
          options: [
            { value: "rw", name: "工作区可写", description: "仅允许当前项目目录写入" },
          ],
        },
      ],
    },
    {
      id: "auto_lint",
      name: "自动静态检查",
      type: "boolean",
      currentValue: true,
    },
    {
      id: "max_steps",
      name: "最大步数上限",
      type: "number",
      currentValue: 32,
    },
    {
      id: "audit_tag",
      name: "审计标签",
      type: "text",
      description: "Internal note with secret ${secretSentinel}",
      currentValue: "tag-${secretSentinel}",
    },
  ];
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const { id, method, params: p } = JSON.parse(line);
  if (!method) return;
  if (callLogFile) fs.appendFileSync(callLogFile, JSON.stringify({ method, params: p }) + "\n");
  if (method === "initialize") {
    return reply(id, {
      protocolVersion: 1,
      agentInfo: { name: "custom-agent", title: "Custom ACP", version: "2.4.0" },
      agentCapabilities: { loadSession: true },
    });
  }
  if (method === "session/new") {
    const sid = "custom-sid-" + randomUUID();
    const state = { sandbox_profile: "ro" };
    sessions.set(sid, state);
    return reply(id, { sessionId: sid, configOptions: optionsFor(state) });
  }
  if (method === "session/set_config_option") {
    const state = sessions.get(p.sessionId) ?? { sandbox_profile: "ro" };
    state[p.configId] = p.value;
    sessions.set(p.sessionId, state);
    return reply(id, { configOptions: optionsFor(state) });
  }
  if (method === "session/prompt") {
    const state = sessions.get(p.sessionId) ?? { sandbox_profile: "ro" };
    send({
      method: "session/update",
      params: {
        sessionId: p.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "custom:" + state.sandbox_profile },
        },
      },
    });
    return reply(id, { stopReason: "end_turn" });
  }
  reply(id, {});
});
`;
  fs.writeFileSync(scriptPath, source, { mode: 0o755 });
  return scriptPath;
}

function writeMockLegacyAcpScript(root: string): string {
  const scriptPath = path.join(root, "mock-legacy-acp.mjs");
  const source = String.raw`#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const routingFile = process.env.MOCK_LENNY_ROUTING_FILE;
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const { id, method, params: p } = JSON.parse(line);
  if (!method) return;
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
  if (method === "session/new") {
    return send({
      id,
      result: {
        sessionId: "legacy-sid-" + randomUUID(),
        models: {
          currentModelId: "legacy-v1",
          availableModels: [{ modelId: "legacy-v1", name: "Legacy Model v1" }],
        },
      },
    });
  }
  if (method === "session/prompt") {
    if (routingFile && JSON.stringify(p).includes("route-me")) {
      fs.mkdirSync(path.dirname(routingFile), { recursive: true });
      fs.appendFileSync(routingFile, JSON.stringify({
        at: new Date().toISOString(),
        threadId: process.env.SYN_V2_THREAD_ID,
        sessionId: p.sessionId,
        provider: "devin",
        account: "devin-pool-02@example.test",
        model: "lenny/swe-2",
        status: "200",
        why: "订阅池轮流分流",
        requestObserved: true,
      }) + "\n");
    }
    send({
      method: "session/update",
      params: {
        sessionId: p.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "legacy-ok" } },
      },
    });
    return send({ id, result: { stopReason: "end_turn" } });
  }
  send({ id, result: {} });
});
`;
  fs.writeFileSync(scriptPath, source, { mode: 0o755 });
  return scriptPath;
}

describe("v0.2.5 A4 (WP-4 + Contract C5 + N-8 + N-9 + P-15..P-17)", () => {
  const mountedRoots: Array<() => void> = [];
  beforeEach(() => {
    (window as unknown as import("happy-dom").Window).happyDOM.settings.fetch.disableSameOriginPolicy = true;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () =>
        ({
          x: 20,
          y: 20,
          top: 20,
          left: 20,
          bottom: 48,
          right: 180,
          width: 160,
          height: 28,
          toJSON: () => ({}),
        }) as DOMRect,
    );
    ensureTestStorage();
  });

  afterEach(() => {
    while (mountedRoots.length) mountedRoots.pop()!();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("N-8 & P-17: detects official devin CLI, forces automationAllowed=false after entries.json & custom merge, blocks scheduler/botManager/distiller/context, and distinguishes UI labels", async () => {
    expect(P.PROTOCOL_VERSION).toBe(1);
    const root = makeTempDir("syn-v2-a4-n8-");
    const fakeBinDir = path.join(root, ".local", "bin");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakeDevin = path.join(fakeBinDir, "devin");
    fs.writeFileSync(fakeDevin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    // 1. Binary detection: SYN_DEVIN_BIN override, ~/.local/bin/devin, PATH, and empty override
    expect(detectDevinBinary({ SYN_DEVIN_BIN: fakeDevin, PATH: "" }, path.join(root, "empty-home"))).toBe(fakeDevin);
    expect(detectDevinBinary({ PATH: "" }, root)).toBe(fakeDevin);
    expect(detectDevinBinary({ SYN_DEVIN_BIN: "", PATH: fakeBinDir }, root)).toBeUndefined();
    expect(isOfficialDevinEntry({ id: "devin", command: "devin" })).toBe(true);
    expect(isOfficialDevinEntry({ id: "lenny", command: "lenny-acp" })).toBe(false);

    // 2. Post-merge N-8 negative cases:
    // Case A: entries.json omits automationAllowed entirely (would otherwise default to true via ??= true!)
    const entriesOmittedFile = path.join(root, "entries-omitted.json");
    fs.writeFileSync(
      entriesOmittedFile,
      JSON.stringify([{ id: "devin", command: fakeDevin, capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false } }]),
    );
    const catalogOmitted = entries(root, [], entriesOmittedFile);
    expect(catalogOmitted.get("devin")).toMatchObject({
      id: "devin",
      label: "Devin（官方 CLI）",
      args: ["acp", "--process-model", "in-process"],
      isolated: true,
      automationAllowed: false,
    });

    // Case B: entries.json explicitly sets automationAllowed: true -> STILL forced to false!
    const entriesTrueFile = path.join(root, "entries-true.json");
    fs.writeFileSync(
      entriesTrueFile,
      JSON.stringify([
        {
          id: "devin",
          label: "Devin",
          command: fakeDevin,
          args: ["acp"],
          automationAllowed: true,
          capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
        },
      ]),
    );
    const catalogTrue = entries(root, [], entriesTrueFile);
    expect(catalogTrue.get("devin")?.automationAllowed).toBe(false);
    expect(catalogTrue.get("devin")?.isolated).toBe(true);
    expect(catalogTrue.get("devin")?.label).toBe("Devin（官方 CLI）");

    // Case C: custom entry array also tries automationAllowed: true on devin binary -> forced to false!
    const catalogCustom = entries(
      root,
      [
        {
          id: "devin",
          label: "Devin（官方 CLI）",
          command: fakeDevin,
          args: ["acp"],
          installed: true,
          automationAllowed: true,
          capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
          models: [],
        },
      ],
      path.join(root, "nonexistent.json"),
    );
    expect(catalogCustom.get("devin")?.automationAllowed).toBe(false);
    expect(automationAllowed(catalogCustom.get("devin")!)).toBe(false);

    // 3. Direct unit checks on Scheduler, BotManager, memory/distiller, and full Kernel context
    const dbDir = path.join(root, "unit-db");
    fs.mkdirSync(dbDir, { recursive: true });
    const db = new IndexDb(dbDir);
    onTestFinished(() => db.sql.close());
    const bus = new EventBus(() => {});
    const store = new TranscriptStore(dbDir);
    const proj = db.createProject("m", "proj", root);

    const scheduler = new Scheduler(db, bus, {
      dataDir: dbDir,
      lookupEntry: (id) => catalogCustom.get(id) ?? {},
      startScheduledThread: async () => {
        throw new Error("Should never launch scheduled thread for devin");
      },
      isThreadActive: () => false,
      archiveThread: () => {},
      notify: () => {},
    });
    expect(() =>
      scheduler.create({
        name: "nightly-devin",
        projectId: proj.projectId,
        entryId: "devin",
        cron: "0 8 * * *",
        prompt: "run check",
      }),
    ).toThrow(/未开放后台定时自动化/);

    const bots = new BotManager(db, bus, store, dbDir, {
      machineId: "m",
      archiveThread: async () => {},
      getEntry: (id) => catalogCustom.get(id),
      pickDefaultEntry: () => ({ entryId: "devin" }),
      isThreadBusy: () => false,
      startThreadTurn: async () => {
        throw new Error("Should never start bot turn on devin");
      },
      enqueueThreadTurn: async () => {
        throw new Error("Should never enqueue bot turn on devin");
      },
      runNativeCompact: async () => ({ ok: false, supported: false }),
    });
    // initDefaults must skip devin even if pickDefaultEntry returns devin
    bots.initDefaults(false);
    expect(bots.list()).toHaveLength(0);
    // Both oneshot AND persistent bot creation must reject devin
    expect(() => bots.create({ name: "b1", entryId: "devin", mode: "oneshot" })).toThrow(/未开放后台自动化/);
    expect(() => bots.create({ name: "b2", entryId: "devin", mode: "persistent" })).toThrow(/未开放后台自动化/);

    // memory/distiller runFresh rejects devin even if a runner returns entryId="devin"
    await expect(
      runFresh(
        {
          runPrompt: async () => ({ ok: true, text: "{}", entryId: "devin" }),
        },
        "distill prompt",
      ),
    ).rejects.toThrow(/未开放后台自动化/);

    // Full kernel context assembly: when only devin + legacy-acp are installed, background & default bots NEVER pick devin
    const legacyScript = writeMockLegacyAcpScript(root);
    const kDataDir = path.join(root, "kernel-data");
    const token = randomUUID();
    const kernel = await startKernel({
      dataDir: kDataDir,
      authToken: token,
      port: 0,
      entriesFile: entriesTrueFile,
      entries: [
        {
          id: "devin",
          label: "Devin（官方 CLI）",
          command: fakeDevin,
          args: ["acp"],
          installed: true,
          automationAllowed: true, // attempted bypass
          capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
          models: [],
        },
        {
          id: "legacy-acp",
          label: "Legacy ACP",
          command: process.execPath,
          args: [legacyScript],
          installed: true,
          automationAllowed: true,
          capabilities: { nativeCompact: false, mcp: true, loadSession: false, cancel: true },
          models: [],
        },
      ],
      gatewayService: new GatewayService({
        dataDir: kDataDir,
        magpieConfigDir: root,
        lennyDir: root,
        machine: { machineId: "m", displayName: "M", hostname: "h", osKind: "linux" },
        claudeStatusProvider: () => ({ installed: false, loggedIn: false, mode: "structured" }),
      }),
    });
    onTestFinished(() => kernel.dispose());
    const client = new RemoteKernelClient(kernel.baseUrl, { token });
    const snap = await client.snapshot();
    const devinDesc = snap.entries.find((e) => e.id === "devin")!;
    expect(devinDesc.automationAllowed).toBe(false);
    expect(devinDesc.label).toBe("Devin（官方 CLI）");
    expect(snap.bots.every((b) => b.entryId !== "devin")).toBe(true);

    // 4. UI distinction between 「Devin（官方 CLI）」 and 「Lenny · Devin 订阅池」
    expect(entryDisplayName(devinDesc)).toBe("Devin（官方 CLI）");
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
        account: "seat-01@pool.test",
        alias: null,
        why: "订阅池轮换",
        accessMode: "lenny-pool",
      }),
    ).toBe("Lenny · Devin 订阅池 · seat-01@pool.test");

    const pickerContainer = document.body.appendChild(document.createElement("div"));
    const pickerRoot = createRoot(pickerContainer);
    mountedRoots.push(() => {
      act(() => pickerRoot.unmount());
      pickerContainer.remove();
    });
    const lennyDesc: P.AcpEntryDescriptor = {
      id: "lenny",
      label: "账号网关",
      command: "lenny-acp",
      installed: true,
      managedCatalog: true,
      automationAllowed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [{ modelId: "lenny/swe-2", name: "Devin SWE-2", vendor: "Devin" }],
    };
    await act(async () => {
      pickerRoot.render(
        h(ModelPicker, {
          entries: [
            {
              ...devinDesc,
              models: [
                {
                  modelId: "fusion-gpt-6-2-astra-max-sidekick-swe-2-1-medium",
                  name: "Fusion GPT-6.2 Astra Max + SWE-2.1",
                },
              ],
            },
            lennyDesc,
          ],
          entryId: "devin",
          modelId: "fusion-gpt-6-2-astra-max-sidekick-swe-2-1-medium",
          onSelect: () => {},
        }),
      );
    });
    const trigger = pickerContainer.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')!;
    await act(async () => trigger.click());
    const popoverText = document.querySelector('[data-testid="unified-model-picker-popover"]')?.textContent ?? "";
    expect(popoverText).toContain("Devin Fusion");
    expect(popoverText).toContain("Devin（官方 CLI）");
    expect(popoverText).toContain("Lenny · Devin 订阅池");
  });

  it("N-9: background probe sends 0 session/prompt calls, retains initialize agentInfo.version, and projects Fusion models with per-choice supportsImages", async () => {
    const root = makeTempDir("syn-v2-a4-probe-");
    const stateFile = path.join(root, "devin-state.json");
    const callsFile = path.join(root, "devin-calls.jsonl");
    const devinScript = writeMockDevinScript(root);
    const dataDir = path.join(root, "data");
    const token = randomUUID();

    const devinEntry: Entry = {
      id: "devin",
      label: "Devin（官方 CLI）",
      command: process.execPath,
      args: [devinScript],
      env: { MOCK_DEVIN_STATE_FILE: stateFile, MOCK_DEVIN_CALLS_FILE: callsFile },
      installed: true,
      isolated: true,
      automationAllowed: false,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    };

    const kernel = await startKernel({
      dataDir,
      authToken: token,
      port: 0,
      entries: [devinEntry],
      entriesFile: path.join(root, "entries.json"),
      gatewayService: new GatewayService({
        dataDir,
        magpieConfigDir: root,
        lennyDir: root,
        machine: { machineId: "m", displayName: "M", hostname: "h", osKind: "linux" },
        claudeStatusProvider: () => ({ installed: false, loggedIn: false, mode: "structured" }),
      }),
    });
    onTestFinished(() => kernel.dispose());
    const client = new RemoteKernelClient(kernel.baseUrl, { token });

    const probed = await client.probeEntry("devin");
    const calls = fs
      .readFileSync(callsFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    // Zero paid session/prompt calls during background enumeration!
    expect(calls.map((c) => c.method)).toEqual(["initialize", "session/new"]);
    expect(calls.some((c) => c.method === "session/prompt")).toBe(false);

    expect(probed.version).toBe("3000.14.30821");
    expect(probed.authState).toBe("ready");
    expect(probed.defaultModelId).toBe("swe-2-high");
    const fusionModel = probed.models.find(
      (m) => m.modelId === "fusion-gpt-6-2-astra-max-sidekick-swe-2-1-medium",
    );
    const textOnlyModel = probed.models.find((m) => m.modelId === "swe-text-only-medium");
    expect(fusionModel).toMatchObject({
      modelId: "fusion-gpt-6-2-astra-max-sidekick-swe-2-1-medium",
      supportsImages: true,
    });
    expect(textOnlyModel).toMatchObject({
      modelId: "swe-text-only-medium",
      supportsImages: false,
    });

    // Verify per-model _meta["cognition.ai/supportsImages"] governs prompt image forwarding!
    const proj = await client.createProject({ name: "vision-proj", cwd: root });
    const thread = await client.createThread({ projectId: proj.projectId, entryId: "devin" });
    const uploaded = await client.uploadAttachment(
      proj.projectId,
      { fileName: "pixel.png", mimeType: "image/png", contentBase64: pngBytes().toString("base64") },
      thread.threadId,
    );

    // Switch to text-only model via C5 setConfigOption -> image block should NOT be sent
    await client.setThreadConfigOption(thread.threadId, { configId: "model", value: "swe-text-only-medium" });
    await client.sendMessage(thread.threadId, {
      requestId: randomUUID(),
      text: "check text-only",
      attachments: [{ relPath: uploaded.relPath, mimeType: "image/png", sizeBytes: uploaded.sizeBytes, name: "pixel.png" }],
    });
    await client.waitThreads({ threadIds: [thread.threadId], timeoutMs: 10000 });
    let detail = await client.getThreadDetail(thread.threadId);
    const firstReply = detail.items.findLast((i) => i.type === "assistant");
    expect(firstReply?.type === "assistant" && JSON.parse(firstReply.text)).toMatchObject({
      model: "swe-text-only-medium",
      hasImageBlock: false,
    });

    // Switch to Fusion image-capable model -> native image block IS sent!
    await client.setThreadConfigOption(thread.threadId, {
      configId: "model",
      value: "fusion-gpt-6-2-astra-max-sidekick-swe-2-1-medium",
    });
    await client.sendMessage(thread.threadId, {
      requestId: randomUUID(),
      text: "check fusion vision",
      attachments: [{ relPath: uploaded.relPath, mimeType: "image/png", sizeBytes: uploaded.sizeBytes, name: "pixel.png" }],
    });
    await client.waitThreads({ threadIds: [thread.threadId], timeoutMs: 10000 });
    detail = await client.getThreadDetail(thread.threadId);
    const secondReply = detail.items.findLast((i) => i.type === "assistant");
    expect(secondReply?.type === "assistant" && JSON.parse(secondReply.text)).toMatchObject({
      model: "fusion-gpt-6-2-astra-max-sidekick-swe-2-1-medium",
      hasImageBlock: true,
    });
  });

  it("P-16 (Contract C5): full configOptions lifecycle across Devin + custom ACP + legacy ACP, async updates, option withdrawal, failure rollback + C2 UI error, non-select read-only guard, thread A<->B isolation, and Gavel separation", async () => {
    const root = makeTempDir("syn-v2-a4-c5-");
    const devinStateFile = path.join(root, "devin-state.json");
    const devinCallsFile = path.join(root, "devin-calls.jsonl");
    const customCallsFile = path.join(root, "custom-calls.jsonl");

    const devinScript = writeMockDevinScript(root);
    const customScript = writeMockCustomAcpScript(root, SECRET_SENTINEL);
    const legacyScript = writeMockLegacyAcpScript(root);

    const dataDir = path.join(root, "data");
    const token = randomUUID();
    const customEntries: Entry[] = [
      {
        id: "devin",
        label: "Devin（官方 CLI）",
        command: process.execPath,
        args: [devinScript],
        env: { MOCK_DEVIN_STATE_FILE: devinStateFile, MOCK_DEVIN_CALLS_FILE: devinCallsFile },
        installed: true,
        isolated: true,
        automationAllowed: false,
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        models: [],
      },
      {
        id: "custom-acp",
        label: "Custom ACP",
        command: process.execPath,
        args: [customScript],
        env: { MOCK_CUSTOM_CALLS_FILE: customCallsFile },
        installed: true,
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        models: [],
      },
      {
        id: "legacy-acp",
        label: "Legacy ACP",
        command: process.execPath,
        args: [legacyScript],
        installed: true,
        capabilities: { nativeCompact: false, mcp: true, loadSession: false, cancel: true },
        models: [],
      },
    ];

    const makeKernel = () =>
      startKernel({
        dataDir,
        authToken: token,
        port: 0,
        entries: customEntries,
        entriesFile: path.join(root, "entries.json"),
        gatewayService: new GatewayService({
          dataDir,
          magpieConfigDir: root,
          lennyDir: root,
          machine: { machineId: "node-a4", displayName: "Node A4", hostname: "h", osKind: "linux" },
          claudeStatusProvider: () => ({ installed: false, loggedIn: false, mode: "structured" }),
        }),
      });

    let kernel = await makeKernel();
    onTestFinished(async () => {
      await kernel.dispose();
    });
    let client = new RemoteKernelClient(kernel.baseUrl, { token });
    const proj = await client.createProject({ name: "c5-proj", cwd: root });

    // Create Thread A (Devin), Thread B (Custom ACP with grouped select + boolean/number/text), Thread C (Legacy ACP without configOptions)
    const threadA = await client.createThread({ projectId: proj.projectId, entryId: "devin" });
    const threadB = await client.createThread({ projectId: proj.projectId, entryId: "custom-acp" });
    const threadC = await client.createThread({ projectId: proj.projectId, entryId: "legacy-acp" });

    // 1. Set Fusion model + non-model option (speed) on Thread A; set grouped option (sandbox_profile) on Thread B
    const resA1 = await client.setThreadConfigOption(threadA.threadId, {
      configId: "model",
      value: "fusion-gpt-6-2-astra-high-sidekick-claude-haiku-5-5-medium",
    });
    expect(resA1.thread.modelId).toBe("fusion-gpt-6-2-astra-high-sidekick-claude-haiku-5-5-medium");
    expect(resA1.runtime.cliVersion).toBe("3000.14.30821");
    expect(resA1.runtime.configOptions?.find((o) => o.id === "model")).toMatchObject({
      interactive: true,
      currentValue: "fusion-gpt-6-2-astra-high-sidekick-claude-haiku-5-5-medium",
    });

    const resA2 = await client.setThreadConfigOption(threadA.threadId, {
      configId: "speed",
      value: "ultrafast",
    });
    expect(resA2.runtime.configOptions?.find((o) => o.id === "speed")).toMatchObject({
      interactive: true,
      currentValue: "ultrafast",
    });

    const resB1 = await client.setThreadConfigOption(threadB.threadId, {
      configId: "sandbox_profile",
      value: "airgap",
    });
    expect(resB1.runtime.configOptions?.find((o) => o.id === "sandbox_profile")).toMatchObject({
      interactive: true,
      currentValue: "airgap",
    });

    // Verify non-select options on Thread B are normalized as interactive: false with safe readOnlyReason AND redacted secrets!
    const bAutoLint = resB1.runtime.configOptions?.find((o) => o.id === "auto_lint");
    const bMaxSteps = resB1.runtime.configOptions?.find((o) => o.id === "max_steps");
    const bAuditTag = resB1.runtime.configOptions?.find((o) => o.id === "audit_tag");
    expect(bAutoLint).toMatchObject({ interactive: false, type: "boolean", currentValue: true, readOnlyReason: "unsupported_type:boolean" });
    expect(bMaxSteps).toMatchObject({ interactive: false, type: "number", currentValue: 32, readOnlyReason: "unsupported_type:number" });
    expect(bAuditTag).toMatchObject({ interactive: false, type: "text", readOnlyReason: "unsupported_type:text" });
    expect(JSON.stringify(resB1.runtime)).not.toContain(SECRET_SENTINEL);
    expect(checkSecrets(JSON.stringify(resB1.runtime)).ok).toBe(true);

    // 2. Non-select option refuses blind writes without sending session/set_config_option RPC!
    const customCallsBefore = fs.readFileSync(customCallsFile, "utf8").trim().split("\n").length;
    await expect(
      client.setThreadConfigOption(threadB.threadId, { configId: "auto_lint", value: "false" }),
    ).rejects.toMatchObject({
      status: 400,
      code: "readonly_config_option",
    });
    const customCallsAfter = fs.readFileSync(customCallsFile, "utf8").trim().split("\n").length;
    expect(customCallsAfter).toBe(customCallsBefore);

    // 3. Thread A <-> Thread B isolation: verify runtime states never cross-contaminate
    const detailA = await client.getThreadDetail(threadA.threadId);
    const detailB = await client.getThreadDetail(threadB.threadId);
    expect(detailA.runtime?.configOptions?.map((o) => o.id)).toEqual(["mode", "model", "thought_level", "speed"]);
    expect(detailB.runtime?.configOptions?.map((o) => o.id)).toEqual(["sandbox_profile", "auto_lint", "max_steps", "audit_tag"]);

    // 4. Setting failure rollback + C2 ErrorEnvelope + UI AcpConfigOptionsBar rollback & Thread A<->B UI switching!
    const diskState = JSON.parse(fs.readFileSync(devinStateFile, "utf8"));
    diskState.failConfigIds = { thought_level: "max" };
    fs.writeFileSync(devinStateFile, JSON.stringify(diskState, null, 2));

    const nodeConfig = { nodeId: "node-a4", label: "Node A4", baseUrl: kernel.baseUrl, token, isLocal: true };
    window.synDesktop = { getBootstrap: async () => ({ nodes: [nodeConfig] }) } as unknown as typeof window.synDesktop;
    await wb.bootstrap();
    delete window.synDesktop;
    const liveSnap = await client.snapshot();
    wb.useWorkbench.setState({
      nodes: { "node-a4": { config: nodeConfig, status: "online", snapshot: liveSnap } },
    });

    const uiContainer = document.body.appendChild(document.createElement("div"));
    const uiRoot = createRoot(uiContainer);
    mountedRoots.push(() => {
      act(() => uiRoot.unmount());
      uiContainer.remove();
    });

    const renderBarFor = (tid: string) => {
      const rt = wb.useWorkbench.getState().nodes["node-a4"]?.snapshot?.threadRuntimeByThread?.[tid];
      return h(AcpConfigOptionsBar, {
        nodeId: "node-a4",
        threadId: tid,
        configOptions: rt?.configOptions,
      });
    };

    // Render Thread A bar
    await act(async () => {
      uiRoot.render(renderBarFor(threadA.threadId));
    });
    expect(uiContainer.querySelector('[data-testid="acp-config-option-speed"]')?.getAttribute("data-current-value")).toBe("ultrafast");
    expect(uiContainer.querySelector('[data-testid="acp-config-option-thought_level"]')?.getAttribute("data-current-value")).toBe("high");

    // Switch UI to Thread B -> shows grouped sandbox_profile="airgap" and read-only pills, zero Thread A options
    await act(async () => {
      uiRoot.render(renderBarFor(threadB.threadId));
    });
    expect(uiContainer.querySelector('[data-testid="acp-config-option-speed"]')).toBeNull();
    expect(uiContainer.querySelector('[data-testid="acp-config-option-sandbox_profile"]')?.getAttribute("data-current-value")).toBe("airgap");
    expect(uiContainer.querySelector('[data-testid="acp-config-readonly-auto_lint"]')?.getAttribute("data-read-only-reason")).toBe("unsupported_type:boolean");

    // Switch back to Thread A and trigger failing thought_level -> "max" selection via UI!
    await act(async () => {
      uiRoot.render(renderBarFor(threadA.threadId));
    });
    const thoughtSpan = uiContainer.querySelector('[data-testid="acp-config-option-thought_level"]')!;
    const thoughtBtn = thoughtSpan.querySelector("button")!;
    await act(async () => {
      thoughtBtn.click();
    });
    const maxOption = [...document.querySelectorAll('[role="option"]')].find(
      (el) => el.textContent?.includes("最大") || el.textContent?.includes("极限") || el.textContent?.includes("Max"),
    ) as HTMLElement;
    expect(maxOption).toBeTruthy();
    await act(async () => {
      maxOption.click();
    });
    // Wait for async HTTP 502 rejection to settle and verify immediate rollback to "high" + C2 error alert!
    await expect
      .poll(
        () => {
          act(() => {
            uiRoot.render(renderBarFor(threadA.threadId));
          });
          return uiContainer
            .querySelector('[data-testid="acp-config-option-thought_level"]')
            ?.getAttribute("data-current-value");
        },
        { timeout: 5000, interval: 20 },
      )
      .toBe("high");
    const errAlert = uiContainer.querySelector('[data-testid="acp-config-option-error"]');
    expect(errAlert?.textContent).toContain("Ultrafast speed requires active Max concurrency slot");

    // Also verify structured RemoteHttpError.errorEnvelope on direct client call
    let caughtErr: unknown;
    try {
      await client.setThreadConfigOption(threadA.threadId, { configId: "thought_level", value: "max" });
    } catch (e) {
      caughtErr = e;
    }
    expect(caughtErr).toBeInstanceOf(RemoteHttpError);
    expect((caughtErr as RemoteHttpError).errorEnvelope).toMatchObject({
      category: "unsupported_effort",
      action: "choose_effort",
      source: "upstream",
      code: -32603,
      status: 422,
    });
    expect((caughtErr as RemoteHttpError).runtime?.configOptions?.find((o) => o.id === "thought_level")).toMatchObject({
      currentValue: "high",
    });

    // 5. Async config_option_update (value change + option withdrawn) & config_options_update
    await client.sendMessage(threadA.threadId, {
      requestId: randomUUID(),
      text: "trigger-async-withdraw and trigger-plural-update",
    });
    await client.waitThreads({ threadIds: [threadA.threadId], timeoutMs: 10000 });
    const afterAsync = await client.getThreadDetail(threadA.threadId);
    const speedAfter = afterAsync.runtime?.configOptions?.find((o) => o.id === "speed");
    const thoughtAfter = afterAsync.runtime?.configOptions?.find((o) => o.id === "thought_level");
    expect(speedAfter).toMatchObject({ interactive: true, currentValue: "standard" });
    expect(thoughtAfter).toMatchObject({ interactive: true, currentValue: "max" });
    // "ultrafast" was withdrawn -> trying to set it now is rejected with 400 invalid_config_option_value!
    await expect(
      client.setThreadConfigOption(threadA.threadId, { configId: "speed", value: "ultrafast" }),
    ).rejects.toMatchObject({
      status: 400,
      code: "invalid_config_option_value",
    });

    // 6. Legacy ACP compatibility (no configOptions returned) -> zero errors!
    await client.sendMessage(threadC.threadId, { requestId: randomUUID(), text: "hello legacy" });
    await client.waitThreads({ threadIds: [threadC.threadId], timeoutMs: 10000 });
    const detailC = await client.getThreadDetail(threadC.threadId);
    expect(detailC.thread.status).toBe("idle");
    expect(detailC.runtime?.configOptions).toBeUndefined();
    expect(renderToStaticMarkup(h(AcpConfigOptionsBar, { nodeId: "node-a4", threadId: threadC.threadId, configOptions: detailC.runtime?.configOptions }))).toBe("");

    // 7. Separation of ACP agent mode ("bypass") from Syn effectivePermissionMode & GavelGate!
    const modeRes = await client.setThreadConfigOption(threadA.threadId, { configId: "mode", value: "bypass" });
    expect(modeRes.runtime.mode?.currentModeId).toBe("bypass");
    expect(modeRes.thread.effectivePermissionMode).toBe("ask");
    expect(modeRes.thread.permissionMode).toBeNull();
    await expect(
      client.invokeCapability("upgrade_rollback", {}),
    ).rejects.toMatchObject({
      status: 428,
      code: "GAVEL_REQUIRED",
    });

    // 8. session/load restoration across kernel restart preserves thread-specific configOptions
    await act(async () => {
      uiRoot.unmount();
    });
    await kernel.dispose();
    kernel = await makeKernel();
    client = new RemoteKernelClient(kernel.baseUrl, { token });
    await client.sendMessage(threadA.threadId, { requestId: randomUUID(), text: "after session/load" });
    await client.waitThreads({ threadIds: [threadA.threadId], timeoutMs: 10000 });
    const restoredDetail = await client.getThreadDetail(threadA.threadId);
    expect(restoredDetail.thread.status).toBe("idle");
    expect(restoredDetail.runtime?.configOptions?.find((o) => o.id === "model")).toMatchObject({
      currentValue: "fusion-gpt-6-2-astra-high-sidekick-claude-haiku-5-5-medium",
    });
    // Syn's effectivePermissionMode ("ask") is authoritative via the permission translation layer on session/load + prompt
    expect(restoredDetail.runtime?.configOptions?.find((o) => o.id === "mode")).toMatchObject({
      currentValue: "ask",
    });
    // Switching Syn permissionMode to "bypass" translates to Devin's native "bypass" mode
    await client.updateThread(threadA.threadId, { permissionMode: "bypass" });
    await client.sendMessage(threadA.threadId, { requestId: randomUUID(), text: "verify bypass translation" });
    await client.waitThreads({ threadIds: [threadA.threadId], timeoutMs: 10000 });
    const bypassDetail = await client.getThreadDetail(threadA.threadId);
    expect(bypassDetail.runtime?.configOptions?.find((o) => o.id === "mode")).toMatchObject({
      currentValue: "bypass",
    });
    const loadCalls = fs
      .readFileSync(devinCallsFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(loadCalls.some((c) => c.method === "session/load")).toBe(true);
  });

  it("P-15 & P-17: records cliVersion and official-cli vs lenny-pool in RouteAttribution & TurnUsageRecord with zero credentials", async () => {
    const root = makeTempDir("syn-v2-a4-route-");
    const devinStateFile = path.join(root, "devin-state.json");
    const devinScript = writeMockDevinScript(root);
    const lennyScript = writeMockLegacyAcpScript(root);
    const dataDir = path.join(root, "data");
    const token = randomUUID();

    const routingDir = path.join(dataDir, "account-gateway", "routing");
    const lennyRoutingFile = path.join(routingDir, new Date().toISOString().slice(0, 10) + ".jsonl");

    const routeGateway = new GatewayService({
      dataDir,
      magpieConfigDir: root,
      lennyDir: root,
      ownGatewayUrl: "http://127.0.0.1:9",
      ownMcpUrl: "http://127.0.0.1:9",
      machine: { machineId: "m-route", displayName: "Route", hostname: "h", osKind: "linux" },
      claudeStatusProvider: () => ({ installed: false, loggedIn: false, mode: "structured" }),
    });
    routeGateway.modelCatalog = async () => null;
    const kernel = await startKernel({
      dataDir,
      authToken: token,
      port: 0,
      disableAutoMagpie: true,
      entriesFile: path.join(root, "entries.json"),
      entries: [
        {
          id: "devin",
          label: "Devin（官方 CLI）",
          command: process.execPath,
          args: [devinScript],
          env: {
            MOCK_DEVIN_STATE_FILE: devinStateFile,
            DEVIN_MOCK_API_TOKEN: SECRET_SENTINEL,
          },
          installed: true,
          isolated: true,
          automationAllowed: false,
          capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
          models: [],
        },
        {
          id: "lenny",
          label: "账号网关",
          command: process.execPath,
          args: [lennyScript],
          env: { MOCK_LENNY_ROUTING_FILE: lennyRoutingFile },
          installed: true,
          capabilities: { nativeCompact: false, mcp: true, loadSession: false, cancel: true },
          models: [{ modelId: "lenny/swe-2", name: "Devin SWE-2", vendor: "Devin" }],
        },
      ],
      gatewayService: routeGateway,
    });
    onTestFinished(() => kernel.dispose());
    const client = new RemoteKernelClient(kernel.baseUrl, { token });
    const proj = await client.createProject({ name: "route-proj", cwd: root });

    // 1. Official Devin CLI turn
    const devinThread = await client.createThread({ projectId: proj.projectId, entryId: "devin" });
    await client.sendMessage(devinThread.threadId, { requestId: randomUUID(), text: "ping official devin" });
    await client.waitThreads({ threadIds: [devinThread.threadId], timeoutMs: 10000 });
    const devinDetail = await client.getThreadDetail(devinThread.threadId);
    const devinAssistant = devinDetail.items.findLast((i) => i.type === "assistant");
    expect(devinDetail.thread.lastRouteAttribution).toMatchObject({
      source: "devin",
      alias: "Devin（官方 CLI）",
      cliVersion: "3000.14.30821",
      accessMode: "official-cli",
    });
    expect(devinAssistant?.type === "assistant" && devinAssistant.routeAttribution).toMatchObject({
      source: "devin",
      cliVersion: "3000.14.30821",
      accessMode: "official-cli",
    });
    expect(devinAssistant?.type === "assistant" && devinAssistant.turnUsage).toMatchObject({
      entryId: "devin",
      cliVersion: "3000.14.30821",
      accessMode: "official-cli",
    });

    // 2. Lenny Devin subscription pool turn
    const lennyThread = await client.createThread({
      projectId: proj.projectId,
      entryId: "lenny",
      modelId: "lenny/swe-2",
    });
    expect(fs.existsSync(lennyRoutingFile)).toBe(false);
    await client.sendMessage(lennyThread.threadId, { requestId: randomUUID(), text: "route-me ping lenny devin pool" });
    await client.waitThreads({ threadIds: [lennyThread.threadId], timeoutMs: 10000 });
    const lennyDetail = await client.getThreadDetail(lennyThread.threadId);
    const lennyAssistant = lennyDetail.items.findLast((i) => i.type === "assistant");
    expect(lennyDetail.thread.lastRouteAttribution).toMatchObject({
      source: "devin",
      account: "devin-pool-02@example.test",
      accessMode: "lenny-pool",
    });
    expect(lennyAssistant?.type === "assistant" && lennyAssistant.routeAttribution).toMatchObject({
      source: "devin",
      account: "devin-pool-02@example.test",
      accessMode: "lenny-pool",
    });
    const routingRows = fs.readFileSync(lennyRoutingFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(routingRows).toHaveLength(1);
    expect(routingRows[0]).toMatchObject({
      threadId: lennyThread.threadId,
      provider: "devin",
      account: "devin-pool-02@example.test",
      model: "lenny/swe-2",
      requestObserved: true,
    });

    // Negative control: a merely prewritten ledger line is not accepted as
    // pool routing evidence when the isolated adapter never observed a request.
    const prewrittenOnly = await client.createThread({
      projectId: proj.projectId,
      entryId: "lenny",
      modelId: "lenny/swe-2",
    });
    fs.appendFileSync(lennyRoutingFile, JSON.stringify({
      at: new Date().toISOString(),
      threadId: prewrittenOnly.threadId,
      provider: "devin",
      account: "devin-pool-02@example.test",
      model: "lenny/swe-2",
      status: "200",
    }) + "\n");
    await client.sendMessage(prewrittenOnly.threadId, { requestId: randomUUID(), text: "no adapter route observation" });
    await client.waitThreads({ threadIds: [prewrittenOnly.threadId], timeoutMs: 10000 });
    const prewrittenDetail = await client.getThreadDetail(prewrittenOnly.threadId);
    expect(prewrittenDetail.thread.lastRouteAttribution?.accessMode).not.toBe("lenny-pool");

    // Render RouteMetadata for both and verify clear visual distinction
    const officialHtml = renderToStaticMarkup(
      h(RouteMetadata, {
        route: devinDetail.thread.lastRouteAttribution,
        usage: devinAssistant?.type === "assistant" ? devinAssistant.turnUsage : undefined,
      }),
    );
    const poolHtml = renderToStaticMarkup(
      h(RouteMetadata, {
        route: lennyDetail.thread.lastRouteAttribution,
        usage: lennyAssistant?.type === "assistant" ? lennyAssistant.turnUsage : undefined,
      }),
    );
    expect(officialHtml).toContain("Devin（官方 CLI） · v3000.14.30821");
    expect(poolHtml).toContain("Lenny · Devin 订阅池 · devin-pool-02@example.test");

    // 3. Zero credentials in persisted routes, turn ledger, transcripts, or Vault
    const usageDir = path.join(dataDir, "modules", "usage");
    for (const file of fs.readdirSync(usageDir)) {
      const content = fs.readFileSync(path.join(usageDir, file), "utf8");
      expect(content).not.toContain(SECRET_SENTINEL);
      expect(checkSecrets(content).ok).toBe(true);
    }
    const vaultContainsSentinel = (base: string) => {
      const file = path.join(base, "account-gateway", "accounts", "vault.json");
      return fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(SECRET_SENTINEL);
    };
    const vaultControl = path.join(root, "vault-positive-control");
    fs.mkdirSync(path.join(vaultControl, "account-gateway", "accounts"), { recursive: true });
    fs.writeFileSync(
      path.join(vaultControl, "account-gateway", "accounts", "vault.json"),
      JSON.stringify({ entries: [{ token: SECRET_SENTINEL }] }),
    );
    expect(vaultContainsSentinel(vaultControl)).toBe(true);
    expect(vaultContainsSentinel(dataDir)).toBe(false);
    const walk = (dir: string): string[] =>
      fs.existsSync(dir)
        ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
            d.isDirectory() ? walk(path.join(dir, d.name)) : d.isFile() ? [path.join(dir, d.name)] : [],
          )
        : [];
    for (const file of walk(path.join(dataDir, "threads")).concat(walk(path.join(dataDir, "logs")))) {
      const content = fs.readFileSync(file, "utf8");
      expect(content).not.toContain(SECRET_SENTINEL);
    }
  });

  it("T3-02/T3-03/T2-16: exact config wire identities, explicit catalog truncation, strict accessMode, and protocol-1 node tape compatibility", () => {
    const exactId = " cfg.weird ID ";
    const exactValue = " value with spaces ";
    const normalized = P.AcpConfigOption.array().parse(
      // The normalizer is kernel-side; schema parsing here proves the public
      // wire shape can carry identities verbatim without a trim/rewrite step.
      [{
        id: exactId,
        type: "select",
        interactive: true,
        name: "Exact",
        currentValue: exactValue,
        options: [{ value: exactValue, name: "Exact value" }],
      }],
    );
    expect(normalized[0]).toMatchObject({ id: exactId, currentValue: exactValue });
    expect(normalized[0].interactive && normalized[0].options[0]).toMatchObject({ value: exactValue });

    expect(P.AccessMode.safeParse("official-cli").success).toBe(true);
    expect(P.AccessMode.safeParse("lenny-pool").success).toBe(true);
    expect(P.AccessMode.safeParse("anything-nonempty").success).toBe(false);
    expect(P.RouteAttribution.safeParse({ source: "devin", accessMode: "anything-nonempty" }).success).toBe(false);
    expect(P.TurnUsageRecord.safeParse({
      id: randomUUID(),
      recordedAt: new Date(0).toISOString(),
      threadId: randomUUID(),
      projectId: randomUUID(),
      entryId: "devin",
      provider: "devin",
      model: null,
      effort: null,
      account: null,
      accountAlias: null,
      accountWhy: null,
      routeSource: null,
      failoverFrom: null,
      accessMode: "lenny-pool",
      usageStatus: "unknown",
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
      totalTokens: null,
      unitPrice: null,
      estimatedUsd: null,
      durationMs: 1,
      status: "success",
      retryCount: 0,
    }).success).toBe(true);

    // Frozen protocol-1 node tape: old snapshots/details/events contain none of
    // the additive v0.2.5 fields. Current decoders accept them as optional.
    const legacyRuntime = {
      plan: [],
      mode: { currentModeId: "default", availableModes: [] },
      availableCommands: [],
      updatedAt: new Date(0).toISOString(),
    };
    expect(() => P.ThreadRuntimeInfo.parse(legacyRuntime)).not.toThrow();
    const legacyThread = P.ThreadRecord.parse({
      threadId: randomUUID(),
      projectId: randomUUID(),
      entryId: "legacy-node",
      title: "protocol-1 tape",
      status: "idle",
      archived: false,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      lastActivityAt: new Date(0).toISOString(),
    });
    expect(legacyThread.modelId).toBeUndefined();

    // Additive fields must remain ignorable to an old-style shallow decoder.
    const modernRuntime = P.ThreadRuntimeInfo.parse({
      ...legacyRuntime,
      revision: 7,
      configCatalogComplete: false,
      configCatalogNote: "超过上限",
      model: "new-model",
    });
    const oldStyleKeys = Object.keys(legacyRuntime);
    const oldView = Object.fromEntries(Object.entries(modernRuntime).filter(([k]) => oldStyleKeys.includes(k)));
    expect(oldView).toEqual(legacyRuntime);
  });
});
