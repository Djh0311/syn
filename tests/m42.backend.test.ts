import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { startGateway } from "../src/account-gateway/server";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { lennyModels } from "../src/kernel/acpEntries";
import { probeClaudeCapabilities, splitModelEffort } from "../src/kernel/claudeAdapter";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { AcpEngine } from "../src/kernel/acpEngine";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";

function tempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("M4.2 backend protocol, effort & read-only git history fixes", () => {
  it.each([
    { modelId: "gpt-6.2-sol[ultra]", expectedEffort: "ultra" },
    { modelId: "gpt-6.2-sol-high", expectedEffort: "high" },
  ])("splits Codex model $modelId into model and reasoning_effort configOptions (H-P0-1)", async ({ modelId, expectedEffort }) => {
    const dir = tempDir("m42-codex-");
    const logFile = path.join(dir, "rpc.log");
    const fakeAcp = path.join(dir, "fake-codex-acp.mjs");
    fs.writeFileSync(
      fakeAcp,
      `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const log = (x) => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(x) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ method: msg.method, params: msg.params });
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  if (msg.method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (msg.method === "session/new") return reply({
    sessionId: "sid-1",
    models: {
      currentModelId: "gpt-6.2-sol[medium]",
      availableModels: [
        { modelId: "gpt-6.2-sol[medium]", name: "6.2 Sol (medium)" },
        { modelId: "gpt-6.2-sol[ultra]", name: "6.2 Sol (ultra)" },
      ],
    },
    configOptions: [
      { id: "model", category: "model", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol", name: "6.2 Sol" }] },
      { id: "reasoning_effort", category: "thought_level", currentValue: "medium", options: [{ value: "medium" }, { value: "high" }, { value: "ultra" }] },
    ],
  });
  if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "model" && msg.params.value.includes("[")) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid model" } }) + "\\n");
      return;
    }
    return reply({
      configOptions: [
        { id: "model", category: "model", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol", name: "6.2 Sol" }] },
        { id: "reasoning_effort", category: "thought_level", currentValue: msg.params.configId === "reasoning_effort" ? msg.params.value : "medium", options: [{ value: "medium" }, { value: "high" }, { value: "ultra" }] },
      ],
    });
  }
  if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sid-1", update: { sessionUpdate: "agent_message_chunk", content: { text: "ok" } } } }) + "\\n");
    return reply({ stopReason: "end_turn" });
  }
  reply({});
});
`,
      { mode: 0o755 },
    );

    const db = new IndexDb(dir);
    const bus = new EventBus(() => {});
    const store = new TranscriptStore(dir);
    const entry = {
      id: "codex",
      label: "Codex",
      command: process.execPath,
      args: [fakeAcp],
      installed: true,
      models: [],
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
    };
    const engine = new AcpEngine(db, store, bus, dir, [], () => entry, () => {});
    onTestFinished(async () => { await engine.dispose(); db.sql.close(); });

    const project = db.createProject("m1", "proj", dir);
    const thread = db.createThread(project.projectId, "codex", "codex-test", modelId);
    engine.sendMessage(thread.threadId, { text: "hello", requestId: "req-1", creationSource: "user" });
    await engine.waitForThreads([thread.threadId], 10000);

    const finalThread = db.thread(thread.threadId);
    expect(finalThread.status).toBe("idle");
    expect(finalThread.errorMessage).toBeNull();
    const calls = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const configCalls = calls.filter((c) => c.method === "session/set_config_option");
    expect(configCalls.some((c) => c.params.configId === "model" && c.params.value.includes("["))).toBe(false);
    expect(configCalls.some((c) => c.params.configId === "reasoning_effort" && c.params.value === expectedEffort)).toBe(true);
  });

  it("propagates Lenny catalog effort levels filtered by enabled sources (H-P1-1)", async () => {
    const dir = tempDir("m42-lenny-");
    const catPath = path.join(dir, "plugins/lenny-subscriptions/catalog.json");
    fs.mkdirSync(path.dirname(catPath), { recursive: true });
    fs.writeFileSync(
      catPath,
      JSON.stringify({
        models: [
          {
            id: "lenny:model/claude-fable-5-1",
            key: "claude-fable-5-1",
            name: "Claude Fable 5.1",
            levels: ["low", "medium", "high", "xhigh", "max"],
            default: "medium",
            sources: [
              { provider: "cursor", id: "c1", levels: ["low", "medium", "high"] },
              { provider: "devin", id: "d1", levels: ["low", "medium", "high", "xhigh", "max"] },
            ],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(dir, "providers.json"),
      JSON.stringify({
        providers: [
          { id: "cursor", noModels: false },
          { id: "devin", noModels: true },
        ],
      }),
    );
    const gwServer = await startGateway({
      dataDir: dir,
      stateDir: path.join(dir, "account-gateway"),
      configHome: dir,
      lennyHome: dir,
      port: 0,
      mcpPort: 0,
      onLog() {},
    });
    try {
      vi.stubEnv("SYN_OWN_GATEWAY_URL", `http://127.0.0.1:${gwServer.port}`);
      vi.stubEnv("SYN_OWN_MCP_URL", `http://127.0.0.1:${gwServer.mcpPort}`);
      const gw = new GatewayService({
        backend: "own",
        dataDir: dir,
        magpieConfigDir: dir,
        lennyDir: dir,
        machine: { machineId: "m", displayName: "M", hostname: "h", osKind: "linux" },
      });
      const enabled = (await gw.getEnabledLennyModels())!;
      expect(enabled).toHaveLength(1);
      expect(enabled[0].efforts).toEqual(["low", "medium", "high"]);
      expect(enabled[0].defaultEffort).toBe("medium");
      const mapped = await gw.modelCatalog([]);
      expect(mapped![0].efforts).toEqual(["low", "medium", "high"]);
      expect(mapped![0].defaultEffort).toBe("medium");
    } finally {
      vi.unstubAllEnvs();
      await gwServer.close();
    }
  });

  it("parses Claude CLI --help capabilities and splits compound model[effort] (H-P1-2)", async () => {
    expect(splitModelEffort("opus[xhigh]")).toEqual({ model: "opus", effort: "xhigh" });
    expect(splitModelEffort("claude-fable-5-2[1m]")).toEqual({ model: "claude-fable-5-2[1m]" });
    expect(splitModelEffort("claude-fable-5-2[1m][high]")).toEqual({ model: "claude-fable-5-2[1m]", effort: "high" });
    expect(splitModelEffort("sonnet")).toEqual({ model: "sonnet" });
    const fakeExec = ((_bin: string, _args: string[], _opts: unknown, cb: (e: null, r: { stdout: string; stderr: string }) => void) => {
      cb(null, {
        stdout: "--effort <level> Effort level (low, medium, high, xhigh, max)\n--model <model> alias (e.g. 'fable', 'opus', or 'sonnet')",
        stderr: "",
      });
    }) as unknown as typeof import("node:child_process").execFile;
    const caps = await probeClaudeCapabilities("/fake/claude", fakeExec);
    expect(caps.models.map((m) => m.modelId)).toEqual(["fable", "opus", "sonnet"]);
    expect(caps.models[0].efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("exposes read-only KB git history and rejects revert on git records", () => {
    const dir = tempDir("m42-git-");
    const kb = path.join(dir, "kb");
    // Frozen two-document history, so read-only tests never need a writer identity.
    execFileSync("git", ["clone", "--quiet", "--branch", "main", path.resolve("tests/fixtures/kb-history.bundle"), kb]);

    const store = new MarkdownStore(dir, kb);
    const state = store.getMemoryState();
    expect(state.gitHistory?.length).toBeGreaterThanOrEqual(1);
    const first = state.gitHistory![0];
    expect(first.source).toBe("git");
    expect(first.revertable).toBe(false);
    expect(first.summary).toContain("每日任务 20261121");

    const detail = store.getHistoryDetail(first.changeId);
    expect(detail.files.some((f) => f.relPath === "最近动态.md")).toBe(true);
    expect(() => store.revertChange(first.changeId)).toThrow(/只读/);
  });
});
