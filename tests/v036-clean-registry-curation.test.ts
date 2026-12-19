import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { capabilityTools as cliCapabilityTools, workbenchTools as cliWorkbenchTools } from "../src/cli/cliCatalog";
import { describe as describeEntry, type Entry } from "../src/kernel/acpEntries";
import { probeEntry } from "../src/kernel/agent/modelCatalog";
import {
  applyEntryModelVisibility,
  registerOpenCodeAuthCapabilities,
  updateEntryModelVisibility,
} from "../src/kernel/agent/opencodeAuth";
import type { EngineHost } from "../src/kernel/agent/types";
import { CapabilityRegistry, type CapabilityDefinition } from "../src/kernel/capabilityRegistry";
import { configure } from "../src/kernel/config";
import { IndexDb } from "../src/kernel/db";
import { createGatewayDomain } from "../src/kernel/domains/gatewayDomain";
import { EventBus } from "../src/kernel/eventBus";
import { GavelGate } from "../src/kernel/gavelGate";
import { registerApiKeyProviderCapabilities } from "../src/kernel/gateway/apiKeyProviderCapabilities";
import { ModuleHost } from "../src/kernel/moduleHost";
import { ModuleRegistry } from "../src/kernel/moduleRegistry";
import { assemble } from "../src/kernel/modules/context";
import { createRouter } from "../src/kernel/modules/router";
import { SettingsManager } from "../src/kernel/settingsManager";
import { formatFallbackMcpTools } from "../src/mcp/synMcpServer";
import { SHARED_CAPABILITY_SPEC_MAP, SHARED_CAPABILITY_SPECS } from "../src/shared/capabilitySpecs";
import {
  CAPABILITY_SUMMARIES,
  fixedCapabilityGavelCategory,
  resolveCapabilityModuleId,
} from "../src/shared/capabilitySummaries";
import {
  curateLiveModels,
  detectBig4LineVersion,
  inferLiveModelVendor,
} from "../src/shared/liveModelCurator";
import * as P from "../src/shared/protocol";
// @ts-expect-error verify-arch.mjs is an untyped ESM script
import { runVerifyArch } from "../scripts/verify-arch.mjs";
import { fixture } from "./kernelFixture";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function makeTempDir(prefix = "syn-v036-clean-reg-") {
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
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("v0.3.6-clean Pack 1 & Pack 2: registry guards, gavel, query routing, and unified model curation", () => {
  it("P0-1: retires dead capability approve_whoami_proposal from shared specs, CLI catalog, and fallback MCP tools", () => {
    expect(SHARED_CAPABILITY_SPECS.some((s) => s.id === "approve_whoami_proposal")).toBe(false);
    expect(SHARED_CAPABILITY_SPEC_MAP.has("approve_whoami_proposal")).toBe(false);
    expect(cliCapabilityTools.has("approve_whoami_proposal")).toBe(false);
    expect(cliWorkbenchTools.has("approve_whoami_proposal")).toBe(false);
    expect(formatFallbackMcpTools().some((t) => t.name === "approve_whoami_proposal")).toBe(false);
  });

  it("P0-2: binds opencodeAuth capabilities to live gateway module and hard-fails router startup on orphan moduleId", async () => {
    const dir = makeTempDir("syn-v036-p02-");
    const defs: CapabilityDefinition[] = [];
    registerOpenCodeAuthCapabilities({ definitions: defs, dir });
    expect(defs.map((d) => [d.id, d.moduleId])).toEqual([
      ["opencode_auth_status", "gateway"],
      ["entry_model_visibility_get", "gateway"],
      ["entry_model_visibility_update", "gateway"],
    ]);
    expect(resolveCapabilityModuleId("opencode_auth_status")).toBe("gateway");
    expect(resolveCapabilityModuleId("entry_model_visibility_get")).toBe("gateway");
    expect(resolveCapabilityModuleId("entry_model_visibility_update")).toBe("gateway");

    // Live kernel exposes and invokes all 3 capabilities without 404
    const token = "p02-live-token";
    const f = await fixture({ authToken: token });
    const listRes = await fetch(`${f.url}/api/capabilities`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listRes.status).toBe(200);
    const caps = (await listRes.json()) as Array<{ id: string; moduleId: string }>;
    for (const id of ["opencode_auth_status", "entry_model_visibility_get", "entry_model_visibility_update"]) {
      const found = caps.find((c) => c.id === id);
      expect(found, `${id} should be registered on live kernel`).toBeDefined();
      expect(found?.moduleId).toBe("gateway");
    }

    const visRes = await fetch(`${f.url}/api/capabilities/entry_model_visibility_get/invoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ input: { entryId: "codex" } }),
    });
    expect(visRes.status).toBe(200);
    const visJson = (await visRes.json()) as { result: { entries: Record<string, { overrides: Record<string, boolean> }> } };
    expect(visJson.result.entries.codex?.overrides).toEqual({});

    // Real createRouter startup MUST throw on any unregistered moduleId instead of silently dropping it
    const badDir = makeTempDir("syn-v036-orphan-");
    const db = new IndexDb(badDir);
    onTestFinished(() => db.sql.close());
    const config = configure(badDir, "orphan-test-token");
    const gavel = new GavelGate(badDir);
    const registry = new CapabilityRegistry({ dataDir: badDir, gavelGate: gavel });
    const host = new ModuleHost<unknown>({ capabilityRegistry: registry });
    const ctx = await assemble(
      db,
      badDir,
      config,
      new Map<string, Entry>(),
      { dataDir: badDir, entries: [], disableAutoMagpie: true },
      host,
      registry,
      gavel,
    );
    onTestFinished(() => ctx.close());
    ctx.definitions.push({
      id: "ghost_dead_capability",
      moduleId: "entries",
      title: "Ghost capability",
      description: "Must fail startup assertion",
      inputSchema: P.AcpEntryDescriptor.pick({ id: true }),
      permission: "normal",
      mutating: false,
      handler: () => ({ ok: true }),
    });
    await expect(createRouter(ctx, host as never)).rejects.toThrow(
      /Orphan capability definition.*ghost_dead_capability\(moduleId=entries\)/,
    );
  });

  it("P1-9: gateway_apikey_provider_delete requires destructive_delete gavel (HTTP 428) and has matching summary", async () => {
    const defs: CapabilityDefinition[] = [];
    registerApiKeyProviderCapabilities({ definitions: defs });
    const deleteDef = defs.find((d) => d.id === "gateway_apikey_provider_delete");
    expect(deleteDef).toBeDefined();
    expect(deleteDef?.permission).toBe("gavel");
    expect(deleteDef?.gavelCategory).toBe("destructive_delete");
    expect(deleteDef?.description).toContain("落槌");
    expect(CAPABILITY_SUMMARIES.gateway_apikey_provider_delete).toContain("落槌");
    expect(fixedCapabilityGavelCategory("gateway_apikey_provider_delete")).toBe("destructive_delete");

    const token = "p19-gavel-token";
    const f = await fixture({ authToken: token });
    const res = await fetch(`${f.url}/api/capabilities/gateway_apikey_provider_delete/invoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ input: { providerId: "openrouter" } }),
    });
    expect(res.status).toBe(428);
    const body = (await res.json()) as { ticket?: { category?: string; capabilityId?: string } };
    expect(body.ticket?.category).toBe("destructive_delete");
    expect(body.ticket?.capabilityId).toBe("gateway_apikey_provider_delete");
  });

  it("P2-6: GET /api/threads?projectId=xxx forwards query params and filters threads accurately", async () => {
    const token = "p26-query-token";
    const f = await fixture({ authToken: token });
    const p1 = await f.client.createProject({ name: "Alpha", cwd: f.root });
    const p2Dir = makeTempDir("syn-v036-p2-");
    const p2 = await f.client.createProject({ name: "Beta", cwd: p2Dir });

    const t1 = await f.client.createThread({ projectId: p1.projectId, entryId: "mock", title: "Thread P1" });
    const t2 = await f.client.createThread({ projectId: p2.projectId, entryId: "mock", title: "Thread P2" });

    const resP1 = await fetch(`${f.url}/api/threads?projectId=${encodeURIComponent(p1.projectId)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(resP1.status).toBe(200);
    const threadsP1 = (await resP1.json()) as Array<{ threadId: string; projectId: string }>;
    expect(threadsP1.map((t) => t.threadId)).toEqual([t1.threadId]);

    const resP2 = await fetch(`${f.url}/api/threads?projectId=${encodeURIComponent(p2.projectId)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(resP2.status).toBe(200);
    const threadsP2 = (await resP2.json()) as Array<{ threadId: string; projectId: string }>;
    expect(threadsP2.map((t) => t.threadId)).toEqual([t2.threadId]);

    // Empty query param or no query param returns all threads
    const resAll = await fetch(`${f.url}/api/threads?projectId=`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(resAll.status).toBe(200);
    const allThreads = (await resAll.json()) as Array<{ threadId: string }>;
    expect(allThreads.map((t) => t.threadId).sort()).toEqual([t1.threadId, t2.threadId].sort());
  });

  it("P1-1: liveModelCurator compares hyphen/dot minor versions without swallowing 8-digit dates and curates lenny/ models", () => {
    // Version score checks: hyphen minor vs dot minor vs 8-digit date suffix
    expect(detectBig4LineVersion("OpenAI", "gpt-6-2")).toEqual({ lineKey: "openai:gpt", version: 6002 });
    expect(detectBig4LineVersion("OpenAI", "gpt-6-1")).toEqual({ lineKey: "openai:gpt", version: 6001 });
    expect(detectBig4LineVersion("OpenAI", "gpt-6")).toEqual({ lineKey: "openai:gpt", version: 6000 });
    expect(detectBig4LineVersion("OpenAI", "gpt-6-20250514")).toEqual({ lineKey: "openai:gpt", version: 6000 });
    expect(detectBig4LineVersion("Google", "gemini-4-1-pro")).toEqual({ lineKey: "google:gemini", version: 4001 });
    expect(detectBig4LineVersion("Google", "gemini-4-20250514")).toEqual({ lineKey: "google:gemini", version: 4000 });
    expect(detectBig4LineVersion("Meta", "llama-4-1-maverick")).toEqual({ lineKey: "meta:llama", version: 4001 });
    expect(detectBig4LineVersion("Meta", "llama-4-70b")).toEqual({ lineKey: "meta:llama", version: 4000 });
    expect(detectBig4LineVersion("Anthropic", "claude-opus-5-5")).toEqual({
      lineKey: "anthropic:claude-opus",
      version: 5005,
    });
    expect(detectBig4LineVersion("Anthropic", "claude-sonnet-4-20250514")).toEqual({
      lineKey: "anthropic:claude-sonnet",
      version: 4000,
    });

    const gptCurated = curateLiveModels([
      { id: "gpt-6-2" },
      { id: "gpt-6-1" },
      { id: "gpt-6" },
      { id: "gpt-6-20250514" },
    ]);
    expect(Object.fromEntries(gptCurated.map((m) => [m.id, m.enabled]))).toEqual({
      "gpt-6-2": true,
      "gpt-6-1": false,
      "gpt-6": false,
      "gpt-6-20250514": false,
    });

    const multiBig4 = curateLiveModels([
      { id: "gemini-4-1-pro" },
      { id: "gemini-4-pro" },
      { id: "llama-4-1-maverick" },
      { id: "llama-4-maverick" },
      { id: "claude-opus-5-5" },
      { id: "claude-opus-4-8" },
      { id: "claude-sonnet-4-5" },
      { id: "claude-sonnet-4-20250514" },
    ]);
    expect(Object.fromEntries(multiBig4.map((m) => [m.id, m.enabled]))).toEqual({
      "gemini-4-1-pro": true,
      "gemini-4-pro": false,
      "llama-4-1-maverick": true,
      "llama-4-maverick": false,
      "claude-opus-5-5": true,
      "claude-opus-4-8": false,
      "claude-sonnet-4-5": true,
      "claude-sonnet-4-20250514": false,
    });

    // Full lenny/ prefix sample set
    const lennySamples = [
      { id: "lenny/gpt-6-2-astra" },
      { id: "lenny/gpt-5-3-codex" },
      { id: "lenny/claude-opus-5-5" },
      { id: "lenny/claude-opus-4-8" },
      { id: "lenny/grok-4" },
      { id: "lenny/deepseek-v4" },
      { id: "lenny/warp-auto" },
    ];
    expect(Object.fromEntries(lennySamples.map((m) => [m.id, inferLiveModelVendor(m)]))).toEqual({
      "lenny/gpt-6-2-astra": "OpenAI",
      "lenny/gpt-5-3-codex": "OpenAI",
      "lenny/claude-opus-5-5": "Anthropic",
      "lenny/claude-opus-4-8": "Anthropic",
      "lenny/grok-4": "xAI",
      "lenny/deepseek-v4": "DeepSeek",
      "lenny/warp-auto": "Warp",
    });
    const lennyCurated = curateLiveModels(lennySamples);
    expect(Object.fromEntries(lennyCurated.map((m) => [m.id, m.enabled]))).toEqual({
      "lenny/gpt-6-2-astra": true,
      "lenny/gpt-5-3-codex": false,
      "lenny/claude-opus-5-5": true,
      "lenny/claude-opus-4-8": false,
      "lenny/grok-4": false,
      "lenny/deepseek-v4": false,
      "lenny/warp-auto": false,
    });
  });

  it("P1-1: single-vendor Codex/Claude never skip curation, descriptors() curates all 6 entries including lenny, and user overrides survive probes", async () => {
    const dir = makeTempDir("syn-v036-curation-");

    // 1. Single-vendor Codex (only 3 models, 1 vendor) is curated instead of bypassed
    const codexCurated = applyEntryModelVisibility(dir, "codex", [
      { modelId: "gpt-6-2", name: "GPT-6.2" },
      { modelId: "gpt-6-1", name: "GPT-6.1" },
      { modelId: "gpt-6", name: "GPT-6" },
    ]);
    expect(Object.fromEntries(codexCurated.map((m) => [m.modelId, m.enabled]))).toEqual({
      "gpt-6-2": true,
      "gpt-6-1": false,
      "gpt-6": false,
    });

    // 2. Single-vendor Claude (only 3 models, 1 vendor) is curated & preserves explicit user override
    updateEntryModelVisibility(dir, {
      entryId: "claude",
      updates: [
        { modelId: "claude-opus-4-8", enabled: true },
        { modelId: "claude-sonnet-5-5", enabled: false },
      ],
    });
    const claudeCurated = applyEntryModelVisibility(dir, "claude", [
      { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
      { modelId: "claude-opus-4-8", name: "Claude Opus 4.8" },
      { modelId: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    ]);
    expect(claudeCurated.find((m) => m.modelId === "claude-opus-5-5")?.enabled).toBe(true);
    expect(claudeCurated.find((m) => m.modelId === "claude-opus-4-8")).toMatchObject({
      enabled: true,
      userToggled: true,
    });
    expect(claudeCurated.find((m) => m.modelId === "claude-sonnet-5-5")).toMatchObject({
      enabled: false,
      userToggled: true,
    });
    // Hidden models remain in array (not deleted) for switchboard & existing sessions
    expect(claudeCurated).toHaveLength(3);

    // 3. descriptors() projects ALL 6 entries (agy, codex, claude, devin, opencode, lenny) through the single membrane
    const db = new IndexDb(dir);
    onTestFinished(() => db.sql.close());
    const config = configure(dir, "desc-test-token");
    const gavel = new GavelGate(dir);
    const registry = new CapabilityRegistry({ dataDir: dir, gavelGate: gavel });
    const host = new ModuleHost<unknown>({ capabilityRegistry: registry });
    const caps = { nativeCompact: false, mcp: true, loadSession: true, cancel: true };
    const lennyGatewayModels: P.AcpModelDescriptor[] = [
      { modelId: "lenny/gpt-6-2-astra", name: "GPT 6.2 Astra" },
      { modelId: "lenny/gpt-5-3-codex", name: "GPT 5.3 Codex" },
      { modelId: "lenny/claude-opus-5-5", name: "Claude Opus 5.5" },
      { modelId: "lenny/claude-opus-4-8", name: "Claude Opus 4.8" },
      { modelId: "lenny/grok-4", name: "Grok 4" },
      { modelId: "lenny/deepseek-v4", name: "DeepSeek V4" },
      { modelId: "lenny/warp-auto", name: "Warp Auto" },
      {
        modelId: "lenny/apikey/deepseek/deepseek-chat",
        name: "DeepSeek Chat",
        vendor: "DeepSeek",
        isApiKeyModel: true,
      },
    ];
    const sixEntries = new Map<string, Entry>([
      [
        "agy",
        {
          id: "agy",
          label: "AGY",
          command: "agy",
          installed: true,
          capabilities: caps,
          models: [
            { modelId: "gemini-4-1-pro", name: "Gemini 4.1 Pro" },
            { modelId: "gemini-4-pro", name: "Gemini 4 Pro" },
          ],
        },
      ],
      [
        "codex",
        {
          id: "codex",
          label: "Codex",
          command: "codex",
          installed: true,
          capabilities: caps,
          models: [
            { modelId: "gpt-6-2", name: "GPT-6.2" },
            { modelId: "gpt-6-1", name: "GPT-6.1" },
          ],
        },
      ],
      [
        "claude",
        {
          id: "claude",
          label: "Claude",
          command: "claude",
          transport: "claude-cli",
          installed: true,
          capabilities: caps,
          models: [
            { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
            { modelId: "claude-opus-4-8", name: "Claude Opus 4.8" },
            { modelId: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
          ],
        },
      ],
      [
        "devin",
        {
          id: "devin",
          label: "Devin",
          command: "devin",
          installed: true,
          capabilities: caps,
          models: [
            { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
            { modelId: "swe-1.5", name: "SWE 1.5" },
          ],
        },
      ],
      [
        "opencode",
        {
          id: "opencode",
          label: "OpenCode",
          command: "opencode",
          installed: true,
          capabilities: caps,
          models: [
            { modelId: "opencode/big-pickle", name: "Big Pickle" },
            { modelId: "openrouter/deepseek/deepseek-v4", name: "DeepSeek V4" },
          ],
        },
      ],
      [
        "lenny",
        {
          id: "lenny",
          label: "Lenny",
          command: "lenny",
          installed: true,
          capabilities: caps,
          models: [],
        },
      ],
    ]);
    const ctx = await assemble(
      db,
      dir,
      config,
      sixEntries,
      {
        dataDir: dir,
        entries: [],
        disableAutoMagpie: true,
        gatewayService: {
          getQuotas: async () => ({ sources: [], updatedAt: new Date().toISOString() }) as never,
          getRouting: async () => ({}) as never,
          setRoutingStrategy: async () => ({}) as never,
          setAccountOrder: async () => ({}) as never,
          updateModels: async () => ({}) as never,
          getEnabledLennyModels: async () => lennyGatewayModels as never,
        },
      },
      host,
      registry,
      gavel,
    );
    onTestFinished(() => ctx.close());

    const described = new Map(ctx.descriptors().map((e) => [e.id, e]));
    expect(described.get("agy")!.models.map((m) => [m.modelId, m.enabled])).toEqual([
      ["gemini-4-1-pro", true],
      ["gemini-4-pro", false],
    ]);
    expect(described.get("codex")!.models.map((m) => [m.modelId, m.enabled])).toEqual([
      ["gpt-6-2", true],
      ["gpt-6-1", false],
    ]);
    expect(described.get("claude")!.models.map((m) => [m.modelId, m.enabled])).toEqual([
      ["claude-opus-5-5", true],
      ["claude-opus-4-8", true],
      ["claude-sonnet-5-5", false],
    ]);
    expect(described.get("devin")!.models.map((m) => [m.modelId, m.enabled])).toEqual([
      ["claude-opus-5-5", true],
      ["swe-1.5", false],
    ]);
    expect(described.get("opencode")!.models.map((m) => [m.modelId, m.enabled])).toEqual([
      ["opencode/big-pickle", true],
      ["openrouter/deepseek/deepseek-v4", false],
    ]);
    expect(described.get("lenny")!.models.map((m) => [m.modelId, m.enabled])).toEqual([
      ["lenny/gpt-6-2-astra", true],
      ["lenny/gpt-5-3-codex", false],
      ["lenny/claude-opus-5-5", true],
      ["lenny/claude-opus-4-8", false],
      ["lenny/grok-4", false],
      ["lenny/deepseek-v4", false],
      ["lenny/warp-auto", false],
      ["lenny/apikey/deepseek/deepseek-chat", true],
    ]);

    // 4. Claude background probe (gatewayDomain.ts:750-760) & probeEntry (modelCatalog.ts:108-124) NEVER wipe saved user overrides
    const probeDir = makeTempDir("syn-v036-claude-probe-");
    updateEntryModelVisibility(probeDir, {
      entryId: "claude",
      updates: [
        { modelId: "claude-opus-4-8", enabled: true },
        { modelId: "claude-sonnet-5-5", enabled: false },
      ],
    });
    const fakeClaudeBin = writeExecutable(
      path.join(probeDir, "claude"),
      `#!/usr/bin/env node
const readline = require("node:readline");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.0 (Claude Code)"); process.exit(0); }
if (args[0] === "auth" && args[1] === "status") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
if (args.includes("-p")) {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const req = JSON.parse(line);
    if (req.type === "control_request") {
      console.log(JSON.stringify({
        type: "control_response",
        request_id: req.request_id,
        response: {
          response: {
            models: [
              { value: "claude-opus-5-5", displayName: "Claude Opus 5.5", supportedEffortLevels: ["medium", "high"] },
              { value: "claude-opus-4-8", displayName: "Claude Opus 4.8", supportedEffortLevels: ["medium", "high"] },
              { value: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5", supportedEffortLevels: ["medium", "high"] },
            ],
          },
        },
      }));
      process.exit(0);
    }
  });
  return;
}
console.log("--model <m> (opus, sonnet) --effort <e> (low, medium, high)");
`,
    );

    // 4a. modelCatalog.ts probeEntry for claude-cli applies visibility & preserves overrides
    const probedClaude = await probeEntry(
      {
        dir: probeDir,
        servers: [],
        probes: new Set(),
        getResolveManagedModel: () => undefined,
        setClaudeAccountLabel: () => {},
        setDevinAccountLabel: () => {},
      } as unknown as EngineHost,
      new Map(),
      {
        id: "claude",
        label: "Claude",
        command: fakeClaudeBin,
        installed: true,
        transport: "claude-cli",
        capabilities: caps,
        models: [],
      },
      probeDir,
    );
    expect(probedClaude.probeSucceeded).toBe(true);
    expect(probedClaude.models.find((m) => m.modelId === "claude-opus-5-5")?.enabled).toBe(true);
    expect(probedClaude.models.find((m) => m.modelId === "claude-opus-4-8")).toMatchObject({
      enabled: true,
      userToggled: true,
    });
    expect(probedClaude.models.find((m) => m.modelId === "claude-sonnet-5-5")).toMatchObject({
      enabled: false,
      userToggled: true,
    });

    // 4b. gatewayDomain.ts background Claude probe preserves overrides and emits entries-updated
    const probeDb = new IndexDb(probeDir);
    onTestFinished(() => probeDb.sql.close());
    const emitted: P.WsServerMessage[] = [];
    const probeBus = new EventBus((ev) => emitted.push(ev));
    const claudeBacking: Entry = {
      id: "claude",
      label: "Claude",
      command: fakeClaudeBin,
      installed: true,
      transport: "claude-cli",
      capabilities: caps,
      models: [{ modelId: "opus", name: "Claude Opus" }],
    };
    const probeCatalog = new Map<string, Entry>([["claude", claudeBacking]]);
    const probeDescriptors = () =>
      Array.from(probeCatalog.values(), (item) =>
        describeEntry({ ...item, models: applyEntryModelVisibility(probeDir, item.id, item.models) }),
      );
    const settings = new SettingsManager(probeDir);
    const commands = new ModuleRegistry();
    vi.stubEnv("SYN_V2_DISABLE_AUTO_PROBE", "0");
    const gwDomain = createGatewayDomain({
      db: probeDb,
      dir: probeDir,
      machine: { machineId: "m-probe", displayName: "Probe", hostname: "probe.example.test", osKind: "linux" },
      bus: probeBus,
      settings,
      commands,
      options: {
        dataDir: probeDir,
        disableAutoMagpie: true,
        gatewayService: {
          getQuotas: async () => ({ sources: [], updatedAt: new Date().toISOString() }) as never,
          getRouting: async () => ({}) as never,
          setRoutingStrategy: async () => ({}) as never,
          setAccountOrder: async () => ({}) as never,
          updateModels: async () => ({}) as never,
          getEnabledLennyModels: async () => null,
        },
      },
      getCatalog: () => probeCatalog,
      setCatalog: () => {},
      entry: (id) => probeCatalog.get(id)!,
      descriptors: probeDescriptors,
      getEngine: () => ({ busy: () => false }) as never,
      getTerminals: () => ({}) as never,
      getDeleting: () => new Set(),
      getJobs: () => ({ registerPeriodic: () => {}, list: () => [] }) as never,
      getRenewals: () => undefined,
      getMemoryOptional: () => null,
      getUsageSummary: () => ({}) as never,
      usageRange: P.UsageRange.default("30d"),
      notify: () => {},
      isClosing: () => false,
    });
    onTestFinished(() => gwDomain.dispose());
    gwDomain.startBackgroundTasks();

    // Wait for async background Claude probe to settle
    await vi.waitFor(
      () => {
        expect(claudeBacking.capabilitySource).toBe("session_verified");
      },
      { timeout: 5000 },
    );
    expect(claudeBacking.models.find((m) => m.modelId === "claude-opus-5-5")?.enabled).toBe(true);
    expect(claudeBacking.models.find((m) => m.modelId === "claude-opus-4-8")).toMatchObject({
      enabled: true,
      userToggled: true,
    });
    expect(claudeBacking.models.find((m) => m.modelId === "claude-sonnet-5-5")).toMatchObject({
      enabled: false,
      userToggled: true,
    });
    const lastEntriesEvent = [...emitted]
      .reverse()
      .find((frame) => frame.type === "event" && frame.event.type === "entries-updated");
    expect(lastEntriesEvent).toBeDefined();
  });

  it("P2-8: switch-lenny-entries.mjs has zero hardcoded personal paths and verify-arch enforces all 3 new static rules", () => {
    const switchScript = fs.readFileSync(path.join(REPO_ROOT, "scripts/switch-lenny-entries.mjs"), "utf8");
    expect(switchScript).toContain('path.join(homedir(), ".local/share/lenny")');
    expect(switchScript).toContain('path.join(homedir(), ".config/magpie")');

    // Real worktree passes no-private-hardcoding (including bridge scripts), capability-spec-executors, capability-live-modules
    expect(runVerifyArch(REPO_ROOT, ["--only=no-private-hardcoding"]).ok).toBe(true);
    expect(runVerifyArch(REPO_ROOT, ["--only=capability-spec-executors"]).ok).toBe(true);
    expect(runVerifyArch(REPO_ROOT, ["--only=capability-live-modules"]).ok).toBe(true);

    // Real worktree single-model-curation has 0 violations on context.ts & opencodeAuth.ts
    const realCuration = runVerifyArch(REPO_ROOT, ["--only=single-model-curation"]);
    const ourCurationViolations = realCuration.violations.filter(
      (v: { file: string }) =>
        v.file === "src/kernel/modules/context.ts" || v.file === "src/kernel/agent/opencodeAuth.ts",
    );
    expect(ourCurationViolations).toEqual([]);

    // Red -> Green synthetic fixture tests for all 3 new verify-arch rules
    const repo = makeTempDir("syn-v036-arch3-");
    for (const sub of [
      "src/shared",
      "src/kernel/modules",
      "src/kernel/agent",
      "src/account-gateway",
      "scripts",
    ]) {
      fs.mkdirSync(path.join(repo, sub), { recursive: true });
    }
    fs.writeFileSync(path.join(repo, "src/kernel/modules/gateway.ts"), 'export default defineDomain("gateway", ["gateway"], () => {});\n');
    fs.writeFileSync(
      path.join(repo, "src/kernel/modules/domains.ts"),
      'import gateway from "./gateway";\nexport const domains = [gateway];\n',
    );
    fs.writeFileSync(path.join(repo, "src/shared/capabilitySpecs.ts"), 'defineSpec("live_cap", {});\ndefineSpec("dead_cap", {});\n');
    fs.writeFileSync(path.join(repo, "src/kernel/capabilityCatalog.ts"), 'bindHandler("live_cap", () => {});\n');

    // Rule 1 RED -> GREEN
    const r1Red = runVerifyArch(repo, ["--only=capability-spec-executors"]);
    expect(r1Red.ok).toBe(false);
    expect(r1Red.violations.some((v: { detail: string }) => v.detail.includes("dead_cap"))).toBe(true);
    fs.writeFileSync(path.join(repo, "src/shared/capabilitySpecs.ts"), 'defineSpec("live_cap", {});\n');
    expect(runVerifyArch(repo, ["--only=capability-spec-executors"]).ok).toBe(true);

    // Rule 2 RED -> GREEN
    fs.writeFileSync(
      path.join(repo, "src/kernel/agent/opencodeAuth.ts"),
      'export function reg(definitions: unknown[]) { definitions.push({ id: "x", moduleId: "entries" }); }\n',
    );
    const r2Red = runVerifyArch(repo, ["--only=capability-live-modules"]);
    expect(r2Red.ok).toBe(false);
    expect(r2Red.violations.some((v: { detail: string }) => v.detail.includes('"entries"'))).toBe(true);
    fs.writeFileSync(
      path.join(repo, "src/kernel/agent/opencodeAuth.ts"),
      'export function apply(models: unknown[]) { return curateLiveModels(models); }\nexport function reg(definitions: unknown[]) { definitions.push({ id: "x", moduleId: "gateway" }); }\n',
    );
    expect(runVerifyArch(repo, ["--only=capability-live-modules"]).ok).toBe(true);

    // Rule 3 RED -> GREEN
    fs.writeFileSync(
      path.join(repo, "src/kernel/modules/context.ts"),
      'const descriptors = () => Array.from(catalog.keys(), (id) => describe(entry(id)));\n',
    );
    fs.writeFileSync(
      path.join(repo, "src/account-gateway/apiKeyProviders.ts"),
      'export function sync(merged: unknown[], distinctVendors: Set<string>) { if (merged.length >= 12 && distinctVendors.size >= 3) return curateLiveModels(merged); return merged; }\n',
    );
    const r3Red = runVerifyArch(repo, ["--only=single-model-curation"]);
    expect(r3Red.ok).toBe(false);
    expect(r3Red.violations.some((v: { file: string }) => v.file === "src/kernel/modules/context.ts")).toBe(true);
    expect(r3Red.violations.some((v: { file: string }) => v.file === "src/account-gateway/apiKeyProviders.ts")).toBe(true);

    fs.writeFileSync(
      path.join(repo, "src/kernel/modules/context.ts"),
      'const descriptors = () => Array.from(catalog.keys(), (id) => describe({ ...entry(id), models: applyEntryModelVisibility(dir, id, entry(id).models) }));\n',
    );
    fs.writeFileSync(
      path.join(repo, "src/account-gateway/apiKeyProviders.ts"),
      'export function sync(merged: unknown[]) { return curateLiveModels(merged); }\n',
    );
    expect(runVerifyArch(repo, ["--only=single-model-curation"]).ok).toBe(true);
  });
});
