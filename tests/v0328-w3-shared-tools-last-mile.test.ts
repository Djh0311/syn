import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { McpHub } from "../src/account-gateway/mcpHub";
import { commitUnifiedConfig, readCommittedUnifiedConfig } from "../src/infra/config/unifiedConfigStore";
import { buildCapabilityCatalog } from "../src/kernel/capabilityCatalog";
import { SHARED_FACTS_BEGIN_MARKER, SHARED_FACTS_END_MARKER } from "../src/kernel/harness/sharedFactSync";
import { forwardToolboxCapabilityToNode } from "../src/kernel/toolboxRemoteForward";
import { handle as handleSynMcpLine } from "../src/mcp/synMcpServer";
import { createDefaultUnifiedConfigDomains } from "../src/shared/contracts/unifiedConfig";
import type * as P from "../src/shared/protocol";
import { fixture } from "./kernelFixture";

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createSymlinkedToolScript(dir: string, countFile?: string): string {
  const target = path.join(dir, "real-tool.mjs");
  const link = path.join(dir, "link-tool");
  const bump = countFile
    ? `const c = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) : 0; fs.writeFileSync(${JSON.stringify(countFile)}, String(c + 1));`
    : "";
  fs.writeFileSync(
    target,
    `#!/usr/bin/env node\nimport fs from "node:fs";\n${bump}\nprocess.stdout.write(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + "\\n");\n`,
    { mode: 0o755 },
  );
  fs.chmodSync(target, 0o755);
  fs.symlinkSync(target, link);
  return link;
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

function writeStdioMcpScript(filePath: string, toolName: string, description: string): void {
  fs.writeFileSync(
    filePath,
    `require("readline").createInterface({ input: process.stdin }).on("line", line => {
      const f = JSON.parse(line); if (f.id === undefined) return;
      const result = f.method === "initialize"
        ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "mock-mcp" } }
        : { tools: [{ name: ${JSON.stringify(toolName)}, description: ${JSON.stringify(description)}, inputSchema: { type: "object", properties: { prompt: { type: "string" } } } }] };
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result }) + "\\n");
    });`,
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("v0.3.28 W3: shared tools last-mile E2E & regression suite", () => {
  it("A. declarative parameterized execution avoids shell injection, enforces allowedPathRoots/unknown args, and keeps legacy /bin/sh -lc intact", async () => {
    const f = await fixture();
    const workDir = tempDir("w3-decl-");
    const allowedDir = path.join(workDir, "allowed");
    const outsideDir = path.join(workDir, "outside");
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const linkTool = createSymlinkedToolScript(workDir);
    const shellMarker = path.join(workDir, "shell-injected-marker");
    const trickyFile = path.join(allowedDir, `中文 稿件 'single' "double" $(touch shell-injected-marker) ; echo pwned.txt`);
    const outsideFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(trickyFile, "ok");
    fs.writeFileSync(outsideFile, "forbidden");

    const tool = await f.client.createTool({
      name: "safe-inspect", purpose: "声明式只读参数脚本", kind: "oneshot", command: linkTool, cwd: workDir,
      actionSchema: {
        version: 1, program: linkTool, defaultAction: "inspect", allowedPathRoots: [allowedDir],
        actions: {
          inspect: {
            description: "检查文件", fixedArgs: ["--fixed"], readOnly: true, resultMode: "json_stdout",
            params: {
              file: { type: "path", required: true, flag: "--file", order: 1 },
              note: { type: "string", flag: "--note", order: 2 },
            },
          },
        },
      },
    });

    const noteVal = `中文 'a' "b" $(touch shell-injected-marker) | cat`;
    const run1 = (await f.client.invokeCapability("run_tool", {
      toolId: tool.toolId, action: "inspect", args: { file: trickyFile, note: noteVal },
    })).result as P.ToolRecord;
    expect(run1.execution).toMatchObject({
      runId: expect.any(String), action: "inspect", exitCode: 0, ok: true,
      parsedResult: { argv: ["--fixed", "--file", fs.realpathSync(trickyFile), "--note", noteVal] },
    });
    expect(run1.execution!.runId.length).toBeGreaterThan(8);
    expect(fs.existsSync(shellMarker)).toBe(false);

    const run2 = (await f.client.invokeCapability("run_tool", {
      toolId: tool.toolId, action: "inspect", args: { file: trickyFile },
    })).result as P.ToolRecord;
    expect(run2.execution!.runId).not.toBe(run1.execution!.runId);

    // Path outside allowedPathRoots -> 403; undeclared extra arg -> 400
    await expect(f.client.invokeCapability("run_tool", { toolId: tool.toolId, action: "inspect", args: { file: outsideFile } })).rejects.toMatchObject({ status: 403 });
    await expect(f.client.invokeCapability("run_tool", { toolId: tool.toolId, action: "inspect", args: { file: trickyFile, force: true } })).rejects.toMatchObject({ status: 400 });

    // Legacy parameterless tool runs through /bin/sh -lc and rejects extra args with 400
    const legacy = await f.client.createTool({ name: "legacy-sh", kind: "oneshot", command: "printf 'legacy-' && echo $((2+3))", cwd: workDir });
    await expect(f.client.invokeCapability("run_tool", { toolId: legacy.toolId, args: { extra: "nope" } })).rejects.toMatchObject({ status: 400 });
    await f.client.runTool(legacy.toolId);
    await expect.poll(async () => (await f.client.listTools()).find((t) => t.toolId === legacy.toolId)?.status).toBe("stopped");
    const legacyLogs = await f.client.readToolLogs(legacy.toolId);
    expect(legacyLogs.tool.lastExitCode).toBe(0);
    expect(legacyLogs.lines).toContain("legacy-5");
  });

  it("B. 428 gavel ticket freezes args and actionSchema, rejecting tampered args/schema with 409 while original args succeed", async () => {
    const f = await fixture();
    const workDir = tempDir("w3-gavel-");
    const countFile = path.join(workDir, "exec-count");
    const linkTool = createSymlinkedToolScript(workDir, countFile);
    const readCount = () => (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0);

    const baseSchema: P.ToolActionSchema = {
      version: 1, program: linkTool,
      actions: {
        deploy: {
          description: "切换发布单", fixedArgs: ["--deploy"], permission: "gavel",
          gavelCategory: "architecture_or_service_switch", resultMode: "json_stdout",
          params: { orderId: { type: "string", required: true, flag: "--order" } },
        },
      },
    };
    const tool = await f.client.createTool({ name: "release-switch", kind: "oneshot", command: linkTool, cwd: workDir, actionSchema: baseSchema });

    const err1 = await f.client.invokeCapability("run_tool", { toolId: tool.toolId, action: "deploy", args: { orderId: "ORD-100" } }).catch((e) => e);
    expect(err1).toMatchObject({ status: 428, ticket: { category: "architecture_or_service_switch" } });
    const ticket1 = err1.ticket.id as string;

    // Two-step confirm: tampered args -> 409 GAVEL_INVALID (0 exec); original args -> succeeds
    await f.client.confirmGavelTicket(ticket1, { autoExecute: false });
    await expect(
      f.client.invokeCapability("run_tool", { toolId: tool.toolId, action: "deploy", args: { orderId: "ORD-999" } }, { gavelTicketId: ticket1 }),
    ).rejects.toMatchObject({ status: 409, code: "GAVEL_INVALID" });
    expect(readCount()).toBe(0);

    const okRes = (await f.client.invokeCapability(
      "run_tool", { toolId: tool.toolId, action: "deploy", args: { orderId: "ORD-100" } }, { gavelTicketId: ticket1 },
    )).result as P.ToolRecord;
    expect(okRes.execution).toMatchObject({ exitCode: 0, ok: true, parsedResult: { argv: ["--deploy", "--order", "ORD-100"] } });
    expect(readCount()).toBe(1);

    // Mutate actionSchema after 428 ticket -> frozen auto-execute rejected with GAVEL_PAYLOAD_TAMPERED (0 exec)
    const err2 = await f.client.invokeCapability("run_tool", { toolId: tool.toolId, action: "deploy", args: { orderId: "ORD-200" } }).catch((e) => e);
    expect(err2).toMatchObject({ status: 428 });
    await f.client.updateTool(tool.toolId, {
      actionSchema: { ...baseSchema, actions: { deploy: { ...baseSchema.actions.deploy, fixedArgs: ["--deploy", "--tampered"] } } },
    });
    const confirmMutated = await f.client.confirmGavelTicket(err2.ticket.id, { autoExecute: true, sync: true });
    expect(confirmMutated.execution).toMatchObject({ status: "failed", errorCode: "GAVEL_PAYLOAD_TAMPERED" });
    expect(readCount()).toBe(1);
  });

  it("C. catalog skipExternalMcp avoids gateway loop, Syn-Hub find_tools indexes bilingual toolbox/coexisting runway/non-callable project_tool & skill with codeModeAdmitted=false, and synMcpServer defaults includeRemoteNodes=true", async () => {
    const listMcp = vi.fn(() => [{ id: "syn-mcp", name: "Syn MCP", enabled: true, transport: { type: "stdio" } }]);
    const listGwConns = vi.fn(async (): Promise<P.GatewayMcpConnection[]> => [{ id: "runway", name: "Runway", transport: "http", enabled: true, status: "connected" }]);
    const listCached = vi.fn(async () => [{ name: "runway__generate_video", serverId: "runway", description: "video" }]);

    const projDir = tempDir("w3-proj-tool-");
    fs.mkdirSync(path.join(projDir, "docs/harness"), { recursive: true });
    fs.mkdirSync(path.join(projDir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(projDir, "scripts/deploy-check.sh"), "#!/bin/sh\necho ok\n");
    fs.writeFileSync(path.join(projDir, "docs/harness/TOOLS.md"), "# 项目工具\n\n- `scripts/deploy-check.sh`：项目外层预检脚本 <!-- syn-tool key=deploy-check -->\n");

    const ts = "2027-01-01T00:00:00.000Z";
    const mediaPubTool: P.ToolRecord = {
      toolId: "tool-media-pub", name: "media-pub", purpose: "Multi-platform publisher CLI", kind: "oneshot",
      command: "/usr/local/bin/media-pub", cwd: projDir, aliases: ["media-pub"], status: "stopped", createdAt: ts, updatedAt: ts,
      actionSchema: {
        version: 1, program: "/usr/local/bin/media-pub", defaultAction: "preflight",
        actions: { preflight: { description: "素材预检", readOnly: true, params: { file: { type: "path", required: true, flag: "--file" } } } },
      },
    };
    const localRunwayTool: P.ToolRecord = {
      toolId: "tool-runway", name: "runway", purpose: "本机视频剪辑脚本", kind: "oneshot",
      command: "/usr/local/bin/runway-local", cwd: projDir, aliases: ["runway"], status: "stopped", createdAt: ts, updatedAt: ts,
    };
    const catalogDeps = {
      localNodeId: "local-node", localMachine: "wsl-main", localMachineId: "mach-wsl-main",
      listCapabilities: () => [], listTools: () => [mediaPubTool, localRunwayTool],
      listProjects: () => [{ projectId: "proj-1", name: "DemoProj", cwd: projDir }],
      listGlobalSkills: () => [{
        id: "media-publisher", name: "media-publisher", displayName: "全局发片规程",
        description: "多平台存草稿规程说明", summaryZh: "抖音小红书发片规范", path: "/skills/media-publisher/SKILL.md",
        primarySource: "agents" as const, primarySourceLabel: "Agents 技能",
        sources: [{ kind: "agents" as const, label: "Agents 技能", path: "/skills/media-publisher/SKILL.md" }],
        sizeBytes: 120, totalDirSizeBytes: 120, fileCount: 1, updatedAt: ts,
        machineId: "mach-wsl-main", machineName: "wsl-main",
      }],
      listMcpConnections: listMcp, listGatewayMcpConnections: listGwConns, listCachedMcpTools: listCached,
    };

    const skippedCatalog = await buildCapabilityCatalog(catalogDeps, { skipExternalMcp: true });
    expect(listMcp).toHaveBeenCalledTimes(0);
    expect(listGwConns).toHaveBeenCalledTimes(0);
    expect(listCached).toHaveBeenCalledTimes(0);
    expect(skippedCatalog.items.filter((i) => i.kind === "mcp")).toHaveLength(0);

    const fullCatalog = await buildCapabilityCatalog(catalogDeps, {});
    expect(listGwConns).toHaveBeenCalledTimes(1);
    expect(listCached).toHaveBeenCalledTimes(1);
    expect(fullCatalog.items.some((i) => i.id === "mcp:gateway:runway")).toBe(true);

    const hubDir = tempDir("w3-hub-");
    fs.mkdirSync(path.join(hubDir, "mcp/services"), { recursive: true });
    const runwayMcpScript = path.join(hubDir, "runway-mcp.cjs");
    writeStdioMcpScript(runwayMcpScript, "generate_video", "Runway cloud video generation");
    fs.writeFileSync(path.join(hubDir, "mcp/services/runway.json"), JSON.stringify({ name: "Runway", command: process.execPath, args: [runwayMcpScript] }));

    const seenCatalogQueries: string[] = [];
    const mockKernel = await startHttpServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      res.writeHead(200, { "content-type": "application/json" });
      if (url.pathname === "/api/capabilities") {
        res.end(JSON.stringify([
          { id: "kb_search", moduleId: "memory", title: "kb_search", description: "检索知识库", permission: "normal", mutating: false, inputSchema: { type: "object", properties: { query: { type: "string" } } } },
          { id: "run_tool", moduleId: "toolbox", title: "run_tool", description: "运行工具箱工具", permission: "normal", mutating: true, inputSchema: { type: "object", properties: { toolId: { type: "string" }, action: { type: "string" }, args: { type: "object" } } } },
        ]));
        return;
      }
      if (url.pathname === "/api/capabilities/catalog") { seenCatalogQueries.push(url.search); res.end(JSON.stringify(skippedCatalog)); return; }
      res.end(JSON.stringify({ ok: true }));
    });

    const hub = new McpHub(hubDir, 4000, 4000, 3000, undefined, {
      stateDir: path.join(hubDir, "state"), configHome: hubDir, kernelBaseUrl: mockKernel.baseUrl, kernelAuthToken: "test-token",
    });
    onTestFinished(() => hub.close());
    await hub.probeService("runway");

    const findTools = async (args: Record<string, unknown>) => {
      const reply = await hub.rpcHub({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "find_tools", arguments: args } });
      return JSON.parse(String(reply.result.content[0].text)) as { tools: Array<Record<string, unknown>> };
    };

    const [zhHit, enHit] = [await findTools({ query: "发片" }), await findTools({ query: "media-pub" })];
    expect(seenCatalogQueries.some((q) => q.includes("skipExternalMcp=true"))).toBe(true);
    for (const res of [zhHit, enHit]) {
      expect(res.tools.find((t) => t.entryType === "toolbox" && t.toolId === "tool-media-pub")).toMatchObject({
        entryType: "toolbox", name: "syn-local__run_tool", targetNode: "local-node", toolId: "tool-media-pub",
        presetArgs: { toolId: "tool-media-pub", targetNode: "local-node" },
        parameters: { fields: expect.objectContaining({ toolId: "string", action: "string", args: "object" }) },
        codeModeAdmitted: false,
      });
    }

    const runwayHit = await findTools({ query: "runway" });
    expect(runwayHit.tools.some((t) => t.serverId === "runway" && t.name === "runway__generate_video")).toBe(true);
    expect(runwayHit.tools.some((t) => t.entryType === "toolbox" && t.toolId === "tool-runway" && t.name === "syn-local__run_tool")).toBe(true);

    expect((await findTools({ query: "deploy-check" })).tools.find((t) => t.entryType === "project_tool")).toMatchObject({
      entryType: "project_tool", callable: false, allowed: false, codeModeAdmitted: false,
    });
    expect((await findTools({ query: "全局发片规程" })).tools.find((t) => t.entryType === "skill")).toMatchObject({
      entryType: "skill", callable: false, allowed: false, skillPath: "/skills/media-publisher/SKILL.md", codeModeAdmitted: false,
    });
    expect((await findTools({ codeModeOnly: true })).tools.filter((t) => ["toolbox", "project_tool", "skill"].includes(String(t.entryType)))).toHaveLength(0);

    const codeExec = await hub.rpcHub({
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "execute_code", arguments: { code: `return { localKeys: Object.keys(tools["syn-local"] ?? {}) };` } },
    });
    const codeReport = JSON.parse(String(codeExec.result.content[0].text)) as { ok: boolean; value?: { localKeys?: string[] } };
    expect(codeReport.ok).toBe(true);
    expect(codeReport.value?.localKeys).toContain("kb_search");
    expect(codeReport.value?.localKeys).not.toContain("run_tool");

    // synMcpServer defaults includeRemoteNodes=true when omitted, preserves explicit false
    const mcpCaptured: Array<Record<string, unknown>> = [];
    const mcpKernel = await startHttpServer((req, res, body) => {
      if (req.url === "/api/capabilities/list_capability_catalog/invoke" && req.method === "POST") {
        mcpCaptured.push((JSON.parse(body) as { input: Record<string, unknown> }).input);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ result: { items: [], summary: { total: 0 } }, idempotentReplay: false }));
        return;
      }
      res.writeHead(404); res.end();
    });
    vi.stubEnv("SYN_V2_URL", mcpKernel.baseUrl);
    vi.stubEnv("SYN_V2_AUTH_TOKEN", "mcp-test-token");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await handleSynMcpLine(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "list_capability_catalog", arguments: { query: "media" } } }));
    await handleSynMcpLine(JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "list_capability_catalog", arguments: { query: "media", includeRemoteNodes: false } } }));
    expect(mcpCaptured).toEqual([{ query: "media", includeRemoteNodes: true }, { query: "media", includeRemoteNodes: false }]);
  });

  it("D. cross-machine forwarding executes on owning peer, rejects offline with 503 (never falling back locally) and legacy peer with 409", async () => {
    let peerMode: "modern" | "legacy" = "modern";
    const peerInvokes: Array<{ body: Record<string, unknown>; forwardedCaller: string | undefined }> = [];
    const peer = await startHttpServer((req, res, body) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/api/health") {
        res.end(JSON.stringify({ ok: true, version: "0.3.28", machine: { machineId: "mach-peer-mac", displayName: "Mac", hostname: "peer-mac", osKind: "mac" } }));
        return;
      }
      if (req.url === "/api/modules") { res.end(JSON.stringify([])); return; }
      if (req.url === "/api/capabilities") {
        const properties = peerMode === "modern"
          ? { toolId: { type: "string" }, action: { type: "string" }, args: { type: "object" } }
          : { toolId: { type: "string" }, name: { type: "string" } };
        res.end(JSON.stringify([{ id: "run_tool", moduleId: "toolbox", title: "run_tool", description: "run", permission: "normal", mutating: true, inputSchema: { type: "object", properties } }]));
        return;
      }
      if (req.url === "/api/capabilities/run_tool/invoke" && req.method === "POST") {
        const parsed = JSON.parse(body) as { input: Record<string, unknown> };
        peerInvokes.push({ body: parsed, forwardedCaller: req.headers["x-syn-forwarded-caller"] as string | undefined });
        res.end(JSON.stringify({
          result: { toolId: parsed.input.toolId, execution: { runId: "peer-run-1", action: parsed.input.action, normalizedArgs: parsed.input.args, exitCode: 0, ok: true, durationMs: 4, parsedResult: { onPeer: true, env: (parsed.input.args as Record<string, unknown>)?.env } } },
          idempotentReplay: false,
        }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });

    const remoteNode: P.MachineNodeConfig = { nodeId: "peer-mac", label: "Mac", baseUrl: peer.baseUrl, isLocal: false, token: "peer-tok" };
    let peerOnline = true;
    const forwardCtx = {
      machine: { machineId: "mach-wsl", displayName: "WSL", hostname: "wsl", osKind: "wsl" as const },
      nodeConfigs: () => [remoteNode],
      nodeStatus: async () => ({
        localNodeId: "local-wsl",
        source: "live",
        cachedAt: undefined,
        nodes: [{
          nodeId: "peer-mac", label: "Mac", baseUrl: peer.baseUrl, isLocal: false, online: peerOnline,
          reachable: peerOnline, failureKind: null, failureDetail: null,
          lastProbedAt: new Date().toISOString(), source: "live" as const,
          version: "0.3.28", authorized: true, checkedAt: new Date().toISOString(), cachedAt: undefined,
        }],
      }),
      lastNodeStatus: [],
    };

    const forwarded = (await forwardToolboxCapabilityToNode(
      forwardCtx, "run_tool", { toolId: "tool-mac-1", targetNode: "peer-mac", action: "deploy", args: { env: "staging" } }, { caller: "mcp-main", authCaller: "mcp" },
    )) as { execution: { parsedResult: { onPeer: boolean; env: string } } };
    expect(forwarded.execution.parsedResult).toEqual({ onPeer: true, env: "staging" });
    expect(peerInvokes).toEqual([{ forwardedCaller: "mcp", body: { input: { toolId: "tool-mac-1", action: "deploy", args: { env: "staging" } } } }]);

    peerMode = "legacy";
    await expect(
      forwardToolboxCapabilityToNode(forwardCtx, "run_tool", { toolId: "tool-mac-1", targetNode: "peer-mac", action: "deploy", args: { env: "prod" } }, { caller: "mcp-main" }),
    ).rejects.toMatchObject({ status: 409, code: "REMOTE_TOOL_ARGS_UNSUPPORTED" });
    expect(peerInvokes).toHaveLength(1);

    peerOnline = false;
    await expect(
      forwardToolboxCapabilityToNode(forwardCtx, "run_tool", { toolId: "tool-mac-1", targetNode: "peer-mac", action: "deploy", args: { env: "prod" } }, { caller: "mcp-main" }),
    ).rejects.toMatchObject({ status: 503, code: "REMOTE_TOOL_NODE_OFFLINE" });

    // End-to-end kernel call to offline peer with same-name local tool must return 503 REMOTE_TOOL_NODE_OFFLINE and NEVER run local tool
    const offlineDataDir = tempDir("w3-offline-kernel-");
    const localMarker = path.join(offlineDataDir, "local-ran-by-mistake");
    await peer.close();
    fs.writeFileSync(path.join(offlineDataDir, "nodes.json"), JSON.stringify([{ nodeId: "peer-mac", label: "Mac", baseUrl: peer.baseUrl, isLocal: false, token: "peer-tok" }]));
    const f = await fixture({ dataDir: offlineDataDir });
    await f.client.createTool({ name: "shared-deploy", kind: "oneshot", command: `touch ${JSON.stringify(localMarker)}`, cwd: offlineDataDir });
    await expect(
      f.client.invokeCapability("run_tool", { name: "shared-deploy", targetNode: "peer-mac", action: "deploy", args: { env: "prod" } }),
    ).rejects.toMatchObject({ status: 503, code: "REMOTE_TOOL_NODE_OFFLINE" });
    expect(fs.existsSync(localMarker)).toBe(false);
  });

  it("E. approved shared tool create, rename and delete trigger sharedFactSync without touching manual prose or unrelated projects", async () => {
    const f = await fixture();
    const health = await f.client.health();
    commitUnifiedConfig(f.dataDir, {
      machineId: health.machine.machineId, primaryWriterMachineId: health.machine.machineId, primaryWriterOnline: true,
      input: { baseRev: 0, domains: createDefaultUnifiedConfigDomains(), summary: "init unified config for shared tools" },
    });

    const depDir = tempDir("w3-dep-proj-");
    const unrelatedDir = tempDir("w3-unrelated-proj-");
    fs.mkdirSync(path.join(depDir, "docs/harness"), { recursive: true });
    fs.mkdirSync(path.join(unrelatedDir, "docs/harness"), { recursive: true });

    const depDocPath = path.join(depDir, "docs/harness/plan.md");
    const unrelatedDocPath = path.join(unrelatedDir, "docs/harness/plan.md");
    const manualProse = "手写区内容：保留人工维护的架构说明。";
    const unrelatedOriginal = "# 无关项目规划\n\n不依赖该共享工具。\n";
    fs.writeFileSync(depDocPath, `# 依赖项目规划\n\n<!-- syn-deps: media-pub -->\n\n${manualProse}\n`);
    fs.writeFileSync(unrelatedDocPath, unrelatedOriginal);
    await f.client.createProject({ name: "DepProj", cwd: depDir });
    await f.client.createProject({ name: "UnrelatedProj", cwd: unrelatedDir });

    const tool = await f.client.createTool({
      name: "发片器v1", purpose: "多平台存草稿", kind: "oneshot", command: "true", cwd: depDir,
      aliases: ["media-pub", "old-pub-alias"], sharedFactId: "media-pub",
    });
    const afterCreate = fs.readFileSync(depDocPath, "utf8");
    expect(afterCreate).toContain(SHARED_FACTS_BEGIN_MARKER);
    expect(afterCreate).toContain(SHARED_FACTS_END_MARKER);
    expect(afterCreate).toContain("发片器v1");
    expect(afterCreate).toContain(manualProse);
    expect(fs.readFileSync(unrelatedDocPath, "utf8")).toBe(unrelatedOriginal);

    await f.client.updateTool(tool.toolId, { name: "发片器v2", aliases: ["media-pub"] });
    const factAfterRename = readCommittedUnifiedConfig(f.dataDir).domains["runtime-and-automation"].sharedFacts.find((fact) => fact.id === "media-pub");
    expect(factAfterRename).toMatchObject({ name: "发片器v2" });
    expect(factAfterRename?.staleTerms).toEqual(expect.arrayContaining(["发片器v1", "old-pub-alias"]));
    const afterRename = fs.readFileSync(depDocPath, "utf8");
    expect(afterRename).toContain("发片器v2");
    expect(afterRename).toContain(manualProse);
    expect(fs.readFileSync(unrelatedDocPath, "utf8")).toBe(unrelatedOriginal);

    await f.client.deleteTool(tool.toolId);
    expect(readCommittedUnifiedConfig(f.dataDir).domains["runtime-and-automation"].sharedFacts.some((fact) => fact.id === "media-pub")).toBe(false);
    const afterDelete = fs.readFileSync(depDocPath, "utf8");
    expect(afterDelete).not.toContain(SHARED_FACTS_BEGIN_MARKER);
    expect(afterDelete).not.toContain(SHARED_FACTS_END_MARKER);
    expect(afterDelete).toContain(manualProse);
    expect(fs.readFileSync(unrelatedDocPath, "utf8")).toBe(unrelatedOriginal);
  });
});
