import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  listApiKeyProviders,
  upsertApiKeyProvider,
  fetchApiKeyProviderModels,
} from "../src/account-gateway/apiKeyProviders";
import {
  describe as describeEntry,
  detectOpenCodeBinary,
  entries,
  isLegacySunsetEntryId,
} from "../src/kernel/acpEntries";
import {
  normalizeConfigOptions,
  projectModelsFromConfigOptions,
} from "../src/kernel/agent/configOptions";
import {
  parseOpenCodeAuthListOutput,
  probeOpenCodeAuthStatus,
  registerOpenCodeAuthCapabilities,
  readEntryModelVisibilityMap, updateEntryModelVisibility,
} from "../src/kernel/agent/opencodeAuth";
import { probeEntry } from "../src/kernel/agent/modelCatalog";
import type { EngineHost } from "../src/kernel/agent/types";
import type { CapabilityDefinition } from "../src/kernel/capabilityRegistry";
import { IndexDb } from "../src/kernel/db";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { curateLiveModels, inferLiveModelVendor, isLiveFreeModel } from "../src/shared/liveModelCurator";
import { fixture } from "./kernelFixture";

function makeTempDir(prefix = "syn-v035-opencode-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExecutable(filePath: string, content = "#!/bin/sh\nexit 0\n") {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("v0.3.5-S1: OpenCode ACP, liveModelCurator & Hermes smooth sunset", () => {
  it("detectOpenCodeBinary resolves 8-level cross-platform fallback paths and honors SYN_OPENCODE_BIN", () => {
    const root = makeTempDir();
    const homeDir = path.join(root, "home");
    const pathBin = path.join(root, "path-bin");

    const opencodeBin = writeExecutable(path.join(homeDir, ".opencode", "bin", "opencode"));
    const localBin = writeExecutable(path.join(homeDir, ".local", "bin", "opencode"));
    const bunBin = writeExecutable(path.join(homeDir, ".bun", "bin", "opencode"));
    const nvmOld = writeExecutable(path.join(homeDir, ".nvm", "versions", "node", "v20.11.0", "bin", "opencode"));
    const nvmNew = writeExecutable(path.join(homeDir, ".nvm", "versions", "node", "v22.14.0", "bin", "opencode"));

    expect(detectOpenCodeBinary({ PATH: "" }, homeDir)).toBe(opencodeBin);
    fs.rmSync(opencodeBin);
    expect(detectOpenCodeBinary({ PATH: "" }, homeDir)).toBe(localBin);
    fs.rmSync(localBin);
    expect(detectOpenCodeBinary({ PATH: "" }, homeDir)).toBe(bunBin);
    fs.rmSync(bunBin);
    expect(detectOpenCodeBinary({ PATH: "" }, homeDir)).toBe(nvmNew);
    expect(nvmOld).not.toBe(nvmNew);

    const pathExec = writeExecutable(path.join(pathBin, "opencode"));
    expect(detectOpenCodeBinary({ PATH: pathBin }, homeDir)).toBe(pathExec);
    expect(detectOpenCodeBinary({ SYN_OPENCODE_BIN: nvmOld, PATH: pathBin }, homeDir)).toBe(nvmOld);
    expect(detectOpenCodeBinary({ SYN_OPENCODE_BIN: "", PATH: pathBin }, homeDir)).toBeUndefined();
  });

  it("entries skips legacy hermes entries from disk and registers fixed opencode entry even when uninstalled", () => {
    const root = makeTempDir();
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const entriesFile = path.join(dataDir, "entries.json");
    fs.writeFileSync(
      entriesFile,
      JSON.stringify([
        {
          id: "hermes",
          label: "Hermes",
          command: "hermes",
          args: ["acp"],
          capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        },
        {
          id: "hermes-work",
          label: "Hermes Work",
          command: "/usr/local/bin/hermes",
          capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        },
        {
          id: "custom-agent",
          label: "Custom",
          command: "/bin/echo",
          capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        },
      ]),
    );

    const emptyCatalog = entries(dataDir, [], entriesFile, { SYN_OPENCODE_BIN: "", PATH: "" }, path.join(root, "nohome"));
    expect(isLegacySunsetEntryId("hermes")).toBe(true);
    expect(isLegacySunsetEntryId("hermes-work")).toBe(true);
    expect(emptyCatalog.get("hermes")).toBeUndefined();
    expect(emptyCatalog.get("hermes-work")).toBeUndefined();
    expect(emptyCatalog.get("custom-agent")).toBeDefined();
    expect(emptyCatalog.get("opencode")).toMatchObject({
      id: "opencode",
      label: "OpenCode",
      command: "opencode",
      args: ["acp"],
      installed: false,
      isolated: true,
      automationAllowed: true,
    });
  });

  it("parses opencode auth list output and returns not_installed / logged_out / ready snapshots", async () => {
    const parsed = parseOpenCodeAuthListOutput(`
OpenRouter            API key                     stored
Zhipu AI              API key                     stored
`);
    expect(parsed).toEqual([
      { name: "OpenRouter", kind: "API key", status: "stored" },
      { name: "Zhipu AI", kind: "API key", status: "stored" },
    ]);

    const notInstalled = await probeOpenCodeAuthStatus({ env: { SYN_OPENCODE_BIN: "", PATH: "" } });
    expect(notInstalled).toMatchObject({
      installed: false,
      binaryPath: null,
      authState: "not_installed",
      installCommand: "curl -fsSL https://opencode.ai/install | bash",
      loginCommand: "opencode auth login",
    });

    const ready = await probeOpenCodeAuthStatus({
      bin: "/usr/local/bin/opencode",
      execFileImpl: async (_file, args) => {
        if (args[0] === "--version") return { stdout: "opencode v2.5.1\n", stderr: "" };
        return { stdout: "OpenRouter            API key                     stored\n", stderr: "" };
      },
    });
    expect(ready).toMatchObject({
      installed: true,
      version: "2.5.1",
      authState: "ready",
      providers: [{ name: "OpenRouter", kind: "API key", status: "stored" }],
    });

    const loggedOut = await probeOpenCodeAuthStatus({
      bin: "/usr/local/bin/opencode",
      execFileImpl: async (_file, args) => {
        if (args[0] === "--version") return { stdout: "2.5.1\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });
    expect(loggedOut.authState).toBe("logged_out");
    expect(loggedOut.message).toContain("内置免费模型");
  });

  it("curateLiveModels dynamically keeps live free models + Big-4 latest gen only (0 hardcoded versions) and preserves user overrides", async () => {
    const sampleCatalog = [
      // Free models
      { id: "opencode/big-pickle" },
      { id: "opencode/deepseek-v4.1-flash-free" },
      { id: "openrouter/google/gemma-4-26b-a4b-it:free" },
      { id: "openrouter/nvidia/nemotron-3.5-super-vl", pricing: { prompt: "0", completion: "0" } },
      // Anthropic (max per line)
      { id: "openrouter/anthropic/claude-opus-5.1" },
      { id: "openrouter/anthropic/claude-opus-5.5" },
      { id: "openrouter/anthropic/claude-sonnet-5.5" },
      { id: "openrouter/anthropic/claude-haiku-5.5" },
      { id: "openrouter/anthropic/claude-fable-5.2" },
      { id: "openrouter/~anthropic/claude-opus-latest" },
      // Google (max gemini)
      { id: "openrouter/google/gemini-3.8-flash" },
      { id: "openrouter/google/gemini-4-carbon" },
      { id: "openrouter/google/gemini-4-hydrogen" },
      { id: "openrouter/google/gemma-3-27b-it" },
      // OpenAI (max gpt + o<ver>)
      { id: "openrouter/openai/gpt-5.5" },
      { id: "openrouter/openai/gpt-6.2-astra" },
      { id: "openrouter/openai/gpt-6.2-sol" },
      // Meta (llama + muse)
      { id: "openrouter/meta-llama/llama-3.3-70b-instruct" },
      { id: "openrouter/meta-llama/llama-4-maverick" },
      { id: "openrouter/meta/muse-spark-1.2" },
      { id: "openrouter/meta/muse-spark-1.3" },
      { id: "openrouter/meta/muse-spark-open" },
      { id: "openrouter/meta/muse-wonder" },
      { id: "openrouter/meta/muse-ember" },
      { id: "openrouter/meta/muse-glimmer-30b" },
      // Non-Big-4 paid vendors (must remain in catalog with enabled: false)
      { id: "openrouter/z-ai/glm-5" },
      { id: "openrouter/deepseek/deepseek-v4" },
      { id: "openrouter/qwen/qwen-3-max" },
    ];

    expect(isLiveFreeModel({ id: "opencode/big-pickle" })).toBe(true);
    expect(isLiveFreeModel({ id: "openrouter/z-ai/glm-5" })).toBe(false);
    expect(inferLiveModelVendor({ id: "openrouter/meta/muse-spark-1.3" })).toBe("Meta");
    expect(inferLiveModelVendor({ id: "openrouter/z-ai/glm-5" })).toBe("Zhipu");

    const curated = curateLiveModels(sampleCatalog, { "openrouter/z-ai/glm-5": true, "openrouter/google/gemini-4-carbon": false });
    const byId = new Map(curated.map((m) => [m.id, m]));

    expect(byId.get("opencode/big-pickle")?.enabled).toBe(true);
    expect(byId.get("openrouter/nvidia/nemotron-3.5-super-vl")?.isFree).toBe(true);
    expect(byId.get("openrouter/nvidia/nemotron-3.5-super-vl")?.enabled).toBe(true);
    expect(byId.get("openrouter/anthropic/claude-opus-5.5")?.enabled).toBe(true);
    expect(byId.get("openrouter/anthropic/claude-opus-5.1")?.enabled).toBe(false);
    expect(byId.get("openrouter/google/gemini-4-hydrogen")?.enabled).toBe(true);
    expect(byId.get("openrouter/google/gemini-3.8-flash")?.enabled).toBe(false);
    expect(byId.get("openrouter/openai/gpt-6.2-astra")?.enabled).toBe(true);
    expect(byId.get("openrouter/openai/gpt-5.5")?.enabled).toBe(false);
    expect(byId.get("openrouter/meta-llama/llama-4-maverick")?.enabled).toBe(true);
    expect(byId.get("openrouter/meta-llama/llama-3.3-70b-instruct")?.enabled).toBe(false);
    expect(byId.get("openrouter/meta/muse-spark-1.3")?.enabled).toBe(true);
    expect(byId.get("openrouter/meta/muse-spark-1.2")?.enabled).toBe(false);
    expect(byId.get("openrouter/meta/muse-glimmer-30b")?.enabled).toBe(false);
    expect(byId.get("openrouter/deepseek/deepseek-v4")?.enabled).toBe(false);

    // User explicit overrides take highest priority
    expect(byId.get("openrouter/z-ai/glm-5")).toMatchObject({ enabled: true, userToggled: true });
    expect(byId.get("openrouter/google/gemini-4-carbon")).toMatchObject({ enabled: false, userToggled: true });

    // Future version automatically replaces 5.5 / 4 without hardcoded versions
    const future = curateLiveModels([
      { id: "openrouter/anthropic/claude-opus-5.5" },
      { id: "openrouter/anthropic/claude-opus-6.1" },
      { id: "openrouter/google/gemini-4-hydrogen" },
      { id: "openrouter/google/gemini-5-pro" },
    ]);
    const futureMap = new Map(future.map((m) => [m.id, m]));
    expect(futureMap.get("openrouter/anthropic/claude-opus-5.5")?.enabled).toBe(false);
    expect(futureMap.get("openrouter/anthropic/claude-opus-6.1")?.enabled).toBe(true);
    expect(futureMap.get("openrouter/google/gemini-4-hydrogen")?.enabled).toBe(false);
    expect(futureMap.get("openrouter/google/gemini-5-pro")?.enabled).toBe(true);

    // OpenRouter API Key integration preserves userToggled across refreshes
    const dataDir = makeTempDir("syn-v035-or-");
    vi.stubEnv("SYN_SECRET_STORE", "file");
    upsertApiKeyProvider(dataDir, {
      providerId: "openrouter",
      displayName: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-test-key",
      models: [{ id: "z-ai/glm-5", enabled: true, userToggled: true }],
    });
    const largeUpstreamPayload = {
      data: [
        { id: "anthropic/claude-opus-5.1" },
        { id: "anthropic/claude-opus-5.5" },
        { id: "anthropic/claude-sonnet-5.5" },
        { id: "google/gemini-4-hydrogen" },
        { id: "google/gemini-3.8-flash" },
        { id: "openai/gpt-6.2-astra" },
        { id: "openai/gpt-5.4" },
        { id: "meta-llama/llama-4-maverick" },
        { id: "meta/muse-spark-1.3" },
        { id: "z-ai/glm-5" },
        { id: "deepseek/deepseek-v4" },
        { id: "qwen/qwen-3-max:free" },
      ],
    };
    const fetched = await fetchApiKeyProviderModels(dataDir, "openrouter", {
      fetchImpl: async () => new Response(JSON.stringify(largeUpstreamPayload), { status: 200 }),
    });
    const savedMap = new Map(fetched.models.map((m) => [m.id, m]));
    expect(savedMap.get("z-ai/glm-5")).toMatchObject({ enabled: true, userToggled: true });
    expect(savedMap.get("deepseek/deepseek-v4")?.enabled).toBe(false);
    expect(savedMap.get("qwen/qwen-3-max:free")?.enabled).toBe(true);
    expect(savedMap.get("anthropic/claude-opus-5.5")?.enabled).toBe(true);
    expect(savedMap.get("anthropic/claude-opus-5.1")?.enabled).toBe(false);
    expect(listApiKeyProviders(dataDir)[0].models).toHaveLength(12);
  });

  it("entry_model_visibility_get/update persists overrides, recomputes catalog, emits entries-updated, and supports resetToDefault", () => {
    const dir = makeTempDir();
    const catalog = new Map([
      [
        "opencode",
        {
          id: "opencode",
          label: "OpenCode",
          command: "opencode",
          installed: true,
          capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
          models: [
            { modelId: "openrouter/anthropic/claude-opus-5.5", name: "Claude Opus 5.5" },
            { modelId: "openrouter/z-ai/glm-5", name: "GLM 5" },
          ],
        },
      ],
    ]);
    const emitted: unknown[] = [];
    const definitions: CapabilityDefinition[] = [];
    registerOpenCodeAuthCapabilities({
      definitions,
      dir,
      getCatalog: () => catalog,
      describeEntry: describeEntry,
      bus: { emit: (ev: unknown) => emitted.push(ev) } as never,
    });
    const byId = new Map(definitions.map((d) => [d.id, d]));

    const updateRes = byId.get("entry_model_visibility_update")!.handler({
      entryId: "opencode",
      updates: [{ modelId: "openrouter/z-ai/glm-5", enabled: true }],
    }, { caller: "test" } as never) as { ok: boolean; overrides: Record<string, boolean>; entry: { models: Array<{ modelId: string; enabled?: boolean; userToggled?: boolean }> } };
    expect(updateRes.ok).toBe(true);
    expect(updateRes.overrides).toEqual({ "openrouter/z-ai/glm-5": true });
    expect(updateRes.entry.models.find((m) => m.modelId === "openrouter/z-ai/glm-5")).toMatchObject({
      enabled: true,
      userToggled: true,
    });
    expect(emitted).toHaveLength(1);

    const getRes = byId.get("entry_model_visibility_get")!.handler({ entryId: "opencode" }, { caller: "test" } as never) as {
      entries: Record<string, { overrides: Record<string, boolean> }>;
    };
    expect(getRes.entries.opencode?.overrides).toEqual({ "openrouter/z-ai/glm-5": true });

    const resetRes = byId.get("entry_model_visibility_update")!.handler({
      entryId: "opencode",
      resetToDefault: true,
    }, { caller: "test" } as never) as { ok: boolean; overrides: Record<string, boolean>; entry: { models: Array<{ modelId: string; enabled?: boolean }> } };
    expect(resetRes.overrides).toEqual({});
    expect(resetRes.entry.models.find((m) => m.modelId === "openrouter/z-ai/glm-5")?.enabled).toBe(false);
  });

  it("projectModelsFromConfigOptions preserves base models alongside :thinking/-thinking when independent effortOpt is exposed", () => {
    const config = normalizeConfigOptions([
      {
        id: "model",
        category: "model",
        name: "Model",
        currentValue: "claude-3.7-sonnet",
        options: [
          { value: "claude-3.7-sonnet", name: "Claude 3.7 Sonnet" },
          { value: "claude-3.7-sonnet:thinking", name: "Claude 3.7 Sonnet Thinking" },
          { value: "kimi-k2", name: "Kimi K2" },
          { value: "kimi-k2-thinking", name: "Kimi K2 Thinking" },
        ],
      },
      {
        id: "effort",
        category: "thought_level",
        name: "Effort",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "max", name: "Max" },
        ],
      },
    ]);
    const projected = projectModelsFromConfigOptions(config);
    expect(projected.models?.map((m) => m.modelId)).toEqual([
      "claude-3.7-sonnet",
      "claude-3.7-sonnet:thinking",
      "kimi-k2",
      "kimi-k2-thinking",
    ]);
  });

  it("modelCatalog fast-seeds via opencode models when ACP session/new lacks models and probes OpenCode efforts", async () => {
    const root = makeTempDir();
    const binPath = writeExecutable(
      path.join(root, "opencode"),
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.5.1"); process.exit(0); }
if (args[0] === "auth" && args[1] === "list") { console.log("OpenRouter            API key                     stored"); process.exit(0); }
if (args[0] === "models") { console.log("opencode/big-pickle\\nopenrouter/anthropic/claude-opus-5.5\\nopenrouter/z-ai/glm-5"); process.exit(0); }
process.exit(1);
`,
    );
    const entry = {
      id: "opencode",
      label: "OpenCode",
      command: binPath,
      args: ["acp"],
      installed: true,
      isolated: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    };
    const host = {
      dir: root,
      servers: [],
      probes: new Set(),
      getResolveManagedModel: () => undefined,
      setClaudeAccountLabel: () => {},
      setDevinAccountLabel: () => {},
    } as unknown as EngineHost;
    const probed = await probeEntry(host, new Map(), entry, root);
    expect(probed.version).toBe("2.5.1");
    expect(probed.authState).toBe("ready");
    expect(probed.models.map((m) => [m.modelId, m.enabled])).toEqual([
      ["opencode/big-pickle", true],
      ["openrouter/anthropic/claude-opus-5.5", true],
      ["openrouter/z-ai/glm-5", false],
    ]);
  });

  it("legacy hermes threads: GET /api/threads/:id 200 read-only, POST messages 410, POST handoff 200 to opencode", async () => {
    const token = "hermes-sunset-token";
    const f = await fixture({
      authToken: token,
      entries: [
        {
          id: "opencode",
          label: "OpenCode",
          command: process.execPath,
          args: ["-e", "setInterval(()=>{},1000)"],
          installed: true,
          isolated: true,
          capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
          models: [],
        },
      ],
    });

    const project = await f.client.createProject({ name: "Legacy Hermes", cwd: f.root });
    let legacyThreadId = "";
    await f.restart(() => {
      const db = new IndexDb(f.dataDir);
      const store = new TranscriptStore(f.dataDir);
      const legacy = db.createThread(project.projectId, "hermes", "Old Hermes Thread", "google-ai-ultra/gemini-3");
      legacyThreadId = legacy.threadId;
      store.append({
        type: "user",
        threadId: legacyThreadId,
        itemId: "u-1",
        createdAt: new Date().toISOString(),
        text: "Hello from hermes",
      });
      db.sql.close();
    });

    const detail = await f.client.getThreadDetail(legacyThreadId);
    expect(detail.thread.threadId).toBe(legacyThreadId);
    expect(detail.items).toHaveLength(1);

    const msgRes = await fetch(`${f.url}/api/threads/${legacyThreadId}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "00000000-0000-4000-8000-000000000001", text: "hi" }),
    });
    expect(msgRes.status).toBe(410);
    const msgJson = (await msgRes.json()) as { error?: string; message?: string };
    expect(msgJson.error ?? msgJson.message).toContain("Hermes 入口已下线");

    const handoff = await f.client.handoffThread(legacyThreadId, {
      agentId: "opencode",
      modelId: "opencode/big-pickle",
    });
    expect(handoff.entryId).toBe("opencode");
    expect(handoff.handoffMeta?.fromEntryId).toBe("hermes");
    expect(handoff.handoffMeta?.fromAgentLabel).toBe("Hermes（已下线）");
  });
});

describe("0.3.7 scoped model visibility", () => {
  it("removes only the selected override and keeps the other vendor, hidden models and other entry", () => {
    const dir = makeTempDir();
    const definitions: CapabilityDefinition[] = [];
    registerOpenCodeAuthCapabilities({ definitions, dir });
    const change = definitions.find(d => d.id === "entry_model_visibility_update")!;
    const run = (input: object) => change.handler(change.inputSchema.parse(input), { caller: "test" } as never);
    run({ entryId: "codex", updates: [{ modelId: "alpha", enabled: false }] });
    run({ entryId: "agy", updates: [{ modelId: "alpha", enabled: false }, { modelId: "beta", enabled: true }] });
    expect(run({ entryId: "agy", resetModelIds: ["alpha"] })).toMatchObject({ ok: true, entryId: "agy" });
    expect(readEntryModelVisibilityMap(dir).entries).toEqual({
      codex: { overrides: { alpha: false } }, agy: { overrides: { beta: true } },
    });
  });

  it("rejects oversize or unreadable storage without silently evicting another entry", () => {
    const dir = makeTempDir();
    updateEntryModelVisibility(dir, { entryId: "codex", updates: [{ modelId: "alpha", enabled: false }] });
    const file = path.join(dir, "modules", "entries", "model-visibility.json");
    const before = fs.readFileSync(file, "utf8");
    expect(() => updateEntryModelVisibility(dir, { entryId: "agy", updates: [
      { modelId: "x".repeat(512 * 1024), enabled: false },
    ] })).toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    fs.writeFileSync(file, "{broken");
    expect(() => updateEntryModelVisibility(dir, { entryId: "agy", updates: [{ modelId: "alpha", enabled: true }] })).toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe("{broken");
  });
});

it("rejects a stale model list from a second window without changing the winning provider metadata", () => {
  const dir = makeTempDir();
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const seed = { providerId: "team", displayName: "Team", baseUrl: "https://openrouter.ai/api/v1" };
  const start = upsertApiKeyProvider(dir, { ...seed, models: [{ id: "alpha" }] });
  const winning = upsertApiKeyProvider(dir, { ...seed, expectedUpdatedAt: start.updatedAt, displayName: "Renamed",
    models: [{ id: "alpha" }, { id: "beta", enabled: true, userToggled: true }] });
  expect(() => upsertApiKeyProvider(dir, { ...seed, expectedUpdatedAt: start.updatedAt,
    models: [{ id: "alpha", enabled: false, userToggled: true }] })).toThrow(/变化|刷新/);
  expect(listApiKeyProviders(dir)[0]).toEqual(winning);
  const saved = upsertApiKeyProvider(dir, { ...seed, expectedUpdatedAt: winning.updatedAt, displayName: "Renamed",
    models: winning.models.map(m => m.id === "alpha" ? { ...m, enabled: false, userToggled: true } : m) });
  expect(saved.models.find(m => m.id === "beta")?.enabled).toBe(true);
});
