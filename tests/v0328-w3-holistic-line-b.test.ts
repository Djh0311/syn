import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { McpHub } from "../src/account-gateway/mcpHub";
import { invoke as cliInvoke, resolveDoctorTarget } from "../src/cli/workbench";
import { commitUnifiedConfig, readCommittedUnifiedConfig } from "../src/infra/config/unifiedConfigStore";
import { readLocalCallerToken } from "../src/infra/localCallerToken";
import { buildCapabilityCatalog } from "../src/kernel/capabilityCatalog";
import { fetchRemoteNodeCatalog } from "../src/kernel/capabilityCatalogRemote";
import {
  readPendingSharedToolOps,
  reconcilePendingSharedToolOps,
  recordPendingSharedToolRemoval,
} from "../src/kernel/harness/sharedToolFactBridge";
import { SHARED_FACTS_BEGIN_MARKER, SHARED_FACTS_END_MARKER } from "../src/kernel/harness/sharedFactSync";
import { parseCatalogQuery } from "../src/kernel/modules/routerCapabilities";
import {
  ensureMediaPubPreflightTool,
  MEDIA_PUB_PREFLIGHT_ORIGIN_KEY,
} from "../src/kernel/toolboxMediaPubRegistration";
import { forwardToolboxCapabilityToNode, resolveToolboxRemoteNode } from "../src/kernel/toolboxRemoteForward";
import { createDefaultUnifiedConfigDomains } from "../src/shared/contracts/unifiedConfig";
import { NodeTargetingError, resolveNodeTarget } from "../src/shared/nodeTargeting";
import * as P from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { fixture } from "./kernelFixture";
// @ts-expect-error ESM script module without .d.ts
import { runRegisterMediaPubPreflight } from "../scripts/register-media-pub-preflight.mjs";

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, bodyText: string) => void | Promise<void>,
) {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void Promise.resolve(handler(req, res, Buffer.concat(chunks).toString("utf8"))).catch((err) => {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(err) }));
      });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const close = () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  onTestFinished(close);
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close };
}

function createFakeMediaPubBin(dir: string, logFile: string): string {
  const binDir = path.join(dir, ".local", "bin");
  const repoDir = path.join(dir, "media-publisher", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const target = path.join(repoDir, "media-pub");
  const link = path.join(binDir, "media-pub");
  fs.writeFileSync(
    target,
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
if (args[0] === "preflight") {
  const jobIdx = args.indexOf("--job");
  const platIdx = args.indexOf("--platform");
  const jobId = jobIdx >= 0 ? args[jobIdx + 1] : null;
  const platform = platIdx >= 0 ? args[platIdx + 1] : null;
  if (jobId === "028" && platform === "douyin") {
    process.stdout.write(JSON.stringify({
      ok: true,
      read_only: true,
      check_mode: "preflight_readonly",
      job_id: "028",
      platform: "douyin",
      video_sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    }) + "\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ ok: false, read_only: true, job_id: jobId, platform, error: "unsupported job/platform" }) + "\\n");
  process.exit(2);
}
process.stdout.write(JSON.stringify({ ok: true, legacySubcmd: args[0] ?? "none" }) + "\\n");
`,
    { mode: 0o755 },
  );
  fs.chmodSync(target, 0o755);
  fs.symlinkSync(target, link);
  return link;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("v0.3.28 W3 Line B holistic fixes", () => {
  it("1. idempotently registers read-only media-pub preflight alongside 7 legacy tools, discovers bilingually across 2 nodes (catalog, syn-hub, CLI), and executes 028 preflight", async () => {
    const fakeHome = tempDir("w3-lineb-mediapub-home-");
    const callLog = path.join(fakeHome, "media-pub-invocations.jsonl");
    const mediaPubBin = createFakeMediaPubBin(fakeHome, callLog);

    // Node A: owning WSL node initialized with 7 desensitized legacy tools (3 legacy media-pub + 4 ordinary)
    const nodeA = await fixture();
    const healthA = await nodeA.client.health();
    commitUnifiedConfig(nodeA.dataDir, {
      machineId: healthA.machine.machineId,
      primaryWriterMachineId: healthA.machine.machineId,
      primaryWriterOnline: true,
      input: { baseRev: 0, domains: createDefaultUnifiedConfigDomains(), summary: "init baseline" },
    });
    const revBefore = readCommittedUnifiedConfig(nodeA.dataDir).current!.currentRev;

    const legacySpecs: P.CreateToolRequest[] = [
      { name: "发片环境体检", purpose: "检查隔离浏览器空间", kind: "oneshot", command: `${mediaPubBin} doctor --json`, cwd: fakeHome },
      { name: "发片待发队列", purpose: "查看电商发片队列", kind: "oneshot", command: `${mediaPubBin} intake-queue --list --json`, cwd: fakeHome },
      { name: "发片隔离登录页", purpose: "打开隔离空间登录页", kind: "oneshot", command: `${mediaPubBin} spaces open-login --json`, cwd: fakeHome },
      { name: "设备巡检", purpose: "只读巡检脚本", kind: "oneshot", command: "echo scan-ok", cwd: fakeHome },
      { name: "知识库索引", purpose: "重建索引", kind: "oneshot", command: "echo kb-ok", cwd: fakeHome },
      { name: "合规检查", purpose: "只读合规自检", kind: "oneshot", command: "echo verify-ok", cwd: fakeHome },
      { name: "日志摘要", purpose: "查看本机日志", kind: "oneshot", command: "echo logs-ok", cwd: fakeHome },
    ];
    const createdLegacy: P.ToolRecord[] = [];
    for (const spec of legacySpecs) {
      createdLegacy.push(await nodeA.client.createTool(spec));
    }
    expect((await nodeA.client.listTools())).toHaveLength(7);

    // Dry-run via CLI script first -> no writes
    const tokenA = readLocalCallerToken(nodeA.dataDir, "cli")!;
    const dryRunRes = await runRegisterMediaPubPreflight([
      "--url", nodeA.url,
      "--token", tokenA,
      "--media-pub-bin", mediaPubBin,
      "--dry-run",
      "--json",
    ]);
    expect(dryRunRes.result).toMatchObject({
      status: "would_create",
      originKey: MEDIA_PUB_PREFLIGHT_ORIGIN_KEY,
      preservedLegacyCount: 3,
    });
    expect(await nodeA.client.listTools()).toHaveLength(7);

    // Real registration via CLI script -> creates the single preflight tool
    const reg1 = await runRegisterMediaPubPreflight([
      "--url", nodeA.url,
      "--token", tokenA,
      "--media-pub-bin", mediaPubBin,
      "--json",
    ]);
    expect(reg1.result).toMatchObject({
      status: "created",
      originKey: MEDIA_PUB_PREFLIGHT_ORIGIN_KEY,
      preservedLegacyCount: 3,
    });

    // Repeat registration via CLI script AND via ensureMediaPubPreflightTool -> strictly idempotent ("unchanged")
    const reg2 = await runRegisterMediaPubPreflight([
      "--url", nodeA.url,
      "--token", tokenA,
      "--media-pub-bin", mediaPubBin,
      "--json",
    ]);
    expect(reg2.result).toMatchObject({ status: "unchanged", toolId: reg1.result.toolId, preservedLegacyCount: 3 });

    const reg3 = await ensureMediaPubPreflightTool(
      {
        list: () => nodeA.client.listTools(),
        create: (req) => nodeA.client.createTool(req),
        update: (id, req) => nodeA.client.updateTool(id, req),
      },
      { mediaPubBin },
    );
    expect(reg3.status).toBe("unchanged");
    expect(reg3.tool?.toolId).toBe(reg1.result.toolId);

    // Missing binary skips cleanly
    const missingRes = await ensureMediaPubPreflightTool(
      {
        list: () => nodeA.client.listTools(),
        create: (req) => nodeA.client.createTool(req),
        update: (id, req) => nodeA.client.updateTool(id, req),
      },
      { mediaPubBin: path.join(fakeHome, "does-not-exist", "media-pub") },
    );
    expect(missingRes.status).toBe("skipped_missing_binary");

    // Verify all 7 legacy tools are 100% untouched and unified config was NOT mutated
    const allToolsA = await nodeA.client.listTools();
    expect(allToolsA).toHaveLength(8);
    expect(allToolsA.filter((t) => t.originKey === MEDIA_PUB_PREFLIGHT_ORIGIN_KEY)).toHaveLength(1);
    for (const orig of createdLegacy) {
      const current = allToolsA.find((t) => t.toolId === orig.toolId);
      expect(current).toBeDefined();
      expect(current?.name).toBe(orig.name);
      expect(current?.command).toBe(orig.command);
      expect(current?.actionSchema ?? null).toBeNull();
    }
    expect(readCommittedUnifiedConfig(nodeA.dataDir).current!.currentRev).toBe(revBefore);

    // Strict input validation rejects shell metacharacters, path traversal, invalid platform, missing platform, extra args
    const preflightToolId = reg1.result.toolId as string;
    for (const badArgs of [
      { job_id: "028; touch /tmp/pwn", platform: "douyin" },
      { job_id: "../028", platform: "douyin" },
      { job_id: "--force", platform: "douyin" },
      { job_id: "028", platform: "bilibili" },
      { job_id: "028" },
      { job_id: "028", platform: "douyin", force: true },
    ]) {
      await expect(
        nodeA.client.invokeCapability("run_tool", { toolId: preflightToolId, action: "preflight", args: badArgs }),
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(fs.existsSync(callLog)).toBe(false);

    // Node B (Mac) paired to Node A, hosting an unrelated project
    const nodeB = await fixture();
    const unrelatedProjDir = tempDir("w3-lineb-unrelated-proj-");
    await nodeB.client.createProject({ name: "UnrelatedMacProject", cwd: unrelatedProjDir });
    const peerTokenForA = readLocalCallerToken(nodeA.dataDir, "mcp")!;
    await nodeB.client.saveNodes([
      { nodeId: "node-wsl-owner", label: "WSL发片归属机", baseUrl: nodeA.url, isLocal: false, token: peerTokenForA },
    ]);

    // (a) Direct catalog query on Node B OMITTING includeRemoteNodes finds the unique preflight tool in ZH & EN
    for (const q of ["发片 预检", "media-pub preflight", "抖音 预检"]) {
      const cat = await nodeB.client.listCapabilityCatalog({ query: q });
      const hits = cat.items.filter((item) => item.originKey === MEDIA_PUB_PREFLIGHT_ORIGIN_KEY);
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({
        node: "node-wsl-owner",
        toolKey: preflightToolId,
        invokeCapabilityId: "run_tool",
        mutating: false,
      });
    }

    // (b) syn-hub (McpHub find_tools + call_tool) on Node B finds and executes 028 read-only preflight on Node A
    const hubDir = tempDir("w3-lineb-hub-");
    const hub = new McpHub(hubDir, 4000, 4000, 3000, undefined, {
      stateDir: path.join(hubDir, "state"),
      configHome: hubDir,
      kernelBaseUrl: nodeB.url,
      kernelAuthToken: readLocalCallerToken(nodeB.dataDir, "mcp")!,
    });
    onTestFinished(() => hub.close());

    for (const q of ["发片 预检", "media-pub preflight", "小红书 预检"]) {
      const findReply = await hub.rpcHub({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "find_tools", arguments: { query: q } },
      });
      const parsed = JSON.parse(String(findReply.result.content[0].text)) as { tools: Array<Record<string, unknown>> };
      const card = parsed.tools.find((t) => t.entryType === "toolbox" && t.toolId === preflightToolId);
      expect(card).toMatchObject({
        entryType: "toolbox",
        name: "syn-local__run_tool",
        targetNode: "node-wsl-owner",
        toolId: preflightToolId,
        presetArgs: { toolId: preflightToolId, targetNode: "node-wsl-owner" },
      });
    }

    const hubExecReply = await hub.rpcHub({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "call_tool",
        arguments: {
          name: "syn-local__run_tool",
          arguments: {
            toolId: preflightToolId,
            targetNode: "node-wsl-owner",
            action: "preflight",
            args: { job_id: "028", platform: "douyin" },
          },
        },
      },
    });
    expect(hubExecReply.result.isError).not.toBe(true);
    const hubExecData = JSON.parse(String(hubExecReply.result.content[0].text)) as P.ToolRecord;
    expect(hubExecData.execution).toMatchObject({
      ok: true,
      exitCode: 0,
      action: "preflight",
      parsedResult: {
        ok: true,
        read_only: true,
        job_id: "028",
        platform: "douyin",
      },
    });

    // (c) CLI invoke on Node B: list_capability_catalog (default includeRemoteNodes=true) + run_tool 028 on Node A
    const cliCatalog = (await cliInvoke(
      "list_capability_catalog",
      { query: "预检" },
      "cli",
      { url: nodeB.url, dataDir: nodeB.dataDir },
    )) as P.CapabilityCatalogResponse;
    const cliHit = cliCatalog.items.find((item) => item.originKey === MEDIA_PUB_PREFLIGHT_ORIGIN_KEY);
    expect(cliHit).toBeDefined();
    expect(cliHit?.node).toBe("node-wsl-owner");

    const cliRunResult = (await cliInvoke(
      "run_tool",
      {
        toolId: cliHit!.toolKey,
        targetNode: cliHit!.node,
        action: "preflight",
        args: { job_id: "028", platform: "douyin" },
      },
      "cli",
      { url: nodeB.url, dataDir: nodeB.dataDir },
    )) as P.ToolRecord;
    expect(cliRunResult.execution).toMatchObject({
      ok: true,
      exitCode: 0,
      parsedResult: { ok: true, read_only: true, job_id: "028", platform: "douyin" },
    });

    // Verify exact argv array (no shell interpolation!) across both executions
    const invokedArgvs = fs
      .readFileSync(callLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(invokedArgvs).toEqual([
      ["preflight", "--job", "028", "--platform", "douyin", "--json"],
      ["preflight", "--job", "028", "--platform", "douyin", "--json"],
    ]);
  });

  it("2. unifies default includeRemoteNodes=true across schema, HTTP query parser, buildCapabilityCatalog, while keeping internal remote sub-queries strictly includeRemoteNodes=false & skipExternalMcp=true", async () => {
    expect(P.CapabilityCatalogQuery.parse({})).toMatchObject({ includeRemoteNodes: true });
    expect(P.CapabilityCatalogQuery.parse({ includeRemoteNodes: false })).toMatchObject({ includeRemoteNodes: false });
    expect(parseCatalogQuery(new URL("http://localhost/api/capabilities/catalog?query=media"))).toMatchObject({
      query: "media",
      includeRemoteNodes: true,
    });
    expect(parseCatalogQuery(new URL("http://localhost/api/capabilities/catalog?includeRemoteNodes=false"))).toMatchObject({
      includeRemoteNodes: false,
    });

    // buildCapabilityCatalog defaults includeRemoteNodes=true when omitted, and respects explicit false
    const fetchedNodes: string[] = [];
    const deps = {
      localNodeId: "local-1",
      localMachine: "mac",
      nodes: [{ nodeId: "peer-1", label: "WSL", isLocal: false, online: true }],
      listCapabilities: () => [],
      fetchRemoteCatalog: async (nodeId: string) => {
        fetchedNodes.push(nodeId);
        return {
          status: { nodeId, complete: false, reason: "partial" },
          items: [],
          warnings: ["partial remote"],
        };
      },
    };
    const defaultCat = await buildCapabilityCatalog(deps);
    expect(fetchedNodes).toEqual(["peer-1"]);
    expect(defaultCat.incomplete).toBe(true);

    fetchedNodes.length = 0;
    const localOnlyCat = await buildCapabilityCatalog(deps, { includeRemoteNodes: false });
    expect(fetchedNodes).toEqual([]);
    expect(localOnlyCat.remoteNodesQueried).toBeUndefined();

    // fetchRemoteNodeCatalog ALWAYS sends includeRemoteNodes=false & skipExternalMcp=true and preserves incomplete=true
    const capturedRemoteQueries: string[] = [];
    const f = await fixture();
    const healthSample = await f.client.health();
    const peerServer = await startHttpServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/health") {
        res.end(JSON.stringify({ ...healthSample, machine: { ...healthSample.machine, machineId: "mach-peer-remote" } }));
        return;
      }
      if (req.url?.startsWith("/api/capabilities/catalog")) {
        capturedRemoteQueries.push(req.url);
        res.end(
          JSON.stringify({
            generatedAt: new Date().toISOString(),
            localNodeId: "peer-1",
            localMachine: "wsl",
            items: [],
            incomplete: true,
            summary: { total: 0, availableCount: 0, mutatingCount: 0, byKind: {}, byMachine: {} },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    const remoteRes = await fetchRemoteNodeCatalog({
      nodeId: "peer-1",
      fallbackMachine: "wsl",
      localMachineId: "mach-local",
      client: new RemoteKernelClient(peerServer.baseUrl, { token: "tok" }),
      signal: AbortSignal.timeout(5000),
    });
    expect(capturedRemoteQueries).toHaveLength(1);
    const params = new URL(capturedRemoteQueries[0]!, "http://127.0.0.1").searchParams;
    expect(params.get("includeRemoteNodes")).toBe("false");
    expect(params.get("skipExternalMcp")).toBe("true");
    expect(remoteRes.status.complete).toBe(false);
  });

  it("3. unifies CLI and Kernel node targeting: exact nodeId wins, duplicate labels (r1/r2) are rejected in both CLI & Kernel, and live config fetch failure never falls back to stale cache", async () => {
    const duplicateNodes: P.MachineNodeConfig[] = [
      { nodeId: "local-1", label: "Workstation", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true },
      { nodeId: "r1", label: "Studio", baseUrl: "http://10.0.0.11:18940", token: "tok-1", isLocal: false },
      { nodeId: "r2", label: "Studio", baseUrl: "http://10.0.0.12:18940", token: "tok-2", isLocal: false },
    ];

    // Direct shared resolver checks
    expect(resolveNodeTarget({ target: "r2", nodes: duplicateNodes })).toMatchObject({
      kind: "remote",
      node: { nodeId: "r2" },
      matchedBy: "nodeId",
    });
    expect(() => resolveNodeTarget({ target: "Studio", nodes: duplicateNodes })).toThrow(NodeTargetingError);
    try {
      resolveNodeTarget({ target: "Studio", nodes: duplicateNodes });
    } catch (err) {
      expect(err).toMatchObject({ status: 409, code: "AMBIGUOUS_NODE_TARGET" });
    }

    // Kernel resolver: exact r2 passes; duplicate label "Studio" rejects 409
    const kernelCtx = {
      machine: { machineId: "mach-local", displayName: "Workstation", hostname: "ws", osKind: "wsl" as const },
      nodeConfigs: () => duplicateNodes,
      nodeStatus: async () => ({ localNodeId: "local-1", source: "live", cachedAt: undefined, nodes: [] }),
      lastNodeStatus: [],
    };
    expect(resolveToolboxRemoteNode(kernelCtx, { targetNode: "r2" })?.nodeId).toBe("r2");
    expect(() => resolveToolboxRemoteNode(kernelCtx, { targetNode: "Studio" })).toThrow(/不唯一|nodeId/);

    // CLI resolveDoctorTarget: exact r2 passes; duplicate label "Studio" rejects 409 (never picks r1!)
    const cliDir = tempDir("w3-lineb-cli-target-");
    const liveServer = await startHttpServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/nodes/configs") {
        res.end(JSON.stringify(duplicateNodes));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    const resolvedR2 = await resolveDoctorTarget({ dataDir: cliDir, url: liveServer.baseUrl }, "r2");
    expect(resolvedR2.local).toBe(false);
    expect(resolvedR2.nodeId).toBe("r2");
    expect(resolvedR2.url).toBe("http://10.0.0.12:18940");

    await expect(
      resolveDoctorTarget({ dataDir: cliDir, url: liveServer.baseUrl }, "Studio"),
    ).rejects.toMatchObject({ status: 409, code: "AMBIGUOUS_NODE_TARGET" });

    // Live config fetch failure MUST throw explicitly and NEVER fall back to stale nodes.json
    fs.writeFileSync(path.join(cliDir, "nodes.json"), JSON.stringify(duplicateNodes), "utf8");
    const failingServer = await startHttpServer((_req, res) => {
      res.statusCode = 503;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "kernel unavailable" }));
    });
    await expect(
      resolveDoctorTarget({ dataDir: cliDir, url: failingServer.baseUrl }, "r2"),
    ).rejects.toMatchObject({ code: "NODE_CONFIG_FETCH_FAILED", status: 503 });
  });

  it("4. long-lived RemoteKernelClient invalidates capability cache on peer version/epoch downgrade/upgrade and 409/404, never dropping args on a downgraded peer", async () => {
    const f = await fixture();
    const baseHealth = await f.client.health();
    let mode: "modern" | "legacy" | "modern-v2" = "modern";
    let capHits = 0;
    let legacyDroppedPostCount = 0;
    let modernRunCount = 0;

    const peer = await startHttpServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/health") {
        const meta =
          mode === "modern"
            ? { version: "0.3.28", epoch: "ep-1", pid: 1001 }
            : mode === "legacy"
              ? { version: "0.3.26", epoch: "ep-2", pid: 1002 }
              : { version: "0.3.29", epoch: "ep-3", pid: 1003 };
        res.end(JSON.stringify({ ...baseHealth, ...meta }));
        return;
      }
      if (req.url === "/api/capabilities") {
        capHits += 1;
        const properties =
          mode === "legacy"
            ? { toolId: { type: "string" } }
            : { toolId: { type: "string" }, action: { type: "string" }, args: { type: "object" } };
        res.end(
          JSON.stringify([
            {
              id: "run_tool",
              moduleId: "toolbox",
              title: "run_tool",
              description: "run",
              permission: "normal",
              mutating: true,
              inputSchema: { type: "object", properties },
            },
          ]),
        );
        return;
      }
      if (req.url === "/api/tools/t1/run" && req.method === "POST") {
        if (mode === "legacy") {
          legacyDroppedPostCount += 1;
          res.statusCode = 500;
          res.end(JSON.stringify({ error: "legacy peer must NEVER receive parameterized POST" }));
          return;
        }
        modernRunCount += 1;
        res.end(
          JSON.stringify({
            toolId: "t1",
            name: "media-pub",
            purpose: "preflight",
            kind: "oneshot",
            command: "/bin/true",
            cwd: "/tmp",
            status: "stopped",
            createdAt: "2027-01-01T00:00:00.000Z",
            updatedAt: "2027-01-01T00:00:00.000Z",
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    const client = new RemoteKernelClient(peer.baseUrl, { token: "tok" });

    // Phase 1 (modern v0.3.28): succeeds and populates capability cache
    await client.runTool("t1", { action: "preflight", args: { job_id: "028", platform: "douyin" } });
    expect(modernRunCount).toBe(1);
    expect(capHits).toBe(1);

    // Same version & epoch -> reuses cached capability support without re-fetching /api/capabilities
    await client.runTool("t1", { action: "preflight", args: { job_id: "028", platform: "douyin" } });
    expect(modernRunCount).toBe(2);
    expect(capHits).toBe(1);

    // Phase 2: Peer downgrades at the SAME address to legacy v0.3.26 -> MUST invalidate cache and reject 409 with ZERO POSTs
    mode = "legacy";
    await expect(
      client.runTool("t1", { action: "preflight", args: { job_id: "028", platform: "douyin" } }),
    ).rejects.toMatchObject({ status: 409, code: "REMOTE_TOOL_ARGS_UNSUPPORTED" });
    expect(capHits).toBe(2);
    expect(legacyDroppedPostCount).toBe(0);

    // Phase 3: Peer upgrades at the SAME address to v0.3.29 -> MUST invalidate cache, re-probe, and succeed
    mode = "modern-v2";
    await client.runTool("t1", { action: "preflight", args: { job_id: "028", platform: "douyin" } });
    expect(capHits).toBe(3);
    expect(modernRunCount).toBe(3);
    expect(legacyDroppedPostCount).toBe(0);
  });

  it("5. persists pending unshare/delete intent when primary writer is offline and really removes the shared fact upon retry or reconciliation without promoting ordinary local tools", async () => {
    const f = await fixture();
    const projDir = tempDir("w3-lineb-pending-proj-");
    fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });
    const planPath = path.join(projDir, "docs", "harness", "plan.md");
    const manualProse = "人工维护备注：禁止覆盖。";
    fs.writeFileSync(planPath, `# Plan\n<!-- syn-deps: shared-unshare, shared-del -->\n${manualProse}\n`, "utf8");
    await f.client.createProject({ name: "PendingSyncProj", cwd: projDir });

    const localMachineId = (await f.client.health()).machine.machineId;
    commitUnifiedConfig(f.dataDir, {
      machineId: localMachineId,
      primaryWriterMachineId: localMachineId,
      primaryWriterOnline: true,
      callerRole: "main",
      input: { baseRev: 0, domains: createDefaultUnifiedConfigDomains(), summary: "init" },
    });

    const toolUnshare = await f.client.createTool({
      name: "shared-unshare-tool",
      kind: "oneshot",
      command: "echo unshare",
      cwd: projDir,
      sharedFactId: "shared-unshare",
    });
    const toolDelete = await f.client.createTool({
      name: "shared-delete-tool",
      kind: "oneshot",
      command: "echo delete",
      cwd: projDir,
      sharedFactId: "shared-del",
    });
    const ordinaryLocal = await f.client.createTool({
      name: "ordinary-local-only",
      kind: "oneshot",
      command: "echo local",
      cwd: projDir,
      aliases: ["local-only"],
    });
    expect(toolUnshare.sharedFactSync?.synced).toBe(true);
    expect(toolDelete.sharedFactSync?.synced).toBe(true);
    expect(ordinaryLocal.sharedFactSync).toBeUndefined();
    expect(fs.readFileSync(planPath, "utf8")).toContain("shared-unshare-tool");
    expect(fs.readFileSync(planPath, "utf8")).toContain("shared-delete-tool");

    // Take primary writer offline
    const currentFile = path.join(f.dataDir, "modules", "config", "CURRENT.json");
    const setPrimaryWriter = (primaryId: string) => {
      const meta = JSON.parse(fs.readFileSync(currentFile, "utf8"));
      meta.primaryWriterMachineId = primaryId;
      fs.writeFileSync(currentFile, JSON.stringify(meta, null, 2), "utf8");
    };
    setPrimaryWriter("remote-offline-primary");

    // 5a. Offline unshare -> local sharedFactId cleared, pending intent saved, receipt reports pendingRemoval + localOnly
    const offlineUnshare = await f.client.updateTool(toolUnshare.toolId, { sharedFactId: null });
    expect(offlineUnshare.sharedFactId ?? null).toBeNull();
    expect(offlineUnshare.sharedFactSync).toMatchObject({
      synced: false,
      factId: "shared-unshare",
      reason: "primary_writer_offline",
      status: "primary_writer_offline",
      pendingRemoval: true,
      localOnly: true,
    });

    // 5b. Offline delete -> local tool deleted, pending delete intent saved, receipt reports pendingRemoval + localOnly
    const offlineDelete = await f.client.deleteTool(toolDelete.toolId);
    expect(offlineDelete.ok).toBe(true);
    expect(offlineDelete.sharedFactSync).toMatchObject({
      synced: false,
      factId: "shared-del",
      reason: "primary_writer_offline",
      status: "primary_writer_offline",
      pendingRemoval: true,
      localOnly: true,
    });

    // Verify both pending ops persisted in lightweight JSON file
    const pendingWhileOffline = readPendingSharedToolOps(f.dataDir);
    expect(pendingWhileOffline).toHaveLength(2);
    expect(pendingWhileOffline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toolId: toolUnshare.toolId, sharedFactId: "shared-unshare", action: "unshare" }),
        expect.objectContaining({ toolId: toolDelete.toolId, sharedFactId: "shared-del", action: "delete" }),
      ]),
    );

    // Bring primary writer back online
    setPrimaryWriter(localMachineId);

    // 5c. Calling unshare again on toolUnshare (whose local sharedFactId is already null!) MUST really remove "shared-unshare"
    const retryUnshare = await f.client.updateTool(toolUnshare.toolId, { sharedFactId: null });
    expect(retryUnshare.sharedFactSync).toMatchObject({
      synced: true,
      factId: "shared-unshare",
      status: "synced",
      pendingRemoval: false,
      localOnly: false,
    });

    // After recovery, both pending removals ("shared-unshare" directly and trailing "shared-del" via reconcile) are cleared
    const factsAfterRecovery = readCommittedUnifiedConfig(f.dataDir).domains["runtime-and-automation"].sharedFacts;
    expect(factsAfterRecovery.some((sf) => sf.id === "shared-unshare")).toBe(false);
    expect(factsAfterRecovery.some((sf) => sf.id === "shared-del")).toBe(false);
    expect(readPendingSharedToolOps(f.dataDir)).toHaveLength(0);

    // Dependent project doc cleaned while manual prose preserved
    const planAfter = fs.readFileSync(planPath, "utf8");
    expect(planAfter).not.toContain(SHARED_FACTS_BEGIN_MARKER);
    expect(planAfter).not.toContain(SHARED_FACTS_END_MARKER);
    expect(planAfter).toContain(manualProse);

    // 5d. Also test direct reconcilePendingSharedToolOps for an offline delete followed by recovery
    const toolDelete2 = await f.client.createTool({
      name: "shared-delete-reconcile",
      kind: "oneshot",
      command: "echo del2",
      cwd: projDir,
      sharedFactId: "shared-del",
    });
    expect(toolDelete2.sharedFactSync?.synced).toBe(true);
    setPrimaryWriter("remote-offline-primary");
    const offlineDel2 = await f.client.deleteTool(toolDelete2.toolId);
    expect(offlineDel2.sharedFactSync).toMatchObject({
      synced: false,
      factId: "shared-del",
      status: "primary_writer_offline",
      pendingRemoval: true,
      localOnly: true,
    });
    expect(readPendingSharedToolOps(f.dataDir)).toHaveLength(1);

    setPrimaryWriter(localMachineId);
    const recRes = await reconcilePendingSharedToolOps({
      dir: f.dataDir,
      db: { projects: () => [] } as any,
      machine: (await f.client.health()).machine,
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", source: "live", cachedAt: undefined, nodes: [] }),
      lastNodeStatus: [],
    });
    expect(recRes).toMatchObject({ attempted: 1, reconciled: 1, remaining: 0 });
    expect(
      readCommittedUnifiedConfig(f.dataDir).domains["runtime-and-automation"].sharedFacts.some((sf) => sf.id === "shared-del"),
    ).toBe(false);

    // Ordinary local tool is NEVER promoted to shared tool
    const revFinalBefore = readCommittedUnifiedConfig(f.dataDir).current!.currentRev;
    const localUpdated = await f.client.updateTool(ordinaryLocal.toolId, { name: "ordinary-local-renamed" });
    expect(localUpdated.sharedFactId ?? null).toBeNull();
    expect(localUpdated.sharedFactSync).toBeUndefined();
    expect(readCommittedUnifiedConfig(f.dataDir).current!.currentRev).toBe(revFinalBefore);
  });

  it("6. R2 BLOCKER 1: eliminates CLI/Kernel node targeting divergence for machineId==label collisions, local==remote displayName collisions (including 403 fallback), and missing-machineId ambiguity", async () => {
    const baseFixture = await fixture();
    const healthTemplate = await baseFixture.client.health();

    const collisionNodes: P.MachineNodeConfig[] = [
      { nodeId: "local-1", label: "Workstation", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true },
      { nodeId: "node-a", label: "Alpha", baseUrl: "http://10.0.0.21:18940", token: "tok-a", isLocal: false },
      { nodeId: "node-b", label: "mach-alpha", baseUrl: "http://10.0.0.22:18940", token: "tok-b", isLocal: false },
      { nodeId: "node-c", label: "Studio", baseUrl: "http://10.0.0.23:18940", token: "tok-c", isLocal: false },
      { nodeId: "node-d", label: "mach-local", baseUrl: "http://10.0.0.24:18940", token: "tok-d", isLocal: false },
    ];
    const fullStatuses: P.KernelNodeStatus[] = [
      { nodeId: "local-1", label: "Workstation", baseUrl: "http://127.0.0.1:18940", isLocal: true, online: true, version: "0.3.28", machineId: "mach-local", hostname: "studio-host" },
      { nodeId: "node-a", label: "Alpha", baseUrl: "http://10.0.0.21:18940", isLocal: false, online: true, version: "0.3.28", machineId: "mach-alpha", hostname: "alpha-host" },
      { nodeId: "node-b", label: "mach-alpha", baseUrl: "http://10.0.0.22:18940", isLocal: false, online: true, version: "0.3.28", machineId: "mach-beta", hostname: "beta-host" },
      { nodeId: "node-c", label: "Studio", baseUrl: "http://10.0.0.23:18940", isLocal: false, online: true, version: "0.3.28", machineId: "mach-charlie", hostname: "charlie-host" },
      { nodeId: "node-d", label: "mach-local", baseUrl: "http://10.0.0.24:18940", isLocal: false, online: true, version: "0.3.28", machineId: "mach-delta", hostname: "delta-host" },
    ];
    const localMachine = {
      machineId: "mach-local",
      displayName: "Studio",
      hostname: "studio-host",
      osKind: "linux" as const,
    };

    const kernelCtxFull = {
      machine: localMachine,
      nodeConfigs: () => collisionNodes,
      nodeStatus: async () => ({ localNodeId: "local-1", source: "live", cachedAt: undefined, nodes: [] }),
      lastNodeStatus: fullStatuses,
    };

    // (a) Live /api/nodes/configs + /api/health + /api/nodes (desktop caller path)
    const cliDirLive = tempDir("w3-lineb-r2-cli-live-");
    const liveServer = await startHttpServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/nodes/configs") {
        res.end(JSON.stringify(collisionNodes));
        return;
      }
      if (req.url === "/api/health") {
        res.end(JSON.stringify({ ...healthTemplate, machine: localMachine }));
        return;
      }
      if (req.url === "/api/nodes") {
        res.end(JSON.stringify({ localNodeId: "local-1", source: "live", nodes: fullStatuses }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    // Scenario 1a: Machine A's real machineId ("mach-alpha") == Machine B's label ("mach-alpha") -> BOTH select A!
    expect(resolveToolboxRemoteNode(kernelCtxFull, { targetNode: "mach-alpha" })?.nodeId).toBe("node-a");
    const cliMachAlpha = await resolveDoctorTarget({ dataDir: cliDirLive, url: liveServer.baseUrl }, "mach-alpha");
    expect(cliMachAlpha.local).toBe(false);
    expect(cliMachAlpha.nodeId).toBe("node-a");
    expect(cliMachAlpha.url).toBe("http://10.0.0.21:18940");

    // Scenario 1b: Local machineId ("mach-local") == Remote D's label ("mach-local") -> BOTH select local!
    expect(resolveToolboxRemoteNode(kernelCtxFull, { targetNode: "mach-local" })).toBeUndefined();
    const cliMachLocal = await resolveDoctorTarget({ dataDir: cliDirLive, url: liveServer.baseUrl }, "mach-local");
    expect(cliMachLocal.local).toBe(true);

    // Scenario 2: Local displayName ("Studio") == Remote C's label ("Studio") -> BOTH reject 409 AMBIGUOUS_NODE_TARGET!
    expect(() => resolveToolboxRemoteNode(kernelCtxFull, { targetNode: "Studio" })).toThrow(NodeTargetingError);
    try {
      resolveToolboxRemoteNode(kernelCtxFull, { targetNode: "Studio" });
    } catch (err) {
      expect(err).toMatchObject({ status: 409, code: "AMBIGUOUS_NODE_TARGET" });
    }
    await expect(
      resolveDoctorTarget({ dataDir: cliDirLive, url: liveServer.baseUrl }, "Studio"),
    ).rejects.toMatchObject({ status: 409, code: "AMBIGUOUS_NODE_TARGET" });

    // Unambiguous display label ("Alpha") resolves consistently when all machineIds are known
    expect(resolveToolboxRemoteNode(kernelCtxFull, { targetNode: "Alpha" })?.nodeId).toBe("node-a");
    const cliAlpha = await resolveDoctorTarget({ dataDir: cliDirLive, url: liveServer.baseUrl }, "Alpha");
    expect(cliAlpha.local).toBe(false);
    expect(cliAlpha.nodeId).toBe("node-a");

    // (b) 403 /api/nodes/configs fallback path (CLI/MCP stdio caller with local nodes.json + machine.json + probe-cache.json)
    const cliDir403 = tempDir("w3-lineb-r2-cli-403-");
    // Only remote nodes saved in nodes.json (no saved local entry), local identity in machine.json + probe-cache.json
    fs.writeFileSync(
      path.join(cliDir403, "nodes.json"),
      JSON.stringify(collisionNodes.filter((n) => !n.isLocal)),
      "utf8",
    );
    fs.writeFileSync(path.join(cliDir403, "machine.json"), JSON.stringify(localMachine), "utf8");
    fs.mkdirSync(path.join(cliDir403, "modules", "machines"), { recursive: true });
    fs.writeFileSync(
      path.join(cliDir403, "modules", "machines", "probe-cache.json"),
      JSON.stringify(fullStatuses),
      "utf8",
    );
    const forbiddenConfigServer = await startHttpServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/nodes/configs") {
        res.statusCode = 403;
        res.end(JSON.stringify({ error: "仅桌面端可读取节点凭据配置" }));
        return;
      }
      if (req.url === "/api/health") {
        res.end(JSON.stringify({ ...healthTemplate, machine: localMachine }));
        return;
      }
      if (req.url === "/api/nodes") {
        res.end(JSON.stringify({ localNodeId: "local-1", source: "live", nodes: fullStatuses }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    // Under 403 fallback, CLI MUST still match Kernel 100%:
    const cli403MachAlpha = await resolveDoctorTarget({ dataDir: cliDir403, url: forbiddenConfigServer.baseUrl }, "mach-alpha");
    expect(cli403MachAlpha.local).toBe(false);
    expect(cli403MachAlpha.nodeId).toBe("node-a");
    const cli403MachLocal = await resolveDoctorTarget({ dataDir: cliDir403, url: forbiddenConfigServer.baseUrl }, "mach-local");
    expect(cli403MachLocal.local).toBe(true);
    await expect(
      resolveDoctorTarget({ dataDir: cliDir403, url: forbiddenConfigServer.baseUrl }, "Studio"),
    ).rejects.toMatchObject({ status: 409, code: "AMBIGUOUS_NODE_TARGET" });

    // (c) Missing machineId on another candidate (node-a unprobed/missing machineId) -> BOTH CLI and Kernel reject
    // label lookup ("mach-alpha") with 409 AMBIGUOUS_NODE_TARGET instead of silently picking node-b!
    const incompleteStatuses = fullStatuses.filter((s) => s.nodeId !== "node-a");
    const kernelCtxIncomplete = {
      ...kernelCtxFull,
      lastNodeStatus: incompleteStatuses,
    };
    expect(() => resolveToolboxRemoteNode(kernelCtxIncomplete, { targetNode: "mach-alpha" })).toThrow(NodeTargetingError);
    try {
      resolveToolboxRemoteNode(kernelCtxIncomplete, { targetNode: "mach-alpha" });
    } catch (err) {
      expect(err).toMatchObject({ status: 409, code: "AMBIGUOUS_NODE_TARGET" });
    }
    const cliDirIncomplete = tempDir("w3-lineb-r2-cli-incomplete-");
    const incompleteServer = await startHttpServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/nodes/configs") {
        res.end(JSON.stringify(collisionNodes));
        return;
      }
      if (req.url === "/api/health") {
        res.end(JSON.stringify({ ...healthTemplate, machine: localMachine }));
        return;
      }
      if (req.url === "/api/nodes") {
        res.end(JSON.stringify({ localNodeId: "local-1", source: "live", nodes: incompleteStatuses }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await expect(
      resolveDoctorTarget({ dataDir: cliDirIncomplete, url: incompleteServer.baseUrl }, "mach-alpha"),
    ).rejects.toMatchObject({ status: 409, code: "AMBIGUOUS_NODE_TARGET" });
    // Exact nodeId ("node-b") still works unambiguously even when node-a is missing machineId!
    expect(resolveToolboxRemoteNode(kernelCtxIncomplete, { targetNode: "node-b" })?.nodeId).toBe("node-b");
    const cliExactNodeB = await resolveDoctorTarget({ dataDir: cliDirIncomplete, url: incompleteServer.baseUrl }, "node-b");
    expect(cliExactNodeB.local).toBe(false);
    expect(cliExactNodeB.nodeId).toBe("node-b");

    // (d) Astra Max R2 read-only stale machineId regression:
    // Machine A's cached node/status still has old machineId ("mach-old"), while live health probe
    // reports updated machineId ("mach-alpha"), and Machine B's display label happens to be "mach-alpha".
    // Live status.machineId MUST override stale cached machineId so BOTH Kernel and CLI select Machine A!
    const nodesWithStaleMachineId = [
      { ...collisionNodes[0]!, machineId: "mach-local" },
      { ...collisionNodes[1]!, machineId: "mach-old" },
      { ...collisionNodes[2]!, machineId: "mach-beta" },
    ];
    const staleCachedStatuses: P.KernelNodeStatus[] = [
      { nodeId: "local-1", label: "Workstation", baseUrl: "http://127.0.0.1:18940", isLocal: true, online: true, version: "0.3.28", machineId: "mach-local", hostname: "studio-host", source: "cached" },
      { nodeId: "node-a", label: "Alpha", baseUrl: "http://10.0.0.21:18940", isLocal: false, online: true, version: "0.3.28", machineId: "mach-old", hostname: "alpha-host", source: "cached" },
      { nodeId: "node-b", label: "mach-alpha", baseUrl: "http://10.0.0.22:18940", isLocal: false, online: true, version: "0.3.28", machineId: "mach-beta", hostname: "beta-host", source: "cached" },
    ];
    const liveUpdatedStatuses: P.KernelNodeStatus[] = [
      { ...staleCachedStatuses[0]!, source: "live" },
      { ...staleCachedStatuses[1]!, machineId: "mach-alpha", source: "live" },
      { ...staleCachedStatuses[2]!, source: "live" },
    ];

    // 1) Shared resolver: live status.machineId overrides stale cached machineId on nodes & older cached statuses
    expect(
      resolveNodeTarget({
        target: "mach-alpha",
        nodes: nodesWithStaleMachineId,
        statuses: [...staleCachedStatuses, ...liveUpdatedStatuses],
        local: localMachine,
      }),
    ).toMatchObject({ kind: "remote", node: { nodeId: "node-a" }, matchedBy: "machineId" });
    // Stale "mach-old" was overwritten by live "mach-alpha" and MUST NOT still match node-a
    expect(() =>
      resolveNodeTarget({
        target: "mach-old",
        nodes: nodesWithStaleMachineId,
        statuses: [...staleCachedStatuses, ...liveUpdatedStatuses],
        local: localMachine,
      }),
    ).toThrow(NodeTargetingError);

    // 2) End-to-end forwardToolboxCapabilityToNode under read-only kernel (stale lastNodeStatus) vs CLI:
    // BOTH MUST route "mach-alpha" to Machine A (node-a), NEVER Machine B (node-b whose label is "mach-alpha")!
    let hitPeerA = 0;
    let hitPeerB = 0;
    const peerA = await startHttpServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/capabilities/run_tool/invoke" && req.method === "POST") {
        hitPeerA += 1;
        res.end(JSON.stringify({ result: { routedTo: "peer-a" }, idempotentReplay: false }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    const peerB = await startHttpServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/capabilities/run_tool/invoke" && req.method === "POST") {
        hitPeerB += 1;
        res.end(JSON.stringify({ result: { routedTo: "peer-b" }, idempotentReplay: false }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    const roConfigs: P.MachineNodeConfig[] = [
      { nodeId: "local-1", label: "Workstation", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true },
      { nodeId: "node-a", label: "Alpha", baseUrl: peerA.baseUrl, token: "tok-a", isLocal: false },
      { nodeId: "node-b", label: "mach-alpha", baseUrl: peerB.baseUrl, token: "tok-b", isLocal: false },
    ];
    const roStaleLastStatus: P.KernelNodeStatus[] = [
      { nodeId: "local-1", label: "Workstation", baseUrl: "http://127.0.0.1:18940", isLocal: true, online: true, version: "0.3.28", machineId: "mach-local", source: "cached" },
      { nodeId: "node-a", label: "Alpha", baseUrl: peerA.baseUrl, isLocal: false, online: true, version: "0.3.28", machineId: "mach-old", source: "cached" },
      { nodeId: "node-b", label: "mach-alpha", baseUrl: peerB.baseUrl, isLocal: false, online: true, version: "0.3.28", machineId: "mach-beta", source: "cached" },
    ];
    const probedNow = new Date().toISOString();
    const roLiveStatus = [
      { ...roStaleLastStatus[0]!, reachable: true, authorized: true, failureKind: null, failureDetail: null, lastProbedAt: probedNow, checkedAt: probedNow, cachedAt: undefined, source: "live" as const },
      { ...roStaleLastStatus[1]!, machineId: "mach-alpha", reachable: true, authorized: true, failureKind: null, failureDetail: null, lastProbedAt: probedNow, checkedAt: probedNow, cachedAt: undefined, source: "live" as const },
      { ...roStaleLastStatus[2]!, reachable: true, authorized: true, failureKind: null, failureDetail: null, lastProbedAt: probedNow, checkedAt: probedNow, cachedAt: undefined, source: "live" as const },
    ];
    const roKernelCtx = {
      machine: localMachine,
      nodeConfigs: () => roConfigs,
      nodeStatus: async (targets: P.MachineNodeConfig[]) => ({
        localNodeId: "local-1",
        source: "live" as const,
        cachedAt: undefined,
        nodes: roLiveStatus.filter((row) => targets.some((t) => t.nodeId === row.nodeId)),
      }),
      lastNodeStatus: roStaleLastStatus,
    };

    const forwardedRo = await forwardToolboxCapabilityToNode(
      roKernelCtx,
      "run_tool",
      { toolId: "tool-alpha-1", targetNode: "mach-alpha" },
      { caller: "cli" },
    );
    expect(forwardedRo).toEqual({ routedTo: "peer-a" });
    expect(hitPeerA).toBe(1);
    expect(hitPeerB).toBe(0);

    const cliDirRo = tempDir("w3-lineb-r2-cli-ro-");
    const roServer = await startHttpServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/nodes/configs") { res.end(JSON.stringify(roConfigs)); return; }
      if (req.url === "/api/health") { res.end(JSON.stringify({ ...healthTemplate, machine: localMachine })); return; }
      if (req.url === "/api/nodes") { res.end(JSON.stringify({ localNodeId: "local-1", source: "live", nodes: roLiveStatus })); return; }
      res.statusCode = 404;
      res.end("{}");
    });
    const cliRo = await resolveDoctorTarget({ dataDir: cliDirRo, url: roServer.baseUrl }, "mach-alpha");
    expect(cliRo.local).toBe(false);
    expect(cliRo.nodeId).toBe("node-a");
    expect(cliRo.url).toBe(peerA.baseUrl);
  });

  it("7. R2 BLOCKER 2: offline unshare A followed by online re-register B on the same tool preserves B intact through reconcile, while standalone offline unshare A still cleans up A", async () => {
    const f = await fixture();
    const projDir = tempDir("w3-lineb-r2-reshare-proj-");
    fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });
    const planPath = path.join(projDir, "docs", "harness", "plan.md");
    const manualProse = "手工备注：保留不动。";
    fs.writeFileSync(planPath, `# Plan\n<!-- syn-deps: shared-a, shared-b -->\n${manualProse}\n`, "utf8");
    await f.client.createProject({ name: "ReshareProj", cwd: projDir });

    const localMachineId = (await f.client.health()).machine.machineId;
    commitUnifiedConfig(f.dataDir, {
      machineId: localMachineId,
      primaryWriterMachineId: localMachineId,
      primaryWriterOnline: true,
      callerRole: "main",
      input: { baseRev: 0, domains: createDefaultUnifiedConfigDomains(), summary: "init" },
    });

    const currentFile = path.join(f.dataDir, "modules", "config", "CURRENT.json");
    const setPrimaryWriter = (primaryId: string) => {
      const meta = JSON.parse(fs.readFileSync(currentFile, "utf8"));
      meta.primaryWriterMachineId = primaryId;
      fs.writeFileSync(currentFile, JSON.stringify(meta, null, 2), "utf8");
    };

    // Create shared tool T with sharedFactId = "shared-a", plus an independent tool T_plain for standalone offline unshare control
    const toolT = await f.client.createTool({
      name: "tool-t-shared",
      kind: "oneshot",
      command: "echo t",
      cwd: projDir,
      sharedFactId: "shared-a",
    });
    const toolPlain = await f.client.createTool({
      name: "tool-plain-unshare",
      kind: "oneshot",
      command: "echo plain",
      cwd: projDir,
      sharedFactId: "shared-plain",
    });
    expect(toolT.sharedFactSync?.synced).toBe(true);
    expect(toolPlain.sharedFactSync?.synced).toBe(true);

    // 7a. Primary writer goes offline -> unshare both T (A) and toolPlain ("shared-plain")
    setPrimaryWriter("remote-offline-primary");
    const offlineUnshareT = await f.client.updateTool(toolT.toolId, { sharedFactId: null });
    expect(offlineUnshareT.sharedFactSync).toMatchObject({
      synced: false,
      factId: "shared-a",
      status: "primary_writer_offline",
      pendingRemoval: true,
      localOnly: true,
    });
    const offlineUnsharePlain = await f.client.updateTool(toolPlain.toolId, { sharedFactId: null });
    expect(offlineUnsharePlain.sharedFactSync).toMatchObject({
      synced: false,
      factId: "shared-plain",
      status: "primary_writer_offline",
      pendingRemoval: true,
      localOnly: true,
    });
    expect(readPendingSharedToolOps(f.dataDir)).toHaveLength(2);

    // 7b. Primary writer comes back online -> re-register tool T with NEW sharedFactId = "shared-b"
    setPrimaryWriter(localMachineId);
    const reSharedB = await f.client.updateTool(toolT.toolId, { sharedFactId: "shared-b" });
    expect(reSharedB.sharedFactId).toBe("shared-b");
    expect(reSharedB.sharedFactSync).toMatchObject({
      synced: true,
      factId: "shared-b",
      status: "synced",
      pendingRemoval: false,
      localOnly: false,
    });

    // Verify:
    // - New share B is 100% intact in committed sharedFacts (NOT wiped by trailing reconcile of old A!)
    // - Old share A is gone
    // - Unrelated pending unshare ("shared-plain") WAS properly cleaned up by trailing reconcile!
    // - Pending ops queue is completely empty
    const factsAfterReshare = readCommittedUnifiedConfig(f.dataDir).domains["runtime-and-automation"].sharedFacts;
    expect(factsAfterReshare.map((sf) => sf.id)).toEqual(["shared-b"]);
    expect(factsAfterReshare[0]).toMatchObject({ id: "shared-b", source: `toolbox:${toolT.toolId}` });
    expect(readPendingSharedToolOps(f.dataDir)).toHaveLength(0);

    // Project doc updated to show shared-b, no longer shows shared-a, manual prose preserved
    const planAfterReshare = fs.readFileSync(planPath, "utf8");
    expect(planAfterReshare).toContain("shared-b");
    expect(planAfterReshare).not.toContain("shared-a）");
    expect(planAfterReshare).toContain(manualProse);

    // 7c. Defensive race check: even if a stale pending removal for old A ("shared-a") somehow remained on disk
    // while B ("shared-b") is already active, reconciling MUST retire A without touching B!
    recordPendingSharedToolRemoval(f.dataDir, {
      toolId: toolT.toolId,
      sharedFactId: "shared-a",
      action: "unshare",
      toolName: toolT.name,
    });
    expect(readPendingSharedToolOps(f.dataDir)).toHaveLength(1);

    const recAfterStale = await reconcilePendingSharedToolOps({
      dir: f.dataDir,
      db: { projects: () => [] } as any,
      machine: (await f.client.health()).machine,
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", source: "live", cachedAt: undefined, nodes: [] }),
      lastNodeStatus: [],
    });
    expect(recAfterStale.remaining).toBe(0);
    expect(recAfterStale.results[0]?.outcome).toMatchObject({
      synced: false,
      factId: "shared-a",
      reason: "superseded_by_new_share",
      status: "skipped",
    });
    const factsAfterStaleReconcile = readCommittedUnifiedConfig(f.dataDir).domains["runtime-and-automation"].sharedFacts;
    expect(factsAfterStaleReconcile.map((sf) => sf.id)).toEqual(["shared-b"]);

    // 7d. Also trigger GET /api/tools background reconcile with another stale op for A -> B still 100% intact
    recordPendingSharedToolRemoval(f.dataDir, {
      toolId: toolT.toolId,
      sharedFactId: "shared-a",
      action: "unshare",
      toolName: toolT.name,
    });
    await f.client.listTools();
    await expect.poll(() => readPendingSharedToolOps(f.dataDir).length).toBe(0);
    expect(
      readCommittedUnifiedConfig(f.dataDir).domains["runtime-and-automation"].sharedFacts.map((sf) => sf.id),
    ).toEqual(["shared-b"]);
  });
});
