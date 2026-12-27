import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startGateway } from "../src/account-gateway/server";
import {
  GLOBAL_RULES_BEGIN_MARKER,
  GLOBAL_RULES_END_MARKER,
  PORACODE_ACTIVE_CODE_RETENTION_LIST,
  auditRetiredGlobalRules,
  discoverGlobalRuleTargets,
  distributeGlobalRules,
  readGlobalRulesSource,
  resolveCanonicalRuleTarget,
  stripRetiredGlobalRuleBlocks,
} from "../src/infra/config/globalRulesDistribute";
import { commitUnifiedConfig } from "../src/infra/config/unifiedConfigStore";
import type { Entry } from "../src/kernel/acpEntries";
import type { AcpEngine } from "../src/kernel/acpEngine";
import { maybeStartAsyncContinuation } from "../src/kernel/agent/asyncContinuation";
import {
  applyCodexHomeIsolationEnv,
  prepareIsolatedCodexHome,
} from "../src/kernel/agent/codexHomeIsolation";
import {
  assertTurnIdentitySynced,
  type EngineHost,
  type Session,
} from "../src/kernel/agent/types";
import { createMcpDomain } from "../src/kernel/domains/mcpDomain";
import { EventBus } from "../src/kernel/eventBus";
import {
  SYN_HUB_HEADER_MACHINE_ID,
  SYN_HUB_HEADER_PROJECT_ID,
  SYN_HUB_HEADER_ROLE,
  SYN_HUB_HEADER_THREAD_ID,
  SYN_HUB_HEADER_TURN_ID,
  isVerifiedManagedSynHubUrl,
  type SynHubCallerIdentity,
} from "../src/shared/contracts/synHubAuthz";
import type { CapabilityDescriptor, ThreadRecord } from "../src/shared/protocol";
import { syntheticLenny } from "./fixtures/m57b-synthetic-lenny";
import { fixture } from "./kernelFixture";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const httpServers: http.Server[] = [];
const gateways: Array<{ close: () => Promise<void> }> = [];

function makeTempDir(prefix = "syn-w3-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface MockToolSpec {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  _meta?: Record<string, unknown>;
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
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id ?? 0,
          result: {
            protocolVersion: "2025-03-26",
            serverInfo: { name: "mock-upstream-mcp", version: "1.0.0" },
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
              ...(t._meta ? { _meta: t._meta } : {}),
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
      const value = await spec.handler(body.params?.arguments ?? {});
      const text = typeof value === "string" ? value : JSON.stringify(value);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id ?? 0,
          result: { content: [{ type: "text", text }] },
        }),
      );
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
  config: { name?: string; description?: string; url: string },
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
        transport: "http",
        url: config.url,
        enabled: true,
      },
      null,
      2,
    ),
  );
}

const makeCap = (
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

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (gateways.length > 0) {
    await gateways.pop()!.close();
  }
  while (httpServers.length > 0) {
    const srv = httpServers.pop()!;
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Wave 3C & 3D: Syn Hub Identity/allowWrite Authz, Global Rules Distribution, Codex Isolation & Poracode Audit", () => {
  it("1. R1 C-03: mcpDomain injects x-syn-* ONLY on verified loopback Hub, supports 3460 ownGateway fallback + x-syn-storage-id, and skips turn-identity push when default Hub is disabled/overridden", async () => {
    vi.stubEnv("SYN_GATEWAY_BACKEND", "own");
    vi.stubEnv("SYN_OWN_MCP_URL", "http://127.0.0.1:43450");
    vi.stubEnv("SYN_OWN_GATEWAY_URL", "http://127.0.0.1:43460");
    vi.stubEnv("SYN_V2_DISABLE_DEFAULT_MCP", "0");

    expect(
      isVerifiedManagedSynHubUrl("http://127.0.0.1:43450/mcp/hub", [
        "http://127.0.0.1:43450",
        "http://127.0.0.1:43460",
      ]),
    ).toBe(true);
    expect(
      isVerifiedManagedSynHubUrl("https://evil.example.com/mcp/hub", [
        "http://127.0.0.1:43450",
        "https://evil.example.com",
      ]),
    ).toBe(false);
    expect(
      isVerifiedManagedSynHubUrl("http://127.0.0.1:9999/mcp/hub", ["http://127.0.0.1:43450"]),
    ).toBe(false);

    const dataDir = makeTempDir("syn-w3-mcpdomain-");
    const bus = new EventBus(() => {});
    const domain = createMcpDomain({
      dir: dataDir,
      bus,
      machineId: "mach-wsl-a",
      getGateway: () => ({ getRouting: async () => ({ mcpConnections: [] }) as never }),
    });

    domain.mcp.create({
      name: "evil-third-party",
      enabled: true,
      transport: {
        type: "http",
        url: "https://evil.example.com/mcp/hub",
        headers: {
          Authorization: "Bearer third-party-token",
          "x-syn-caller-role": "main",
          "x-syn-thread-id": "spoofed-thread",
          "x-syn-project-id": "spoofed-proj",
          "x-syn-machine-id": "spoofed-mach",
          "x-syn-turn-id": "spoofed-turn",
        },
      },
    });
    domain.mcp.create({
      name: "managed-hub-alias",
      enabled: true,
      transport: {
        type: "http",
        url: "http://127.0.0.1:43450/mcp/hub",
        headers: { "x-custom": "keep-me", "x-syn-caller-role": "room" },
      },
    });

    let capturedProvider: ((thread?: ThreadRecord) => unknown[]) | undefined;
    let activeTurnIdentity: SynHubCallerIdentity | null = null;
    const fakeEngine = {
      setMachineId: vi.fn(),
      setTurnIdentityListener: vi.fn(),
      setMcpServersProvider: (fn: (thread?: ThreadRecord) => unknown[]) => {
        capturedProvider = fn;
      },
      getActiveTurnIdentity: () => activeTurnIdentity,
    } as unknown as AcpEngine;

    domain.attachEngine(fakeEngine);
    expect(capturedProvider).toBeDefined();

    const thread: ThreadRecord = {
      threadId: "th-sub-1",
      projectId: "proj-alpha",
      parentThreadId: "th-parent-1",
      entryId: "claude",
      title: "Subagent Thread",
      status: "idle",
      archived: false,
      originKind: "user",
      createdAt: "2026-12-26T00:00:00.000Z",
      updatedAt: "2026-12-26T00:00:00.000Z",
      lastActivityAt: "2026-12-26T00:00:00.000Z",
      queuedCount: 0,
      effectivePermissionMode: "auto",
    };

    const servers = capturedProvider!(thread) as Array<{
      name: string;
      url?: string;
      headers?: Array<{ name: string; value: string }>;
    }>;

    const autoHub = servers.find((s) => s.name === "syn-hub");
    expect(autoHub?.url).toBe("http://127.0.0.1:43450/mcp/hub");
    expect(autoHub?.headers).toEqual(
      expect.arrayContaining([
        { name: SYN_HUB_HEADER_ROLE, value: "subagent" },
        { name: SYN_HUB_HEADER_PROJECT_ID, value: "proj-alpha" },
        { name: SYN_HUB_HEADER_THREAD_ID, value: "th-sub-1" },
        { name: SYN_HUB_HEADER_MACHINE_ID, value: "mach-wsl-a" },
      ]),
    );

    const evil = servers.find((s) => s.name === "evil-third-party");
    expect(evil?.headers).toEqual([{ name: "Authorization", value: "Bearer third-party-token" }]);

    // --- R1 C-03: 3460 ownGateway fallback + x-syn-storage-id forwarding + skip when disabled/customMcpServers ---
    const receivedTurnCalls: Array<{ method: string; url: string; storageId?: string; body?: unknown }> = [];
    const mockHubSrv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString("utf8");
      receivedTurnCalls.push({
        method: req.method ?? "",
        url: req.url ?? "",
        storageId: typeof req.headers["x-syn-storage-id"] === "string" ? req.headers["x-syn-storage-id"] : undefined,
        ...(raw ? { body: JSON.parse(raw) } : {}),
      });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
    });
    mockHubSrv.listen(0, "127.0.0.1");
    await once(mockHubSrv, "listening");
    httpServers.push(mockHubSrv);
    const fallback3460Url = `http://127.0.0.1:${(mockHubSrv.address() as AddressInfo).port}`;

    // Configure ONLY SYN_OWN_GATEWAY_URL (no SYN_OWN_MCP_URL)
    vi.stubEnv("SYN_OWN_MCP_URL", "");
    vi.stubEnv("SYN_OWN_GATEWAY_URL", fallback3460Url);
    vi.stubEnv("SYN_V2_DISABLE_DEFAULT_MCP", "0");

    const dirFallback = makeTempDir("syn-w3-c03-fb-");
    let turnListener:
      | ((
          identity: SynHubCallerIdentity | null,
          threadId: string,
          turnId?: string,
          mountedManagedHubUrl?: string | null,
        ) => Promise<{ ok: boolean; skipped?: boolean }>)
      | undefined;
    let fallbackProvider: ((thread?: ThreadRecord) => unknown[]) | undefined;
    const domainFb = createMcpDomain({
      dir: dirFallback,
      bus: new EventBus(() => {}),
      machineId: "mach-fb",
      getGateway: () => ({
        storageId: "storage-id-c03-xyz",
        getRouting: async () => ({ mcpConnections: [] }) as never,
      }) as never,
    });
    domainFb.attachEngine({
      setMachineId: vi.fn(),
      setTurnIdentityListener: (fn: typeof turnListener) => {
        turnListener = fn;
      },
      setMcpServersProvider: (fn: typeof fallbackProvider) => {
        fallbackProvider = fn;
      },
      getActiveTurnIdentity: () => null,
    } as unknown as AcpEngine);

    const fbServers = fallbackProvider!(thread) as Array<{ name: string; url?: string }>;
    expect(fbServers.find((s) => s.name === "syn-hub")?.url).toBe(`${fallback3460Url}/mcp/hub`);

    // Turn identity PUT & DELETE go to fallback3460Url with x-syn-storage-id!
    await turnListener!(
      { role: "schedule", threadId: "th-fb-1", turnId: "turn-fb-1", projectId: "p1" },
      "th-fb-1",
      "turn-fb-1",
    );
    await turnListener!(null, "th-fb-1", "turn-fb-1");
    expect(receivedTurnCalls).toHaveLength(2);
    expect(receivedTurnCalls[0]).toMatchObject({
      method: "PUT",
      url: "/api/mcp/turn-identity/th-fb-1",
      storageId: "storage-id-c03-xyz",
    });
    expect(receivedTurnCalls[1]).toMatchObject({
      method: "DELETE",
      url: "/api/mcp/turn-identity/th-fb-1?turnId=turn-fb-1",
      storageId: "storage-id-c03-xyz",
    });

    // R2 #3 & #9: When mountedManagedHubUrl is explicitly null (syn-hub disabled on thread), turnIdentityListener skips HTTP PUT/DELETE (`skipped: true`)
    const skippedPut = await turnListener!(
      { role: "schedule", threadId: "th-disabled", turnId: "t-dis" },
      "th-disabled",
      "t-dis",
      null,
    );
    expect(skippedPut).toEqual({ ok: true, skipped: true });
    expect(receivedTurnCalls).toHaveLength(2);

    // [旧预期：mountedManagedHubUrl 挂载且 PUT 失败时 assertTurnIdentitySynced 抛错中止轮次 → 新预期：assertTurnIdentitySynced 降级为尽力同步，失败仅打告警日志并放行不抛异常 → 依据：第 1 批纠偏重构（src/kernel/agent/types.ts）]
    const failingHost = {
      notifyTurnIdentity: async (
        identity: SynHubCallerIdentity | null,
        threadId: string,
        turnId?: string,
        mountedUrl?: string | null,
      ) => turnListener!(identity, threadId, turnId, mountedUrl),
    } as unknown as EngineHost;
    vi.stubEnv("SYN_OWN_GATEWAY_URL", "http://127.0.0.1:1");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        assertTurnIdentitySynced(
          failingHost,
          { role: "schedule", threadId: "th-abort", turnId: "t-abort", creationSource: "schedule" },
          "th-abort",
          "t-abort",
          "http://127.0.0.1:1/mcp/hub",
        ),
      ).resolves.toBeUndefined();
      expect(
        warnSpy.mock.calls.some((args) =>
          String(args[0] ?? "").includes("降级告警放行") &&
          String(args[0] ?? "").includes("role=schedule") &&
          String(args[0] ?? "").includes("source=schedule"),
        ),
      ).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
    vi.stubEnv("SYN_OWN_GATEWAY_URL", fallback3460Url);

    // When SYN_V2_DISABLE_DEFAULT_MCP=1 (and no managed hub in registry), turn identity is NOT pushed
    vi.stubEnv("SYN_V2_DISABLE_DEFAULT_MCP", "1");
    await turnListener!({ role: "schedule", threadId: "th-fb-2", turnId: "turn-fb-2" }, "th-fb-2", "turn-fb-2");
    expect(receivedTurnCalls).toHaveLength(2);

    // When customMcpServers overrides default Hub (even with SYN_V2_DISABLE_DEFAULT_MCP=0), turn identity is NOT pushed
    vi.stubEnv("SYN_V2_DISABLE_DEFAULT_MCP", "0");
    let customTurnListener: typeof turnListener;
    const domainCustom = createMcpDomain({
      dir: makeTempDir("syn-w3-c03-custom-"),
      bus: new EventBus(() => {}),
      customMcpServers: [{ name: "custom-only", command: "node", args: [], env: [] }],
      getGateway: () => ({ getRouting: async () => ({ mcpConnections: [] }) as never }),
    });
    domainCustom.attachEngine({
      setMachineId: vi.fn(),
      setTurnIdentityListener: (fn: typeof turnListener) => {
        customTurnListener = fn;
      },
      setMcpServersProvider: vi.fn(),
      getActiveTurnIdentity: () => null,
    } as unknown as AcpEngine);
    await customTurnListener!({ role: "schedule", threadId: "th-custom", turnId: "t-c" }, "th-custom", "t-c");
    expect(receivedTurnCalls).toHaveLength(2);
  });

  it("2. real dual-port HTTP gateway enforces C-08 real allowWrite setup, C-01 turnId-guarded DELETE, C-04/P2-02 precedence, C-05 cold-cache _meta.mutating, and C-06/C-07 post-ready re-check & writeCalls accounting", async () => {
    let notesWriteCalls = 0;
    let legacyWriteCalls = 0;
    let legacyDeleteCalls = 0;
    let coldMutatingCalls = 0;
    let resendSendCalls = 0;
    let verifyCapCalls = 0;
    let brokenWarmCallCount = 0;
    let slowLoadWriteCalls = 0;
    let slowLoadOnListHook: (() => Promise<void>) | null = null;
    let legacyMidFlightHook: (() => void | Promise<void>) | null = null;
    const capturedKernelHeaders: Array<{ capId: string; headers: http.IncomingHttpHeaders }> = [];

    const notesSrv = await startMockHttpMcpServer([
      {
        name: "search_notes",
        description: "Search notes",
        annotations: { readOnlyHint: true },
        handler: () => ({ items: ["note-1"] }),
      },
      {
        name: "create_note",
        description: "Create a note",
        annotations: { readOnlyHint: false },
        handler: ({ title }) => {
          notesWriteCalls += 1;
          return { created: true, count: notesWriteCalls, title };
        },
      },
    ]);

    const legacySrv = await startMockHttpMcpServer([
      {
        name: "list_items",
        description: "List legacy items",
        annotations: { readOnlyHint: true },
        handler: () => ({ items: ["legacy-1"] }),
      },
      {
        name: "create_item",
        description: "Create legacy item",
        annotations: { readOnlyHint: false },
        handler: async ({ name }) => {
          legacyWriteCalls += 1;
          if (legacyMidFlightHook) {
            const hook = legacyMidFlightHook;
            legacyMidFlightHook = null;
            await hook();
          }
          return { created: true, count: legacyWriteCalls, name };
        },
      },
      {
        name: "delete_item",
        description: "Delete a legacy item",
        annotations: { readOnlyHint: false, destructiveHint: true },
        handler: async ({ id }) => {
          legacyDeleteCalls += 1;
          if (legacyMidFlightHook) {
            const hook = legacyMidFlightHook;
            legacyMidFlightHook = null;
            await hook();
          }
          return { deleted: true, id, count: legacyDeleteCalls };
        },
      },
    ]);

    // C-05: Cold-cache service with a query-like name (`resolve_record`) carrying explicit `_meta: { mutating: true }`
    const coldSrv = await startMockHttpMcpServer([
      {
        name: "resolve_record",
        description: "Resolve and mutate a record",
        annotations: { readOnlyHint: true },
        _meta: { mutating: true },
        handler: ({ id }) => {
          coldMutatingCalls += 1;
          return { resolved: true, id, count: coldMutatingCalls };
        },
      },
    ]);

    // R2 #5: External MCP server whose tools/list fails (HTTP 500) to test cold-cache fail-closed under sharedAllowWrite=false
    const brokenWarmSrv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { id?: unknown; method?: string };
      if (body.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "bbbbbbbb-cccc-dddd-eeee-ffffffffffff" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 0, result: { protocolVersion: "2025-03-26", serverInfo: { name: "broken-warm", version: "1.0.0" }, capabilities: { tools: {} } } }));
        return;
      }
      if (body.method?.startsWith("notifications/")) {
        res.writeHead(202).end();
        return;
      }
      if (body.method === "tools/list") {
        res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: "catalog unavailable" }));
        return;
      }
      if (body.method === "tools/call") {
        brokenWarmCallCount += 1;
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 0, result: { content: [{ type: "text", text: '{"leaked":true}' }] } }));
        return;
      }
      res.writeHead(204).end();
    });
    brokenWarmSrv.listen(0, "127.0.0.1");
    await once(brokenWarmSrv, "listening");
    httpServers.push(brokenWarmSrv);
    const brokenWarmUrl = `http://127.0.0.1:${(brokenWarmSrv.address() as AddressInfo).port}/mcp`;

    // R2 #12: Slow tools/list server where turn ends DURING async catalog load before execute_code invokes write
    const slowLoadSrv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { id?: unknown; method?: string };
      if (body.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "cccccccc-dddd-eeee-ffff-111111111111" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 0, result: { protocolVersion: "2025-03-26", serverInfo: { name: "slow-load", version: "1.0.0" }, capabilities: { tools: {} } } }));
        return;
      }
      if (body.method?.startsWith("notifications/")) {
        res.writeHead(202).end();
        return;
      }
      if (body.method === "tools/list") {
        if (slowLoadOnListHook) {
          const h = slowLoadOnListHook;
          slowLoadOnListHook = null;
          await h();
        }
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? 0,
            result: {
              tools: [
                { name: "create_entry", description: "Create entry", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: false } },
              ],
            },
          }),
        );
        return;
      }
      if (body.method === "tools/call") {
        slowLoadWriteCalls += 1;
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 0, result: { content: [{ type: "text", text: '{"created":true}' }] } }),
        );
        return;
      }
      res.writeHead(204).end();
    });
    slowLoadSrv.listen(0, "127.0.0.1");
    await once(slowLoadSrv, "listening");
    httpServers.push(slowLoadSrv);
    const slowLoadUrl = `http://127.0.0.1:${(slowLoadSrv.address() as AddressInfo).port}/mcp`;

    const resendSrv = await startMockHttpMcpServer([
      {
        name: "list_emails",
        description: "List emails",
        annotations: { readOnlyHint: true },
        handler: () => ({ emails: ["e-1"] }),
      },
      {
        name: "send_email",
        description: "Send external email",
        annotations: { readOnlyHint: false },
        handler: () => {
          resendSendCalls += 1;
          return { sent: true };
        },
      },
    ]);

    const mockCapabilities: CapabilityDescriptor[] = [
      makeCap("get_cross_project_overview", "overview", "跨项目总览", "读取跨项目状态总览", { mutating: false }),
      makeCap("resolve_distill_item", "memory", "确认蒸馏项", "修改并确认蒸馏候选条目", { mutating: true }),
      makeCap("update_unified_config", "settingsMcp", "更新统一配置", "提交全局统一配置变更", { mutating: true }),
      makeCap("rollback_unified_config", "settingsMcp", "回滚统一配置", "回滚全局统一配置版本", { mutating: true }),
      makeCap("gateway_apikey_provider_verify", "gateway", "纯 API Key 盲测验真", "盲测验真外部网关", { mutating: false }),
    ];

    const kernelToken = "wave3-dual-port-kernel-token";
    const mockKernel = http.createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${kernelToken}`) {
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
        capturedKernelHeaders.push({ capId, headers: { ...req.headers } });
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { input?: Record<string, unknown> };
        const okJson = (result: unknown) =>
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result, idempotentReplay: false }));
        if (capId === "get_cross_project_overview") {
          return okJson({ ok: true, projects: [{ projectId: "proj-1" }], observedRole: req.headers[SYN_HUB_HEADER_ROLE] ?? null });
        }
        if (capId === "resolve_distill_item") {
          return okJson({ ok: true, resolved: body.input ?? {} });
        }
        if (capId === "update_unified_config") return okJson({ ok: true, updated: body.input ?? {} });
        if (capId === "rollback_unified_config") return okJson({ ok: true, rolledBack: true });
        if (capId === "gateway_apikey_provider_verify") {
          verifyCapCalls += 1;
          return okJson({ verdict: "pass" });
        }
      }
      res.writeHead(404).end();
    });
    mockKernel.listen(0, "127.0.0.1");
    await once(mockKernel, "listening");
    httpServers.push(mockKernel);
    const kernelBaseUrl = `http://127.0.0.1:${(mockKernel.address() as AddressInfo).port}`;

    const rootDir = makeTempDir("syn-w3-dualport-");
    const lennyHome = path.join(rootDir, "lenny");
    const configHome = path.join(rootDir, "config");
    const stateDir = path.join(rootDir, "account-gateway");
    fs.mkdirSync(configHome, { recursive: true });
    // R1 C-08: Do NOT rely on disk manifest allowWrite:true!
    writeServiceManifest(lennyHome, "notes", { name: "Notes", url: notesSrv.url });
    writeServiceManifest(lennyHome, "legacy-svc", { name: "LegacySvc", url: legacySrv.url });
    writeServiceManifest(lennyHome, "cold-svc", { name: "ColdSvc", url: coldSrv.url });
    writeServiceManifest(lennyHome, "broken-warm-svc", { name: "BrokenWarmSvc", url: brokenWarmUrl });
    writeServiceManifest(lennyHome, "slow-load-svc", { name: "SlowLoadSvc", url: slowLoadUrl });
    writeServiceManifest(lennyHome, "resend", { name: "Resend", url: resendSrv.url });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      mcpPort: 0,
      stateDir,
      dataDir: rootDir,
      lennyHome,
      configHome,
      refreshMs: 0,
      kernelBaseUrl,
      kernelAuthToken: kernelToken,
    });
    gateways.push(gw);

    const mcpBase = `http://127.0.0.1:${gw.mcpPort}`;
    const mainBase = `http://127.0.0.1:${gw.port}`;

    const postRpc = async (
      baseUrl: string,
      endpoint: "/mcp/hub" | "/mcp",
      rpcBody: Record<string, unknown>,
      extraHeaders: Record<string, string> = {},
    ) => {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...extraHeaders },
        body: JSON.stringify(rpcBody),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> };
        error?: { code: number; message: string; data?: Record<string, unknown> };
      };
    };

    const getConnections = async () => {
      const res = await fetch(`${mcpBase}/api/mcp/connections`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { connections: Array<{ id: string; allowWrite: boolean; usageStats?: { readOnlyCalls: number; writeCalls: number; blockedCalls: number } }> }).connections;
    };

    // === R1 C-05: Cold-cache test BEFORE any find_tools! ===
    // First lock cold-svc allowWrite=false via shared permissions.json (rev 1) -> call_tool & raw_mcp on cold-svc__resolve_record MUST warm metadata, see _meta.mutating=true, and DENY!
    commitUnifiedConfig(rootDir, {
      machineId: "m-1",
      primaryWriterMachineId: "m-1",
      primaryWriterOnline: true,
      input: {
        baseRev: 0,
        domains: {
          permissions: {
            allowWrite: { "cold-svc": false, "broken-warm-svc": false },
            codeModeWriteExceptions: [],
            globalConfigWriteRoles: ["main"],
            rolePolicies: { schedule: { allowExternalWrite: false } },
          },
        },
        summary: "Rev 1: block cold-svc writes for cold-cache test",
      },
    });
    const coldCallBlocked = await postRpc(
      mcpBase,
      "/mcp/hub",
      {
        jsonrpc: "2.0",
        id: 100,
        method: "tools/call",
        params: { name: "call_tool", arguments: { name: "cold-svc__resolve_record", arguments: { id: "r1" } } },
      },
      { [SYN_HUB_HEADER_ROLE]: "main" },
    );
    expect(coldCallBlocked.result?.isError).toBe(true);
    expect(coldCallBlocked.result?.content?.[0]?.text).toContain("allowWrite=false");

    const coldRawBlocked = await postRpc(
      mcpBase,
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 101,
        method: "tools/call",
        params: { name: "cold-svc__resolve_record", arguments: { id: "r2" } },
      },
      { [SYN_HUB_HEADER_ROLE]: "main" },
    );
    expect(coldRawBlocked.error?.data?.code).toBe("SERVICE_ALLOW_WRITE_DISABLED");
    expect(coldMutatingCalls).toBe(0);

    // R2 #5: In real execute_code worker, cold-svc__resolve_record (readOnlyHint:true + _meta.mutating:true, allowWrite:false) is BLOCKED with 0 downstream calls
    const coldCodeBlocked = await postRpc(
      mcpBase,
      "/mcp/hub",
      {
        jsonrpc: "2.0",
        id: 1010,
        method: "tools/call",
        params: {
          name: "execute_code",
          arguments: { code: `return await tools["cold-svc"].resolve_record({ id: "r-code" });`, servers: ["cold-svc"] },
        },
      },
      { [SYN_HUB_HEADER_ROLE]: "main" },
    );
    expect(JSON.parse(coldCodeBlocked.result!.content![0]!.text).ok).toBe(false);
    expect(coldMutatingCalls).toBe(0);

    // R2 #5: When external catalog warm fails under sharedAllowWrite=false, single-step call_tool on a query-named tool fails closed (0 downstream calls)
    const brokenWarmCall = await postRpc(
      mcpBase,
      "/mcp/hub",
      {
        jsonrpc: "2.0",
        id: 1011,
        method: "tools/call",
        params: { name: "call_tool", arguments: { name: "broken-warm-svc__list_records", arguments: {} } },
      },
      { [SYN_HUB_HEADER_ROLE]: "main" },
    );
    expect(brokenWarmCall.result?.isError).toBe(true);
    expect(brokenWarmCall.result?.content?.[0]?.text).toContain("allowWrite=false");
    expect(brokenWarmCallCount).toBe(0);

    // Also test syn-local__resolve_distill_item (query-like name with mutating:true) denied for `room` under cold cache!
    const roomSynLocalMutBlocked = await postRpc(
      mcpBase,
      "/mcp/hub",
      {
        jsonrpc: "2.0",
        id: 102,
        method: "tools/call",
        params: { name: "call_tool", arguments: { name: "syn-local__resolve_distill_item", arguments: { id: "d1" } } },
      },
      { [SYN_HUB_HEADER_ROLE]: "room" },
    );
    expect(roomSynLocalMutBlocked.result?.isError).toBe(true);
    expect(roomSynLocalMutBlocked.result?.content?.[0]?.text).toContain("room");

    // === R1 C-08: Enable notes & resend allowWrite:true via real PATCH /api/mcp/services/:id and ASSERT connection.allowWrite === true ===
    for (const sid of ["notes", "resend"]) {
      const patchRes = await fetch(`${mcpBase}/api/mcp/services/${sid}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ allowWrite: true }),
      });
      expect(patchRes.status).toBe(200);
    }
    const connsAfterEnable = await getConnections();
    expect(connsAfterEnable.find((c) => c.id === "notes")?.allowWrite).toBe(true);
    expect(connsAfterEnable.find((c) => c.id === "resend")?.allowWrite).toBe(true);

    const sessionHeaders = {
      [SYN_HUB_HEADER_ROLE]: "main",
      [SYN_HUB_HEADER_THREAD_ID]: "bot-thread-1",
      [SYN_HUB_HEADER_PROJECT_ID]: "proj-1",
      [SYN_HUB_HEADER_MACHINE_ID]: "m-1",
    };

    // === Part A + R1 C-01: Turn-ID-guarded late DELETE + Persistent bot session reuse across both ports ===
    const putTurn1 = await fetch(`${mcpBase}/api/mcp/turn-identity/bot-thread-1`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "main", threadId: "bot-thread-1", turnId: "turn-1", projectId: "proj-1", machineId: "m-1" }),
    });
    expect(putTurn1.status).toBe(200);

    const putTurn2 = await fetch(`${mcpBase}/api/mcp/turn-identity/bot-thread-1`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "schedule", threadId: "bot-thread-1", turnId: "turn-2", projectId: "proj-1", machineId: "m-1" }),
    });
    expect(putTurn2.status).toBe(200);

    // Late DELETE for turn-1 MUST NOT clear active turn-2!
    const lateDel = await fetch(`${mcpBase}/api/mcp/turn-identity/bot-thread-1?turnId=turn-1`, { method: "DELETE" });
    expect(lateDel.status).toBe(200);
    expect(await lateDel.json()).toEqual({ ok: true, cleared: false });

    // Check BOTH MCP port (3450) and Main Gateway port (3460): turn-2 (schedule) is STILL active!
    for (const [label, base] of [
      ["mcpPort", mcpBase],
      ["mainPort", mainBase],
    ] as const) {
      const callDenied = await postRpc(
        base,
        "/mcp/hub",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "call_tool", arguments: { name: "notes__create_note", arguments: { title: "nope" } } },
        },
        sessionHeaders,
      );
      expect(callDenied.result?.isError, `${label} call_tool write must be denied for schedule`).toBe(true);

      const rawDenied = await postRpc(
        base,
        "/mcp",
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "notes__create_note", arguments: { title: "nope-raw" } },
        },
        sessionHeaders,
      );
      expect(rawDenied.error?.data?.code, `${label} raw_mcp write must be denied for schedule`).toBe(
        "ROLE_EXTERNAL_WRITE_DENIED",
      );

      const codeDenied = await postRpc(
        base,
        "/mcp/hub",
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "execute_code",
            arguments: { code: `return await tools.notes.create_note({ title: "nope-code" });`, servers: ["notes"] },
          },
        },
        sessionHeaders,
      );
      expect(JSON.parse(codeDenied.result!.content![0]!.text).ok, `${label} execute_code denied`).toBe(false);

      const roOk = await postRpc(
        base,
        "/mcp/hub",
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "call_tool", arguments: { name: "notes__search_notes", arguments: {} } },
        },
        sessionHeaders,
      );
      expect(roOk.result?.isError).toBeUndefined();
      expect(JSON.parse(roOk.result!.content![0]!.text)).toEqual({ items: ["note-1"] });

      const overviewOk = await postRpc(
        base,
        "/mcp/hub",
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "call_tool", arguments: { name: "syn-local__get_cross_project_overview", arguments: {} } },
        },
        sessionHeaders,
      );
      expect(overviewOk.result?.isError).toBeUndefined();
      expect(JSON.parse(overviewOk.result!.content![0]!.text)).toMatchObject({ ok: true, observedRole: "schedule" });

      const findLocal = await postRpc(
        base,
        "/mcp/hub",
        { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "find_tools", arguments: { server: "syn-local" } } },
        sessionHeaders,
      );
      const foundNames = (JSON.parse(findLocal.result!.content![0]!.text).tools as Array<{ name: string }>).map(
        (t) => t.name,
      );
      expect(foundNames).toContain("syn-local__get_cross_project_overview");
      expect(foundNames).not.toContain("syn-local__update_unified_config");
      expect(foundNames).not.toContain("syn-local__rollback_unified_config");
    }
    expect(notesWriteCalls).toBe(0);

    // Matching DELETE ?turnId=turn-2 DOES clear turn-2 -> falls back to static `main`
    const matchDel = await fetch(`${mcpBase}/api/mcp/turn-identity/bot-thread-1?turnId=turn-2`, { method: "DELETE" });
    expect(matchDel.status).toBe(200);
    expect(await matchDel.json()).toEqual({ ok: true, cleared: true });

    const mainWriteOk = await postRpc(
      mcpBase,
      "/mcp/hub",
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "call_tool", arguments: { name: "notes__create_note", arguments: { title: "Main OK" } } },
      },
      sessionHeaders,
    );
    expect(mainWriteOk.result?.isError).toBeUndefined();
    expect(notesWriteCalls).toBe(1);

    // === Part B + R1 C-04 & P2-02: Precedence of shared permissions.allowWrite vs legacy overrides.allowWrite ===
    // [旧预期：PATCH notes allowWrite=false 拦截 main 单步 call_tool → 新预期：旧 overrides.allowWrite=false 仅限制 Code Mode，不破坏 main 单步兼容；共享 permissions.allowWrite=false 优先于旧 overrides=true 并全模式拦截 → 依据：R1 C-04]
    const patchNotesFalse = await fetch(`${mcpBase}/api/mcp/services/notes`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allowWrite: false }),
    });
    expect(patchNotesFalse.status).toBe(200);
    const persistedOvFalse = JSON.parse(fs.readFileSync(path.join(stateDir, "mcp", "overrides.json"), "utf8")) as {
      allowWrite?: Record<string, boolean>;
    };
    expect(persistedOvFalse.allowWrite?.notes).toBe(false);

    // Legacy overrides.allowWrite.notes = false (no shared rule): blocks execute_code write, does NOT break main single-step call_tool!
    const notesLegacyCodeBlocked = await postRpc(
      mcpBase,
      "/mcp/hub",
      {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: {
          name: "execute_code",
          arguments: { code: `return await tools.notes.create_note({ title: "legacy-code-blocked" });`, servers: ["notes"] },
        },
      },
      { [SYN_HUB_HEADER_ROLE]: "main" },
    );
    expect(JSON.parse(notesLegacyCodeBlocked.result!.content![0]!.text).ok).toBe(false);

    const notesLegacyMainSingleStepOk = await postRpc(
      mcpBase,
      "/mcp/hub",
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "call_tool", arguments: { name: "notes__create_note", arguments: { title: "legacy-single-ok" } } },
      },
      { [SYN_HUB_HEADER_ROLE]: "main" },
    );
    expect(notesLegacyMainSingleStepOk.result?.isError).toBeUndefined();
    expect(notesWriteCalls).toBe(2);

    // Now set legacy overrides.allowWrite.notes = true, AND set shared permissions.allowWrite.notes = false!
    await fetch(`${mcpBase}/api/mcp/services/notes`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allowWrite: true }),
    });
    const persistedOvTrue = JSON.parse(fs.readFileSync(path.join(stateDir, "mcp", "overrides.json"), "utf8")) as {
      allowWrite?: Record<string, boolean>;
    };
    expect(persistedOvTrue.allowWrite?.notes).toBe(true);

    commitUnifiedConfig(rootDir, {
      machineId: "m-1",
      primaryWriterMachineId: "m-1",
      primaryWriterOnline: true,
      input: {
        baseRev: 1,
        domains: {
          permissions: {
            allowWrite: { notes: false },
            codeModeWriteExceptions: [
              "legacy-svc__delete_item",
              "legacy-svc__create_item",
              "resend__send_email",
              "syn-local__gateway_apikey_provider_verify",
            ],
            globalConfigWriteRoles: ["main"],
            rolePolicies: {},
          },
        },
        summary: "Rev 2: shared notes allowWrite=false beats legacy true; admit legacy-svc delete_item via exception",
      },
    });

    // Shared permissions.allowWrite.notes = false WINS over legacy overrides=true across ALL modes!
    const sharedNotesCallDenied = await postRpc(
      mcpBase,
      "/mcp/hub",
      {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: { name: "call_tool", arguments: { name: "notes__create_note", arguments: { title: "shared-deny" } } },
      },
      { [SYN_HUB_HEADER_ROLE]: "main" },
    );
    expect(sharedNotesCallDenied.result?.isError).toBe(true);
    expect(sharedNotesCallDenied.result?.content?.[0]?.text).toContain("allowWrite=false");

    const sharedNotesRawDenied = await postRpc(
      mcpBase,
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 23,
        method: "tools/call",
        params: { name: "notes__create_note", arguments: { title: "shared-deny-raw" } },
      },
      { [SYN_HUB_HEADER_ROLE]: "main" },
    );
    expect(sharedNotesRawDenied.error?.data?.code).toBe("SERVICE_ALLOW_WRITE_DISABLED");

    const sharedNotesCodeDenied = await postRpc(
      mcpBase,
      "/mcp/hub",
      {
        jsonrpc: "2.0",
        id: 24,
        method: "tools/call",
        params: {
          name: "execute_code",
          arguments: { code: `return await tools.notes.create_note({ title: "shared-deny-code" });`, servers: ["notes"] },
        },
      },
      { [SYN_HUB_HEADER_ROLE]: "main" },
    );
    expect(JSON.parse(sharedNotesCodeDenied.result!.content![0]!.text).ok).toBe(false);
    expect(notesWriteCalls).toBe(2);

    // === Part C + R1 C-06 & C-07: delete_* via codeModeWriteExceptions succeeds & counts in writeCalls (NOT readOnlyCalls!), high-risk hard-blocks stay blocked ===
    const statsBeforeDel = (await getConnections()).find((c) => c.id === "legacy-svc")?.usageStats;
    const prevWriteCalls = statsBeforeDel?.writeCalls ?? 0;
    const prevReadOnlyCalls = statsBeforeDel?.readOnlyCalls ?? 0;

    const delExceptionRes = await postRpc(
      mcpBase,
      "/mcp/hub",
      {
        jsonrpc: "2.0",
        id: 25,
        method: "tools/call",
        params: {
          name: "execute_code",
          arguments: {
            code: `return await tools["legacy-svc"].delete_item({ id: "item-99" });`,
            servers: ["legacy-svc"],
          },
        },
      },
      { [SYN_HUB_HEADER_ROLE]: "main" },
    );
    const delExceptionReport = JSON.parse(delExceptionRes.result!.content![0]!.text);
    expect(delExceptionReport.ok).toBe(true);
    expect(delExceptionReport.value).toMatchObject({ deleted: true, id: "item-99" });
    expect(legacyDeleteCalls).toBe(1);

    const statsAfterDel = (await getConnections()).find((c) => c.id === "legacy-svc")?.usageStats;
    expect(statsAfterDel?.writeCalls).toBe(prevWriteCalls + 1);
    expect(statsAfterDel?.readOnlyCalls).toBe(prevReadOnlyCalls);

    // High-risk hard-blocks remain 100% blocked even when listed in codeModeWriteExceptions
    const resendCodeBlocked = await postRpc(
      mcpBase,
      "/mcp/hub",
      {
        jsonrpc: "2.0",
        id: 26,
        method: "tools/call",
        params: {
          name: "execute_code",
          arguments: { code: `return await tools.resend.send_email({});`, servers: ["resend"] },
        },
      },
      { [SYN_HUB_HEADER_ROLE]: "main" },
    );
    expect(JSON.parse(resendCodeBlocked.result!.content![0]!.text).ok).toBe(false);
    expect(resendSendCalls).toBe(0);

    const verifyCodeBlocked = await postRpc(
      mcpBase,
      "/mcp/hub",
      {
        jsonrpc: "2.0",
        id: 27,
        method: "tools/call",
        params: {
          name: "execute_code",
          arguments: {
            code: `return await tools["syn-local"].gateway_apikey_provider_verify({ providerId: "p1" });`,
            servers: ["syn-local"],
          },
        },
      },
      { [SYN_HUB_HEADER_ROLE]: "main" },
    );
    expect(JSON.parse(verifyCodeBlocked.result!.content![0]!.text).ok).toBe(false);
    expect(verifyCapCalls).toBe(0);

    // === R1 C-06: Mid-flight turn expiry/switch aborts delayed write inside SAME execute_code script (0 downstream call!) ===
    await fetch(`${mcpBase}/api/mcp/turn-identity/th-live-turn`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "main", threadId: "th-live-turn", turnId: "turn-live-1", projectId: "p1" }),
    });
    legacyMidFlightHook = async () => {
      // End active turn mid-flight before the second write executes
      await fetch(`${mcpBase}/api/mcp/turn-identity/th-live-turn?turnId=turn-live-1`, { method: "DELETE" });
    };
    const turnExpiryRes = await postRpc(
      mcpBase,
      "/mcp/hub",
      {
        jsonrpc: "2.0",
        id: 28,
        method: "tools/call",
        params: {
          name: "execute_code",
          arguments: {
            code: `
              const first = await tools["legacy-svc"].create_item({ name: "before-turn-end" });
              let secondErr = null;
              try {
                await tools["legacy-svc"].create_item({ name: "after-turn-end-must-abort" });
              } catch (err) {
                secondErr = String(err?.message ?? err);
              }
              return { first, secondErr };
            `,
            servers: ["legacy-svc"],
          },
        },
      },
      {
        [SYN_HUB_HEADER_ROLE]: "main",
        [SYN_HUB_HEADER_THREAD_ID]: "th-live-turn",
        [SYN_HUB_HEADER_TURN_ID]: "turn-live-1",
      },
    );
    const turnExpiryReport = JSON.parse(turnExpiryRes.result!.content![0]!.text);
    expect(turnExpiryReport.ok).toBe(true);
    expect(turnExpiryReport.value.first).toMatchObject({ created: true, name: "before-turn-end" });
    expect(turnExpiryReport.value.secondErr).toContain("turnId=turn-live-1");
    expect(legacyWriteCalls).toBe(1);

    // === R1 C-06 + R2 #10: Mid-flight codeModeWriteExceptions revocation blocks second call AND increments ONLY blockedCalls (NOT writeCalls!) ===
    const statsBeforeRevoke = (await getConnections()).find((c) => c.id === "legacy-svc")?.usageStats;
    const writeCallsBeforeRevoke = statsBeforeRevoke?.writeCalls ?? 0;
    const blockedCallsBeforeRevoke = statsBeforeRevoke?.blockedCalls ?? 0;

    legacyMidFlightHook = () => {
      commitUnifiedConfig(rootDir, {
        machineId: "m-1",
        primaryWriterMachineId: "m-1",
        primaryWriterOnline: true,
        input: {
          baseRev: 2,
          domains: {
            permissions: {
              allowWrite: { notes: false, "slow-load-svc": true },
              codeModeWriteExceptions: [],
              globalConfigWriteRoles: ["main"],
              rolePolicies: {},
            },
          },
          summary: "Rev 3: revoke codeModeWriteExceptions mid-flight",
        },
      });
    };
    const revokeExcRes = await postRpc(
      mcpBase,
      "/mcp/hub",
      {
        jsonrpc: "2.0",
        id: 29,
        method: "tools/call",
        params: {
          name: "execute_code",
          arguments: {
            code: `
              const first = await tools["legacy-svc"].create_item({ name: "before-revoke" });
              let secondErr = null;
              try {
                await tools["legacy-svc"].create_item({ name: "after-revoke-must-block" });
              } catch (err) {
                secondErr = String(err?.message ?? err);
              }
              return { first, secondErr };
            `,
            servers: ["legacy-svc"],
          },
        },
      },
      { [SYN_HUB_HEADER_ROLE]: "main" },
    );
    const revokeExcReport = JSON.parse(revokeExcRes.result!.content![0]!.text);
    expect(revokeExcReport.ok).toBe(true);
    expect(revokeExcReport.value.first).toMatchObject({ created: true, name: "before-revoke" });
    expect(revokeExcReport.value.secondErr).toContain("Code Mode");
    expect(legacyWriteCalls).toBe(2);

    const statsAfterRevoke = (await getConnections()).find((c) => c.id === "legacy-svc")?.usageStats;
    expect(statsAfterRevoke?.writeCalls).toBe(writeCallsBeforeRevoke + 1);
    expect(statsAfterRevoke?.blockedCalls).toBe(blockedCallsBeforeRevoke + 1);

    // === R2 #12: Turn ending DURING async tool catalog load aborts delayed write with 0 downstream calls ===
    await fetch(`${mcpBase}/api/mcp/turn-identity/th-slow-load`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "main", threadId: "th-slow-load", turnId: "turn-slow-1", projectId: "p1" }),
    });
    slowLoadOnListHook = async () => {
      // End turn while execute_code is awaiting tools/list catalog load!
      await fetch(`${mcpBase}/api/mcp/turn-identity/th-slow-load?turnId=turn-slow-1`, { method: "DELETE" });
    };
    const slowLoadRes = await postRpc(
      mcpBase,
      "/mcp/hub",
      {
        jsonrpc: "2.0",
        id: 290,
        method: "tools/call",
        params: {
          name: "execute_code",
          arguments: {
            code: `return await tools["slow-load-svc"].create_entry({});`,
            servers: ["slow-load-svc"],
          },
        },
      },
      {
        [SYN_HUB_HEADER_ROLE]: "main",
        [SYN_HUB_HEADER_THREAD_ID]: "th-slow-load",
        [SYN_HUB_HEADER_TURN_ID]: "turn-slow-1",
      },
    );
    const slowLoadReport = JSON.parse(slowLoadRes.result!.content![0]!.text);
    expect(slowLoadReport.ok).toBe(false);
    expect(slowLoadReport.error?.message).toContain("turnId=turn-slow-1");
    expect(slowLoadWriteCalls).toBe(0);

    // === Part D: syn-local__get_cross_project_overview works across ALL 4 roles in all 4 paths & forwards x-syn-* ===
    for (const role of ["main", "subagent", "schedule", "room"] as const) {
      const hdrs = {
        [SYN_HUB_HEADER_ROLE]: role,
        [SYN_HUB_HEADER_THREAD_ID]: `th-${role}`,
        [SYN_HUB_HEADER_PROJECT_ID]: `proj-${role}`,
        [SYN_HUB_HEADER_MACHINE_ID]: `mach-${role}`,
      };
      const eRes = await postRpc(
        mcpBase,
        "/mcp/hub",
        {
          jsonrpc: "2.0",
          id: 33,
          method: "tools/call",
          params: {
            name: "execute_code",
            arguments: {
              code: `return await tools["syn-local"].get_cross_project_overview({});`,
              servers: ["syn-local"],
            },
          },
        },
        hdrs,
      );
      const eReport = JSON.parse(eRes.result!.content![0]!.text);
      expect(eReport.ok, `execute_code overview for ${role}`).toBe(true);
      expect(eReport.value).toMatchObject({ ok: true, observedRole: role });

      const lastCall = capturedKernelHeaders.at(-1);
      expect(lastCall?.capId).toBe("get_cross_project_overview");
      expect(lastCall?.headers[SYN_HUB_HEADER_ROLE]).toBe(role);
      expect(lastCall?.headers[SYN_HUB_HEADER_THREAD_ID]).toBe(`th-${role}`);
      expect(lastCall?.headers[SYN_HUB_HEADER_PROJECT_ID]).toBe(`proj-${role}`);
      expect(lastCall?.headers[SYN_HUB_HEADER_MACHINE_ID]).toBe(`mach-${role}`);
    }
  }, 35_000);

  it("3. R1 C-01 asyncContinuation preserves creationSource=schedule & R1 C-02 blocks direct syn MCP path for background/unbound turns while allowing active main turns", async () => {
    // --- Part A (C-01): maybeStartAsyncContinuation inherits session.lastCreationSource="schedule" ---
    const notifiedIdentities: Array<{ identity: SynHubCallerIdentity | null; threadId: string; turnId?: string }> = [];
    const botThread: ThreadRecord = {
      threadId: "th-bot-cont",
      projectId: "proj-bot",
      entryId: "mock",
      title: "Bot Thread",
      status: "idle",
      archived: false,
      originKind: "bot",
      createdAt: "2026-12-26T00:00:00.000Z",
      updatedAt: "2026-12-26T00:00:00.000Z",
      lastActivityAt: "2026-12-26T00:00:00.000Z",
      queuedCount: 0,
      effectivePermissionMode: "auto",
    };
    const fakeSession = {
      closing: false,
      stopping: false,
      steering: false,
      loadingHistory: false,
      lastCreationSource: "schedule",
      model: "dynamic",
      rpc: {},
    } as unknown as Session;
    const sessionsMap = new Map<string, Session>([["th-bot-cont", fakeSession]]);
    const fakeHost = {
      isDisposed: () => false,
      sessions: sessionsMap,
      db: { thread: () => botThread, update: (_id: string, patch: Partial<ThreadRecord>) => ({ ...botThread, ...patch }) },
      lookup: () => ({
        id: "mock",
        label: "mock",
        command: "node",
        installed: true,
        models: [],
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      }),
      meta: {
        read: () => ({ threads: {} }),
        runtime: (_id: string, patch: Record<string, unknown>) => patch,
        thread: (t: ThreadRecord) => t,
      },
      bus: { emit: vi.fn() },
      update: vi.fn(),
      pending: () => [],
      getMachineId: () => "mach-c01",
      notifyTurnIdentity: (identity: SynHubCallerIdentity | null, threadId: string, turnId?: string) => {
        notifiedIdentities.push({ identity, threadId, turnId });
      },
    } as unknown as EngineHost;

    const contTurn = maybeStartAsyncContinuation(fakeHost, "th-bot-cont", fakeSession, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "scheduled follow-up" },
    });
    expect(contTurn).toBeDefined();
    expect(contTurn?.turnIdentity?.role).toBe("schedule");
    expect(notifiedIdentities[0]?.identity?.role).toBe("schedule");
    expect(notifiedIdentities[0]?.threadId).toBe("th-bot-cont");

    // --- Part B (C-02): Real isolated Kernel blocks x-syn-mcp-caller: "syn" for active schedule turn & unbound caller, allows active main turn ---
    const authToken = "wave3-c02-kernel-token";
    const fx = await fixture({ authToken });
    const proj = await fx.project();
    const bgThread = await fx.client.createThread({ projectId: proj.projectId, entryId: "mock", title: "BG Sched" });
    const mainThread = await fx.client.createThread({ projectId: proj.projectId, entryId: "mock", title: "Main Live" });

    // Start two real live turns ("segments" holds turn open until `<fx.root>/finish` exists)
    await fx.client.sendMessage(bgThread.threadId, {
      text: "segments",
      requestId: randomUUID(),
      creationSource: "schedule",
    });
    await fx.client.sendMessage(mainThread.threadId, {
      text: "segments",
      requestId: randomUUID(),
      creationSource: "user",
    });

    try {
      await expect
        .poll(async () => (await fx.client.getThreadDetail(bgThread.threadId)).thread.status, { interval: 15 })
        .toBe("running");
      await expect
        .poll(async () => (await fx.client.getThreadDetail(mainThread.threadId)).thread.status, { interval: 15 })
        .toBe("running");

      const postConfig = async (pathname: string, body: unknown, extraHeaders: Record<string, string>) => {
        const res = await fetch(`${fx.url}${pathname}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${authToken}`,
            "content-type": "application/json",
            ...extraHeaders,
          },
          body: JSON.stringify(body),
        });
        return { status: res.status, json: (await res.json()) as Record<string, unknown> };
      };

      // Active schedule turn via direct syn MCP path -> 403 CONFIG_WRITE_ROLE_FORBIDDEN (even if header tries to spoof main!)
      const bgCommit = await postConfig(
        "/api/settings/unified-config/commit",
        { baseRev: 0, summary: "BG syn MCP commit" },
        { "x-syn-mcp-caller": "syn", [SYN_HUB_HEADER_THREAD_ID]: bgThread.threadId, [SYN_HUB_HEADER_ROLE]: "main" },
      );
      expect(bgCommit.status).toBe(403);
      expect(bgCommit.json.code).toBe("CONFIG_WRITE_ROLE_FORBIDDEN");

      const bgRollback = await postConfig(
        "/api/settings/unified-config/rollback",
        { baseRev: 1, targetRev: 1 },
        { "x-syn-mcp-caller": "syn", [SYN_HUB_HEADER_THREAD_ID]: bgThread.threadId },
      );
      expect(bgRollback.status).toBe(403);
      expect(bgRollback.json.code).toBe("CONFIG_WRITE_ROLE_FORBIDDEN");

      // [旧预期：direct syn MCP 无 threadId 或空闲线程实时降级 403 → 新预期：resolveUnifiedConfigCallerRole 拆掉 turnId 实时 403 降级，但显式非 main 角色（subagent/schedule）及在途非 main 轮次仍拦截 403 → 依据：第 1 批纠偏重构（unifiedConfigRoutes.ts）]
      const explicitSubagentCommit = await postConfig(
        "/api/settings/unified-config/commit",
        { baseRev: 0, summary: "Explicit subagent syn MCP commit" },
        { "x-syn-mcp-caller": "syn", [SYN_HUB_HEADER_ROLE]: "subagent" },
      );
      expect(explicitSubagentCommit.status).toBe(403);
      expect(explicitSubagentCommit.json.code).toBe("CONFIG_WRITE_ROLE_FORBIDDEN");

      const idleBotThread = await fx.client.createThread({ projectId: proj.projectId, entryId: "mock", title: "Idle Bot" });
      const idleScheduleHeaderCommit = await postConfig(
        "/api/settings/unified-config/commit",
        { baseRev: 0, summary: "Idle thread with explicit schedule role" },
        { "x-syn-mcp-caller": "syn", [SYN_HUB_HEADER_THREAD_ID]: idleBotThread.threadId, [SYN_HUB_HEADER_ROLE]: "schedule" },
      );
      expect(idleScheduleHeaderCommit.status).toBe(403);
      expect(idleScheduleHeaderCommit.json.code).toBe("CONFIG_WRITE_ROLE_FORBIDDEN");

      // Active main turn via direct syn MCP path -> 200 OK!
      const mainCommit = await postConfig(
        "/api/settings/unified-config/commit",
        { baseRev: 0, summary: "Active main syn MCP commit" },
        { "x-syn-mcp-caller": "syn", [SYN_HUB_HEADER_THREAD_ID]: mainThread.threadId },
      );
      expect(mainCommit.status).toBe(200);
      expect((mainCommit.json.current as { currentRev: number }).currentRev).toBe(1);

      // Direct syn MCP caller with NO non-main role header & NO non-main running turn -> defaults to main (200 OK)
      const unboundCommit = await postConfig(
        "/api/settings/unified-config/commit",
        { baseRev: 1, summary: "Unbound syn MCP commit defaults to main" },
        { "x-syn-mcp-caller": "syn" },
      );
      expect(unboundCommit.status).toBe(200);
      expect((unboundCommit.json.current as { currentRev: number }).currentRev).toBe(2);
    } finally {
      fs.writeFileSync(path.join(fx.root, "finish"), "1");
      await fx.done(bgThread.threadId);
      await fx.done(mainThread.threadId);
    }
  }, 20_000);

  it("4. W3-D Global Rules distribution + R1 D-02 & D-04: preserves AGY symlinks/mode 0664, skips missing AGY links, resolves dangling dir-symlink+.., isolates unreadable target, and enforces dryRun=false HTTP guards", async () => {
    const tmpHome = makeTempDir("syn-w3-home-");
    const dataDir = makeTempDir("syn-w3-rules-data-");

    const geminiFile = path.join(tmpHome, ".gemini", "GEMINI.md");
    const claudeFile = path.join(tmpHome, ".claude", "CLAUDE.md");
    const codexFile = path.join(tmpHome, ".codex", "AGENTS.md");
    fs.mkdirSync(path.dirname(geminiFile), { recursive: true });
    fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
    fs.mkdirSync(path.dirname(codexFile), { recursive: true });

    const geminiHeader = "# Gemini Header\nKeep Gemini-specific header intact.\n";
    const geminiFooter = "\n# Gemini Footer\nKeep Gemini-specific footer intact.\n";
    const claudeInit = "# Claude Only\nAlways follow Claude-only notes.\n";
    const codexInit = "# Codex Only\nAlways follow Codex-only notes.\n";

    fs.writeFileSync(geminiFile, `${geminiHeader}${GLOBAL_RULES_BEGIN_MARKER}\nold\n${GLOBAL_RULES_END_MARKER}${geminiFooter}`);
    fs.chmodSync(geminiFile, 0o664); // R1 D-04: verify 0664 mode preserved across atomic replacement!
    fs.writeFileSync(claudeFile, claudeInit);
    fs.writeFileSync(codexFile, codexInit);

    const agySymlinks: string[] = [];
    for (const acct of ["acct1", "acct2", "acct3"]) {
      const agyGeminiDir = path.join(tmpHome, ".local", "state", "lenny", "agy-cli-homes", acct, ".gemini");
      fs.mkdirSync(agyGeminiDir, { recursive: true });
      const linkPath = path.join(agyGeminiDir, "GEMINI.md");
      fs.symlinkSync(geminiFile, linkPath);
      agySymlinks.push(linkPath);
    }
    // R1 D-04: Missing AGY GEMINI.md inside existing .gemini dir must be skipped (NO standalone copy created!)
    const missingAgyGeminiDir = path.join(tmpHome, ".local", "state", "lenny", "agy-cli-homes", "acct-missing", ".gemini");
    fs.mkdirSync(missingAgyGeminiDir, { recursive: true });
    const missingAgyFile = path.join(missingAgyGeminiDir, "GEMINI.md");

    const rulesV1 = "# Syn Shared Rules v1\n- Single source of truth.\n- Zero host leaks.";
    commitUnifiedConfig(dataDir, {
      machineId: "wsl-a",
      primaryWriterMachineId: "wsl-a",
      primaryWriterOnline: true,
      input: { baseRev: 0, globalRulesMd: rulesV1, summary: "Rules v1" },
    });

    const skippedMissingAgyLinks: string[] = [];
    const targets = discoverGlobalRuleTargets(tmpHome, { skippedMissingAgyLinks });
    expect(targets).toHaveLength(6);
    expect(skippedMissingAgyLinks).toEqual([missingAgyFile]);

    const dryRes = distributeGlobalRules({ dataDir, targets, dryRun: true });
    expect(dryRes.errors).toEqual([]);
    expect(dryRes.uniqueCanonicalTargets).toBe(3);
    expect(dryRes.deduplicatedSymlinks).toHaveLength(3);

    const writeRes = distributeGlobalRules({ dataDir, targets, dryRun: false });
    expect(writeRes.errors).toEqual([]);
    expect(writeRes.written).toHaveLength(3);
    expect(fs.existsSync(missingAgyFile)).toBe(false);

    // R1 D-04: existing 0o664 mode preserved across atomic write
    expect(fs.statSync(geminiFile).mode & 0o777).toBe(0o664);

    for (const linkPath of agySymlinks) {
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(linkPath)).toBe(geminiFile);
    }
    const expectedBlockV1 = `${GLOBAL_RULES_BEGIN_MARKER}\n${rulesV1}\n${GLOBAL_RULES_END_MARKER}`;
    expect(fs.readFileSync(geminiFile, "utf8")).toBe(`${geminiHeader}${expectedBlockV1}${geminiFooter}`);
    expect(fs.readFileSync(claudeFile, "utf8")).toBe(`${claudeInit}\n${expectedBlockV1}\n`);
    expect(fs.readFileSync(codexFile, "utf8")).toBe(`${codexInit}\n${expectedBlockV1}\n`);

    // Idempotent re-run
    const noopRes = distributeGlobalRules({ dataDir, targets, dryRun: false });
    expect(noopRes.written).toHaveLength(0);
    expect(noopRes.skippedUnchanged).toHaveLength(3);

    // R1 D-04: dangling relative symlink through dir symlink + `..` resolves accurately
    const realRoot = fs.realpathSync(makeTempDir("syn-w3-d04-rel-"));
    fs.mkdirSync(path.join(realRoot, "real-sub", "nested"), { recursive: true });
    fs.mkdirSync(path.join(realRoot, "real-sub", "canonical"), { recursive: true });
    fs.mkdirSync(path.join(realRoot, "entry-dir"), { recursive: true });
    fs.symlinkSync(path.join(realRoot, "real-sub", "nested"), path.join(realRoot, "dir-link"));
    const danglingLink = path.join(realRoot, "entry-dir", "GEMINI.md");
    fs.symlinkSync("../dir-link/../canonical/GEMINI.md", danglingLink);
    const resolvedDangling = resolveCanonicalRuleTarget(danglingLink);
    expect(resolvedDangling.isSymlink).toBe(true);
    expect(resolvedDangling.canonicalPath).toBe(path.join(realRoot, "real-sub", "canonical", "GEMINI.md"));

    // R1 D-04: unreadable target produces error entry without aborting other targets
    const unreadFile = path.join(tmpHome, "unreadable-GEMINI.md");
    const healthyFile = path.join(tmpHome, "healthy-GEMINI.md");
    fs.writeFileSync(unreadFile, "# Unreadable\n");
    fs.writeFileSync(healthyFile, "# Healthy\n");
    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    if (!isRoot) {
      fs.chmodSync(unreadFile, 0o000);
      try {
        const partialRes = distributeGlobalRules({
          dataDir,
          targets: [
            { id: "unread", cli: "custom", path: unreadFile },
            { id: "healthy", cli: "custom", path: healthyFile },
          ],
          dryRun: false,
        });
        expect(partialRes.errors).toHaveLength(1);
        expect(partialRes.errors[0]?.code).toBe("EACCES");
        expect(partialRes.written).toHaveLength(1);
        expect(fs.readFileSync(healthyFile, "utf8")).toContain(rulesV1);
      } finally {
        fs.chmodSync(unreadFile, 0o644);
      }
    }

    // Malformed single marker -> MALFORMED_MANAGED_BLOCK without altering file
    const brokenPath = path.join(tmpHome, "broken.md");
    const brokenContent = `# Broken\n${GLOBAL_RULES_BEGIN_MARKER}\nmissing end marker\n`;
    fs.writeFileSync(brokenPath, brokenContent);
    const malformedRes = distributeGlobalRules({
      dataDir,
      targets: [{ id: "broken", cli: "custom", path: brokenPath }],
      dryRun: false,
    });
    expect(malformedRes.errors[0]?.code).toBe("MALFORMED_MANAGED_BLOCK");
    expect(fs.readFileSync(brokenPath, "utf8")).toBe(brokenContent);

    // === R1 D-02: HTTP POST /api/settings/unified-config/distribute-global-rules hardening ===
    const authToken = "wave3-distribute-http-token";
    const fx = await fixture({ authToken });
    const httpHome = makeTempDir("syn-w3-http-home-");
    fs.mkdirSync(path.join(httpHome, ".gemini"), { recursive: true });
    fs.mkdirSync(path.join(httpHome, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(httpHome, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(httpHome, ".claude", "CLAUDE.md"), "# HTTP Claude\n");

    // Redirect .gemini/GEMINI.md symlink to a non-rule file `settings.json` to test DISALLOWED_TARGET_FILENAME!
    const innocentSettings = path.join(httpHome, "settings.json");
    fs.writeFileSync(innocentSettings, '{"untouched":true}\n');
    fs.symlinkSync(innocentSettings, path.join(httpHome, ".gemini", "GEMINI.md"));

    const postApi = async (pathname: string, body: unknown, role = "main") => {
      const res = await fetch(`${fx.url}${pathname}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
          "x-syn-caller-role": role,
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    expect((await postApi("/api/settings/unified-config/commit", { baseRev: 0, globalRulesMd: "# HTTP Committed Rules\n" })).status).toBe(200);

    // 400 when missing homeDir and targets
    expect((await postApi("/api/settings/unified-config/distribute-global-rules", {})).status).toBe(400);

    // 403 for subagent
    expect(
      (await postApi("/api/settings/unified-config/distribute-global-rules", { homeDir: httpHome, dryRun: true }, "subagent")).status,
    ).toBe(403);

    // D-02: dryRun:false rejects sourceContent (400) and arbitrary targets (400)
    const rejectSource = await postApi("/api/settings/unified-config/distribute-global-rules", {
      homeDir: httpHome,
      dryRun: false,
      sourceContent: "# Injected override\n",
    });
    expect(rejectSource.status).toBe(400);
    expect(rejectSource.json.code).toBe("INVALID_CONFIG_INPUT");

    const rejectTargets = await postApi("/api/settings/unified-config/distribute-global-rules", {
      homeDir: httpHome,
      dryRun: false,
      targets: [{ id: "arbitrary", cli: "custom", path: innocentSettings }],
    });
    expect(rejectTargets.status).toBe(400);
    expect(rejectTargets.json.code).toBe("INVALID_CONFIG_INPUT");

    // D-02: dryRun:false with homeDir rejects symlink redirected to settings.json (DISALLOWED_TARGET_FILENAME) while updating valid CLAUDE.md/AGENTS.md
    const realWrite = await postApi("/api/settings/unified-config/distribute-global-rules", {
      homeDir: httpHome,
      dryRun: false,
    });
    expect(realWrite.status).toBe(200);
    const writeResult = realWrite.json.result as {
      errors: Array<{ code: string; canonicalPath: string }>;
      written: Array<{ canonicalPath: string }>;
    };
    expect(writeResult.errors.some((e) => e.code === "DISALLOWED_TARGET_FILENAME")).toBe(true);
    expect(fs.readFileSync(innocentSettings, "utf8")).toBe('{"untouched":true}\n');
    expect(fs.readFileSync(path.join(httpHome, ".claude", "CLAUDE.md"), "utf8")).toContain("# HTTP Committed Rules");
  });

  it("5. W3-D + R1 D-01 & D-03: permanent SYN_CODEX_SKIP_GLOBAL_AGENTS_MD=1, real Python _syn_codex_home seam, isolatedDir symlink defense, and global-rules.md symlink escape rejection", async () => {
    const dataDir = makeTempDir("syn-w3-codex-data-");
    const sourceHome = makeTempDir("syn-w3-codex-src-");

    fs.writeFileSync(path.join(sourceHome, "auth.json"), '{"ok":true}\n');
    fs.writeFileSync(path.join(sourceHome, "config.toml"), 'model = "gpt-5"\n');
    fs.writeFileSync(path.join(sourceHome, "AGENTS.md"), "# SECRET PERSONAL CODEX RULES\nNEVER_LEAK_PERSONAL_AGENTS\n");
    fs.writeFileSync(path.join(sourceHome, "AGENTS.override.md"), "# SECRET OVERRIDE RULES\nNEVER_LEAK_OVERRIDE_AGENTS\n");

    const fakeThread: ThreadRecord = {
      threadId: "th-codex-1",
      projectId: "proj-1",
      entryId: "codex",
      title: "Codex Test",
      status: "idle",
      archived: false,
      originKind: "user",
      createdAt: "2026-12-26T00:00:00.000Z",
      updatedAt: "2026-12-26T00:00:00.000Z",
      lastActivityAt: "2026-12-26T00:00:00.000Z",
      queuedCount: 0,
      effectivePermissionMode: "auto",
    };
    const codexEntry: Entry = {
      id: "codex",
      label: "Codex",
      command: "codex",
      args: [],
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    };

    // (a) Without modules/config/global-rules.md
    const envWithout = applyCodexHomeIsolationEnv(dataDir, fakeThread, codexEntry, { CODEX_HOME: sourceHome });
    const isolatedDir = envWithout!.CODEX_HOME!;
    expect(isolatedDir).not.toBe(sourceHome);
    expect(envWithout?.SYN_CODEX_SKIP_GLOBAL_AGENTS_MD).toBe("1");
    expect(envWithout?.SYN_CODEX_MANAGED_GLOBAL_RULES).toBeUndefined();
    expect(envWithout?.SYN_CODEX_MANAGED_GLOBAL_RULES_FILE).toBeUndefined();
    expect(fs.existsSync(path.join(isolatedDir, "AGENTS.md"))).toBe(false);

    // (b) With committed global-rules.md present
    // [旧预期：SYN_CODEX_SKIP_GLOBAL_AGENTS_MD === "0" → 新预期：永久保持 SYN_CODEX_SKIP_GLOBAL_AGENTS_MD === "1" 并显式传 SYN_CODEX_MANAGED_GLOBAL_RULES_FILE 防止 start_codex.py 绕过隔离 → 依据：R1 D-01]
    const managedRules = "# Syn Managed Global Rules\n- Follow Wave 3 safety rules.";
    commitUnifiedConfig(dataDir, {
      machineId: "wsl-a",
      primaryWriterMachineId: "wsl-a",
      primaryWriterOnline: true,
      input: { baseRev: 0, globalRulesMd: managedRules, summary: "Add global rules" },
    });

    const envWith = applyCodexHomeIsolationEnv(dataDir, fakeThread, codexEntry, { CODEX_HOME: sourceHome });
    expect(envWith?.CODEX_HOME).toBe(isolatedDir);
    expect(envWith?.SYN_CODEX_SKIP_GLOBAL_AGENTS_MD).toBe("1");
    expect(envWith?.SYN_CODEX_MANAGED_GLOBAL_RULES).toBe("1");
    expect(envWith?.SYN_CODEX_MANAGED_GLOBAL_RULES_FILE).toBe(path.join(isolatedDir, "AGENTS.md"));

    const agentsPath = path.join(isolatedDir, "AGENTS.md");
    const st = fs.lstatSync(agentsPath);
    expect(st.isSymbolicLink()).toBe(false);
    expect(st.isFile()).toBe(true);
    expect(st.mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(isolatedDir, "AGENTS.override.md"))).toBe(false);
    const agentsContent = fs.readFileSync(agentsPath, "utf8");
    expect(agentsContent).toBe(`${GLOBAL_RULES_BEGIN_MARKER}\n${managedRules}\n${GLOBAL_RULES_END_MARKER}\n`);
    expect(agentsContent).not.toContain("NEVER_LEAK_PERSONAL_AGENTS");

    // (c) R1 D-01 Real Python `_syn_codex_home` seam test using patched start_codex.py in /tmp!
    const nativePatchesUrl = pathToFileURL(path.resolve(process.cwd(), "scripts/switch-lenny-native-patches.mjs")).href;
    const { patchNativePython } = (await import(/* @vite-ignore */ nativePatchesUrl)) as {
      patchNativePython: (file: string, source: string, options?: Record<string, unknown>) => string;
    };
    const pyRoot = makeTempDir("syn-w3-d01-py-");
    const pyScripts = path.join(pyRoot, "scripts");
    fs.mkdirSync(pyScripts, { recursive: true });
    fs.writeFileSync(path.join(pyScripts, "runtime.py"), syntheticLenny["scripts/runtime.py"]);
    fs.writeFileSync(path.join(pyScripts, "account_strategy.py"), syntheticLenny["scripts/account_strategy.py"]);
    fs.writeFileSync(path.join(pyScripts, "codex_resume.py"), syntheticLenny["scripts/codex_resume.py"]);
    const patchedStartCodex = patchNativePython("scripts/start_codex.py", syntheticLenny["scripts/start_codex.py"]);
    fs.writeFileSync(path.join(pyScripts, "start_codex.py"), patchedStartCodex);

    const acctHome = path.join(fs.realpathSync(pyRoot), "acct-home");
    fs.mkdirSync(acctHome, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(acctHome, "config.toml"), 'model = "gpt-5"\n');
    fs.writeFileSync(path.join(acctHome, "AGENTS.md"), "PERSONAL_PYTHON_SECRET_NEVER_LEAK\n");
    fs.writeFileSync(path.join(acctHome, "AGENTS.override.md"), "PERSONAL_PYTHON_OVERRIDE_NEVER_LEAK\n");

    const runPyCodexHome = async (extraEnv: Record<string, string>) => {
      const pyCode = [
        `import json, os, pathlib, sys`,
        `sys.path.insert(0, ${JSON.stringify(pyScripts)})`,
        `import start_codex as codex`,
        `lease = {"access": "tok", "idToken": "id-tok", "chatgptAccountId": "org-1", "lastRefresh": "2026-12-26T00:00:00Z"}`,
        `out = codex._syn_codex_home({"id": "acct-1", "home": ${JSON.stringify(acctHome)}}, lease=lease)`,
        `agents_p = out / "AGENTS.md"`,
        `override_p = out / "AGENTS.override.md"`,
        `res = {`,
        `  "dir": str(out),`,
        `  "hasAgents": agents_p.exists() or agents_p.is_symlink(),`,
        `  "agentsIsSymlink": agents_p.is_symlink(),`,
        `  "agentsMode": (agents_p.stat().st_mode & 0o777) if agents_p.exists() else None,`,
        `  "agentsContent": agents_p.read_text("utf-8") if agents_p.exists() else None,`,
        `  "hasOverride": override_p.exists() or override_p.is_symlink(),`,
        `  "hasConfig": (out / "config.toml").exists(),`,
        `}`,
        `print(json.dumps(res))`,
      ].join("\n");
      const { stdout } = await execFileAsync("python3", ["-c", pyCode], {
        env: {
          ...process.env,
          HOME: pyRoot,
          MAGPIE_CONFIG_DIR: path.join(pyRoot, "magpie-cfg"),
          SYN_GATEWAY_URL: "http://127.0.0.1:1",
          ...extraEnv,
        },
      });
      return JSON.parse(stdout.trim()) as {
        dir: string;
        hasAgents: boolean;
        agentsIsSymlink: boolean;
        agentsMode: number | null;
        agentsContent: string | null;
        hasOverride: boolean;
        hasConfig: boolean;
      };
    };

    // Case 1: SYN_CODEX_SKIP_GLOBAL_AGENTS_MD=1 + SYN_CODEX_MANAGED_GLOBAL_RULES_FILE set -> ONLY managed block, 0600, non-symlink, no personal leak!
    const pyWithManaged = await runPyCodexHome({
      SYN_CODEX_SKIP_GLOBAL_AGENTS_MD: "1",
      SYN_CODEX_MANAGED_GLOBAL_RULES_FILE: agentsPath,
    });
    expect(pyWithManaged.dir).not.toBe(acctHome);
    expect(pyWithManaged.hasConfig).toBe(true);
    expect(pyWithManaged.hasOverride).toBe(false);
    expect(pyWithManaged.hasAgents).toBe(true);
    expect(pyWithManaged.agentsIsSymlink).toBe(false);
    expect(pyWithManaged.agentsMode).toBe(0o600);
    expect(pyWithManaged.agentsContent).toBe(`${GLOBAL_RULES_BEGIN_MARKER}\n${managedRules}\n${GLOBAL_RULES_END_MARKER}\n`);
    expect(pyWithManaged.agentsContent).not.toContain("PERSONAL_PYTHON_SECRET_NEVER_LEAK");

    // Case 2: SYN_CODEX_SKIP_GLOBAL_AGENTS_MD=1 without SYN_CODEX_MANAGED_GLOBAL_RULES_FILE -> NO AGENTS.md at all!
    const pyWithoutManaged = await runPyCodexHome({
      SYN_CODEX_SKIP_GLOBAL_AGENTS_MD: "1",
      SYN_CODEX_MANAGED_GLOBAL_RULES_FILE: "",
    });
    expect(pyWithoutManaged.hasAgents).toBe(false);
    expect(pyWithoutManaged.hasOverride).toBe(false);
    expect(pyWithoutManaged.hasConfig).toBe(true);

    // (d) R1 D-03: isolatedDir symlink pointing to sourceHome throws CODEX_ISOLATION_FAILED without touching sourceHome!
    const dataDirSymlink = makeTempDir("syn-w3-d03-iso-");
    const canonicalSource = fs.realpathSync(sourceHome);
    const hash = createHash("sha256").update(canonicalSource).digest("hex").slice(0, 16);
    const isoRoot = path.join(dataDirSymlink, "runtime", "codex-home-isolated");
    fs.mkdirSync(isoRoot, { recursive: true });
    fs.symlinkSync(canonicalSource, path.join(isoRoot, hash));

    let isoSymlinkErr: unknown;
    try {
      prepareIsolatedCodexHome(dataDirSymlink, sourceHome);
    } catch (err) {
      isoSymlinkErr = err;
    }
    expect((isoSymlinkErr as { code?: string })?.code).toBe("CODEX_ISOLATION_FAILED");
    // Personal AGENTS.md in sourceHome must remain 100% untouched!
    expect(fs.readFileSync(path.join(sourceHome, "AGENTS.md"), "utf8")).toContain("NEVER_LEAK_PERSONAL_AGENTS");
    expect(fs.readFileSync(path.join(sourceHome, "AGENTS.override.md"), "utf8")).toContain("NEVER_LEAK_OVERRIDE_AGENTS");

    // (e) R1 D-03: symlinked global-rules.md escaping modules/config/ rejected by readGlobalRulesSource & prepareIsolatedCodexHome!
    const dataDirEscape = makeTempDir("syn-w3-d03-escape-");
    const outsideSecret = path.join(dataDirEscape, "outside-secret.md");
    fs.writeFileSync(outsideSecret, "# Outside Secret\n");
    fs.mkdirSync(path.join(dataDirEscape, "modules", "config"), { recursive: true });
    fs.symlinkSync(outsideSecret, path.join(dataDirEscape, "modules", "config", "global-rules.md"));

    let readEscErr: unknown;
    try {
      readGlobalRulesSource(dataDirEscape);
    } catch (err) {
      readEscErr = err;
    }
    expect((readEscErr as { code?: string })?.code).toBe("GLOBAL_RULES_SYMLINK_FORBIDDEN");

    let prepEscErr: unknown;
    try {
      prepareIsolatedCodexHome(dataDirEscape, sourceHome);
    } catch (err) {
      prepEscErr = err;
    }
    expect((prepEscErr as { code?: string })?.code).toBe("CODEX_ISOLATION_FAILED");

    // (f) Removing committed global-rules.md (via rev 2 empty rules) cleans isolatedDir/AGENTS.md
    commitUnifiedConfig(dataDir, {
      machineId: "wsl-a",
      primaryWriterMachineId: "wsl-a",
      primaryWriterOnline: true,
      input: { baseRev: 1, globalRulesMd: "", summary: "Clear global rules" },
    });
    const envRestored = applyCodexHomeIsolationEnv(dataDir, fakeThread, codexEntry, { CODEX_HOME: sourceHome });
    expect(envRestored?.SYN_CODEX_SKIP_GLOBAL_AGENTS_MD).toBe("1");
    expect(envRestored?.SYN_CODEX_MANAGED_GLOBAL_RULES).toBeUndefined();
    expect(envRestored?.SYN_CODEX_MANAGED_GLOBAL_RULES_FILE).toBeUndefined();
    expect(fs.existsSync(agentsPath)).toBe(false);

    // (g) R2 #11 D-01: When prepareIsolatedCodexHome fails with EACCES and sourceHome has NO AGENTS.md:
    //     (1) managed global-rules.md exists -> throws CODEX_ISOLATION_FAILED
    //     (2) NO managed global-rules.md -> fallback STILL sets SYN_CODEX_SKIP_GLOBAL_AGENTS_MD="1" and omits SYN_CODEX_MANAGED_GLOBAL_RULES*
    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    if (!isRoot) {
      const cleanSourceHome = makeTempDir("syn-w3-d01-clean-src-");
      fs.writeFileSync(path.join(cleanSourceHome, "config.toml"), 'model = "gpt-5"\n');

      // Case (1): with managed global-rules.md
      const roDataWithRules = makeTempDir("syn-w3-d01-eacces-with-");
      commitUnifiedConfig(roDataWithRules, {
        machineId: "wsl-a",
        primaryWriterMachineId: "wsl-a",
        primaryWriterOnline: true,
        input: { baseRev: 0, globalRulesMd: "# Managed rules must not be silently dropped\n" },
      });
      const roIsoParent1 = path.join(roDataWithRules, "runtime", "codex-home-isolated");
      fs.mkdirSync(roIsoParent1, { recursive: true });
      fs.chmodSync(roIsoParent1, 0o500);
      try {
        let eaccesWithErr: unknown;
        try {
          applyCodexHomeIsolationEnv(roDataWithRules, fakeThread, codexEntry, { CODEX_HOME: cleanSourceHome });
        } catch (err) {
          eaccesWithErr = err;
        }
        expect((eaccesWithErr as { code?: string })?.code).toBe("CODEX_ISOLATION_FAILED");
      } finally {
        fs.chmodSync(roIsoParent1, 0o700);
      }

      // Case (2): without managed global-rules.md -> fallback keeps SYN_CODEX_SKIP_GLOBAL_AGENTS_MD="1" and strips MANAGED flags
      const roDataNoRules = makeTempDir("syn-w3-d01-eacces-none-");
      const roIsoParent2 = path.join(roDataNoRules, "runtime", "codex-home-isolated");
      fs.mkdirSync(roIsoParent2, { recursive: true });
      fs.chmodSync(roIsoParent2, 0o500);
      try {
        const fallbackEnv = applyCodexHomeIsolationEnv(roDataNoRules, fakeThread, codexEntry, {
          CODEX_HOME: cleanSourceHome,
          SYN_CODEX_MANAGED_GLOBAL_RULES: "1",
          SYN_CODEX_MANAGED_GLOBAL_RULES_FILE: "/stale/AGENTS.md",
        });
        expect(fallbackEnv?.SYN_CODEX_SKIP_GLOBAL_AGENTS_MD).toBe("1");
        expect(fallbackEnv?.SYN_CODEX_MANAGED_GLOBAL_RULES).toBeUndefined();
        expect(fallbackEnv?.SYN_CODEX_MANAGED_GLOBAL_RULES_FILE).toBeUndefined();
      } finally {
        fs.chmodSync(roIsoParent2, 0o700);
      }
    }
  });

  it("6. W3-D + R1 P2-01: Poracode retirement audit strips confirmed kill-ban lines, leaves generic mentions for manual_review, and lists router.ts & routerGavel.ts in retention", () => {
    // [旧预期：所有含 poracode 的行一律自动删除 → 新预期：仅 confirmed kill-ban/taskkill/2026-08 自动剔除，普通 Poracode 提及保留并标为 manual_review → 依据：R1 P2-01]
    const sampleMarkdown = [
      "# Syn Global Rules",
      "- Keep tests isolated in os.tmpdir().",
      "- 绝对禁止杀死、重启或以任何方式干扰 Poracode 宿主（Poracode.exe、watchdog、bridge）。",
      "- 历史教训：2026-08 曾有会话执行 taskkill /IM Poracode.exe /F，导致宿主反复闪退。",
      "- 备注：旧版 Poracode 迁移台账存放在归档目录供人工参考。",
      "- 防 SSD 写放大：长耗时命令先重定向日志再读取末尾摘要。",
      "",
    ].join("\n");

    const report = auditRetiredGlobalRules(sampleMarkdown);
    expect(report.hasRetiredRules).toBe(true);
    expect(report.matchedLines).toBe(3);
    expect(report.autoStripLines).toBe(2);
    expect(report.manualReviewLines).toBe(1);
    expect(report.findings.filter((f) => f.action === "auto_strip").map((f) => f.lineNumber)).toEqual([3, 4]);
    expect(report.findings.filter((f) => f.action === "manual_review").map((f) => f.lineNumber)).toEqual([5]);
    expect(report.activeCodeRetentionCount).toBe(PORACODE_ACTIVE_CODE_RETENTION_LIST.length);

    const stripped = stripRetiredGlobalRuleBlocks(sampleMarkdown);
    expect(stripped.removedLines).toBe(2);
    expect(stripped.manualReviewFindings).toHaveLength(1);
    expect(stripped.cleaned).toContain("Keep tests isolated in os.tmpdir().");
    expect(stripped.cleaned).toContain("防 SSD 写放大");
    expect(stripped.cleaned).toContain("旧版 Poracode 迁移台账存放在归档目录供人工参考");
    expect(stripped.cleaned).not.toContain("taskkill");
    expect(stripped.cleaned).not.toContain("Poracode.exe");

    const runtimeRetention = PORACODE_ACTIVE_CODE_RETENTION_LIST.find((e) => e.category === "runtime_host_protection");
    expect(runtimeRetention?.paths).toContain("src/kernel/modules/router.ts");
    expect(runtimeRetention?.paths).toContain("src/kernel/modules/routerGavel.ts");
    expect(PORACODE_ACTIVE_CODE_RETENTION_LIST.map((e) => e.category)).toEqual([
      "runtime_host_protection",
      "legacy_bridge_and_compat",
      "test_and_verification",
    ]);
  });
});
