import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { z } from "zod";
import { digestArgs, GavelGate } from "../infra/gateway/gavelGate";
import { fail } from "../infra/gateway/storage";
import { readProtectedFile } from "../infra/secretStore";
import { buildErrorEnvelope } from "../shared/errorEnvelope";
import { SynHubCallerIdentitySchema } from "../shared/contracts/synHubAuthz";
import { GatewayMcpImportRequest, GatewayMcpProbeAllRequest, GatewayMcpUpdateRequest } from "../shared/protocol";
import { bodyOf, json, optionalBody } from "./adminRoutes";
import { createGatewayTargetedPayload } from "./gatewayRedactionExit";
import type { McpHub } from "./mcpHub";
import { safeMcpUrl } from "./mcpOAuth";
import { atomicWriteSync } from "./mcpVault";

export const MCP_OAUTH_CALLBACK_PATHS = new Set(["/oauth/callback", "/api/mcp/oauth/callback"]);
const LOCAL_HOSTS = ["127.0.0.1", "localhost", "[::1]"];
const SESSION_IDLE_MS = 60 * 60 * 1000;
const SESSION_ID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const mcpServiceInput = GatewayMcpUpdateRequest.extend({
  id: z.string().regex(/^[a-z\d][\w.-]{0,100}$/i),
  name: z.string().optional(),
  transport: z.enum(["stdio", "http", "sse"]),
  command: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
  args: z.array(z.string()).optional(),
  startupTimeout: z.number().positive().optional(),
  local: z.boolean().optional(),
});

export function createMcpRouteHandler(deps: {
  stateDir: string;
  host: string;
  hub: McpHub;
  getMcpPort: () => number;
  storageId?: string;
  dataDir?: string;
  gavelGate?: GavelGate;
}) {
  const { stateDir, host, hub, getMcpPort, storageId } = deps;
  const resolvedGavelGate = deps.gavelGate ?? (deps.dataDir ? new GavelGate(deps.dataDir) : undefined);
  const sessions = new Map<string, { path: string; expiresAt: number }>();
  const sessionFile = join(stateDir, "mcp-hub-sessions.json");
  const sessionKey = (id: string) => createHash("sha256").update(id).digest("hex");
  try {
    const bytes = readProtectedFile(sessionFile);
    if (bytes) {
      const saved = z.array(z.tuple([z.string().regex(/^[a-f0-9]{64}$/), z.int().positive()])).max(4096).parse(JSON.parse(bytes.toString()));
      for (const [key, expiresAt] of saved) if (expiresAt > Date.now()) sessions.set(key, { path: "/mcp/hub", expiresAt });
    }
  } catch { /* Unverifiable sessions must initialize again. */ }
  let savedSessionsAt = 0;
  let sessionSaveFailed = false;
  function persistSessions() {
    try {
      atomicWriteSync(sessionFile, JSON.stringify([...sessions].filter(([, s]) => s.path === "/mcp/hub" && s.expiresAt > Date.now()).map(([key, s]) => [key, s.expiresAt])));
      savedSessionsAt = Date.now();
      sessionSaveFailed = false;
    } catch {
      sessionSaveFailed = true;
      console.warn("MCP 会话登记写入失败");
    }
  }
  function callbackUrl(raw: unknown) {
    const hostname = host === "::1" ? "[::1]" : "127.0.0.1";
    if (raw === undefined) return `http://${hostname}:${getMcpPort()}/oauth/callback`;
    if (typeof raw !== "string") return fail("Invalid callback URL");
    let url: URL;
    try { url = new URL(raw); } catch { return fail("Invalid callback URL"); }
    if (
      url.protocol !== "http:" || !LOCAL_HOSTS.includes(url.hostname) || url.username || url.password ||
      url.search || url.hash || !MCP_OAUTH_CALLBACK_PATHS.has(url.pathname) || !url.port
    ) return fail("Invalid callback URL");
    return url.href;
  }
  const assertTrustedLoopbackControl = (req: IncomingMessage) => {
    const remoteAddr = req.socket.remoteAddress ?? "";
    const isLoopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remoteAddr);
    const hasBrowserHeaders =
      req.headers.origin !== undefined ||
      req.headers["sec-fetch-site"] !== undefined ||
      req.headers.referer !== undefined;
    if (!isLoopback || hasBrowserHeaders) fail("Forbidden", 403);
  };
  const assertStorageIdMatches = (req: IncomingMessage, mismatchStatus: 403 | 409 = 403) => {
    const incomingId = typeof req.headers["x-syn-storage-id"] === "string" ? req.headers["x-syn-storage-id"] : "";
    const idMatches = Boolean(
      storageId &&
        incomingId &&
        Buffer.byteLength(incomingId) === Buffer.byteLength(storageId) &&
        timingSafeEqual(Buffer.from(incomingId), Buffer.from(storageId)),
    );
    if (storageId && !idMatches) {
      if (incomingId && mismatchStatus === 409) fail("Account gateway storage changed", 409);
      fail("Forbidden", 403);
    }
  };
  const assertDeleteMcpConfirmed = (req: IncomingMessage, res: ServerResponse, serviceId: string): boolean => {
    assertTrustedLoopbackControl(req);
    const hasIncomingId = req.headers["x-syn-storage-id"] !== undefined;
    const incomingId = typeof req.headers["x-syn-storage-id"] === "string" ? req.headers["x-syn-storage-id"] : "";
    const idMatches = Boolean(
      !storageId ||
        (incomingId &&
          Buffer.byteLength(incomingId) === Buffer.byteLength(storageId) &&
          timingSafeEqual(Buffer.from(incomingId), Buffer.from(storageId))),
    );
    const confirmHeader = req.headers["x-syn-mcp-confirm"] === "1" || req.headers["x-syn-confirm-delete"] === "1";
    if (confirmHeader) {
      if (!idMatches) {
        throw Object.assign(new Error("删除 MCP 服务需要匹配的网关实例确认头"), { statusCode: 428, code: "GAVEL_REQUIRED" });
      }
      return true;
    }
    const ticketHeader = typeof req.headers["x-gavel-ticket"] === "string" ? req.headers["x-gavel-ticket"].trim() : "";
    if (!ticketHeader) {
      const ticket = resolvedGavelGate?.requestTicket({
        capabilityId: "gateway_mcp_service_delete",
        category: "destructive_delete",
        caller: "mcp",
        summary: `删除 MCP 服务 ${serviceId}`,
        args: { serviceId },
        frozenInvocation: {
          kind: "http",
          capabilityId: "gateway_mcp_service_delete",
          args: { serviceId },
          argsDigest: digestArgs({ serviceId }),
          originalCaller: "mcp",
          originalTokenId: "mcp",
          method: "DELETE",
          urlPath: `/api/mcp/${encodeURIComponent(serviceId)}`,
          body: {},
        },
      });
      json(
        res,
        {
          code: "GAVEL_REQUIRED",
          hint: "请前往 Syn 桌面端确认落槌票据（或携带显式网关确认头）后重试",
          ...(ticket ? { ticket } : {}),
          error: { code: "GAVEL_REQUIRED", message: "删除 MCP 服务需要落槌确认或显式网关确认头" },
          errorEnvelope: buildErrorEnvelope({
            code: "GAVEL_REQUIRED",
            message: "删除 MCP 服务需要落槌确认或显式网关确认头",
            status: 428,
            source: "gateway",
          }),
        },
        428,
      );
      return false;
    }
    if (hasIncomingId && !idMatches) {
      throw Object.assign(new Error("网关实例标识不匹配"), { statusCode: 409, code: "GAVEL_TICKET_INVALID" });
    }
    if (!SESSION_ID_PATTERN.test(ticketHeader) || !resolvedGavelGate) {
      throw Object.assign(new Error("无效的落槌确认票据"), { statusCode: 409, code: "GAVEL_TICKET_INVALID" });
    }
    try {
      resolvedGavelGate.consumeConfirmedTicket(ticketHeader, {
        capabilityId: "gateway_mcp_service_delete",
        argsDigest: digestArgs({ serviceId }),
        category: "destructive_delete",
      });
    } catch {
      throw Object.assign(new Error("落槌确认票据未确认、已过期或已核销"), {
        statusCode: 409,
        code: "GAVEL_TICKET_INVALID",
      });
    }
    return true;
  };
  const connection = (id: string) => hub.connections().find((c) => c.id === id) ?? fail("Unknown service", 404);
  function oauthStatus(id: string) {
    const { authenticated, expiresAt, headerKeys, envKeys, pending, authorizationFailed } = hub.oauthStatus(id);
    return { id, authenticated, expiresAt, hasHeaders: headerKeys.length > 0, hasEnv: envKeys.length > 0, pending, authorizationFailed };
  }
  async function mcpRpc(path: string, req: IncomingMessage, res: ServerResponse) {
    const now = Date.now();
    const sid = req.headers["mcp-session-id"];
    const session = typeof sid === "string" && SESSION_ID_PATTERN.test(sid) && sessions.get(sessionKey(sid));
    if (sid !== undefined && (!session || session.path !== path || session.expiresAt <= now)) return fail("Unknown MCP session", 404);
    if (req.method === "DELETE") {
      if (typeof sid === "string") { sessions.delete(sessionKey(sid)); if (path === "/mcp/hub") persistSessions(); }
      return res.writeHead(204).end();
    }
    if (req.method !== "POST") return res.writeHead(405, { allow: "POST, DELETE" }).end();
    if (session) {
      session.expiresAt = now + SESSION_IDLE_MS;
      if (path === "/mcp/hub" && (sessionSaveFailed || now - savedSessionsAt >= 60_000)) persistSessions();
    }
    const body = await bodyOf(req);
    const caller = hub.resolveCallerIdentity(req.headers);
    const reply = await (path === "/mcp/hub" ? hub.rpcHub(body, caller) : hub.rpc(body, caller));
    if (body.id === undefined) return res.writeHead(202).end();
    if (body.method === "initialize" && reply.result) {
      if (!session) {
        for (const [key, value] of sessions) if (value.expiresAt <= now) sessions.delete(key);
        if (sessions.size >= 4096) sessions.delete(sessions.keys().next().value!);
        const id = randomUUID();
        sessions.set(sessionKey(id), { path, expiresAt: Date.now() + SESSION_IDLE_MS });
        if (path === "/mcp/hub") persistSessions();
        res.setHeader("Mcp-Session-Id", id);
      } else res.setHeader("Mcp-Session-Id", sid!);
    }
    return json(res, createGatewayTargetedPayload(reply));
  }
  function callbackPage(res: ServerResponse, ok: boolean) {
    const message = ok ? "授权成功，可关闭此标签页" : "授权未完成或已过期，请返回应用重新发起授权。";
    return res.writeHead(ok ? 200 : 400, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
    }).end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Syn OAuth</title><p>' + message + "</p></html>");
  }
  return {
    clearSessions() { sessions.clear(); },
    async handle(req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<boolean> {
      if (req.method === "GET" && MCP_OAUTH_CALLBACK_PATHS.has(path)) {
        const result = await hub.handleOAuthCallback(url.searchParams).catch(() => null);
        if (result?.ok) void hub.probeService(result.serviceId).catch(() => {});
        callbackPage(res, result?.ok === true);
        return true;
      }
      if (path === "/mcp/hub" || path === "/mcp") { await mcpRpc(path, req, res); return true; }
      const turnIdentityMatch = /^\/api\/mcp\/turn-identity\/([^/]+)$/.exec(path);
      if (turnIdentityMatch) {
        assertTrustedLoopbackControl(req);
        if (req.headers["x-syn-storage-id"] !== undefined) {
          assertStorageIdMatches(req);
        }
        let threadId: string;
        try {
          threadId = decodeURIComponent(turnIdentityMatch[1]).trim();
        } catch {
          fail("Invalid threadId", 400);
        }
        if (!threadId || threadId.length > 128) fail("Invalid threadId", 400);
        if (req.method === "PUT") {
          const identity = SynHubCallerIdentitySchema.parse(await bodyOf(req));
          hub.setTurnIdentity(threadId, { ...identity, threadId });
          json(res, { ok: true });
          return true;
        }
        if (req.method === "DELETE") {
          const turnId = url.searchParams.get("turnId")?.trim() || undefined;
          const cleared = hub.clearTurnIdentity(threadId, turnId);
          json(res, { ok: true, cleared });
          return true;
        }
        fail("Method not allowed", 405);
      }
      if (path === "/api/mcp/connections" && req.method === "GET") {
        json(res, { connections: hub.connections(), cachedTools: hub.cachedToolsSnapshot() });
        return true;
      }
      if (path === "/api/mcp/oauth/complete" && req.method === "POST") {
        const input = z.strictObject({
          code: z.string().optional(),
          state: z.string().min(1),
          error: z.string().optional(),
          error_description: z.string().optional(),
          errorDescription: z.string().optional(),
        }).parse(await bodyOf(req));
        const params = new URLSearchParams({ state: input.state });
        if (input.code !== undefined) params.set("code", input.code);
        if (input.error !== undefined) params.set("error", input.error);
        const desc = input.error_description ?? input.errorDescription;
        if (desc !== undefined) params.set("error_description", desc);
        const result = await hub.handleOAuthCallback(params);
        if (result.ok) void hub.probeService(result.serviceId).catch(() => {});
        json(res, result, result.ok ? 200 : 400);
        return true;
      }
      if (path === "/api/mcp/reload" && req.method === "POST") {
        assertTrustedLoopbackControl(req);
        assertStorageIdMatches(req);
        json(res, hub.reloadFromDisk());
        return true;
      }
      if (path === "/api/mcp/vault/sync-apply" && req.method === "POST") {
        assertTrustedLoopbackControl(req);
        assertStorageIdMatches(req, 409);
        json(res, hub.applyVaultSyncBundle(await bodyOf(req)));
        return true;
      }
      if (path === "/api/mcp/import" && req.method === "POST") { json(res, hub.importMagpieSignins(GatewayMcpImportRequest.parse(await bodyOf(req)))); return true; }
      if (path === "/api/mcp/probe-all" && req.method === "POST") { json(res, await hub.probeAllServices(GatewayMcpProbeAllRequest.parse(await bodyOf(req)))); return true; }
      if (path === "/api/mcp/services" && req.method === "POST") {
        if (req.headers["sec-fetch-site"] === "cross-site" || (req.headers["sec-fetch-site"] === "same-site" && !req.headers.origin)) {
          fail("Invalid origin", 403);
        }
        const { headers, env, ...config } = mcpServiceInput.parse(await bodyOf(req));
        if (hub.connections().some((c) => c.id === config.id)) fail("Service already exists", 409);
        if (config.url !== undefined) {
          try { safeMcpUrl(config.url); } catch { return fail("Invalid service URL"); }
        }
        hub.upsertService(config);
        if (headers !== undefined || env !== undefined) hub.setServiceSecrets(config.id, { headers, env });
        json(res, connection(config.id), 201);
        return true;
      }
      const service = /^\/api\/mcp\/services\/([a-z\d][\w.-]{0,100})(?:\/(oauth\/start|oauth\/status|logout|probe|reconnect|reauth|align-remote))?$/i.exec(path);
      if (!service) return false;
      const [, id, action] = service;
      if (req.method === "GET" && action === "oauth/status") { json(res, oauthStatus(id)); return true; }
      if (req.method === "POST") {
        switch (action) {
          case "oauth/start": json(res, await hub.startOAuth(id, callbackUrl((await optionalBody(req)).callbackUrl))); return true;
          case "reauth": {
            const cbUrl = callbackUrl((await optionalBody(req)).callbackUrl);
            const conn = connection(id);
            if ((conn.transport === "http" || conn.transport === "sse") && conn.url) {
              try { json(res, await hub.reauth(id, cbUrl)); return true; } catch { /* Non-OAuth HTTP services still get host login instructions. */ }
            }
            json(res, hub.reauth(id));
            return true;
          }
          case "logout": hub.logout(id); json(res, oauthStatus(id)); return true;
          case "probe": json(res, await hub.probeService(id)); return true;
          case "reconnect": json(res, hub.reconnectService(id)); return true;
          case "align-remote": json(res, await hub.alignRemoteService(id)); return true;
        }
      }
      if (!action && req.method === "PATCH") {
        if (req.headers["sec-fetch-site"] === "cross-site" || (req.headers["sec-fetch-site"] === "same-site" && !req.headers.origin)) {
          fail("Invalid origin", 403);
        }
        json(res, hub.updateService(id, GatewayMcpUpdateRequest.parse(await bodyOf(req))));
        return true;
      }
      if (!action && req.method === "DELETE") {
        if (!assertDeleteMcpConfirmed(req, res, id)) return true;
        json(res, hub.removeService(id));
        return true;
      }
      fail("Not found", 404);
    },
  };
}
