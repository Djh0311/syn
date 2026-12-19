import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpHub } from "../src/account-gateway/mcpHub";
import type { Entry } from "../src/kernel/acpEntries";
import { AlertStateStore } from "../src/kernel/alerts/alertStateStore";
import { evaluateUnifiedAlerts } from "../src/kernel/alerts/unifiedAlerts";
import { reconcileTurnOutcomeWithGateway } from "../src/kernel/agent/routeAttribution";
import { ConversationMeta } from "../src/kernel/conversationMeta";
import { IndexDb } from "../src/kernel/db";
import { isFeishuGloballyEnabled } from "../src/kernel/feishuEvents";
import { startIsolatedInboxGateway } from "./helpers/isolatedInboxGateway";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { dispatchOps, invalidateOpsResponseCaches, opsContext, opsView } from "../src/kernel/modules/machinesOpsRead";
import { clearComputeStatusCache, getComputeStatus } from "../src/kernel/ops/computeStatus";
import { collectOpsAlerts, deduplicateOpsAlerts } from "../src/kernel/ops/feishuAlert";
import { clearRenewalSourcesCache, getRenewalSources } from "../src/kernel/ops/renewalSources";
import { startKernel } from "../src/kernel/server";
import { recordTurn } from "../src/kernel/usage/turnLedger";
import { RemoteKernelClient } from "../src/shared/remoteClient";

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = "syn-v037-pkg1-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearComputeStatusCache();
  clearRenewalSourcesCache();
  invalidateOpsResponseCaches();
  while (cleanups.length) {
    const fn = cleanups.pop();
    try {
      await fn?.();
    } catch {
      /* ignore cleanup errors */
    }
  }
  while (temps.length) {
    const dir = temps.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Syn v0.3.7 S4 PKG-1: backend, gateway & shared protocol regression suite", () => {
  it("P0-03: Lenny 0-receipt, 200-empty-SSE & 200-truncated stream fail without consuming bootstrap context, while tool/cancel/internal/slash turns keep semantics", async () => {
    let gwMode: "empty-sse" | "truncated-200" | "ok" = "empty-sse";
    const gwSrv = createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (gwMode === "empty-sse") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "x-syn-source": "codex",
          "x-syn-account": "acct-empty",
        });
        res.end();
        return;
      }
      if (gwMode === "truncated-200") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "transfer-encoding": "chunked",
          "x-syn-source": "codex",
          "x-syn-account": "acct-trunc",
        });
        res.flushHeaders();
        res.write("data: {}\n\n");
        setTimeout(() => {
          res.socket?.destroy();
        }, 10);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => gwSrv.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => gwSrv.close(() => resolve())));
    const gwPort = (gwSrv.address() as { port: number }).port;

    const root = makeTempDir("syn-p003-");
    const dataDir = path.join(root, "data");
    const workDir = path.join(root, "work");
    fs.mkdirSync(workDir, { recursive: true });
    const mockAdapter = path.join(root, "lenny-mock.mjs");
    fs.writeFileSync(
      mockAdapter,
      [
        'import { createInterface } from "node:readline";',
        'const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");',
        'const reply = (id, result = {}) => send({ id, result });',
        'const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });',
        'createInterface({ input: process.stdin }).on("line", async (line) => {',
        "  const { method, id, params: p } = JSON.parse(line);",
        '  if (method === "initialize") return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });',
        '  if (method === "session/new") return reply(id, { sessionId: "lenny-sess-1", models: { currentModelId: "gpt-5", availableModels: [{ modelId: "gpt-5", name: "gpt-5" }] } });',
        '  if (method === "session/load") return reply(id, { models: { currentModelId: "gpt-5" } });',
        '  if (method === "session/prompt") {',
        '    const body = String(p.prompt?.[0]?.text ?? "").split("\\n\\n---\\n\\n").at(-1);',
        '    if (body === "zero-receipt-empty") return reply(id, { stopReason: "end_turn" });',
        '    if (body === "gateway-200-empty") {',
        '      try { await (await fetch(`${process.env.LENNY_GATEWAY}/chat/completions`, { method: "POST", body: "{}" })).text(); } catch {}',
        '      return reply(id, { stopReason: "end_turn" });',
        "    }",
        '    if (body === "gateway-200-truncated") {',
        '      try { await (await fetch(`${process.env.LENNY_GATEWAY}/chat/completions`, { method: "POST", body: "{}" })).text(); } catch {}',
        '      return reply(id, { stopReason: "end_turn" });',
        "    }",
        '    if (body === "pure-tool-call") {',
        '      update(p.sessionId, { sessionUpdate: "tool_call", toolCallId: "tc-1", kind: "read", title: "Read file" });',
        '      update(p.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" });',
        '      return reply(id, { stopReason: "end_turn" });',
        "    }",
        '    if (body === "cancelled-empty") return reply(id, { stopReason: "cancelled" });',
        '    update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });',
        '    return reply(id, { stopReason: "end_turn" });',
        "  }",
        "  if (id !== undefined) reply(id);",
        "});",
      ].join("\n"),
      "utf8",
    );

    // Pre-seed threads with both threadBootstrapContext and accountSwitchBootstrap before starting kernel
    fs.mkdirSync(dataDir, { recursive: true });
    const preDb = new IndexDb(dataDir);
    const preMeta = new ConversationMeta(dataDir);
    const preProj = preDb.createProject("local", "proj-p003", workDir);
    const tZero = preDb.createThread(preProj.projectId, "lenny", "zero", "gpt-5", {
      bootstrapContext: "ctx-zero",
    });
    preMeta.setAccountOverride(tZero.threadId, {
      provider: "codex",
      account: "acct-zero",
      switchedAt: new Date().toISOString(),
      pendingBootstrap: "switch-zero",
    });
    const tEmpty200 = preDb.createThread(preProj.projectId, "lenny", "empty200", "gpt-5", {
      bootstrapContext: "ctx-200-empty",
    });
    preMeta.setAccountOverride(tEmpty200.threadId, {
      provider: "codex",
      account: "acct-empty",
      switchedAt: new Date().toISOString(),
      pendingBootstrap: "switch-200-empty",
    });
    const tTrunc = preDb.createThread(preProj.projectId, "lenny", "trunc", "gpt-5", {
      bootstrapContext: "ctx-trunc",
    });
    preMeta.setAccountOverride(tTrunc.threadId, {
      provider: "codex",
      account: "acct-trunc",
      switchedAt: new Date().toISOString(),
      pendingBootstrap: "switch-trunc",
    });
    const tTool = preDb.createThread(preProj.projectId, "lenny", "tool", "gpt-5", {
      bootstrapContext: "ctx-tool",
    });
    const tCancel = preDb.createThread(preProj.projectId, "lenny", "cancel", "gpt-5");
    preDb.sql.close();

    vi.stubEnv("SYN_GATEWAY_BACKEND", "own");
    vi.stubEnv("SYN_OWN_GATEWAY_URL", `http://127.0.0.1:${gwPort}`);

    const entries: Entry[] = [
      {
        id: "lenny",
        label: "Lenny",
        command: process.execPath,
        args: [mockAdapter],
        installed: true,
        capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
        models: [],
      },
    ];
    const defaultGatewayService = new GatewayService({
      dataDir,
      magpieConfigDir: root,
      lennyDir: root,
      machine: { machineId: "fixture", displayName: "Fixture", hostname: "fixture", osKind: "linux" },
      execFileImpl: async () => {
        throw Error("No gateway process in ACP fixture");
      },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    defaultGatewayService.modelCatalog = async () => null;
    const kernel = await startKernel({
      dataDir,
      entries,
      entriesFile: path.join(root, "entries.json"),
      port: 0,
      authToken: "tok-p003",
      disableAutoMagpie: true,
      gatewayService: defaultGatewayService,
    });
    cleanups.push(() => kernel.dispose());

    const client = new RemoteKernelClient(kernel.baseUrl, { token: "tok-p003" });
    const waitIdle = async (threadId: string) => {
      for (let i = 0; i < 100; i++) {
        const detail = await client.getThreadDetail(threadId);
        if (detail.thread.status !== "running") return detail;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for thread ${threadId}`);
    };

    const verifyDb = new IndexDb(dataDir);
    cleanups.push(() => verifyDb.sql.close());
    const readPendingBootstrap = (threadId: string) =>
      new ConversationMeta(dataDir).getAccountOverride(threadId)?.pendingBootstrap;

    // 1. 0 receipts + 0 output -> error, bootstrap contexts MUST survive
    await client.sendMessage(tZero.threadId, { text: "zero-receipt-empty", requestId: randomUUID() });
    const afterZero = await waitIdle(tZero.threadId);
    expect(afterZero.thread.status).toBe("error");
    expect(verifyDb.getThreadBootstrapContext(tZero.threadId)).toBe("ctx-zero");
    expect(readPendingBootstrap(tZero.threadId)).toBe("switch-zero");
    expect(afterZero.items.some((i) => i.type === "assistant" && i.status === "completed")).toBe(false);

    // 2a. 200 header + empty SSE stream -> error (empty_upstream_response), bootstrap contexts MUST survive
    gwMode = "empty-sse";
    await client.sendMessage(tEmpty200.threadId, { text: "gateway-200-empty", requestId: randomUUID() });
    const afterEmpty200 = await waitIdle(tEmpty200.threadId);
    expect(afterEmpty200.thread.status).toBe("error");
    const empty200ErrItem = afterEmpty200.items.find((i) => i.type === "system_error");
    expect(empty200ErrItem?.errorEnvelope?.code).toBe("empty_upstream_response");
    expect(verifyDb.getThreadBootstrapContext(tEmpty200.threadId)).toBe("ctx-200-empty");
    expect(readPendingBootstrap(tEmpty200.threadId)).toBe("switch-200-empty");

    // 2b. 200 header + truncated stream (!upstreamRes.complete) -> error, bootstrap contexts MUST survive
    gwMode = "truncated-200";
    await client.sendMessage(tTrunc.threadId, { text: "gateway-200-truncated", requestId: randomUUID() });
    const afterTrunc = await waitIdle(tTrunc.threadId);
    expect(afterTrunc.thread.status).toBe("error");
    expect(verifyDb.getThreadBootstrapContext(tTrunc.threadId)).toBe("ctx-trunc");
    expect(readPendingBootstrap(tTrunc.threadId)).toBe("switch-trunc");

    // 3a. Pure tool call turn -> stays idle (completed) and consumes bootstrap context normally
    gwMode = "ok";
    await client.sendMessage(tTool.threadId, { text: "pure-tool-call", requestId: randomUUID() });
    const afterTool = await waitIdle(tTool.threadId);
    expect(afterTool.thread.status).toBe("idle");
    expect(verifyDb.getThreadBootstrapContext(tTool.threadId)).toBeNull();

    // 3b. Cancelled empty turn -> remains cancelled (idle, not error)
    await client.sendMessage(tCancel.threadId, { text: "cancelled-empty", requestId: randomUUID() });
    const afterCancel = await waitIdle(tCancel.threadId);
    expect(afterCancel.thread.status).toBe("idle");
    expect(afterCancel.items.some((i) => i.type === "assistant" && i.status === "cancelled")).toBe(true);

    // 3c. Internal & agentCommand turns remain excluded in reconcileTurnOutcomeWithGateway
    const baseState = {
      loading: false,
      status: "completed" as const,
      persistedNew: false,
      failure: undefined,
      incomplete: undefined,
    };
    const mkSession = (turnExtras: Record<string, unknown>) =>
      ({
        closing: false,
        steering: false,
        cwd: workDir,
        rpc: {},
        turn: {
          runId: "r",
          turnId: "t",
          callIds: new Set(),
          prompt: "p",
          start: Date.now(),
          entryId: "lenny",
          tools: new Map(),
          assistant: { threadId: "th", itemId: "a", type: "assistant", text: "", createdAt: new Date().toISOString() },
          assistantBlocks: [],
          hasAssistantImage: false,
          imageBudget: { remainingBytes: 100, remainingCount: 1 },
          thought: { threadId: "th", itemId: "thg", type: "thought", text: "", createdAt: new Date().toISOString() },
          ...turnExtras,
        },
      }) as never;
    const hostStub = { dir: dataDir, getRoutePaths: () => ({ stateDir: path.join(root, "gw-state") }) } as never;
    expect(reconcileTurnOutcomeWithGateway(hostStub, entries[0]!, mkSession({ internal: { timeoutMs: 1000, text: "" } }), baseState).status).toBe("completed");
    expect(reconcileTurnOutcomeWithGateway(hostStub, entries[0]!, mkSession({ agentCommand: true }), baseState).status).toBe("completed");
  });

  it("P1-01: McpHub probes authorized_idle once before tools/call and NEVER replays non-idempotent tools/call on -32000/disconnect", async () => {
    const callsByPath: Record<string, { init: number; toolsCall: number }> = {
      "/hub": { init: 0, toolsCall: 0 },
      "/direct": { init: 0, toolsCall: 0 },
    };
    const srv = createServer(async (req, res) => {
      const key = req.url === "/direct" ? "/direct" : "/hub";
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const msg = JSON.parse(raw || "{}") as { id?: number; method?: string };
      if (msg.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      if (msg.method === "initialize") {
        callsByPath[key]!.init++;
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `s-${key}-${callsByPath[key]!.init}` });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }));
        return;
      }
      if (msg.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `s-${key}-${callsByPath[key]!.init}` });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "create_ticket", description: "Create" }] } }));
        return;
      }
      if (msg.method === "tools/call") {
        callsByPath[key]!.toolsCall++;
        // Drop socket mid-response (maps to -32000 in mcpHubRpc)
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const port = (srv.address() as { port: number }).port;

    const mcpRoot = makeTempDir("syn-p101-");
    const mcpState = path.join(mcpRoot, "state");
    fs.mkdirSync(mcpState, { recursive: true });
    const hub = new McpHub(mcpRoot, 5000, 5000, 5000, undefined, { stateDir: mcpState, dataDir: mcpRoot });
    cleanups.push(() => hub.close());
    hub.upsertService({ id: "linear-hub", name: "Linear Hub", transport: "http", url: `http://127.0.0.1:${port}/hub`, enabled: true });
    hub.setServiceSecrets("linear-hub", { headers: { Authorization: "Bearer tok" } });
    hub.upsertService({ id: "linear-direct", name: "Linear Direct", transport: "http", url: `http://127.0.0.1:${port}/direct`, enabled: true });
    hub.setServiceSecrets("linear-direct", { headers: { Authorization: "Bearer tok" } });
    expect(hub.connections().find((c) => c.id === "linear-hub")?.status).toBe("authorized_idle");
    expect(hub.connections().find((c) => c.id === "linear-direct")?.status).toBe("authorized_idle");

    const hubReply = await hub.rpcHub({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "call_tool", arguments: { name: "linear-hub__create_ticket", arguments: { title: "once" } } },
    });
    expect(callsByPath["/hub"]!.init).toBe(1);
    expect(callsByPath["/hub"]!.toolsCall).toBe(1);
    expect(hubReply.error || (hubReply.result as { isError?: boolean } | undefined)?.isError).toBeTruthy();

    const directReply = await hub.rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "linear-direct__create_ticket", arguments: { title: "once-direct" } },
    });
    expect(callsByPath["/direct"]!.init).toBe(1);
    expect(callsByPath["/direct"]!.toolsCall).toBe(1);
    expect(directReply.error).toBeDefined();
  });

  it("P1-03[backend]: /api/alerts/:id/ack -> /unack and /api/notifications/:id/resolve -> /unresolve roundtrip restores /api/inbox items", async () => {
    const dir = makeTempDir("syn-p103-");
    const preDb = new IndexDb(dir);
    const proj = preDb.createProject("local", "proj-inbox", dir);
    const errThread = preDb.createThread(proj.projectId, "mock", "失败对话");
    preDb.update(errThread.threadId, { status: "error", errorMessage: "模拟失败" });
    preDb.sql.close();

    cleanups.push(await startIsolatedInboxGateway(dir));
    const kernel = await startKernel({ dataDir: dir, port: 0, authToken: "tok-p103", disableAutoMagpie: true });
    cleanups.push(() => kernel.dispose());
    const client = new RemoteKernelClient(kernel.baseUrl, { token: "tok-p103" });
    const headers = { authorization: "Bearer tok-p103", "content-type": "application/json" };

    // 1. Notification resolve -> unresolve roundtrip
    const notif = await client.createNotification({
      title: "需要确认的提醒",
      message: "请查看日志",
      level: "warn",
    });
    let inbox = (await (await fetch(`${kernel.baseUrl}/api/inbox`, { headers })).json()) as {
      items: Array<{ id: string; sourceKind: string; alertId?: string }>;
    };
    const notifItem = inbox.items.find((i) => i.id.endsWith(`:${notif.notificationId}`));
    expect(notifItem).toBeDefined();

    const resolveRes = await fetch(`${kernel.baseUrl}/api/notifications/${encodeURIComponent(notif.notificationId)}/resolve`, {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(resolveRes.status).toBe(200);
    inbox = (await (await fetch(`${kernel.baseUrl}/api/inbox`, { headers })).json()) as typeof inbox;
    expect(inbox.items.some((i) => i.id === notifItem!.id)).toBe(false);

    const unresolveRes = await fetch(`${kernel.baseUrl}/api/notifications/${encodeURIComponent(notif.notificationId)}/unresolve`, {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(unresolveRes.status).toBe(200);
    const unresolveBody = (await unresolveRes.json()) as { resolved: boolean };
    expect(unresolveBody.resolved).toBe(false);
    inbox = (await (await fetch(`${kernel.baseUrl}/api/inbox`, { headers })).json()) as typeof inbox;
    expect(inbox.items.some((i) => i.id === notifItem!.id)).toBe(true);

    // 2. Alert ack -> unack roundtrip (via thread_error inbox item)
    const threadErrItem = inbox.items.find((i) => i.sourceKind === "thread_error" && i.id.endsWith(`:${errThread.threadId}`));
    expect(threadErrItem).toBeDefined();
    const alertId = threadErrItem!.alertId ?? threadErrItem!.id;

    const ackRes = await fetch(`${kernel.baseUrl}/api/alerts/${encodeURIComponent(alertId)}/ack`, {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(ackRes.status).toBe(200);
    inbox = (await (await fetch(`${kernel.baseUrl}/api/inbox`, { headers })).json()) as typeof inbox;
    expect(inbox.items.some((i) => i.id === threadErrItem!.id)).toBe(false);

    const unackRes = await fetch(`${kernel.baseUrl}/api/alerts/${encodeURIComponent(alertId)}/unack`, {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(unackRes.status).toBe(200);
    const unackBody = (await unackRes.json()) as { ok: boolean; alert: { status: string } };
    expect(unackBody.ok).toBe(true);
    expect(unackBody.alert.status).toBe("active");
    inbox = (await (await fetch(`${kernel.baseUrl}/api/inbox`, { headers })).json()) as typeof inbox;
    expect(inbox.items.some((i) => i.id === threadErrItem!.id)).toBe(true);

    // 3. AlertStateStore.recordExternalSuppression supports action: "reopen"
    const store = new AlertStateStore(dir);
    store.seedInboxItem(
      {
        id: "shared-1",
        group: "reminders",
        sourceKind: "unified_alert",
        sourceLabel: "运维",
        severity: "warn",
        title: "共享告警",
        summary: "测试",
        nodeId: "mac",
        timestamp: new Date().toISOString(),
        alertId: "shared-1",
      },
      "shared-1",
    );
    store.ack("shared-1", 1000);
    const reopened = store.recordExternalSuppression({
      id: "shared-1",
      action: "reopen",
      updatedAt: new Date(2000).toISOString(),
      now: 2000,
    });
    expect(reopened?.status).toBe("active");
    expect(store.suppressedIds(2000).has("shared-1")).toBe(false);
  });

  it("P1-04: /api/usage aggregates opencode/devin/warp turnLedger rows cleanly through RemoteKernelClient without ZodError or NaN", async () => {
    const dir = makeTempDir("syn-p104-");
    const work = path.join(dir, "work");
    fs.mkdirSync(work, { recursive: true });
    const kernel = await startKernel({ dataDir: dir, port: 0, authToken: "tok-p104", disableAutoMagpie: true });
    cleanups.push(() => kernel.dispose());

    const client = new RemoteKernelClient(kernel.baseUrl, { token: "tok-p104" });
    const proj = await client.createProject({ cwd: work, name: "multi-chan" });
    const writeChannelTurn = (entryId: string, model: string, inputTokens: number, outputTokens: number) => {
      recordTurn(
        dir,
        {
          id: `run-${entryId}`,
          threadId: `th-${entryId}`,
          projectId: proj.projectId,
          entryId,
          model,
          effort: null,
          status: "ok",
          durationMs: 120,
          retryCount: 0,
        },
        { source: entryId, account: null, alias: entryId, why: "direct", accessMode: "official-cli" },
        { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
      );
    };
    writeChannelTurn("opencode", "big-pickle", 100_000, 50_000);
    writeChannelTurn("devin", "swe-1.5", 200_000, 20_000);
    writeChannelTurn("warp", "claude-sonnet-4-5", 100_000, 10_000);

    const summary = await client.usage("7d");

    const providerKeys = summary.overview.providers.map((p) => p.provider);
    expect(providerKeys).toEqual(expect.arrayContaining(["opencode", "devin", "warp"]));
    expect(summary.overview.byModel.map((m) => m.provider)).toEqual(expect.arrayContaining(["opencode", "devin", "warp"]));
    const totalOpencodeTokens = summary.overview.series.reduce(
      (sum, b) => sum + Number((b as Record<string, unknown>).opencodeTokens ?? 0),
      0,
    );
    const totalDevinUsd = summary.overview.series.reduce(
      (sum, b) => sum + Number((b as Record<string, unknown>).devinUsd ?? 0),
      0,
    );
    const totalWarpUsd = summary.overview.series.reduce(
      (sum, b) => sum + Number((b as Record<string, unknown>).warpUsd ?? 0),
      0,
    );
    expect(totalOpencodeTokens).toBe(150_000);
    expect(Number.isFinite(totalDevinUsd) && totalDevinUsd > 0).toBe(true);
    expect(Number.isFinite(totalWarpUsd) && totalWarpUsd > 0).toBe(true);
    const projCard = summary.projects.find((p) => p.projectId === proj.projectId);
    expect(projCard?.detail.providers.map((p) => p.provider)).toEqual(expect.arrayContaining(["opencode", "devin", "warp"]));
  });

  it("P1-07[backend]: renewalSources formats gateway quota keys as canonical provider/accountId", async () => {
    const dataDir = makeTempDir("syn-p107-");
    const kbDir = path.join(dataDir, "kb");
    fs.mkdirSync(kbDir, { recursive: true });
    const res = await getRenewalSources({
      dataDir,
      kbDir,
      refresh: true,
      getQuotas: async () =>
        ({
          at: "2026-12-12T00:00:00.000Z",
          sources: [
            {
              id: "antigravity",
              name: "AGY",
              accounts: [{ accountId: "User@Example.com", state: "ok", plan: "Pro" }],
            },
            {
              id: "codex",
              name: "Codex",
              accounts: [{ accountId: "ACCT-1", state: "ok", plan: "Plus" }],
            },
          ],
        }) as never,
    });
    const keys = res.items.map((i) => i.key);
    expect(keys).toContain("agy/user@example.com");
    expect(keys).toContain("codex/acct-1");
  });

  it("P1-08: Feishu single toggle via PATCH /api/notifications/feishu drives isFeishuGloballyEnabled, opsView, and dispatchOps", async () => {
    const dir = makeTempDir("syn-p108-");
    const kernel = await startKernel({ dataDir: dir, port: 0, authToken: "tok-p108", disableAutoMagpie: true });
    cleanups.push(() => kernel.dispose());
    const headers = { authorization: "Bearer tok-p108", "content-type": "application/json" };

    expect(isFeishuGloballyEnabled(dir)).toBe(false);

    const patchOn = await fetch(`${kernel.baseUrl}/api/notifications/feishu`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        enabled: true,
        webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test-p108",
      }),
    });
    expect(patchOn.status).toBe(200);
    expect(isFeishuGloballyEnabled(dir)).toBe(true);

    const opsGet = await fetch(`${kernel.baseUrl}/api/ops/config`, { headers });
    expect(opsGet.status).toBe(200);
    const opsJson = (await opsGet.json()) as { feishu: { enabled: boolean; configured: boolean } };
    expect(opsJson.feishu.enabled).toBe(true);
    expect(opsJson.feishu.configured).toBe(true);

    // dispatchOps reads current.config.feishu.enabled and sends through feishuSender (NOT cfg.feishuEnabled)
    const kbDir = path.join(dir, "kb");
    fs.mkdirSync(kbDir, { recursive: true });
    const sentPayloads: string[] = [];
    const ctxStub = {
      dir,
      machine: { machineId: "wsl", displayName: "WSL", hostname: "wsl", osKind: "wsl" },
      memory: { kbDir },
      db: { projects: () => [] },
      scheduler: {
        list: () => [
          {
            scheduleId: "s-fail",
            name: "Nightly",
            machine: "wsl",
            enabled: true,
            lastOutcome: "error",
            nextRunAt: "2026-12-12T02:00:00Z",
            createdAt: "2026-12-01T00:00:00Z",
            updatedAt: "2026-12-11T02:00:00Z",
          },
        ],
      },
      jobs: { list: () => [] },
      deliver: vi.fn(),
      opsDeps: {
        now: () => new Date("2026-12-12T03:00:00Z"),
        exec: async () => "",
        feishuSender: vi.fn(async (_url: string, init?: RequestInit) => {
          sentPayloads.push(String(init?.body ?? ""));
          return new Response(JSON.stringify({ code: 0 }), { status: 200 });
        }),
      },
    } as never;
    expect(opsView(opsContext(ctxStub)).config.feishu.enabled).toBe(true);
    const dispatchRes = await dispatchOps(ctxStub);
    expect(dispatchRes.sent.length).toBeGreaterThan(0);
    expect(sentPayloads.length).toBeGreaterThan(0);

    // Toggling off invalidates ops cache immediately
    const patchOff = await fetch(`${kernel.baseUrl}/api/notifications/feishu`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    expect(patchOff.status).toBe(200);
    const opsAfterOff = (await (await fetch(`${kernel.baseUrl}/api/ops/config`, { headers })).json()) as {
      feishu: { enabled: boolean };
    };
    expect(opsAfterOff.feishu.enabled).toBe(false);
  });

  it("P2-05: deduplicates space-containing schedule names like 'Nightly Backup' across device:mac and schedule:mac", async () => {
    const merged = collectOpsAlerts({
      devices: [
        {
          id: "mac",
          name: "Mac",
          status: "issue",
          issues: ["定时任务 Nightly Backup 上次非零退出（退出码 1）"],
          scannedAt: null,
          ageMs: null,
          freshness: "fresh",
          scanFile: null,
          source: "raw_scan",
          services: {},
          ports: [],
          unclaimedPorts: [],
          timers: [],
          crons: [],
          uptime: null,
          diff: { prevScanDate: null, added: [], removed: [] },
        },
      ],
      schedules: [
        {
          id: "launchd:mac:Nightly Backup",
          name: "Nightly Backup",
          machine: "mac",
          source: "launchd",
          schedule: "launchd",
          lastRunAt: null,
          nextRunAt: null,
          lastStatus: "LastExitStatus 1",
          lastExitCode: 1,
          failed: true,
          enabled: true,
          detail: "",
        },
      ],
    });
    expect(merged).toHaveLength(1);
    expect(merged[0]!.alertKey).toBe("schedule:mac:launchd:mac:Nightly Backup");
    expect(merged[0]!.message).toContain("来源合并：device:mac");

    const dir = makeTempDir("syn-p205-");
    const kbDir = path.join(dir, "kb");
    const scansDir = path.join(dir, "modules", "ops", "scans", "20261212");
    fs.mkdirSync(kbDir, { recursive: true });
    fs.mkdirSync(scansDir, { recursive: true });
    fs.writeFileSync(
      path.join(scansDir, "mac.txt"),
      [
        "# host: mac",
        "# scannedAt: 2026-12-12T02:00:00Z",
        "### launchd",
        "Nightly Backup | - | 1",
        "### services",
      ].join("\n"),
      "utf8",
    );
    const unified = await evaluateUnifiedAlerts(
      {
        dir,
        healthy: () => true,
        machine: { machineId: "mac", osKind: "mac", hostname: "mac.example.test", displayName: "Mac" },
        control: { listPassiveAccountsForReconcile: async () => [] },
        db: { projects: () => [], schedules: () => [], notifications: () => [] },
        scheduler: {
          list: () => [
            {
              scheduleId: "sched-nb",
              name: "Nightly Backup",
              cron: "0 2 * * *",
              cronText: "每天 02:00",
              enabled: true,
              lastRunAt: "2026-12-12T00:30:00Z",
              lastOutcome: "error",
              nextRunAt: "2026-12-12T02:00:00Z",
              createdAt: "2026-12-01T00:00:00Z",
              updatedAt: "2026-12-12T01:00:00Z",
            },
          ],
        },
        jobs: { list: () => [] },
        memory: { kbDir, getSyncStatus: () => ({ healthy: true, state: "synced" }) },
        opsDeps: { now: () => new Date("2026-12-12T03:00:00Z"), exec: async () => "" },
      } as never,
      Date.parse("2026-12-12T03:00:00Z"),
    );
    expect(unified.alerts.some((a) => a.id === "ops:device:mac")).toBe(false);
    const schedAlert = unified.alerts.find((a) => a.summary.includes("Nightly Backup") && a.summary.includes("device:mac"));
    expect(schedAlert).toBeDefined();

    // Also exercise unifiedAlerts.ts deduplicateObservedDeviceVsScheduleAlerts directly when ops:device:mac has no local timer rows
    const dir2 = makeTempDir("syn-p205-unified-");
    const kbDir2 = path.join(dir2, "kb");
    fs.mkdirSync(kbDir2, { recursive: true });
    fs.writeFileSync(
      path.join(kbDir2, "在跑的东西.md"),
      "## mac\n- 不对劲：定时任务 Nightly Backup 上次非零退出（退出码 1）\n",
      "utf8",
    );
    const unified2 = await evaluateUnifiedAlerts(
      {
        dir: dir2,
        healthy: () => true,
        machine: { machineId: "win-wsl", osKind: "linux", hostname: "wsl.example.test", displayName: "WSL" },
        control: { listPassiveAccountsForReconcile: async () => [] },
        db: { projects: () => [], schedules: () => [], notifications: () => [] },
        scheduler: { list: () => [] },
        jobs: { list: () => [] },
        memory: { kbDir: kbDir2, getSyncStatus: () => ({ healthy: true, state: "synced" }) },
        opsDeps: {
          now: () => new Date("2026-12-12T03:00:00Z"),
          exec: async () => "",
          poracodeReader: async () => [
            {
              id: "poracode:mac:Nightly Backup",
              name: "Nightly Backup",
              machine: "mac",
              source: "poracode",
              schedule: "0 2 * * *",
              lastRunAt: "2026-12-12T02:00:00Z",
              nextRunAt: "2026-12-13T02:00:00Z",
              lastStatus: "LastExitStatus 1",
              lastExitCode: 1,
              failed: true,
              enabled: true,
              detail: "",
            },
          ],
        },
      } as never,
      Date.parse("2026-12-12T03:00:00Z"),
    );
    expect(unified2.alerts.some((a) => a.id === "ops:device:mac")).toBe(false);
    const poraAlert = unified2.alerts.find((a) => a.title.includes("Nightly Backup"));
    expect(poraAlert?.summary).toContain("来源合并：device:mac");

    const directDedup = deduplicateOpsAlerts([
      { alertKey: "device:mac", message: "Mac：定时任务 Nightly Backup 失败" },
      { alertKey: "schedule:mac:cron:mac:Nightly Backup", message: "mac 定时任务 Nightly Backup 异常（失败）" },
    ]);
    expect(directDedup).toHaveLength(1);
  });

  it("P2-06: G4 HTTP fallback treats 401 + WWW-Authenticate gpu-gateway as reachable with honest null balance/rate", async () => {
    const dataDir = makeTempDir("syn-p206-");
    fs.writeFileSync(
      path.join(dataDir, "settings.json"),
      JSON.stringify({
        ops: {
          remoteServices: {
            g4: { statusUrl: "https://g4.example.test/health" },
          },
        },
      }),
      "utf8",
    );
    const status = await getComputeStatus({
      dataDir,
      refresh: true,
      fetch: async () =>
        new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: { "www-authenticate": 'Bearer realm="gpu-gateway"' },
        }),
    });
    expect(status.g4.configured).toBe(true);
    expect(status.g4.reachable).toBe(true);
    expect(status.g4.balance).toBeNull();
    expect(status.g4.accountRate).toBeNull();
    expect(status.g4.error).toBeUndefined();
  });
});
