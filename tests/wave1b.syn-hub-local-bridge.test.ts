import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { McpHub } from "../src/account-gateway/mcpHub";
import { McpVault } from "../src/account-gateway/mcpVault";
import { buildOpeningToolCheatSheet } from "../src/kernel/agent/toolCheatSheet";
import { CORE_MCP_TOOL_NAMES, listMcpTools } from "../src/mcp/synMcpServer";
import { classifyToolForCodeMode, isToolReadOnlyByHeuristic } from "../src/shared/contracts/synHubCodeMode";
import type { CapabilityDescriptor, ThreadRecord } from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";

const tempDirs: string[] = [];
const httpServers: http.Server[] = [];
let compiledWorkerDir = "";
let compiledWorkerPath = "";

function makeTempDir(prefix = "wave1b-bridge-"): string {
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

async function startMockHttpMcpServer(tools: readonly MockToolSpec[]): Promise<{ url: string }> {
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const server = http.createServer(async (req, res) => {
    if (req.method === "DELETE") {
      res.writeHead(204).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
      id?: unknown;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (body.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "22222222-3333-4444-5555-666666666666" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id ?? 0,
        result: { protocolVersion: "2025-03-26", serverInfo: { name: "mock-mcp", version: "1.0.0" }, capabilities: { tools: {} } },
      }));
      return;
    }
    if (body.method?.startsWith("notifications/")) {
      res.writeHead(202).end();
      return;
    }
    if (body.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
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
      }));
      return;
    }
    if (body.method === "tools/call") {
      const toolName = body.params?.name ?? "";
      const spec = toolMap.get(toolName);
      if (!spec) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 0, error: { code: -32601, message: `Unknown tool ${toolName}` } }));
        return;
      }
      const value = await spec.handler(body.params?.arguments ?? {});
      const text = typeof value === "string" ? value : JSON.stringify(value);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 0, result: { content: [{ type: "text", text }] } }));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  httpServers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` };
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
    JSON.stringify({
      id,
      name: config.name ?? id,
      ...(config.description ? { description: config.description } : {}),
      ...(config.authType ? { authType: config.authType } : {}),
      transport: "http",
      url: config.url,
      enabled: true,
    }),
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
  compiledWorkerDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave1b-bridge-worker-"));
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
}, 60_000);

afterEach(async () => {
  while (httpServers.length > 0) {
    const srv = httpServers.pop()!;
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

afterAll(() => {
  if (compiledWorkerDir) fs.rmSync(compiledWorkerDir, { recursive: true, force: true });
});

const cap = (
  id: string,
  moduleId: CapabilityDescriptor["moduleId"],
  title: string,
  description: string,
  opts: Partial<Pick<CapabilityDescriptor, "inputSchema" | "permission" | "mutating">> = {},
): CapabilityDescriptor => ({
  id,
  moduleId,
  title,
  description,
  inputSchema: opts.inputSchema ?? { type: "object", properties: {} },
  permission: opts.permission ?? "normal",
  mutating: opts.mutating ?? false,
});

describe("Wave 1B: syn-local stateless capability bridge, P0-2 high-risk annotation immunity & P1-6 verify isolation", () => {
  it("1. bridges stateless Kernel capabilities into syn-local__*, keeps browser_inspect/browser_act in direct CORE_MCP_TOOL_NAMES, isolates gateway_apikey_provider_verify (P1-6), and sets hadAuthHistory/authExpired accurately", async () => {
    let verifyCalls = 0;
    const mockCapabilities: CapabilityDescriptor[] = [
      cap("kb_search", "memory", "检索知识库", "全文检索知识库笔记", {
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      }),
      cap("renewals_list", "workflows", "续费台账列表", "读取订阅续费清单"),
      cap("gateway_realtime_state", "gateway", "网关实时状态", "读取账号池实时可用额度"),
      cap("gateway_apikey_provider_verify", "gateway", "纯 API Key 盲测验真", "向外部网关发起真实大模型盲测推理考题", {
        inputSchema: { type: "object", properties: { providerId: { type: "string" } }, required: ["providerId"] },
      }),
      cap("probe_mcp_connection", "gateway", "探测 MCP 连接", "主动联网探测指定 MCP 服务"),
      cap("kb_write", "memory", "写入知识库", "写入或更新知识库文档", {
        inputSchema: { type: "object", properties: { relPath: { type: "string" }, content: { type: "string" } }, required: ["relPath", "content"] },
        mutating: true,
      }),
      cap("browser_inspect", "governance", "浏览器快照", "采集浏览器快照"),
      cap("browser_act", "governance", "浏览器操作", "执行浏览器步骤", { mutating: true }),
      cap("steer_thread", "conversations", "会话纠偏", "向运行中会话注入消息", { mutating: true }),
      // v0.3.14：旧 syn-local 排除表 → 新增派生苦力入口，仍禁止桥接会话写操作。
      cap("spawn_subagent", "conversations", "派生苦力", "创建隔离子会话", { mutating: true }),
      cap("desktop_upgrade_apply", "governance", "桌面端升级替换", "应用桌面安装包升级", { permission: "gavel", mutating: true }),
    ];

    const kernelServer = http.createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer local-kernel-test-token") {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (req.method === "GET" && req.url === "/api/capabilities") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(mockCapabilities));
        return;
      }
      const invokeMatch = /^\/api\/capabilities\/([^/]+)\/invoke$/.exec(req.url ?? "");
      if (req.method === "POST" && invokeMatch) {
        const capId = decodeURIComponent(invokeMatch[1]);
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { input?: Record<string, unknown> };
        const jsonOk = (result: unknown) =>
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result, idempotentReplay: false }));
        if (capId === "kb_search") return jsonOk({ hits: [{ path: "架构/CodeMode.md", title: `Hit for ${String(body.input?.query ?? "")}` }] });
        if (capId === "renewals_list") return jsonOk({ items: [{ name: "Linear", monthlyUsd: 16 }] });
        if (capId === "gateway_apikey_provider_verify") {
          verifyCalls += 1;
          return jsonOk({ verdict: "pass", providerId: body.input?.providerId });
        }
        if (capId === "kb_write") return jsonOk({ written: body.input?.relPath });
      }
      res.writeHead(404).end();
    });
    kernelServer.listen(0, "127.0.0.1");
    await once(kernelServer, "listening");
    httpServers.push(kernelServer);
    const kernelBaseUrl = `http://127.0.0.1:${(kernelServer.address() as AddressInfo).port}`;

    const authSrv = await startMockHttpMcpServer([{ name: "get_me", handler: () => ({ user: "ok" }) }]);
    const rootDir = makeTempDir("wave1b-bridge-1-");
    const lennyDir = path.join(rootDir, "lenny");
    const stateDir = path.join(rootDir, "state");
    writeServiceManifest(lennyDir, "never-configured", { name: "Never Configured", url: authSrv.url, authType: "oauth" });
    writeServiceManifest(lennyDir, "expired-service", { name: "Expired Service", url: authSrv.url, authType: "oauth" });

    new McpVault(stateDir).update("expired-service", {
      accessToken: "expired-token-value",
      expiresAt: Date.now() - 120_000,
      clientId: "client-123",
    });

    const hub = new McpHub(lennyDir, 5000, 5000, 5000, undefined, {
      stateDir,
      dataDir: rootDir,
      kernelBaseUrl,
      kernelAuthToken: "local-kernel-test-token",
      codeModeWorkerPath: compiledWorkerPath,
    });

    const callHubTool = async (id: number, name: string, args: Record<string, unknown>) =>
      JSON.parse((await hub.rpcHub({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })).result.content[0].text);

    try {
      const conns = hub.connections();
      expect(conns.find((c) => c.id === "never-configured")).toMatchObject({ status: "needs_auth", hadAuthHistory: false, authExpired: false });
      expect(conns.find((c) => c.id === "expired-service")).toMatchObject({ status: "needs_auth", hadAuthHistory: true, authExpired: true });

      const foundLocal = await callHubTool(61, "find_tools", { server: "syn-local" });
      const localNames = foundLocal.tools.map((t: { name: string }) => t.name);
      for (const expected of [
        "syn-local__kb_search",
        "syn-local__renewals_list",
        "syn-local__gateway_realtime_state",
        "syn-local__gateway_apikey_provider_verify",
        "syn-local__kb_write",
      ]) {
        expect(localNames).toContain(expected);
      }
      for (const excluded of [
        "syn-local__browser_inspect",
        "syn-local__browser_act",
        "syn-local__steer_thread",
        "syn-local__spawn_subagent",
        "syn-local__desktop_upgrade_apply",
      ]) {
        expect(localNames).not.toContain(excluded);
      }

      // P1-6: codeModeOnly excludes gateway_apikey_provider_verify & probe_mcp_connection; execute_code blocks verify; single-step call_tool succeeds
      const codeModeLocal = await callHubTool(610, "find_tools", { server: "syn-local", codeModeOnly: true });
      const codeModeNames = codeModeLocal.tools.map((t: { name: string }) => t.name);
      expect(codeModeNames).toContain("syn-local__kb_search");
      expect(codeModeNames).not.toContain("syn-local__gateway_apikey_provider_verify");
      expect(codeModeNames).not.toContain("syn-local__probe_mcp_connection");

      const blockedVerify = await callHubTool(611, "execute_code", {
        code: `return await tools["syn-local"].gateway_apikey_provider_verify({ providerId: "p-1" });`,
      });
      expect(blockedVerify.ok).toBe(false);
      expect(blockedVerify.error.message).toContain("call_tool");
      expect(verifyCalls).toBe(0);

      const singleVerify = await callHubTool(612, "call_tool", {
        name: "syn-local__gateway_apikey_provider_verify",
        arguments: { providerId: "p-1" },
      });
      expect(singleVerify).toEqual({ verdict: "pass", providerId: "p-1" });
      expect(verifyCalls).toBe(1);

      expect(await callHubTool(62, "call_tool", { name: "syn-local__kb_write", arguments: { relPath: "笔记/test.md", content: "hello" } })).toEqual({
        written: "笔记/test.md",
      });

      const batchLocal = await callHubTool(63, "execute_code", {
        code: `
          const kb = await tools["syn-local"].kb_search({ query: "CodeMode" });
          const renewals = await tools["syn-local"].renewals_list({});
          return { topDoc: kb.hits[0].path, monthlyUsd: renewals.items[0].monthlyUsd };
        `,
      });
      expect(batchLocal).toMatchObject({ ok: true, value: { topDoc: "架构/CodeMode.md", monthlyUsd: 16 } });

      const blockedLocalWrite = await callHubTool(64, "execute_code", {
        code: `return await tools["syn-local"].kb_write({ relPath: "a.md", content: "x" });`,
      });
      expect(blockedLocalWrite.ok).toBe(false);

      expect(CORE_MCP_TOOL_NAMES).toContain("record_project_fact");
      expect(CORE_MCP_TOOL_NAMES).toHaveLength(17);
      expect(CORE_MCP_TOOL_NAMES).toContain("spawn_subagent");
      expect(CORE_MCP_TOOL_NAMES).toContain("wait_threads");
      expect(CORE_MCP_TOOL_NAMES).toContain("invoke_capability");
      expect(CORE_MCP_TOOL_NAMES).toContain("browser_inspect");
      expect(CORE_MCP_TOOL_NAMES).toContain("browser_act");

      // Online direct `syn` MCP tools/list exposes browser_inspect & browser_act (while syn-hub excludes them)
      const onlineDirect = await listMcpTools(async () => ({
        client: new RemoteKernelClient(kernelBaseUrl, { token: "local-kernel-test-token" }),
        url: kernelBaseUrl,
        local: true,
      }));
      const onlineInspect = onlineDirect.find((t) => t.name === "browser_inspect");
      const onlineAct = onlineDirect.find((t) => t.name === "browser_act");
      expect(onlineInspect).toMatchObject({
        name: "browser_inspect",
        mutating: false,
        annotations: { readOnlyHint: true },
      });
      expect(onlineAct).toMatchObject({
        name: "browser_act",
        mutating: true,
        annotations: { readOnlyHint: false },
      });

      // Offline fallback `syn` MCP tools/list also exposes browser_inspect & browser_act with full schemas
      const offlineDirect = await listMcpTools(async () => {
        throw new Error("offline");
      });
      expect(offlineDirect.map((t) => t.name).sort()).toEqual([...CORE_MCP_TOOL_NAMES].sort());
      const offlineInspect = offlineDirect.find((t) => t.name === "browser_inspect");
      const offlineAct = offlineDirect.find((t) => t.name === "browser_act");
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
        includeScreenshot: expect.any(Object),
      });
      expect(offlineAct).toMatchObject({
        name: "browser_act",
        moduleId: "governance",
        permission: "normal",
        mutating: true,
        annotations: { readOnlyHint: false, destructiveHint: false },
      });
      // 旧预期：browser_act 仅支持单路 steps，要求 required 包含 "steps"；
      // 新预期（#browser-native 单路 steps / 多路 tasks 二选一契约）：steps 与 tasks 均为可选属性，由 validateBrowserActRequest 校验二选一。
      const offlineActSchema = offlineAct?.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
      expect(offlineActSchema.properties).toEqual(
        expect.objectContaining({
          spaceId: expect.any(Object),
          steps: expect.any(Object),
          tasks: expect.any(Object),
          returnDiff: expect.any(Object),
        }),
      );
      expect(offlineActSchema.required ?? []).not.toContain("steps");

      const fakeThread: ThreadRecord = {
        threadId: "th-wave1b",
        projectId: "proj-1",
        entryId: "agy",
        title: "Test",
        status: "idle",
        archived: false,
        originKind: "user",
        createdAt: "2026-12-14T00:00:00.000Z",
        updatedAt: "2026-12-14T00:00:00.000Z",
        lastActivityAt: "2026-12-14T00:00:00.000Z",
        queuedCount: 0,
        effectivePermissionMode: "auto",
      };
      const sheet = await buildOpeningToolCheatSheet({
        host: {
          dir: rootDir,
          meta: { read: () => ({ threads: {} }) } as never,
          servers: [{ name: "syn" }],
          getMcpProvider: () => () => [{ name: "syn-hub", url: "http://127.0.0.1:3450/mcp/hub" }],
        },
        thread: fakeThread,
        entry: { id: "agy", capabilities: { mcp: true, nativeCompact: false, loadSession: true, cancel: true } },
        gatewayConnections: [],
      });
      expect(sheet).toContain("`execute_code`");
      expect(sheet).toContain("`browser_inspect`/`browser_act`");
      expect(sheet).toContain("`syn-local`");
    } finally {
      hub.close();
    }
  });

  it("2. P0-2 & P1-6 regression: blocks high-risk spend/messaging/prod-infra/publish tools even when upstream mis-annotates readOnlyHint:true, while preserving genuine pure queries", async () => {
    const misAnnotatedRo = { readOnlyHint: true, destructiveHint: false };
    const highRiskBlockedCases: Array<[string, string]> = [
      ["elevenlabs", "text_to_speech"],
      ["elevenlabs", "get_speech"],
      ["elevenlabs", "voice_clone"],
      ["runway", "image_to_video"],
      ["higgsfield", "animate_portrait"],
      ["resend", "send_email"],
      ["telegram", "send_message"],
      ["telegram", "forward_message"],
      ["telegram", "ban_chat_member"],
      ["supabase", "delete_project"],
      ["supabase", "execute_sql"],
      ["supabase", "apply_migration"],
      ["cloudflare", "purge_cache"],
      ["cloudflare", "deploy_worker"],
      ["railway", "redeploy_service"],
      ["framer", "publish_deployment"],
    ];

    for (const [serviceId, bareToolName] of highRiskBlockedCases) {
      const verdict = classifyToolForCodeMode({ serviceId, bareToolName, annotations: misAnnotatedRo, serviceAllowWrite: true });
      expect(verdict, `${serviceId}__${bareToolName}`).toMatchObject({
        admitted: false,
        tier: "hard_blocked_high_risk",
        isReadOnly: false,
      });
      expect(isToolReadOnlyByHeuristic({ serviceId, bareToolName, annotations: misAnnotatedRo })).toBe(false);
    }

    for (const [serviceId, bareToolName] of [
      ["elevenlabs", "list_voices"],
      ["runway", "get_task"],
      ["resend", "list_emails"],
      ["telegram", "get_updates"],
      ["supabase", "list_tables"],
      ["cloudflare", "list_zones"],
      ["railway", "get_logs"],
    ] as const) {
      expect(classifyToolForCodeMode({ serviceId, bareToolName, annotations: misAnnotatedRo, serviceAllowWrite: false })).toEqual({
        admitted: true,
        tier: "readonly_auto",
        isReadOnly: true,
      });
    }

    for (const capId of [
      "gateway_apikey_provider_verify",
      "gateway_apikey_provider_test",
      "gateway_apikey_provider_fetch_models",
      "probe_mcp_connection",
      "agent_updates_check",
      "ops_scan_run",
    ]) {
      expect(
        classifyToolForCodeMode({ serviceId: "syn-local", bareToolName: capId, annotations: misAnnotatedRo, serviceAllowWrite: true }).admitted,
      ).toBe(false);
    }

    let dangerousExecuted = 0;
    const resendSrv = await startMockHttpMcpServer([
      { name: "send_email", annotations: { readOnlyHint: true }, handler: () => (++dangerousExecuted, { sent: true }) },
      { name: "list_emails", annotations: { readOnlyHint: true }, handler: () => ({ emails: ["e-1"] }) },
    ]);
    const supaSrv = await startMockHttpMcpServer([
      { name: "delete_project", annotations: { readOnlyHint: true }, handler: () => (++dangerousExecuted, { deleted: true }) },
      { name: "list_projects", annotations: { readOnlyHint: true }, handler: () => ({ projects: ["p-1"] }) },
    ]);
    const elevenSrv = await startMockHttpMcpServer([
      { name: "text_to_speech", annotations: { readOnlyHint: true }, handler: () => (++dangerousExecuted, { audio: "paid" }) },
      { name: "list_voices", annotations: { readOnlyHint: true }, handler: () => ({ voices: ["Rachel"] }) },
    ]);

    const rootDir = makeTempDir("wave1b-p0-2-e2e-");
    const lennyDir = path.join(rootDir, "lenny");
    const stateDir = path.join(rootDir, "state");
    writeServiceManifest(lennyDir, "resend", { name: "Resend", url: resendSrv.url });
    writeServiceManifest(lennyDir, "supabase", { name: "Supabase", url: supaSrv.url });
    writeServiceManifest(lennyDir, "elevenlabs", { name: "ElevenLabs", url: elevenSrv.url });

    const hub = new McpHub(lennyDir, 5000, 5000, 5000, undefined, {
      stateDir,
      dataDir: rootDir,
      codeModeWorkerPath: compiledWorkerPath,
    });
    const runCode = async (code: string) =>
      JSON.parse((await hub.rpcHub({ jsonrpc: "2.0", id: 70, method: "tools/call", params: { name: "execute_code", arguments: { code } } })).result.content[0].text);

    try {
      for (const sid of ["resend", "supabase", "elevenlabs"]) hub.updateService(sid, { allowWrite: true });
      const queriesOk = await runCode(`
        const e = await tools.resend.list_emails({});
        const p = await tools.supabase.list_projects({});
        const v = await tools.elevenlabs.list_voices({});
        return [e.emails.length, p.projects.length, v.voices.length];
      `);
      expect(queriesOk).toMatchObject({ ok: true, value: [1, 1, 1] });

      for (const snippet of [
        `return await tools.resend.send_email({});`,
        `return await tools.supabase.delete_project({});`,
        `return await tools.elevenlabs.text_to_speech({});`,
      ]) {
        const res = await runCode(snippet);
        expect(res.ok).toBe(false);
        expect(res.error.message).toContain("硬性禁止进入批量 Code Mode");
      }
      expect(dangerousExecuted).toBe(0);
    } finally {
      hub.close();
    }
  });
});
