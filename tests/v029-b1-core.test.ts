import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  clearRouterProjectionCaches,
  readRouterMetadataWithStatus,
  resolveExactSessionAccount,
} from "../src/adapters/legacy-magpie/routerStateProjection";
import { resolveMagpiePaths } from "../src/adapters/legacy-magpie/paths";
import { buildCapabilityCatalog, listFallbackCapabilityDescriptors } from "../src/kernel/capabilityCatalog";
import { IndexDb } from "../src/kernel/db";
import { version as pkgVersion } from "../package.json";
import {
  buildDistillDigest,
  resolveDistillMaterialItem,
  DISTILL_RECEIPT_MARKER,
} from "../src/kernel/memory/distillApply";
import {
  localDay,
  MarkdownStore,
} from "../src/kernel/memory";
import { defaultHistoryRoots, SessionHistoryStore } from "../src/kernel/sessionHistoryStore";
import {
  buildOfflineCapabilityCatalogSummary,
  CORE_MCP_TOOL_NAMES,
  formatFallbackMcpTools,
  listMcpTools,
} from "../src/mcp/synMcpServer";
import * as P from "../src/shared/protocol";
import { OPTIONAL_VERSION_BUNDLE_FILES, probeVersion, stageVersion, VERSION_BUNDLE_FILES } from "../src/shared/selfUpgrade";
import { fixture } from "./kernelFixture";

function tempDir(prefix = "v029-b1-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  clearRouterProjectionCaches();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("v0.2.9 B1.1: Syn MCP core tool slimming, dynamic catalog & startup hint", () => {
  it("exposes exactly 17 core MCP tools (including browser_inspect/browser_act) with compact JSON size and preserves tools/call + offline catalog", async () => {
    const f = await fixture();
    const onlineTools = await listMcpTools(async () => ({ client: f.client, url: f.url, local: true }));
    expect(onlineTools.map((t) => t.name).sort()).toEqual([...CORE_MCP_TOOL_NAMES].sort());
    // D2 adds record_project_fact to the 16 existing tools.
    expect(onlineTools.map(t => t.name)).toContain("record_project_fact");
    expect(onlineTools).toHaveLength(17);

    const offlineTools = await listMcpTools(async () => {
      throw new Error("kernel unreachable");
    });
    expect(offlineTools.map((t) => t.name).sort()).toEqual([...CORE_MCP_TOOL_NAMES].sort());
    expect(offlineTools).toHaveLength(17);

    const fullFallbackBytes = Buffer.byteLength(JSON.stringify({ tools: formatFallbackMcpTools() }), "utf8");
    const slimOnlineBytes = Buffer.byteLength(JSON.stringify({ tools: onlineTools }), "utf8");
    const slimOfflineBytes = Buffer.byteLength(JSON.stringify({ tools: offlineTools }), "utf8");
    expect(onlineTools.find(t => t.name === "spawn_subagent")?.inputSchema).toHaveProperty("properties.title");
    expect(slimOnlineBytes).toBeLessThan(12 * 1024);
    expect(slimOfflineBytes).toBeLessThan(12 * 1024);
    expect(slimOnlineBytes / fullFallbackBytes).toBeLessThan(0.15);

    // Offline capability catalog fallback builds clean one-line descriptions without hardcoded tool names
    const offlineSummary = buildOfflineCapabilityCatalogSummary({ query: "kb" });
    expect(offlineSummary.offlineFallback).toBe(true);
    expect(offlineSummary.items.length).toBeGreaterThan(0);
    for (const item of offlineSummary.items) {
      expect(item.description.length).toBeGreaterThan(2);
      expect(item.description).not.toContain("\n");
      expect(item.description).not.toBe(item.id);
    }

    // Online buildCapabilityCatalog omits bulky inputSchema and normalizes single-line descriptions
    const catalog = await buildCapabilityCatalog({
      localNodeId: "local",
      localMachine: "win-wsl",
      listCapabilities: listFallbackCapabilityDescriptors,
    });
    expect(catalog.items.length).toBeGreaterThan(50);
    for (const item of catalog.items) {
      expect(item.inputSchema).toBeUndefined();
      expect(item.description.length).toBeGreaterThan(2);
      expect(item.description).not.toContain("\n");
    }

    // Startup verificationHint directs AI to list_capability_catalog without hardcoding KB/ops tool names
    const memDir = tempDir("v029-hint-");
    const store = new MarkdownStore(memDir, path.join(memDir, "kb"));
    const hint = store.getStartupContext().verificationHint;
    expect(hint).toContain("list_capability_catalog");
    expect(hint).not.toContain("kb_search");
    expect(hint).not.toContain("g4_call");
    expect(hint).not.toContain("clip_hub_query");
    expect(hint).not.toContain("intel_radar_query");

    // Non-listed capabilities remain directly callable via invoke_capability & direct capability endpoint
    const entriesDirect = await f.client.invokeCapability("list_entries");
    const entriesViaUniversal = await f.client.invokeCapability("invoke_capability", {
      id: "list_entries",
      input: {},
    });
    expect(entriesViaUniversal.result).toEqual(entriesDirect.result);
  });
});

describe("v0.2.9 B1.2: AGY router_state null last_selected_email & platform.json stateDir", () => {
  it("allows null last_selected_email in router_state.json without structural drift", () => {
    const configHome = tempDir("v029-router-null-");
    const agyDir = path.join(configHome, "official-agy");
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyDir, "router_state.json"),
      JSON.stringify({
        session_accounts: { "sess-null-1": "user-a@example.invalid" },
        pool_current: { gemini: "user-b@example.invalid" },
        last_selected_email: null,
      }),
    );

    const status = readRouterMetadataWithStatus(configHome);
    expect(status.ok).toBe(true);
    expect(status.degraded).toBe(false);
    expect(status.metadata?.last_selected_email).toBeNull();
    expect(resolveExactSessionAccount("sess-null-1", configHome)).toBe("user-a@example.invalid");
    expect(resolveExactSessionAccount("unbound-session", configHome)).toBeNull();
  });

  it("reads agy.stateDir from lenny platform.json (~ expansion & absolute path) and falls back cleanly", () => {
    const home = tempDir("v029-mac-home-");
    const lennyDir = path.join(home, ".local", "share", "lenny");
    const configHome = path.join(home, ".config", "magpie");
    const customStateDir = path.join(home, ".poracode", "agy-homes");
    fs.mkdirSync(lennyDir, { recursive: true });
    fs.mkdirSync(customStateDir, { recursive: true });
    fs.writeFileSync(
      path.join(customStateDir, "router_state.json"),
      JSON.stringify({
        session_accounts: { "mac-sess-1": "mac-acct@example.invalid" },
        last_selected_email: null,
      }),
    );

    // 1. Tilde expansion
    fs.writeFileSync(
      path.join(lennyDir, "platform.json"),
      JSON.stringify({ agy: { stateDir: "~/.poracode/agy-homes" } }),
    );
    const tildePaths = resolveMagpiePaths({ userHome: home, env: {} });
    expect(tildePaths.routerStateFile).toBe(path.join(customStateDir, "router_state.json"));
    expect(tildePaths.agyHomesDir).toBe(path.join(customStateDir, "homes"));
    expect(resolveExactSessionAccount("mac-sess-1", { userHome: home, env: {} })).toBe("mac-acct@example.invalid");

    // 2. Absolute path
    clearRouterProjectionCaches();
    fs.writeFileSync(
      path.join(lennyDir, "platform.json"),
      JSON.stringify({ agy: { stateDir: customStateDir } }),
    );
    const absPaths = resolveMagpiePaths({ userHome: home, lennyDir, magpieConfigDir: configHome, env: {} });
    expect(absPaths.routerStateFile).toBe(path.join(customStateDir, "router_state.json"));
    expect(resolveExactSessionAccount("mac-sess-1", { userHome: home, lennyDir, magpieConfigDir: configHome, env: {} })).toBe(
      "mac-acct@example.invalid",
    );

    // 3. Fallback when stateDir is empty / corrupt JSON / missing platform.json
    fs.writeFileSync(path.join(lennyDir, "platform.json"), JSON.stringify({ agy: { stateDir: "  " } }));
    expect(resolveMagpiePaths({ userHome: home, env: {} }).routerStateFile).toBe(
      path.join(configHome, "official-agy", "router_state.json"),
    );

    fs.writeFileSync(path.join(lennyDir, "platform.json"), "{broken-json");
    expect(resolveMagpiePaths({ userHome: home, env: {} }).routerStateFile).toBe(
      path.join(configHome, "official-agy", "router_state.json"),
    );

    fs.rmSync(path.join(lennyDir, "platform.json"));
    expect(resolveMagpiePaths({ userHome: home, env: {} }).routerStateFile).toBe(
      path.join(configHome, "official-agy", "router_state.json"),
    );
  });
});

describe("v0.2.9 B1.4: retire 12k-char blind slicing & pendingConfirmation queue", () => {
  it("reads and resolves historical receipts without new pending items", async () => {
    const root = tempDir("v029-distill-");
    const kb = path.join(root, "kb");
    const store = new MarkdownStore(root, kb);

    const now = new Date("2026-12-08T08:00:00.000Z");
    const project = P.ProjectRecord.parse({
      projectId: "p-b14",
      machineId: "m-local",
      name: "B14项目",
      cwd: "/tmp",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
    const thread = P.ThreadRecord.parse({
      threadId: "t-b14-long",
      projectId: "p-b14",
      entryId: "mock",
      title: "超长历史对话",
      status: "idle",
      archived: true,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      lastActivityAt: now.toISOString(),
    });

    expect(store.getMemoryState().pendingDistillItems ?? []).toHaveLength(0);

    // Pre-existing historical receipt on disk can still be read, digested, and resolved without crashing
    const day = localDay(now);
    const existingItem = P.DistillMaterialItem.parse({
      itemId: "legacy-pending-1",
      threadId: "t-legacy-1",
      projectId: project.projectId,
      projectName: project.name,
      docRelPath: `本机沉淀/${day}-tt-legacy.md`,
      kind: "kb",
      title: "历史待确认条目",
      detail: "保留既有读取与处置能力",
      proposedContent: "历史条目内容",
      confidence: "medium",
      needsConfirmation: true,
      reason: "历史归档",
      suggestedTarget: { kind: "kb", relPath: "我的想法.md", section: "近期想法", mode: "append_bullet" },
      evidence: {
        sourceItemIds: ["u1"],
        authorVerified: true,
        anchors: [
          {
            threadId: "t-legacy-1",
            projectId: project.projectId,
            projectName: project.name,
            messageItemId: "u1",
            role: "user",
            author: "user",
            createdAt: now.toISOString(),
            quote: "历史原话",
            contextExcerpt: "历史原话",
            coverageStatus: "full",
          },
        ],
        touchedFiles: [],
      },
      resolution: { status: "pending_confirmation", updatedAt: now.toISOString() },
    });
    const legacyReceipt = {
      threadId: "t-legacy-1",
      relPath: `本机沉淀/${day}-tt-legacy.md`,
      coverageStatus: "full",
      coverage: { totalTurns: 1, segmentCount: 1, segments: [], failedSegments: [] },
      schemaVersion: 2,
      items: [existingItem],
      facts: {
        linkedItemTitle: null,
        linkedItemNumber: null,
        openItems: [],
        projectName: project.name,
        startedAt: now.toISOString(),
        lastActivityAt: now.toISOString(),
        endedAt: now.toISOString(),
        entryId: "mock",
        modelId: null,
        touchedFiles: [],
        endedWithError: false,
        linkedItemId: null,
      },
      summary: "历史条目",
    };
    store.saveLocalDistillDoc(
      `${day}-tt-legacy.md`,
      `# 对话沉淀 t-legacy-1\n\n## 摘要\n历史条目\n\n${DISTILL_RECEIPT_MARKER}${JSON.stringify(legacyReceipt, null, 2)}\n\`\`\`\n`,
    );

    expect(store.getMemoryState().pendingDistillItems).toHaveLength(1);
    const digest = buildDistillDigest({ date: day, store, threads: [thread], projects: [project] });
    expect(digest.counts.pendingConfirmation).toBe(1);
    const resolved = await resolveDistillMaterialItem(
      "legacy-pending-1",
      { action: "ignore" },
      { store },
    );
    expect(resolved.item.resolution.status).toBe("ignored");
    expect(store.getMemoryState().pendingDistillItems ?? []).toHaveLength(0);
  });
});

describe("v0.2.9 B1.5: Syn-only sessionHistoryStore + kernel.sqlite join + bloated DB rebuild", () => {
  it("excludes external CLI dirs, joins kernel.sqlite metadata read-only, indexes updated_at, and compacts bloated legacy index.sqlite", async () => {
    const root = tempDir("v029-hist-");
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const threadsDir = path.join(dataDir, "threads");
    fs.mkdirSync(threadsDir, { recursive: true });

    // Create external Claude & Codex dirs under mocked HOME; must never be returned or scanned
    fs.mkdirSync(path.join(home, ".claude", "projects", "demo"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", "projects", "demo", "ext.jsonl"),
      JSON.stringify({ type: "user", text: "EXTERNAL_CLAUDE_SENTINEL" }) + "\n",
    );
    fs.mkdirSync(path.join(home, ".codex", "sessions"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".codex", "sessions", "rollout-ext.jsonl"),
      JSON.stringify({ type: "user", text: "EXTERNAL_CODEX_SENTINEL" }) + "\n",
    );
    vi.stubEnv("HOME", home);
    expect(defaultHistoryRoots(dataDir)).toEqual([{ source: "syn", path: threadsDir }]);

    // Seed kernel.sqlite with project & thread metadata (must stay untouched by SessionHistoryStore)
    const db = new IndexDb(dataDir);
    const proj = db.createProject("m-local", "Syn 核心项目", "/workspace/syn-core");
    const createdThread = db.createThread(
      proj.projectId,
      "agy",
      "内核索引元数据标题",
      "gemini-4-carbon-high",
    );
    db.sql.close();

    const threadFile = path.join(threadsDir, `${createdThread.threadId}.jsonl`);
    fs.writeFileSync(
      threadFile,
      [
        JSON.stringify({ itemId: "u-1", type: "user", text: "第一条用户问题：检索锚点 QUARTZ-9981", createdAt: "2026-12-08T01:00:00.000Z" }),
        JSON.stringify({ itemId: "a-1", type: "assistant", text: "收到，已完成处理。", createdAt: "2026-12-08T01:01:00.000Z" }),
      ].join("\n") + "\n",
    );

    // Seed a bloated legacy v1 index.sqlite containing external rows & duplicate data JSON
    const indexDir = path.join(dataDir, "modules", "session-history");
    fs.mkdirSync(indexDir, { recursive: true });
    const indexPath = path.join(indexDir, "index.sqlite");
    const legacyDb = new DatabaseSync(indexPath);
    legacyDb.exec(`
      CREATE TABLE records(id TEXT PRIMARY KEY, stamp TEXT, data TEXT, file_path TEXT, source TEXT);
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE VIRTUAL TABLE search USING fts5(id UNINDEXED, title, body, tokenize='trigram');
    `);
    const bigPad = "LEGACY_PADDING_".repeat(5000);
    for (let i = 0; i < 6; i++) {
      const extId = `ext-${i}`;
      const payload = JSON.stringify({
        id: extId,
        source: "codex",
        sessionId: extId,
        title: "外部历史",
        body: bigPad,
        preview: "ext",
        cwd: "/tmp",
        model: "gpt",
        messages: 1,
        updatedAt: 1000,
        entries: [{ itemId: "x", text: bigPad }],
      });
      legacyDb.prepare("INSERT INTO records(id,stamp,data,file_path,source) VALUES(?,?,?,?,?)").run(extId, "s", payload, "/tmp/ext.jsonl", "codex");
      legacyDb.prepare("INSERT INTO search(id,title,body) VALUES(?,?,?)").run(extId, "外部历史", bigPad);
    }
    legacyDb.close();
    const sizeBefore = fs.statSync(indexPath).size;
    expect(sizeBefore).toBeGreaterThan(200_000);

    const store = new SessionHistoryStore(dataDir);
    const scanRes = await store.scan();
    expect(scanRes.files).toBe(1);

    // Verify bloated legacy DB was rebuilt, external rows purged, and file shrunk dramatically
    const sizeAfter = fs.statSync(indexPath).size;
    expect(sizeAfter).toBeLessThan(sizeBefore / 3);

    const inspectDb = new DatabaseSync(indexPath, { readOnly: true });
    const idxList = inspectDb.prepare(`PRAGMA index_list(records)`).all() as Array<{ name?: string }>;
    expect(idxList.some((i) => i.name === "idx_records_updated_at")).toBe(true);
    const colNames = (inspectDb.prepare(`PRAGMA table_info(records)`).all() as Array<{ name: string }>).map((c) => c.name);
    expect(colNames).not.toContain("data");
    const externalCount = inspectDb.prepare(`SELECT COUNT(*) AS c FROM records WHERE source != 'syn'`).get() as { c: number };
    expect(externalCount.c).toBe(0);
    inspectDb.close();

    // Verify metadata joined from kernel.sqlite & search + matchedItemId + get(id)
    const recent = store.search("");
    expect(recent.strategy).toBe("recent");
    expect(recent.items).toHaveLength(1);
    expect(recent.items[0]).toMatchObject({
      source: "syn",
      sessionId: createdThread.threadId,
      title: "内核索引元数据标题",
      cwd: "/workspace/syn-core",
      model: "gemini-4-carbon-high",
      body: "",
    });

    const hit = store.search("QUARTZ-9981");
    expect(hit.strategy).toBe("fts");
    expect(hit.items).toHaveLength(1);
    expect(hit.items[0]?.matchedItemId).toBe("u-1");

    const fullRow = store.get(hit.items[0]!.id);
    expect(fullRow.body).toContain("QUARTZ-9981");
  });
});

describe("v0.2.9 B1.8: dead file removal, playground e2e static_seed & Mac probeVersion SYN_SECRET_STORE=file", () => {
  it("confirms dead registry.ts is removed and syn-playground-e2e accepts static_seed", () => {
    expect(fs.existsSync(path.resolve("src/kernel/gateway/registry.ts"))).toBe(false);
    const e2eSrc = fs.readFileSync(path.resolve("scripts/syn-playground-e2e.mjs"), "utf8");
    expect(e2eSrc).toContain('agy.capabilitySource === "static_seed"');
  });

  it("injects SYN_SECRET_STORE=file into probeVersion child processes", async () => {
    const dataDir = tempDir("v029-probe-env-");
    const bundle = path.resolve("dist/main");
    if (!fs.existsSync(path.join(bundle, "syn.cjs"))) {
      throw new Error("Expected dist/main bundle to be built before running probeVersion test");
    }
    const sourceDir = path.join(dataDir, "fixture-bundle");
    fs.mkdirSync(sourceDir);
    for (const file of [...VERSION_BUNDLE_FILES, ...OPTIONAL_VERSION_BUNDLE_FILES]) {
      fs.copyFileSync(path.join(bundle, file), path.join(sourceDir, file));
    }
    // Fail syn.cjs deliberately if SYN_SECRET_STORE !== "file"
    const synEntry = path.join(sourceDir, "syn.cjs");
    const orig = fs.readFileSync(synEntry, "utf8");
    const offset = orig.startsWith("#!") ? orig.indexOf("\n") + 1 : 0;
    fs.writeFileSync(
      synEntry,
      orig.slice(0, offset) +
        'if (process.env.SYN_SECRET_STORE !== "file") { console.error("MISSING_FILE_STORE"); process.exit(99); }\n' +
        orig.slice(offset),
    );
    const ver = pkgVersion;
    stageVersion({ dataDir, sourceDir, version: ver });
    const res = await probeVersion({ dataDir, version: ver, nodeBin: process.execPath });
    if (!res.ok) throw new Error(`${res.stage}: ${res.error}`);
    expect(res.ok).toBe(true);
  });
});
