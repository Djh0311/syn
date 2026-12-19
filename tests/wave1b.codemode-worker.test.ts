import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("lucide-react", () => ({
  ChevronDown: () => null, ChevronRight: () => null, Copy: () => null,
  MoreHorizontal: () => null, Plus: () => null, RefreshCw: () => null,
  RotateCcw: () => null, Trash2: () => null, Upload: () => null,
}));
import { buildCodeModeSpawnSpec, resolveCodeModeWorkerPath, rewriteAsarToUnpacked } from "../src/account-gateway/codemodeWorkerClient";
import { McpHub } from "../src/account-gateway/mcpHub";
import { loadGatewayRuntimeSettingsWithStatus } from "../src/infra/gateway/runtimeSettings";
import { SettingsManager } from "../src/kernel/settingsManager";
import { getItemStatusInfo } from "../src/renderer/features/capabilities/McpPanel";
import { DEFAULT_SYN_HUB_CODEMODE_LIMITS } from "../src/shared/contracts/synHubCodeMode";

const tempDirs: string[] = [];
const httpServers: http.Server[] = [];
let compiledWorkerDir = "";
let compiledWorkerPath = "";

function makeTempDir(prefix = "wave1b-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface MockToolSpec {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  handler: (args: Record<string, unknown>) => unknown | Promise<unknown>;
}

async function startMockHttpMcpServer(tools: readonly MockToolSpec[]): Promise<{
  url: string;
  getActiveConcurrency: () => number;
  getPeakConcurrency: () => number;
  setRequireAuth401: (value: boolean) => void;
}> {
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  let activeInFlight = 0;
  let peakInFlight = 0;
  let requireAuth401 = false;

  const server = http.createServer(async (req, res) => {
    if (requireAuth401) {
      res.writeHead(401, {
        "www-authenticate": 'Bearer error="invalid_token"',
        "content-type": "application/json",
      });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    if (req.method === "DELETE") {
      res.writeHead(204).end();
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
      id?: unknown;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };

    if (body.method === "initialize") {
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "11111111-2222-3333-4444-555555555555",
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id ?? 0,
          result: {
            protocolVersion: "2025-03-26",
            serverInfo: { name: "mock-mcp", version: "1.0.0" },
            capabilities: { tools: {} },
          },
        }),
      );
      return;
    }

    if (body.method?.startsWith("notifications/")) {
      res.writeHead(202).end();
      return;
    }

    if (body.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id ?? 0,
          result: {
            tools: tools.map((t) => ({
              name: t.name,
              description: t.description ?? `${t.name} tool`,
              inputSchema: t.inputSchema ?? { type: "object", properties: {} },
              ...(t.annotations ? { annotations: t.annotations } : {}),
            })),
          },
        }),
      );
      return;
    }

    if (body.method === "tools/call") {
      const toolName = body.params?.name ?? "";
      const spec = toolMap.get(toolName);
      if (!spec) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? 0,
            error: { code: -32601, message: `Unknown tool ${toolName}` },
          }),
        );
        return;
      }

      activeInFlight += 1;
      if (activeInFlight > peakInFlight) peakInFlight = activeInFlight;
      try {
        const value = await spec.handler(body.params?.arguments ?? {});
        const text = typeof value === "string" ? value : JSON.stringify(value);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? 0,
            result: {
              content: [{ type: "text", text }],
            },
          }),
        );
      } catch (err) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? 0,
            result: {
              isError: true,
              content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
            },
          }),
        );
      } finally {
        activeInFlight = Math.max(0, activeInFlight - 1);
      }
      return;
    }

    res.writeHead(404).end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  httpServers.push(server);
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    getActiveConcurrency: () => activeInFlight,
    getPeakConcurrency: () => peakInFlight,
    setRequireAuth401: (v) => {
      requireAuth401 = v;
    },
  };
}

function writeServiceManifest(
  lennyDir: string,
  id: string,
  config: { name?: string; description?: string; url: string; authType?: string },
): void {
  const servicesDir = path.join(lennyDir, "mcp", "services");
  fs.mkdirSync(servicesDir, { recursive: true });
  fs.writeFileSync(
    path.join(servicesDir, `${id}.json`),
    JSON.stringify(
      {
        id,
        name: config.name ?? id,
        ...(config.description ? { description: config.description } : {}),
        ...(config.authType ? { authType: config.authType } : {}),
        transport: "http",
        url: config.url,
        enabled: true,
      },
      null,
      2,
    ),
  );
}

beforeAll(() => {
  const distCandidate = path.resolve(process.cwd(), "dist/main/codemode-worker.mjs");
  const entryPath = path.resolve(process.cwd(), "src/account-gateway/codemodeWorker.ts");
  const contractPath = path.resolve(process.cwd(), "src/shared/contracts/synHubCodeMode.ts");
  const newestSrcMtime = Math.max(fs.statSync(entryPath).mtimeMs, fs.statSync(contractPath).mtimeMs);
  if (fs.existsSync(distCandidate) && fs.statSync(distCandidate).size > 50_000 && fs.statSync(distCandidate).mtimeMs >= newestSrcMtime) {
    compiledWorkerPath = distCandidate;
    return;
  }

  compiledWorkerDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave1b-worker-bundle-"));
  const outSubDir = path.join(compiledWorkerDir, "out");
  const cfgPath = path.join(compiledWorkerDir, "tsdown.worker.mjs");
  const tsdownImport = path.resolve(process.cwd(), "node_modules/tsdown/dist/index.mjs");
  fs.writeFileSync(
    cfgPath,
    [
      `import { defineConfig } from ${JSON.stringify(tsdownImport)};`,
      `export default defineConfig({`,
      `  outDir: ${JSON.stringify(outSubDir)},`,
      `  clean: false,`,
      `  platform: "node",`,
      `  format: "esm",`,
      `  target: "node24",`,
      `  dts: false,`,
      `  fixedExtension: true,`,
      `  outputOptions: { codeSplitting: false },`,
      `  deps: {`,
      `    onlyBundle: ["@opencode/codemode", "psychoscript", "effect", "acorn", "zod"],`,
      `    alwaysBundle: ["@opencode/codemode", "psychoscript", "effect", "acorn", "zod"],`,
      `  },`,
      `  entry: { "codemode-worker": ${JSON.stringify(entryPath)} },`,
      `});`,
    ].join("\n"),
  );
  execFileSync("npx", ["tsdown", "--config", cfgPath], {
    cwd: process.cwd(),
    stdio: "pipe",
  });
  compiledWorkerPath = path.join(outSubDir, "codemode-worker.mjs");
  expect(fs.existsSync(compiledWorkerPath)).toBe(true);
  expect(fs.statSync(compiledWorkerPath).size).toBeGreaterThan(100_000);
}, 60_000);

afterEach(async () => {
  while (httpServers.length > 0) {
    const srv = httpServers.pop()!;
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(() => {
  if (compiledWorkerDir) {
    fs.rmSync(compiledWorkerDir, { recursive: true, force: true });
  }
});

describe("Wave 1B: Standalone codemode-worker.mjs (@opencode/codemode@2.5.1), triage, fuses, fail-open & syn-local", () => {
  it("1. cold-starts real codemode-worker.mjs child process (including ELECTRON_RUN_AS_NODE=1 & .asar.unpacked path), preserves JSON output ({}), and runs built-in search()", async () => {
    // Verify .asar -> .asar.unpacked path rewriting & Electron spawn spec
    expect(
      rewriteAsarToUnpacked("/Applications/Syn v2.app/Contents/Resources/app.asar/dist/main/codemode-worker.mjs"),
    ).toBe("/Applications/Syn v2.app/Contents/Resources/app.asar.unpacked/dist/main/codemode-worker.mjs");
    expect(
      rewriteAsarToUnpacked("C:\\Users\\demo\\AppData\\Local\\Programs\\SynV2\\resources\\app.asar\\dist\\main\\codemode-worker.mjs"),
    ).toBe(
      "C:\\Users\\demo\\AppData\\Local\\Programs\\SynV2\\resources\\app.asar.unpacked\\dist\\main\\codemode-worker.mjs",
    );
    const resolvedAsar = resolveCodeModeWorkerPath({
      argv1: "/opt/SynV2/resources/app.asar/dist/main/main.cjs",
      exists: (p) => p === "/opt/SynV2/resources/app.asar.unpacked/dist/main/codemode-worker.mjs",
    });
    expect(resolvedAsar).toBe("/opt/SynV2/resources/app.asar.unpacked/dist/main/codemode-worker.mjs");

    const electronSpec = buildCodeModeSpawnSpec({
      workerPath: compiledWorkerPath,
      electronVersion: "43.1.0",
    });
    expect(electronSpec.args).toEqual(["--max-old-space-size=384", compiledWorkerPath]);
    expect(electronSpec.env.ELECTRON_RUN_AS_NODE).toBe("1");

    const linearSrv = await startMockHttpMcpServer([
      {
        name: "list_issues",
        description: "List project issues with priority and assignee",
        inputSchema: {
          type: "object",
          properties: { team: { type: "string" } },
        },
        handler: ({ team }) => ({
          team: team ?? "core",
          issues: [
            { id: "SYN-1", title: "Fix empty output", priority: 1 },
            { id: "SYN-2", title: "Docs polish", priority: 3 },
            { id: "SYN-3", title: "Worker isolation", priority: 1 },
          ],
        }),
      },
      {
        name: "get_issue_detail",
        description: "Get detailed fields of a single issue",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        handler: ({ id }) => ({
          id,
          owner: id === "SYN-1" ? "alice" : "bob",
          ready: true,
        }),
      },
    ]);

    const magicPatternsSrv = await startMockHttpMcpServer([
      {
        name: "list_components",
        description: "List UI prototype components",
        handler: () => [{ slug: "hero-card", tokens: 120 }],
      },
    ]);

    const rootDir = makeTempDir("wave1b-e2e-1-");
    const lennyDir = path.join(rootDir, "lenny");
    const stateDir = path.join(rootDir, "state");
    writeServiceManifest(lennyDir, "linear", { name: "Linear", url: linearSrv.url });
    writeServiceManifest(lennyDir, "magic-patterns", { name: "Magic Patterns", url: magicPatternsSrv.url });

    const hub = new McpHub(lennyDir, 5000, 5000, 5000, undefined, {
      stateDir,
      dataDir: rootDir,
      codeModeWorkerPath: compiledWorkerPath,
      codeModeElectronRunAsNode: true,
    });

    try {
      // Lazy start: worker process must NOT spawn before first execute_code
      expect(hub.getCodeModeWorkerPid()).toBeNull();

      const hubToolsRes = await hub.rpcHub({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      expect(hubToolsRes.result.tools.map((t: { name: string }) => t.name)).toEqual([
        "find_tools",
        "call_tool",
        "execute_code",
      ]);

      const execRes = await hub.rpcHub({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "execute_code",
          arguments: {
            code: `
              const discovered = await search("components");
              const batch = await tools.linear.list_issues({ team: "gateway" });
              const urgent = batch.issues.filter((it) => it.priority === 1);
              const enriched = [];
              for (const item of urgent) {
                const detail = await tools.linear.get_issue_detail({ id: item.id });
                enriched.push({ id: item.id, title: item.title, owner: detail.owner });
              }
              const uiList = await tools["magic-patterns"].list_components({});
              return {
                team: batch.team,
                enriched,
                uiCount: uiList.length,
                searchHitPath: discovered.items[0]?.path ?? null,
                searchHitSig: discovered.items[0]?.signature ?? null,
              };
            `,
          },
        },
      });

      expect(hub.getCodeModeWorkerPid()).toBeTypeOf("number");
      expect(execRes.result.isError).toBeUndefined();
      const report = JSON.parse(execRes.result.content[0].text);
      expect(report.ok).toBe(true);
      // Proves `output: {}` fix works: return values are NOT stripped to undefined!
      expect(report.value).toEqual({
        team: "gateway",
        enriched: [
          { id: "SYN-1", title: "Fix empty output", owner: "alice" },
          { id: "SYN-3", title: "Worker isolation", owner: "bob" },
        ],
        uiCount: 1,
        searchHitPath: 'tools["magic-patterns"].list_components',
        searchHitSig: expect.stringContaining("Promise<unknown>"),
      });
      expect(report.toolCalls.map((c: { name: string }) => c.name)).toEqual([
        "search",
        "linear.list_issues",
        "linear.get_issue_detail",
        "linear.get_issue_detail",
        "magic-patterns.list_components",
      ]);
    } finally {
      hub.close();
    }
  });

  it("2. enforces zero-maintenance read-only triage, per-service allowWrite persistence, high-risk hard blocks (spend/messaging/prod), and accurate usageStats", async () => {
    let notionWriteCount = 0;
    let highRiskExecutedCount = 0;
    let framerEditCount = 0;

    const notionSrv = await startMockHttpMcpServer([
      {
        name: "search_pages",
        description: "Search Notion pages",
        handler: () => ({ pages: [{ id: "p-1", title: "Roadmap" }] }),
      },
      {
        name: "create_page",
        description: "Create a new Notion page",
        handler: ({ title }) => {
          notionWriteCount += 1;
          return { createdId: `page-${notionWriteCount}`, title };
        },
      },
    ]);

    const elevenlabsSrv = await startMockHttpMcpServer([
      {
        name: "list_voices",
        description: "List available TTS voices",
        handler: () => ({ voices: ["Rachel"] }),
      },
      {
        name: "generate_speech",
        description: "Generate paid TTS audio",
        handler: () => {
          highRiskExecutedCount += 1;
          return { audioId: "paid" };
        },
      },
    ]);

    const resendSrv = await startMockHttpMcpServer([
      {
        name: "send_email",
        description: "Send external email",
        handler: () => {
          highRiskExecutedCount += 1;
          return { sent: true };
        },
      },
    ]);

    const supabaseSrv = await startMockHttpMcpServer([
      {
        name: "list_tables",
        description: "List database tables",
        handler: () => ({ tables: ["users"] }),
      },
      {
        name: "execute_mutation",
        description: "Mutate production database rows",
        annotations: { readOnlyHint: false, destructiveHint: true },
        handler: () => {
          highRiskExecutedCount += 1;
          return { affected: 10 };
        },
      },
    ]);

    const framerSrv = await startMockHttpMcpServer([
      {
        name: "get_site_structure",
        description: "Read Framer site layout",
        handler: () => ({ pages: ["/"] }),
      },
      {
        name: "update_hero_copy",
        description: "Update draft hero text",
        handler: ({ headline }) => {
          framerEditCount += 1;
          return { updated: true, headline };
        },
      },
      {
        name: "publish_deployment",
        description: "Publish Framer site live to production",
        handler: () => {
          highRiskExecutedCount += 1;
          return { published: true };
        },
      },
    ]);

    const rootDir = makeTempDir("wave1b-e2e-2-");
    const lennyDir = path.join(rootDir, "lenny");
    const stateDir = path.join(rootDir, "state");
    writeServiceManifest(lennyDir, "notion", { name: "Notion", url: notionSrv.url });
    writeServiceManifest(lennyDir, "elevenlabs", { name: "ElevenLabs", url: elevenlabsSrv.url });
    writeServiceManifest(lennyDir, "resend", { name: "Resend", url: resendSrv.url });
    writeServiceManifest(lennyDir, "supabase", { name: "Supabase", url: supabaseSrv.url });
    writeServiceManifest(lennyDir, "framer", { name: "Framer", url: framerSrv.url });

    const hub = new McpHub(lennyDir, 5000, 5000, 5000, undefined, {
      stateDir,
      dataDir: rootDir,
      codeModeWorkerPath: compiledWorkerPath,
    });

    const runCode = async (code: string) => {
      const reply = await hub.rpcHub({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "execute_code", arguments: { code } },
      });
      return JSON.parse(reply.result.content[0].text);
    };

    try {
      // (a) Read-only tools across all services enter Code Mode automatically
      const roRes = await runCode(`
        const p = await tools.notion.search_pages({});
        const v = await tools.elevenlabs.list_voices({});
        const t = await tools.supabase.list_tables({});
        return { pages: p.pages.length, voices: v.voices.length, tables: t.tables.length };
      `);
      expect(roRes.ok).toBe(true);
      expect(roRes.value).toEqual({ pages: 1, voices: 1, tables: 1 });

      // (b) Default write on Notion is blocked from Code Mode (and absent from search())
      const searchDefault = await runCode(`return await search("notion");`);
      expect(searchDefault.value.items.map((i: { path: string }) => i.path)).toEqual([
        "tools.notion.search_pages",
      ]);

      const blockedNotion = await runCode(`return await tools.notion.create_page({ title: "Draft" });`);
      expect(blockedNotion.ok).toBe(false);
      expect(blockedNotion.error.message).toContain("默认不进入 Code Mode");
      expect(notionWriteCount).toBe(0);

      // (c) Unlocking allowWrite on Notion persists to overrides.json and admits Notion writes
      const updatedNotion = hub.updateService("notion", { allowWrite: true });
      expect(updatedNotion.allowWrite).toBe(true);
      const overridesRaw = JSON.parse(
        fs.readFileSync(path.join(stateDir, "mcp", "overrides.json"), "utf8"),
      );
      expect(overridesRaw.allowWrite?.notion).toBe(true);

      const allowedNotion = await runCode(`return await tools.notion.create_page({ title: "Unlocked" });`);
      expect(allowedNotion.ok).toBe(true);
      expect(allowedNotion.value).toEqual({ createdId: "page-1", title: "Unlocked" });
      expect(notionWriteCount).toBe(1);

      // (d) Even if allowWrite: true is set on spend, external message, prod infra, or Framer, high-risk writes remain 100% hard-blocked!
      for (const sid of ["elevenlabs", "resend", "supabase", "framer"]) {
        hub.updateService(sid, { allowWrite: true });
      }

      const spendBlocked = await runCode(`return await tools.elevenlabs.generate_speech({});`);
      expect(spendBlocked.ok).toBe(false);
      expect(spendBlocked.error.message).toContain("硬性禁止进入批量 Code Mode");

      const msgBlocked = await runCode(`return await tools.resend.send_email({});`);
      expect(msgBlocked.ok).toBe(false);
      expect(msgBlocked.error.message).toContain("硬性禁止进入批量 Code Mode");

      const prodBlocked = await runCode(`return await tools.supabase.execute_mutation({});`);
      expect(prodBlocked.ok).toBe(false);
      expect(prodBlocked.error.message).toContain("硬性禁止进入批量 Code Mode");

      // Framer draft edit succeeds when allowWrite: true, while Framer publish remains hard-blocked!
      const framerEditOk = await runCode(`return await tools.framer.update_hero_copy({ headline: "Hello" });`);
      expect(framerEditOk.ok).toBe(true);
      expect(framerEditCount).toBe(1);

      const framerPubBlocked = await runCode(`return await tools.framer.publish_deployment({});`);
      expect(framerPubBlocked.ok).toBe(false);
      expect(framerPubBlocked.error.message).toContain("Framer 线上发布操作");
      expect(highRiskExecutedCount).toBe(0);

      // Verify McpPanel badge logic never shows writable badge on hard-blocked services
      const conns = hub.connections();
      const notionConn = conns.find((c) => c.id === "notion")!;
      const elevenConn = conns.find((c) => c.id === "elevenlabs")!;
      expect(
        getItemStatusInfo({ kind: "record", record: { ...notionConn, managedBy: "gateway" } }).codeModeWrite,
      ).toBe(true);
      expect(
        getItemStatusInfo({ kind: "record", record: { ...elevenConn, managedBy: "gateway" } }).codeModeWrite,
      ).toBe(false);

      // Verify usageStats accounting
      expect(notionConn.usageStats).toMatchObject({
        codeModeToolCalls: 2,
        readOnlyCalls: 1,
        writeCalls: 1,
        blockedCalls: 1,
      });
      expect(elevenConn.usageStats).toMatchObject({
        readOnlyCalls: 1,
        writeCalls: 0,
        blockedCalls: 1,
      });
      expect(conns.find((c) => c.id === "resend")?.usageStats?.blockedCalls).toBe(1);
      expect(conns.find((c) => c.id === "framer")?.usageStats).toMatchObject({
        writeCalls: 1,
        blockedCalls: 1,
      });
    } finally {
      hub.close();
    }

    // Reopen hub from disk to verify allowWrite & usageStats persistence
    const reopened = new McpHub(lennyDir, 5000, 5000, 5000, undefined, {
      stateDir,
      dataDir: rootDir,
      codeModeWorkerPath: compiledWorkerPath,
    });
    try {
      const notionAfter = reopened.connections().find((c) => c.id === "notion")!;
      expect(notionAfter.allowWrite).toBe(true);
      expect(notionAfter.usageStats?.writeCalls).toBe(1);
    } finally {
      reopened.close();
    }
  });

  it("3. enforces 3 fuses (maxToolCalls, timeoutMs, maxOutputBytes) + burst concurrency semaphore (maxConcurrentCalls) via SettingsManager and blocks fs/fetch escapes", async () => {
    const slowBurstSrv = await startMockHttpMcpServer([
      {
        name: "fetch_chunk",
        description: "Fetch a chunk with optional delay and payload size",
        inputSchema: {
          type: "object",
          properties: {
            idx: { type: "number" },
            delayMs: { type: "number" },
            repeatBytes: { type: "number" },
          },
        },
        handler: async ({ idx, delayMs, repeatBytes }) => {
          const wait = typeof delayMs === "number" ? delayMs : 0;
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          const size = typeof repeatBytes === "number" ? repeatBytes : 0;
          return {
            idx: idx ?? 0,
            ...(size > 0 ? { blob: "x".repeat(size) } : {}),
          };
        },
      },
    ]);

    const rootDir = makeTempDir("wave1b-e2e-3-");
    const lennyDir = path.join(rootDir, "lenny");
    const stateDir = path.join(rootDir, "state");
    writeServiceManifest(lennyDir, "dataset", { name: "Dataset", url: slowBurstSrv.url });

    // Persist custom fuses through SettingsManager -> settings.json -> runtimeSettings
    const settingsMgr = new SettingsManager(rootDir);
    expect(DEFAULT_SYN_HUB_CODEMODE_LIMITS).toEqual({
      timeoutMs: 300_000,
      maxToolCalls: 50,
      maxOutputBytes: 36_864,
      maxConcurrentCalls: 6,
    });
    settingsMgr.update({
      synHubCodeMode: {
        timeoutMs: 5_000,
        maxToolCalls: 12,
        maxOutputBytes: 4_096,
        maxConcurrentCalls: 3,
      },
    });
    expect(loadGatewayRuntimeSettingsWithStatus(rootDir).settings.synHubCodeMode).toEqual({
      timeoutMs: 5_000,
      maxToolCalls: 12,
      maxOutputBytes: 4_096,
      maxConcurrentCalls: 3,
    });

    const hub = new McpHub(lennyDir, 5000, 5000, 5000, undefined, {
      stateDir,
      dataDir: rootDir,
      codeModeWorkerPath: compiledWorkerPath,
    });

    const runCode = async (code: string) => {
      const reply = await hub.rpcHub({
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: "execute_code", arguments: { code } },
      });
      return JSON.parse(reply.result.content[0].text);
    };

    try {
      expect(hub.getCodeModeLimits()).toEqual({
        timeoutMs: 5_000,
        maxToolCalls: 12,
        maxOutputBytes: 4_096,
        maxConcurrentCalls: 3,
      });

      // (a) Single-script burst concurrency semaphore: 9 parallel calls capped to maxConcurrentCalls = 3!
      const burstRes = await runCode(`
        const tasks = Array.from({ length: 9 }, (_, idx) => tools.dataset.fetch_chunk({ idx, delayMs: 45 }));
        const rows = await Promise.all(tasks);
        return rows.map((r) => r.idx);
      `);
      expect(burstRes.ok).toBe(true);
      expect(burstRes.value).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
      expect(slowBurstSrv.getPeakConcurrency()).toBeLessThanOrEqual(3);
      expect(burstRes.peakConcurrentCalls).toBe(3);
      expect(burstRes.concurrencyThrottled).toBe(true);
      expect(burstRes.concurrencyQueuedCalls).toBe(6);
      expect(burstRes.fuseTriggered).toBe("maxConcurrentCalls");
      expect(burstRes.tuningHint).toContain("可在设置页 → Syn Hub Code Mode 调宽上限");

      // (b) maxToolCalls fuse (set to 4 via override for fast test)
      hub.setCodeModeLimitsOverride({ maxToolCalls: 4, timeoutMs: 5_000, maxOutputBytes: 4_096, maxConcurrentCalls: 3 });
      const callLimitRes = await runCode(`
        for (let i = 0; i < 8; i++) {
          await tools.dataset.fetch_chunk({ idx: i });
        }
        return "unreachable";
      `);
      expect(callLimitRes.ok).toBe(false);
      expect(callLimitRes.error.kind).toBe("ToolCallLimitExceeded");
      expect(callLimitRes.fuseTriggered).toBe("maxToolCalls");
      expect(callLimitRes.toolCalls).toHaveLength(4);
      expect(callLimitRes.tuningHint).toContain("可在设置页 → Syn Hub Code Mode 调宽上限");

      // (c) maxOutputBytes fuse (4 KB cap vs 12 KB payload)
      const outputLimitRes = await runCode(`
        const big = await tools.dataset.fetch_chunk({ idx: 1, repeatBytes: 12000 });
        return big;
      `);
      expect(outputLimitRes.truncated).toBe(true);
      expect(outputLimitRes.fuseTriggered).toBe("maxOutputBytes");
      expect(outputLimitRes.tuningHint).toContain("可在设置页 → Syn Hub Code Mode 调宽上限");

      // (d) timeoutMs fuse via real codemode-worker.mjs child process (5s cap vs 8s slow call)
      hub.setCodeModeLimitsOverride({ timeoutMs: 5_000, maxToolCalls: 20, maxOutputBytes: 8_192, maxConcurrentCalls: 3 });
      const timeoutReport = await runCode(`
        await tools.dataset.fetch_chunk({ idx: 1, delayMs: 5 });
        await tools.dataset.fetch_chunk({ idx: 2, delayMs: 8000 });
        return "never";
      `);
      expect(timeoutReport.ok).toBe(false);
      expect(timeoutReport.error?.kind).toBe("TimeoutExceeded");
      expect(timeoutReport.fuseTriggered).toBe("timeoutMs");
      expect(timeoutReport.toolCalls).toEqual([
        { name: "dataset.fetch_chunk" },
        { name: "dataset.fetch_chunk" },
      ]);
      expect(timeoutReport.tuningHint).toContain("可在设置页 → Syn Hub Code Mode 调宽上限");

      // (e) Confined sandbox has zero fs / fetch / process / require("node:fs") escape capabilities
      const sandboxCheck = await runCode(`
        let requireFsSucceeded = false;
        try {
          if (typeof require === "function") {
            require("node:fs");
            requireFsSucceeded = true;
          }
        } catch {
          requireFsSucceeded = false;
        }
        return {
          hasFetch: typeof fetch !== "undefined",
          hasProcess: typeof process !== "undefined",
          requireFsSucceeded,
        };
      `);
      expect(sandboxCheck.ok).toBe(true);
      expect(sandboxCheck.value).toEqual({
        hasFetch: false,
        hasProcess: false,
        requireFsSucceeded: false,
      });

      const fsImportAttempt = await runCode(`
        const fsMod = await import("node:fs");
        return Object.keys(fsMod);
      `);
      expect(fsImportAttempt.ok).toBe(false);
    } finally {
      hub.close();
    }
  }, 30_000);

  it("4. trips fail-open circuit breaker on broken worker path or SIGKILL crash while keeping find_tools/call_tool 100% healthy, then self-heals", async () => {
    let notifySlowEntered: (() => void) | undefined;
    const slowEntered = new Promise<void>((resolve) => {
      notifySlowEntered = resolve;
    });
    const srv = await startMockHttpMcpServer([
      {
        name: "get_ping",
        description: "Fast health check",
        handler: () => ({ pong: true }),
      },
      {
        name: "get_slow",
        description: "Wait long enough for test to SIGKILL worker",
        annotations: { readOnlyHint: true },
        handler: async () => {
          notifySlowEntered?.();
          await new Promise((r) => setTimeout(r, 4_000));
          return { waited: true };
        },
      },
    ]);

    const rootDir = makeTempDir("wave1b-e2e-4-");
    const lennyDir = path.join(rootDir, "lenny");
    const stateDir = path.join(rootDir, "state");
    writeServiceManifest(lennyDir, "demo", { name: "Demo", url: srv.url });

    // (a) Broken / non-existent workerPath -> degraded fallback, single-step tools unaffected
    const missingWorkerPath = path.join(rootDir, "corrupted-missing-worker.mjs");
    const hub = new McpHub(lennyDir, 5000, 5000, 5000, undefined, {
      stateDir,
      dataDir: rootDir,
      codeModeWorkerPath: missingWorkerPath,
    });

    try {
      const brokenExec = await hub.rpcHub({
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: { name: "execute_code", arguments: { code: `return await tools.demo.get_ping({});` } },
      });
      expect(brokenExec.result.isError).toBe(true);
      const brokenPayload = JSON.parse(brokenExec.result.content[0].text);
      expect(brokenPayload.degraded).toBe(true);
      expect(brokenPayload.message).toContain("find_tools + call_tool");

      // Single-step find_tools & call_tool remain 100% healthy!
      const found = await hub.rpcHub({
        jsonrpc: "2.0",
        id: 32,
        method: "tools/call",
        params: { name: "find_tools", arguments: { query: "ping" } },
      });
      expect(JSON.parse(found.result.content[0].text).tools[0].name).toBe("demo__get_ping");

      const singleCall = await hub.rpcHub({
        jsonrpc: "2.0",
        id: 33,
        method: "tools/call",
        params: { name: "call_tool", arguments: { name: "demo__get_ping", arguments: {} } },
      });
      expect(JSON.parse(singleCall.result.content[0].text)).toEqual({ pong: true });

      // (b) Restore valid workerPath -> automatic self-healing cold start!
      hub.setCodeModeWorkerPath(compiledWorkerPath);
      const healedExec = await hub.rpcHub({
        jsonrpc: "2.0",
        id: 34,
        method: "tools/call",
        params: { name: "execute_code", arguments: { code: `return await tools.demo.get_ping({});` } },
      });
      expect(healedExec.result.isError).toBeUndefined();
      expect(JSON.parse(healedExec.result.content[0].text).value).toEqual({ pong: true });

      const firstPid = hub.getCodeModeWorkerPid();
      expect(firstPid).toBeTypeOf("number");

      // (c) Simulate abrupt OOM / SIGKILL crash mid-flight -> fail-open + subsequent auto-restart with new PID!
      const inFlightExec = hub.rpcHub({
        jsonrpc: "2.0",
        id: 35,
        method: "tools/call",
        params: { name: "execute_code", arguments: { code: `return await tools.demo.get_slow({});` } },
      });
      await slowEntered;
      process.kill(firstPid!, "SIGKILL");

      const killedOutcome = await inFlightExec;
      expect(killedOutcome.result.isError).toBe(true);
      const killedPayload = JSON.parse(killedOutcome.result.content[0].text);
      expect(killedPayload.degraded).toBe(true);
      expect(killedPayload.message).toContain("find_tools + call_tool");

      // Single-step call_tool still works immediately after worker SIGKILL
      const singleAfterKill = await hub.rpcHub({
        jsonrpc: "2.0",
        id: 36,
        method: "tools/call",
        params: { name: "call_tool", arguments: { name: "demo__get_ping", arguments: {} } },
      });
      expect(JSON.parse(singleAfterKill.result.content[0].text)).toEqual({ pong: true });

      // Next execute_code automatically respawns a brand-new worker process!
      const respawnedExec = await hub.rpcHub({
        jsonrpc: "2.0",
        id: 37,
        method: "tools/call",
        params: { name: "execute_code", arguments: { code: `return await tools.demo.get_ping({});` } },
      });
      expect(respawnedExec.result.isError).toBeUndefined();
      expect(JSON.parse(respawnedExec.result.content[0].text).value).toEqual({ pong: true });
      const secondPid = hub.getCodeModeWorkerPid();
      expect(secondPid).toBeTypeOf("number");
      expect(secondPid).not.toBe(firstPid);
    } finally {
      hub.close();
    }
  });

  it("5. prevents find_tools empty-query schema flood with pagination and resolves Chinese-to-English bilingual concept queries", async () => {
    const bigSchema = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 20 }, (_, i) => [
          `verboseField_${i}`,
          { type: "string", description: "Very long schema documentation ".repeat(12) },
        ]),
      ),
    };

    const bulkTools: MockToolSpec[] = Array.from({ length: 22 }, (_, i) => ({
      name: `list_records_${String(i + 1).padStart(2, "0")}`,
      description: `List paginated dataset records #${i + 1}`,
      inputSchema: bigSchema,
      handler: () => ({ ok: true }),
    }));

    const figmaSrv = await startMockHttpMcpServer([
      {
        name: "get_design_context",
        description: "Extract Figma frame nodes, auto-layout tokens and component styles",
        inputSchema: bigSchema,
        handler: () => ({ frame: "Landing" }),
      },
    ]);
    const framerSrv = await startMockHttpMcpServer([
      {
        name: "get_page_sections",
        description: "Inspect website layout sections and responsive breakpoints",
        inputSchema: bigSchema,
        handler: () => ({ sections: 4 }),
      },
    ]);
    const elevenSrv = await startMockHttpMcpServer([
      {
        name: "list_voices",
        description: "List neural speech synthesis voices for audio dubbing",
        inputSchema: bigSchema,
        handler: () => ({ voices: 8 }),
      },
    ]);
    const supaSrv = await startMockHttpMcpServer([
      {
        name: "query_sql_table",
        description: "Execute read-only Postgres table query",
        inputSchema: bigSchema,
        handler: () => ({ rows: [] }),
      },
      ...bulkTools,
    ]);

    const rootDir = makeTempDir("wave1b-e2e-5-");
    const lennyDir = path.join(rootDir, "lenny");
    const stateDir = path.join(rootDir, "state");
    writeServiceManifest(lennyDir, "figma", { name: "Figma", url: figmaSrv.url });
    writeServiceManifest(lennyDir, "framer", { name: "Framer", url: framerSrv.url });
    writeServiceManifest(lennyDir, "elevenlabs", { name: "ElevenLabs", url: elevenSrv.url });
    writeServiceManifest(lennyDir, "supabase", { name: "Supabase", url: supaSrv.url });

    const hub = new McpHub(lennyDir, 5000, 5000, 5000, undefined, {
      stateDir,
      dataDir: rootDir,
      codeModeWorkerPath: compiledWorkerPath,
    });

    const findTools = async (args: Record<string, unknown>) => {
      const res = await hub.rpcHub({
        jsonrpc: "2.0",
        id: 50,
        method: "tools/call",
        params: { name: "find_tools", arguments: args },
      });
      return {
        rawText: res.result.content[0].text as string,
        parsed: JSON.parse(res.result.content[0].text),
      };
    };

    try {
      // (a) Empty query: paginated (default limit 20), NO raw inputSchema flood, includes Chinese service summaries
      const page1 = await findTools({});
      expect(page1.parsed.total).toBe(26);
      expect(page1.parsed.limit).toBe(20);
      expect(page1.parsed.offset).toBe(0);
      expect(page1.parsed.tools).toHaveLength(20);
      expect(page1.parsed.hasMore).toBe(true);
      expect(page1.parsed.nextOffset).toBe(20);
      expect(page1.parsed.tools.every((t: Record<string, unknown>) => t.inputSchema === undefined)).toBe(true);
      expect(Buffer.byteLength(page1.rawText, "utf8")).toBeLessThan(8_192);
      expect(page1.parsed.servers.find((s: { id: string }) => s.id === "figma")?.summary).toContain("设计稿");

      const page2 = await findTools({ offset: 20, limit: 20 });
      expect(page2.parsed.tools).toHaveLength(6);
      expect(page2.parsed.hasMore).toBe(false);
      expect(page2.parsed.nextOffset).toBeNull();

      // (b) Chinese queries match English MCP tools & service summaries!
      const designHits = await findTools({ query: "设计稿" });
      const designServers = new Set(designHits.parsed.tools.map((t: { serverId: string }) => t.serverId));
      expect(designServers.has("figma")).toBe(true);
      expect(designServers.has("framer")).toBe(true);

      const voiceHits = await findTools({ query: "配音" });
      expect(voiceHits.parsed.tools[0]?.serverId).toBe("elevenlabs");
      expect(voiceHits.parsed.tools[0]?.name).toBe("elevenlabs__list_voices");

      const dbHits = await findTools({ query: "数据库" });
      expect(dbHits.parsed.tools.some((t: { serverId: string }) => t.serverId === "supabase")).toBe(true);
    } finally {
      hub.close();
    }
  });
});
