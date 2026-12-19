import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { McpHub } from "../src/account-gateway/mcpHub";
import { SynHubLocalBridge } from "../src/account-gateway/synHubLocalBridge";
import { buildOpeningToolCheatSheet } from "../src/kernel/agent/toolCheatSheet";
import { CapabilityRegistry, type CapabilityDefinition } from "../src/kernel/capabilityRegistry";
import { registerFleetUpgradeCapabilities } from "../src/kernel/upgrade/fleetOrchestrator";
import { CORE_MCP_TOOL_NAMES, formatFallbackMcpTools, listMcpTools } from "../src/mcp/synMcpServer";
import { SHARED_CAPABILITY_SPEC_MAP } from "../src/shared/capabilitySpecs";
import { classifyToolForCodeMode } from "../src/shared/contracts/synHubCodeMode";
import type { ThreadRecord } from "../src/shared/protocol";
import { fixture } from "./kernelFixture";

const tempDirs: string[] = [];
const httpServers: http.Server[] = [];
let compiledWorkerDir = "";
let compiledWorkerPath = "";

function makeTempDir(prefix = "v038-pkg4-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeAll(() => {
  const distCandidate = path.resolve(process.cwd(), "dist/main/codemode-worker.mjs");
  const entryPath = path.resolve(process.cwd(), "src/account-gateway/codemodeWorker.ts");
  const contractPath = path.resolve(process.cwd(), "src/shared/contracts/synHubCodeMode.ts");
  const newestSrcMtime = Math.max(fs.statSync(entryPath).mtimeMs, fs.statSync(contractPath).mtimeMs);
  if (
    fs.existsSync(distCandidate) &&
    fs.statSync(distCandidate).size > 50_000 &&
    fs.statSync(distCandidate).mtimeMs >= newestSrcMtime
  ) {
    compiledWorkerPath = distCandidate;
    return;
  }
  compiledWorkerDir = fs.mkdtempSync(path.join(os.tmpdir(), "v038-pkg4-worker-"));
  const outSubDir = path.join(compiledWorkerDir, "out");
  const cfgPath = path.join(compiledWorkerDir, "tsdown.worker.mjs");
  const tsdownImport = path.resolve(process.cwd(), "node_modules/tsdown/dist/index.mjs");
  fs.writeFileSync(
    cfgPath,
    [
      `import { defineConfig } from ${JSON.stringify(tsdownImport)};`,
      `export default defineConfig({`,
      `  outDir: ${JSON.stringify(outSubDir)}, clean: false, platform: "node", format: "esm", target: "node24",`,
      `  dts: false, fixedExtension: true, outputOptions: { codeSplitting: false },`,
      `  deps: { onlyBundle: ["@opencode/codemode", "psychoscript", "effect", "acorn", "zod"], alwaysBundle: ["@opencode/codemode", "psychoscript", "effect", "acorn", "zod"] },`,
      `  entry: { "codemode-worker": ${JSON.stringify(entryPath)} },`,
      `});`,
    ].join("\n"),
  );
  execFileSync("npx", ["tsdown", "--config", cfgPath], { cwd: process.cwd(), stdio: "pipe" });
  compiledWorkerPath = path.join(outSubDir, "codemode-worker.mjs");
  expect(fs.existsSync(compiledWorkerPath)).toBe(true);
}, 60_000);

afterEach(async () => {
  while (httpServers.length > 0) {
    const srv = httpServers.pop()!;
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  if (compiledWorkerDir) {
    fs.rmSync(compiledWorkerDir, { recursive: true, force: true });
  }
});

describe("Syn v0.3.8 Pack 4: browser direct MCP exposure & Code Mode dynamic write guard (#08)", () => {
  it("1. exposes browser_inspect & browser_act in online & offline syn MCP tools/list with full schemas, while keeping them excluded from syn-hub syn-local bridge", async () => {
    const token = "pkg4-live-kernel-token";
    const f = await fixture({ authToken: token });

    // Shared offline spec presence & metadata
    expect(SHARED_CAPABILITY_SPEC_MAP.get("browser_inspect")).toMatchObject({
      id: "browser_inspect",
      moduleId: "governance",
      permission: "normal",
      mutating: false,
      workbench: false,
    });
    expect(SHARED_CAPABILITY_SPEC_MAP.get("browser_act")).toMatchObject({
      id: "browser_act",
      moduleId: "governance",
      permission: "normal",
      mutating: true,
      workbench: false,
    });

    // Online `syn` MCP tools/list against real kernel
    const onlineTools = await listMcpTools(async () => ({ client: f.client, url: f.url, local: true }));
    expect(onlineTools.map((t) => t.name).sort()).toEqual([...CORE_MCP_TOOL_NAMES].sort());
    const onlineInspect = onlineTools.find((t) => t.name === "browser_inspect");
    const onlineAct = onlineTools.find((t) => t.name === "browser_act");
    expect(onlineInspect).toMatchObject({
      name: "browser_inspect",
      moduleId: "governance",
      permission: "normal",
      mutating: false,
      annotations: { readOnlyHint: true, destructiveHint: false },
    });
    expect((onlineInspect?.inputSchema as { properties?: Record<string, unknown> }).properties).toMatchObject({
      spaceId: expect.any(Object),
      mode: expect.any(Object),
      sinceSnapshotId: expect.any(Object),
      includeScreenshot: expect.any(Object),
      maxElements: expect.any(Object),
      targetClientId: expect.any(Object),
    });
    expect(onlineAct).toMatchObject({
      name: "browser_act",
      moduleId: "governance",
      permission: "normal",
      mutating: true,
      annotations: { readOnlyHint: false, destructiveHint: false },
    });
    // 旧预期：browser_act.inputSchema 仅支持单路，required 强含 ["steps"]；
    // 新预期（#browser-native L316 steps/tasks 二选一 + R2-B04 $defs.BrowserActionStep 复用）：
    // required 不再强制包含 "steps"，properties 同时含 steps 与 tasks，且二者 items 均通过 $ref 指向 $defs.BrowserActionStep。
    const onlineActSchema = onlineAct?.inputSchema as {
      required?: string[];
      properties?: Record<string, unknown>;
      $defs?: Record<string, unknown>;
    };
    expect(onlineActSchema.required ?? []).not.toContain("steps");
    expect(onlineActSchema).toMatchObject({
      properties: expect.objectContaining({
        spaceId: expect.any(Object),
        steps: expect.objectContaining({
          items: expect.objectContaining({ $ref: "#/$defs/BrowserActionStep" }),
        }),
        tasks: expect.objectContaining({
          items: expect.objectContaining({
            properties: expect.objectContaining({
              steps: expect.objectContaining({
                items: expect.objectContaining({ $ref: "#/$defs/BrowserActionStep" }),
              }),
            }),
          }),
        }),
        returnDiff: expect.any(Object),
        targetClientId: expect.any(Object),
      }),
      $defs: expect.objectContaining({
        BrowserActionStep: expect.any(Object),
      }),
    });

    // Offline fallback `syn` MCP tools/list
    const offlineTools = await listMcpTools(async () => {
      throw new Error("kernel unreachable");
    });
    expect(offlineTools.map((t) => t.name).sort()).toEqual([...CORE_MCP_TOOL_NAMES].sort());
    const offlineInspect = offlineTools.find((t) => t.name === "browser_inspect");
    const offlineAct = offlineTools.find((t) => t.name === "browser_act");
    expect(offlineInspect).toMatchObject({
      name: "browser_inspect",
      moduleId: "governance",
      permission: "normal",
      mutating: false,
      annotations: { readOnlyHint: true, destructiveHint: false },
    });
    expect((offlineInspect?.inputSchema as { properties?: Record<string, unknown> }).properties).toMatchObject({
      spaceId: expect.any(Object),
      mode: expect.any(Object),
      sinceSnapshotId: expect.any(Object),
      includeScreenshot: expect.any(Object),
      maxElements: expect.any(Object),
      targetClientId: expect.any(Object),
    });
    expect(offlineAct).toMatchObject({
      name: "browser_act",
      moduleId: "governance",
      permission: "normal",
      mutating: true,
      annotations: { readOnlyHint: false, destructiveHint: false },
    });
    // 旧预期：离线 fallback browser_act.inputSchema.required 强含 ["steps"]；
    // 新预期（#browser-native L316 + R2-B04）：与在线目录一致，支持 steps/tasks 二选一并复用 $defs.BrowserActionStep。
    const offlineActSchema = offlineAct?.inputSchema as {
      required?: string[];
      properties?: Record<string, unknown>;
      $defs?: Record<string, unknown>;
    };
    expect(offlineActSchema.required ?? []).not.toContain("steps");
    expect(offlineActSchema).toMatchObject({
      properties: expect.objectContaining({
        spaceId: expect.any(Object),
        steps: expect.objectContaining({
          items: expect.objectContaining({ $ref: "#/$defs/BrowserActionStep" }),
        }),
        tasks: expect.objectContaining({
          items: expect.objectContaining({
            properties: expect.objectContaining({
              steps: expect.objectContaining({
                items: expect.objectContaining({ $ref: "#/$defs/BrowserActionStep" }),
              }),
            }),
          }),
        }),
        returnDiff: expect.any(Object),
        targetClientId: expect.any(Object),
      }),
      $defs: expect.objectContaining({
        BrowserActionStep: expect.any(Object),
      }),
    });

    // Full fallback catalog includes browser tools once without duplicates
    const fallbackNames = formatFallbackMcpTools().map((t) => t.name);
    expect(fallbackNames.filter((n) => n === "browser_inspect")).toHaveLength(1);
    expect(fallbackNames.filter((n) => n === "browser_act")).toHaveLength(1);

    // syn-hub syn-local bridge against real kernel does NOT duplicate browser_inspect / browser_act
    const bridge = new SynHubLocalBridge({
      kernelBaseUrl: f.url,
      kernelAuthToken: token,
    });
    const bridgedTools = await bridge.listTools();
    const bridgedNames = bridgedTools.map((t) => String(t.name));
    expect(bridgedNames).toContain("syn-local__kb_search");
    expect(bridgedNames).not.toContain("syn-local__browser_inspect");
    expect(bridgedNames).not.toContain("syn-local__browser_act");

    const blockedInspect = await bridge.invokeTool("browser_inspect", {});
    expect(blockedInspect).toMatchObject({ ok: false });
    const blockedAct = await bridge.invokeTool("browser_act", { steps: [{ type: "reload" }] });
    expect(blockedAct).toMatchObject({ ok: false });
  });

  it("2. guarantees every direct core tool advertised in toolCheatSheet exists in CORE_MCP_TOOL_NAMES and offline/online MCP list", async () => {
    const dir = makeTempDir("v038-pkg4-sheet-");
    const fakeThread: ThreadRecord = {
      threadId: "th-pkg4-sheet",
      projectId: "proj-pkg4",
      entryId: "agy",
      title: "Cheat Sheet Parity",
      status: "idle",
      archived: false,
      originKind: "user",
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
      lastActivityAt: "2026-12-15T00:00:00.000Z",
      queuedCount: 0,
      effectivePermissionMode: "auto",
    };
    const sheet = await buildOpeningToolCheatSheet({
      host: {
        dir,
        meta: { read: () => ({ threads: {} }) } as never,
        servers: [{ name: "syn" }],
        getMcpProvider: () => () => [{ name: "syn-hub", url: "http://127.0.0.1:3450/mcp/hub" }],
      },
      thread: fakeThread,
      entry: { id: "agy", capabilities: { mcp: true, nativeCompact: false, loadSession: true, cancel: true } },
      gatewayConnections: [],
    });

    expect(sheet).toBeTruthy();
    const coreLine = sheet!.split("\n").find((line) => line.includes("Syn 内置核心（`syn`）"));
    expect(coreLine, "toolCheatSheet must contain Syn 内置核心 line").toBeTruthy();

    const bodyAfterColon = coreLine!.split("：").slice(1).join("：");
    const advertisedCoreTools = [...bodyAfterColon.matchAll(/`([a-z0-9_]+)`/g)].map((m) => m[1]);
    expect(advertisedCoreTools.length).toBeGreaterThanOrEqual(5);
    expect(advertisedCoreTools).toContain("browser_inspect");
    expect(advertisedCoreTools).toContain("browser_act");

    const coreSet = new Set<string>(CORE_MCP_TOOL_NAMES);
    for (const toolName of advertisedCoreTools) {
      expect(coreSet.has(toolName), `toolCheatSheet advertises direct tool "${toolName}" missing from CORE_MCP_TOOL_NAMES`).toBe(true);
    }

    const offlineNames = new Set(
      (
        await listMcpTools(async () => {
          throw new Error("offline");
        })
      ).map((t) => t.name),
    );
    for (const toolName of advertisedCoreTools) {
      expect(offlineNames.has(toolName), `offline MCP list missing advertised direct tool "${toolName}"`).toBe(true);
    }
  });

  it("3. marks fleet_upgrade_check_feed & fleet_upgrade_plan statically mutating=true, blocks Code Mode readonly_auto admission, and preserves dynamic isMutating precision", async () => {
    const dir = makeTempDir("v038-pkg4-fleet-");
    const definitions: CapabilityDefinition[] = [];
    let checkFeedCalls = 0;
    let stageCalls = 0;

    registerFleetUpgradeCapabilities({
      dir,
      definitions,
      getBaseUrl: () => "http://127.0.0.1:18940",
      machine: {
        machineId: "m-local",
        displayName: "Local WSL",
        osKind: "wsl",
        hostname: "local-wsl",
      },
      nodeConfigs: () => [
        { nodeId: "local", label: "Local WSL", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true },
      ],
      nodeStatus: async () => ({
        localNodeId: "local",
        nodes: [
          {
            nodeId: "local",
            label: "Local WSL",
            baseUrl: "http://127.0.0.1:18940",
            isLocal: true,
            online: true,
            version: "0.3.8",
            osKind: "wsl",
          },
        ],
      }),
      checkReleaseFeed: async () => {
        checkFeedCalls += 1;
        return {
          ok: true,
          source: "local-mirror",
          resolvedHost: "local",
          currentVersion: "0.3.8",
          latestVersion: "0.3.8",
          hasUpdate: false,
          manifest: {
            version: "0.3.8",
            publishedAt: "2026-12-15T00:00:00.000Z",
            artifacts: {},
          },
        };
      },
      stageReleaseArtifacts: async () => {
        stageCalls += 1;
        return {
          ok: true,
          source: "local-mirror",
          resolvedHost: "local",
          version: "0.3.8",
          stagedDir: path.join(dir, "staged"),
          artifacts: {},
          missing: [],
          warnings: [],
        };
      },
    });

    const checkFeedDef = definitions.find((d) => d.id === "fleet_upgrade_check_feed")!;
    const planDef = definitions.find((d) => d.id === "fleet_upgrade_plan")!;
    const statusDef = definitions.find((d) => d.id === "fleet_upgrade_status")!;

    // Static declaration prevents Code Mode readonly_auto bypass
    expect(checkFeedDef.mutating).toBe(true);
    expect(planDef.mutating).toBe(true);
    // Existing fleet_upgrade_status behavior remains untouched
    expect(statusDef.mutating).toBe(false);

    // Dynamic isMutating callback precision is preserved
    expect(checkFeedDef.isMutating).toBeTypeOf("function");
    expect(checkFeedDef.isMutating!({})).toBe(false);
    expect(checkFeedDef.isMutating!({ stage: false })).toBe(false);
    expect(checkFeedDef.isMutating!({ stage: true })).toBe(true);

    expect(planDef.isMutating).toBeTypeOf("function");
    expect(planDef.isMutating!({})).toBe(false);
    expect(planDef.isMutating!({ targetVersion: "0.3.8", targetNodes: ["local"] })).toBe(false);
    expect(planDef.isMutating!({ fromReleaseFeed: true, stageFromFeed: false })).toBe(false);
    expect(planDef.isMutating!({ fromReleaseFeed: true })).toBe(true);
    expect(planDef.isMutating!({ fromReleaseFeed: true, stageFromFeed: true })).toBe(true);

    // Register into a real CapabilityRegistry on a read-only machine to verify dynamic isMutating runtime enforcement
    const roDir = makeTempDir("v038-pkg4-ro-");
    fs.writeFileSync(path.join(roDir, "machine.json"), JSON.stringify({ readOnlyMode: true }));
    const roRegistry = new CapabilityRegistry({ dataDir: roDir });
    for (const def of definitions) roRegistry.register(def);

    // Static descriptor exported by CapabilityRegistry.listCapabilities() reports mutating: true
    const exportedCaps = roRegistry.listCapabilities();
    expect(exportedCaps.find((c) => c.id === "fleet_upgrade_check_feed")?.mutating).toBe(true);
    expect(exportedCaps.find((c) => c.id === "fleet_upgrade_plan")?.mutating).toBe(true);

    // Dynamic isMutating still allows read-only calls on a readOnlyMode machine and blocks staging writes
    const roCheck = await roRegistry.invoke("fleet_upgrade_check_feed", { stage: false }, { caller: "cli" });
    expect(roCheck.result).toMatchObject({ latestVersion: "0.3.8" });
    expect(checkFeedCalls).toBe(1);
    expect(stageCalls).toBe(0);
    await expect(
      roRegistry.invoke("fleet_upgrade_check_feed", { stage: true }, { caller: "cli" }),
    ).rejects.toThrow(/只读|read-only|readonly/i);
    expect(stageCalls).toBe(0);

    const roPlan = await roRegistry.invoke(
      "fleet_upgrade_plan",
      { fromReleaseFeed: true, stageFromFeed: false, targetNodes: ["local"] },
      { caller: "cli" },
    );
    expect(roPlan.result).toMatchObject({ targetVersion: "0.3.8" });
    await expect(
      roRegistry.invoke("fleet_upgrade_plan", { fromReleaseFeed: true, stageFromFeed: true }, { caller: "cli" }),
    ).rejects.toThrow(/只读|read-only|readonly/i);

    // End-to-end SynHubLocalBridge + classifyToolForCodeMode + McpHub execute_code guard
    const rwRegistry = new CapabilityRegistry({ dataDir: dir });
    for (const def of definitions) rwRegistry.register(def);
    let kernelInvokeCount = 0;

    const kernelServer = http.createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer pkg4-token") {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (req.method === "GET" && req.url === "/api/capabilities") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rwRegistry.listCapabilities()));
        return;
      }
      const invokeMatch = /^\/api\/capabilities\/([^/]+)\/invoke$/.exec(req.url ?? "");
      if (req.method === "POST" && invokeMatch) {
        kernelInvokeCount += 1;
        const capId = decodeURIComponent(invokeMatch[1]);
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { input?: Record<string, unknown> };
        const result = await rwRegistry.invoke(capId, body.input ?? {}, { caller: "mcp" });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
        return;
      }
      res.writeHead(404).end();
    });
    kernelServer.listen(0, "127.0.0.1");
    await once(kernelServer, "listening");
    httpServers.push(kernelServer);
    const kernelBaseUrl = `http://127.0.0.1:${(kernelServer.address() as AddressInfo).port}`;

    // Verify SynHubLocalBridge maps both capabilities with readOnlyHint: false & _meta.mutating: true
    const bridge = new SynHubLocalBridge({ kernelBaseUrl, kernelAuthToken: "pkg4-token" });
    const bridged = await bridge.listTools();
    for (const capId of ["fleet_upgrade_check_feed", "fleet_upgrade_plan"] as const) {
      const toolRow = bridged.find((t) => t.name === `syn-local__${capId}`);
      expect(toolRow, `${capId} should appear in syn-local bridge`).toBeDefined();
      expect(toolRow?.annotations).toMatchObject({ readOnlyHint: false });
      expect(toolRow?._meta).toMatchObject({ mutating: true });

      const verdict = classifyToolForCodeMode({
        serviceId: "syn-local",
        bareToolName: capId,
        annotations: toolRow?.annotations as { readOnlyHint?: boolean; destructiveHint?: boolean },
        serviceAllowWrite: true,
      });
      expect(verdict, `${capId} must not enter readonly_auto`).toMatchObject({
        admitted: false,
        tier: "write_default_single_step",
        isReadOnly: false,
      });
    }

    // Verify full McpHub execute_code blocks both tools while single-step call_tool continues to work
    const hubRoot = makeTempDir("v038-pkg4-hub-");
    const hub = new McpHub(path.join(hubRoot, "lenny"), 5000, 5000, 5000, undefined, {
      stateDir: path.join(hubRoot, "state"),
      dataDir: hubRoot,
      kernelBaseUrl,
      kernelAuthToken: "pkg4-token",
      codeModeWorkerPath: compiledWorkerPath,
    });
    const callHub = async (id: number, name: string, args: Record<string, unknown>) =>
      JSON.parse(
        (await hub.rpcHub({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })).result
          .content[0].text,
      );

    try {
      const cmTools = await callHub(1, "find_tools", { server: "syn-local", codeModeOnly: true });
      const cmNames = cmTools.tools.map((t: { name: string }) => t.name);
      expect(cmNames).not.toContain("syn-local__fleet_upgrade_check_feed");
      expect(cmNames).not.toContain("syn-local__fleet_upgrade_plan");
      expect(cmNames).toContain("syn-local__fleet_upgrade_status");

      const blockedCheck = await callHub(2, "execute_code", {
        code: `return await tools["syn-local"].fleet_upgrade_check_feed({ stage: true });`,
      });
      expect(blockedCheck.ok).toBe(false);

      const blockedPlan = await callHub(3, "execute_code", {
        code: `return await tools["syn-local"].fleet_upgrade_plan({ fromReleaseFeed: true, stageFromFeed: true });`,
      });
      expect(blockedPlan.ok).toBe(false);
      expect(kernelInvokeCount).toBe(0);

      // Single-step call_tool remains functional
      const singleCheck = await callHub(4, "call_tool", {
        name: "syn-local__fleet_upgrade_check_feed",
        arguments: { stage: false },
      });
      expect(singleCheck).toMatchObject({ latestVersion: "0.3.8" });
      expect(kernelInvokeCount).toBe(1);
    } finally {
      hub.close();
    }
  });
});
