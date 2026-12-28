import { threadPage } from "./modules/conversations";
import { verifiedNodeMedia, verifiedProjectMedia } from "./modules/projectFilesRoutes";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { ConversationMeta } from "./conversationMeta";
import {projectGitInfo,worktreeStatus} from "./gitWorktree";
import { TranscriptStore } from "./transcriptStore";
import { AuditStore } from "./auditStore";
import { listRedlines } from "../infra/gateway/redlineGate";
import { kernelSnapshot, getPreSerializedJson, handle as handleCore } from "./modules/core";
import { handle as handleNotifications } from "./modules/notifications";
import { handle as handleWorkflows } from "./modules/workflows";
import { handle as handleMemory } from "./modules/memory";
import { MarkdownStore } from "./memory/markdownStore";
import { resolveConfiguredOrDefaultKbDir } from "./memory/defaultKbBootstrap";
import { LedgerStore } from "./memory/ledger";
import { WorkflowStore } from "./memory/workflows";
import { RenewalStore } from "./memory/renewals";
import { resolveExactSessionAccount } from "../adapters/legacy-magpie/routerStateProjection";
import { getAppVersion } from "../shared/serviceUnit";
import { localMachine,runDoctorChecks } from "./doctor";
import { buildCapabilityCatalog, capabilityTools, resolveCapabilityModuleId } from "./capabilityCatalog";
import { RemoteKernelClient } from "../shared/remoteClient";
import { readOps,createNodeService } from "./modules/machines";
import * as P from "../shared/protocol";
import { assemble, type KernelContext, type KernelOptions } from "./modules/context";
export { type KernelOptions } from "./modules/context";
export { createContextFreeAcpRunner } from "./modules/memory";
import { ModuleHost } from "./moduleHost";
import { createRouter,readRequestBody } from "./modules/router";
import { parseCatalogQuery } from "./modules/routerCapabilities";
import {
  createRedactionExit,
  getRedactionSecretsVersion,
  hasDynamicRedactionSecretProviders,
  redactExactValue,
} from "../shared/redaction";
import { resolveHttpStatusFromError, toHttpErrorPayload } from "../shared/errorEnvelope";
import { CapabilityRegistry } from "./capabilityRegistry";
import { GavelGate, GavelRequiredError } from "./gavelGate";
import { BrowserControlRelay, registerBrowserCapabilities } from "./browser/browserRelay";
import { createHtmlPreviewHandler } from "./htmlPreview";
import { createCredentialSyncHandler } from "./credentialSync";
import { NotificationOutbox } from "./notificationOutbox";
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { once } from "node:events";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { z,ZodError } from "zod";
import { acceptsReadOnlyToken } from "./authStore";
import { loadRuntimeSettings,isReadOnlyMachine,acquireLock, configure, defaultDataDir } from "./config";
import { collectAllowedOpsHosts, ensureUserEnvMigrated, resolveUserEnvConfig } from "./userEnvConfig";
import { httpError,CURRENT_DB_SCHEMA_VERSION,IndexDb } from "./db";
import { recoverInterruptedBackupRestoreIfNeeded } from "./backup";
import { openIndexDbWithRecovery } from "./dbRecovery";
import { entries, type Entry } from "./acpEntries";
const kernelRedactionExit = createRedactionExit("kernel");
const preSerializedRedactionCache = new WeakMap<Buffer, { version: number; buf: Buffer }>();
const gzipJson = promisify(gzip);
const compressedJsonCache = new WeakMap<Buffer, Promise<Buffer>>();

// Only pass JSON that has already crossed the final redaction boundary here.
async function sendJsonResponse(req: http.IncomingMessage, res: http.ServerResponse, status: number, json: string | Buffer | undefined) {
  if (res.destroyed || res.writableEnded) return;
  const vary = String(res.getHeader("vary") ?? "");
  if (!vary.split(",").some(value => /^(?:accept-encoding|\*)$/i.test(value.trim()))) {
    res.setHeader("vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
  }
  const qualities = new Map<string, number>();
  for (const item of (req.headers["accept-encoding"] ?? "").split(",")) {
    const [encoding, ...params] = item.trim().toLowerCase().split(";");
    const quality = params.map(value => value.trim()).find(value => value.startsWith("q="))?.slice(2);
    qualities.set(encoding, quality === undefined ? 1 : /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(quality) ? Number(quality) : 0);
  }
  const gzipQuality = qualities.get("gzip") ?? qualities.get("*") ?? 0;
  const identityAllowed = (qualities.get("identity") ?? (qualities.get("*") === 0 ? 0 : 1)) > 0;
  const preferGzip = gzipQuality > 0 && gzipQuality >= (qualities.get("identity") ?? 0);
  if (!identityAllowed && !preferGzip) {
    res.writeHead(406, { "vary": String(res.getHeader("vary")), "content-length": 0 }).end();
    return;
  }
  let body = Buffer.isBuffer(json) ? json : Buffer.from(json ?? "", "utf8");
  let compressed = false;
  if (preferGzip && (body.byteLength >= 1024 || !identityAllowed)) {
    try {
      let pending = compressedJsonCache.get(body);
      if (!pending) {
        pending = gzipJson(body);
        compressedJsonCache.set(body, pending);
        const source = body;
        void pending.catch(() => compressedJsonCache.delete(source));
      }
      const encoded = await pending;
      if (encoded.byteLength < body.byteLength || !identityAllowed) {
        body = encoded;
        compressed = true;
      }
    } catch {
      if (!identityAllowed) {
        if (!res.destroyed) res.writeHead(503, { "content-length": 0 }).end();
        return;
      }
    }
  }
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": body.byteLength,
    ...(compressed ? { "content-encoding": "gzip" } : {}),
  }).end(body);
}

export function redactPreSerializedBuffer(preSerialized: Buffer): Buffer {
  if (!hasDynamicRedactionSecretProviders()) {
    const version = getRedactionSecretsVersion();
    const cached = preSerializedRedactionCache.get(preSerialized);
    if (cached && cached.version === version) return cached.buf;
    const rawJson = preSerialized.toString("utf8");
    const safeJson = kernelRedactionExit.businessText(rawJson);
    const outBuf = safeJson === rawJson ? preSerialized : Buffer.from(safeJson, "utf8");
    preSerializedRedactionCache.set(preSerialized, { version, buf: outBuf });
    return outBuf;
  }
  const rawJson = preSerialized.toString("utf8");
  const safeJson = kernelRedactionExit.businessText(rawJson);
  return safeJson === rawJson ? preSerialized : Buffer.from(safeJson, "utf8");
}

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const match = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/i.exec(hostHeader);
  return Boolean(match && (!match[1] || Number(match[1]) <= 65535));
}

function isAllowedKernelOriginHeader(origin: string, hostHeader: string | undefined): boolean {
  if (hostHeader && isLoopbackHostHeader(hostHeader) && origin === `http://${hostHeader}`) return true;
  if (/^file:\/\//i.test(origin)) return true;
  const localOrigin = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/i.exec(origin);
  return Boolean(localOrigin && (!localOrigin[1] || Number(localOrigin[1]) <= 65535));
}

function isKernelRequestOriginAllowed(
  req: http.IncomingMessage,
  isAuthorizedRequest: () => boolean,
  isVerifiedMedia?: () => boolean,
): boolean {
  const rawUrl = req.url ?? "/";
  if (req.method === "GET" && rawUrl.includes("oauth/callback")) {
    try {
      const { pathname } = new URL(rawUrl, "http://localhost");
      if (pathname === "/oauth/callback" || pathname === "/api/mcp/oauth/callback") return true;
    } catch {
      return false;
    }
  }
  const rawSite = req.headers["sec-fetch-site"];
  const site = (Array.isArray(rawSite) ? rawSite[0] : rawSite)?.toLowerCase();
  const rawOrigin = req.headers.origin;
  const origin = typeof rawOrigin === "string" ? rawOrigin : Array.isArray(rawOrigin) ? rawOrigin[0] : undefined;
  const trustedLocalOrigin = origin !== undefined && isAllowedKernelOriginHeader(origin, req.headers.host);
  if (origin !== undefined && !trustedLocalOrigin) return false;
  // Native <video>/<audio> elements send Sec-Fetch-Site: cross-site without an Origin header
  // when streaming a signed single-file HMAC media grant from a paired remote node.
  if (origin === undefined && isVerifiedMedia?.()) return true;
  if (!trustedLocalOrigin && (site === "cross-site" || (site === "same-site" && !origin))) return false;
  if (!isLoopbackHostHeader(req.headers.host)) {
    if (!isAuthorizedRequest() || ((origin !== undefined || site !== undefined) && !trustedLocalOrigin)) return false;
  }
  return true;
}

export async function startKernel(options: KernelOptions = {}) {
  const port = options.port ?? Number(process.env.SYN_V2_PORT || 18940);
  const dir = path.resolve(options.dataDir ?? defaultDataDir());
  const readOnlyBefore = isReadOnlyMachine(dir);
  recoverInterruptedBackupRestoreIfNeeded(dir, { readOnly: readOnlyBefore });
  if (readOnlyBefore || isReadOnlyMachine(dir)) return listenReadOnly(dir,options,port);
  const unlock = acquireLock(dir);
  let db: IndexDb | undefined;
  try {
    const governance = path.join(dir, "modules", "governance");
    if (fs.existsSync(governance)) {
      for (const file of fs.readdirSync(governance, { withFileTypes: true }))
        if (file.isFile() && file.name.endsWith(".lock")) fs.unlinkSync(path.join(governance, file.name));
    }
    const config = configure(dir, options.authToken);
    ensureUserEnvMigrated(dir);
    const catalog = entries(dir, options.entries, options.entriesFile);
    db = openIndexDbWithRecovery(dir);
    db.normalizeLegacyCompositeModelIds(dir);
    return await listen(db, dir, config, catalog, options, unlock);
  } catch (e) {
    db?.sql.close();
    unlock();
    throw e;
  }
}
async function listen(
  db: IndexDb,
  dir: string,
  config: ReturnType<typeof configure>,
  catalog: Map<string, Entry>,
  options: KernelOptions,
  unlock: () => void,
) {
  const gavel = new GavelGate(dir, undefined, { reconcileInterrupted: true });
  const capabilities = new CapabilityRegistry({ dataDir: dir, gavelGate: gavel,
    onGavelResolved: (ticket): void => { ctx.bus.emit({type: "gavel-resolved", ticket}); },
  });
  const host = new ModuleHost<KernelContext>({
    capabilityRegistry: capabilities,
    faultModules: new Set(options.faultModules),
  });
  const ctx = await assemble(db, dir, config, catalog, options, host, capabilities, gavel);
  const browserRelay =
    (ctx as { browserRelay?: BrowserControlRelay }).browserRelay ?? new BrowserControlRelay();
  registerBrowserCapabilities({ relay: browserRelay, definitions: ctx.definitions });
  const route = await createRouter(ctx, host);
  const {
    bus,
    control,
    bots,
    descriptors,
    engine,
    probe,
    terminals,
    scheduler,
    toolbox,
    tickets,
    sockets,
    wss,
    send,
    env,
    shutdown,
    probing,
    pending,
  } = ctx;
  const requests = new Set<Promise<void>>();
  const htmlPreview = createHtmlPreviewHandler(ctx);
  const credentialSync = createCredentialSyncHandler(ctx);
  let observer: ReturnType<typeof createObserverRoute> | undefined;
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith("/api/ops/logs")) res.setHeader("Cache-Control","no-store");
    let verifiedMediaCache: boolean | undefined;
    const isVerifiedMedia = (): boolean => {
      if (verifiedMediaCache !== undefined) return verifiedMediaCache;
      verifiedMediaCache = false;
      if (req.method !== "GET" && req.method !== "HEAD") return false;
      const rawUrl = req.url ?? "";
      const projectMedia = /^\/api\/projects\/([^/?]+)\/files\/media\?/.exec(rawUrl);
      if (projectMedia) {
        try {
          verifiedProjectMedia(ctx, projectMedia[1], new URL(rawUrl, "http://localhost"));
          verifiedMediaCache = true;
        } catch {
          verifiedMediaCache = false;
        }
        return verifiedMediaCache;
      }
      if (/^\/api\/fs\/files\/media\?/.test(rawUrl)) {
        try {
          const opened = verifiedNodeMedia(ctx, new URL(rawUrl, "http://localhost"));
          fs.closeSync(opened.fd);
          verifiedMediaCache = true;
        } catch {
          verifiedMediaCache = false;
        }
        return verifiedMediaCache;
      }
      return false;
    };
    const isAuthorized = () => {
      const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
      if (bearer && config.authStore.authenticate(bearer)) return true;
      return isVerifiedMedia();
    };
    if (!isKernelRequestOriginAllowed(req, isAuthorized, isVerifiedMedia) && !htmlPreview.isBrowserPreview(req)) {
      res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "Invalid origin" }));
      return;
    }
    if (observer || isReadOnlyMachine(dir)) {
      observer ??= createObserverRoute(dir,options,()=>baseUrl,db);
      void observer(req,res);
      return;
    }
    const reqPath = (req.url ?? "/").split("?")[0];
    const isTargetedTransport =
      reqPath === "/api/sync/credentials" ||
      (req.method === "GET" && reqPath === "/api/nodes/configs") ||
      (req.method === "POST" && (reqPath === "/api/tokens/issue" || reqPath === "/api/capabilities/issue_token/invoke"));
    const isBtwRoute = req.method === "POST" && /^\/api\/threads\/[^/]+\/btw$/.test(reqPath);
    const request = (credentialSync.tryHandle(req, res) ?? htmlPreview.tryHandle(req, res) ?? route(req, res))
      .then(async (result) => {
        if (!res.writableEnded) {
          const preSerialized = getPreSerializedJson(result);
          if (preSerialized) {
            const outBuf = isTargetedTransport
              ? kernelRedactionExit.targeted(preSerialized).unwrap()
              : redactPreSerializedBuffer(preSerialized);
            await sendJsonResponse(req, res, 200, outBuf);
          } else {
            const bodyText = isTargetedTransport
              ? JSON.stringify(kernelRedactionExit.targeted(result).unwrap())
              : isBtwRoute
                ? JSON.stringify(redactExactValue(result))
                : kernelRedactionExit.businessJson(result);
            await sendJsonResponse(req, res, 200, bodyText);
          }
        }
      })
      .catch(async (failure) => {
        const error = failure.status === 424 && failure.cause?.moduleId ? failure.cause : failure;
        const fallbackStatus =
          error instanceof GavelRequiredError
            ? 428
            : /^(GAVEL_|IDEMPOTENCY_)/.test(error?.code)
              ? 409
              : error instanceof ZodError
                ? 400
                : error?.code === "ENOENT"
                  ? 404
                  : 500;
        const status = resolveHttpStatusFromError(error, fallbackStatus);
        const payload = toHttpErrorPayload(error, status);
        if (error instanceof GavelRequiredError) {
          bus.emit({ type: "gavel-requested", ticket: error.ticket });
          void host.eventBus.emit("gavel.requested", error.ticket);
        }
        await sendJsonResponse(req, res, status,
          JSON.stringify(
            kernelRedactionExit.diagnosticValue({
              moduleId: error.moduleId,
              retryAfterMs: error.retryAfterMs,
              error:
                error.statusCode || error.status || error.code || error instanceof ZodError
                  ? payload.body.error
                  : http.STATUS_CODES[status],
              code: payload.body.code ?? error.code,
              ...(payload.body.category || error.category ? { category: payload.body.category ?? error.category } : {}),
              ...(typeof error.retryable === "boolean" ? { retryable: error.retryable } : {}),
              ...(typeof error.suggestion === "string" && error.suggestion ? { suggestion: error.suggestion } : {}),
              ...(payload.body.hint ? { hint: payload.body.hint } : {}),
              ticket: error.ticket,
              ruleId: error.ruleId,
              reason: error.reason,
              ...(payload.body.errorEnvelope
                ? { errorEnvelope: payload.body.errorEnvelope }
                : error.errorEnvelope
                  ? { errorEnvelope: error.errorEnvelope }
                  : {}),
              ...(error.runtime ? { runtime: error.runtime } : {}),
            }),
          ),
        );
      });
    requests.add(request);
    void request.finally(() => requests.delete(request));
  });
  server.on("upgrade", (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      socket.destroy();
      return;
    }
    const ticket = url.searchParams.get("ticket") ?? "",
      grant = tickets.get(ticket);
    tickets.delete(ticket);
    const grantValid = Boolean(
      grant &&
      grant.expiry > Date.now() &&
      config.authStore.listTokens().some((t) => t.id === grant.tokenId && !t.revokedAt),
    );
    if (
      !grant ||
      !isKernelRequestOriginAllowed(req, () => grantValid) ||
      observer || isReadOnlyMachine(dir) || ctx.closing ||
      url.pathname !== "/ws" ||
      !grantValid
    ) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.set(ws, grant.tokenId);
      ws.on("error", () => ws.terminate());
      ws.on("close", () => {
        sockets.delete(ws);
        browserRelay.handleDisconnect(ws);
      });
      bus.replay(url.searchParams.get("epoch"), Number(url.searchParams.get("lastSeenSeq")), (frame) =>
        send(ws, frame),
      );
      ws.on("message", (raw) => {
        try {
          const m = JSON.parse(raw.toString());
          if (m.type === "ping" && typeof m.id === "string") send(ws, { type: "pong", id: m.id });
          else browserRelay.handleMessage(ws, m, (targetWs, frame) => send(targetWs, frame as unknown as P.WsServerMessage));
        } catch {
          // Ignore malformed application frames on an authenticated socket.
        }
      });
    });
  });
  if (!isReadOnlyMachine(dir)) {
    try {
      resolveExactSessionAccount("__warmup__", control.routeMetadataPaths.config);
      kernelSnapshot(ctx);
      ctx.getOverview?.();
    } catch {
      // Non-fatal warmup failure; first request will rebuild lazily.
    }
  }
  server.listen(
    options.port ?? Number(process.env.SYN_V2_PORT || 18940),
    options.host ?? process.env.SYN_V2_HOST ?? "127.0.0.1",
  );
  await once(server, "listening");
  const address = server.address() as import("node:net").AddressInfo;
  const baseUrl =
    "http://" +
    (address.family === "IPv6" ? "[" + address.address + "]" : address.address) +
    ":" +
    address.port;
  const endpointFile = path.join(dir, "kernel-endpoint.json");
  try {
    fs.writeFileSync(
      endpointFile,
      JSON.stringify({ pid: process.pid, port: address.port, baseUrl }),
      { mode: 0o600 },
    );
    fs.chmodSync(endpointFile, 0o600);
  } catch {
    // Non-fatal if dataDir is read-only or ephemeral.
  }
  ctx.setBaseUrl(baseUrl);
  credentialSync.startPeriodicSync();
  env.push({ name: "SYN_V2_URL", value: baseUrl });
  void ctx.jobs.start().catch(() => {});
  if (ctx.nodeNeedsReprobe && !isReadOnlyMachine(dir) && process.env.SYN_V2_DISABLE_AUTO_PROBE !== "1") {
    setImmediate(() => {
      if (ctx.closing) return;
      void ctx.nodeStatus(ctx.nodeConfigs()).catch((err) => {
        console.warn("[kernel] initial node re-probe after version change failed:", err);
      });
    });
  }
  if (!options.entries && process.env.SYN_V2_DISABLE_AUTO_PROBE !== "1" && !process.env.VITEST) {
    setImmediate(() => {
      if (ctx.closing) return;
      for (const descriptor of descriptors()) {
        if (
          descriptor.installed &&
          (!descriptor.models.length ||
            descriptor.capabilitySource === "static_seed" ||
            descriptor.capabilitySource === "unprobed")
        )
          void probe(descriptor.id).catch((err) => {
            console.warn(`[kernel] initial descriptor probe failed for ${descriptor.id}:`, err);
          });
      }
    });
  }
  if (
    ctx.modules().some((m) => m.id === "gateway" && m.status === "healthy") &&
    control.backend.kind === "own" &&
    !options.disableAutoMagpie &&
    process.env.SYN_V2_DISABLE_AUTO_MAGPIE !== "1"
  )
    void control.ensureRunning().catch((err) => {
      console.warn("[kernel] gateway ensureRunning failed:", err);
    });
  let disposing: Promise<void> | undefined;
  return {
    moduleHost: host,
    tripModule: (id: string, reason: unknown) => host.tripModule(id, reason),
    port: address.port,
    baseUrl,
    authInitialized: config.initialized,
    authFile: config.authFile,
    dispose() {
      return (disposing ??= (async () => {
        ctx.close();
        browserRelay.dispose();
        htmlPreview.dispose();
        credentialSync.dispose();

        shutdown.abort();
        try {
          scheduler.dispose();
          await ctx.jobs.dispose();
          await host.disposeAll();
          await engine.dispose();
          await Promise.allSettled(probing.values());
          await bots.dispose();
          await Promise.allSettled([terminals.dispose(), toolbox.dispose()]);
        } finally {
          try {
            const httpClosed = new Promise<void>((resolve) => server.close(() => resolve()));
            const wsClosed = new Promise<void>((resolve) => wss.close(() => resolve()));
            for (const ws of sockets.keys()) ws.terminate();
            server.closeAllConnections();
            await Promise.all([httpClosed, wsClosed]);
            await Promise.allSettled(requests);
            await Promise.allSettled([...pending.values(), ctx.refresh]);
          } finally {
            try {
              await control.dispose();
            } finally {
              try {
                config.authStore.dispose();
              } finally {
                try {
                  db.sql.close();
                } finally {
                  try {
                    fs.rmSync(endpointFile, { force: true });
                  } finally {
                    unlock();
                  }
                }
              }
            }
          }
        }
      })());
    },
  };
}

// The writable kernel bootstraps SQLite, local pairing, module sidecars and workers.
// The observer opens only checkpointed snapshots and uses the same protocol readers.
function createObserverRoute(dir:string, options:KernelOptions, origin:()=>string, liveIndex?:IndexDb) {
  const machine = localMachine(dir);
  const epoch = randomUUID(), started = Date.now();
  const cursor = {epoch,seq:0};
  const meta = new ConversationMeta(dir);
  const observerStatStamp = (targetPath: string) => {
    try {
      const st = fs.statSync(targetPath, { throwIfNoEntry: false });
      return st?.isFile() ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
    } catch {
      return "missing";
    }
  };
  let observerSnapCache: { key: string; value: ReturnType<typeof P.KernelSnapshot.parse> } | undefined;
  let observerThreadsCache: { key: string; value: ReturnType<typeof meta.thread>[] } | undefined;
  const observerKey = () =>
    [
      cursor.epoch,
      cursor.seq,
      observerStatStamp(path.join(dir, "modules/conversations/preferences.json")),
      observerStatStamp(path.join(dir, "settings.json")),
      observerStatStamp(path.join(dir, "kernel.sqlite")),
      observerStatStamp(path.join(dir, "kernel.sqlite-wal")),
      observerStatStamp(path.join(dir, "gateway/active-versions.json")),
    ].join("\0");
  const modules = [
    {id:"core",name:"只读内核",status:"healthy" as const,faultCount:0,initializedAt:started},
  ];
  const descriptors = () => [...entries(dir,options.entries,options.entriesFile).values()].map(e=>P.AcpEntryDescriptor.parse(e));
  const nodes = createNodeService(dir,machine,origin,true);
  const observerCapabilityModuleId = (id: string) =>
    capabilityTools.get(id)?.moduleId ?? resolveCapabilityModuleId(id);
  const readable = [...new Set([
    ...P.opsReads,
    "ops_devices",
    "ops_service_logs",
    "doctor",
    "list_projects",
    "get_project",
    "get_project_git_info",
    "get_thread_worktree",
    "list_threads",
    "read_thread",
    "list_nodes",
    "list_modules",
    "list_entries",
    "list_schedules",
    "list_tools",
    "list_bots",
    "list_terminals",
    "get_settings",
    "list_audit_log",
    "list_redlines",
    "list_capabilities",
    "list_capability_catalog",
    "get_cross_project_overview",
    "kb_read",
    "kb_search",
    "list_distill_materials",
    "get_distill_digest",
    "workflows_list",
    "renewals_list",
    "gateway_status",
    "gateway_quotas",
    "gateway_routing",
    "gateway_realtime_state",
  ])];
  const capabilities = readable.map((id) => {
    const tool = capabilityTools.get(id);
    return {
      id,
      moduleId: observerCapabilityModuleId(id),
      title: id,
      description: tool?.description ?? id,
      mutating: false,
      permission: "normal" as const,
      inputSchema: z.toJSONSchema(tool ? tool.schema.omit({ node: true }) : z.object({})),
    };
  });
  class WalUnavailable extends Error { readonly status = 503; }
  let lastSnapshot:P.KernelSnapshot | undefined;
  function withIndex<T>(read:(db:IndexDb | undefined)=>T) {
    if (liveIndex) return read(liveIndex);
    const file = path.join(dir,"kernel.sqlite");
    if (!fs.existsSync(file)) return read(undefined);
    if (!fs.lstatSync(file).isFile() || (fs.statSync(file+"-journal",{throwIfNoEntry:false})?.size ?? 0)>0)
      throw httpError(503,"数据库存在未归并日志或无法只读打开");
    const log = fs.lstatSync(file+"-wal",{throwIfNoEntry:false});
    if (log && !log.isFile()) throw httpError(503,"只读 WAL 路径不可用");
    const wal = (log?.size ?? 0) > 0;
    // A read-only WAL reader requires an existing shared-memory file.
    if (wal && !fs.lstatSync(file+"-shm",{throwIfNoEntry:false})?.isFile()) throw new WalUnavailable("只读 WAL 索引不可用");
    let sql: DatabaseSync | undefined;
    try {
      sql = new DatabaseSync(pathToFileURL(file).href+(wal ? "?mode=ro" : "?immutable=1"),{readOnly:true});
      if (sql.prepare("PRAGMA user_version").get()?.user_version !== CURRENT_DB_SCHEMA_VERSION)
        throw httpError(503,"数据库版本不匹配，只读模式无法迁移");
      // IndexDb's constructor always migrates and enables WAL. Reuse just its row readers.
      const db:IndexDb = Object.create(IndexDb.prototype,{sql:{value:sql}});
      return read(db);
    } catch (error) {
      if (wal && (error as NodeJS.ErrnoException).code === "ERR_SQLITE_ERROR") throw new WalUnavailable("只读 WAL 索引不可用");
      throw error;
    } finally { sql?.close(); }
  }
  async function withIndexAsync<T>(read: (db: IndexDb | undefined) => Promise<T>): Promise<T> {
    if (liveIndex) return await read(liveIndex);
    const file = path.join(dir, "kernel.sqlite");
    if (!fs.existsSync(file)) return await read(undefined);
    if (!fs.lstatSync(file).isFile() || (fs.statSync(file + "-journal", { throwIfNoEntry: false })?.size ?? 0) > 0)
      throw httpError(503, "数据库存在未归并日志或无法只读打开");
    const log = fs.lstatSync(file + "-wal", { throwIfNoEntry: false });
    if (log && !log.isFile()) throw httpError(503, "只读 WAL 路径不可用");
    const wal = (log?.size ?? 0) > 0;
    if (wal && !fs.lstatSync(file + "-shm", { throwIfNoEntry: false })?.isFile())
      throw new WalUnavailable("只读 WAL 索引不可用");
    let sql: DatabaseSync | undefined;
    try {
      sql = new DatabaseSync(pathToFileURL(file).href + (wal ? "?mode=ro" : "?immutable=1"), { readOnly: true });
      if (sql.prepare("PRAGMA user_version").get()?.user_version !== CURRENT_DB_SCHEMA_VERSION)
        throw httpError(503, "数据库版本不匹配，只读模式无法迁移");
      const db: IndexDb = Object.create(IndexDb.prototype, { sql: { value: sql } });
      return await read(db);
    } catch (error) {
      if (wal && (error as NodeJS.ErrnoException).code === "ERR_SQLITE_ERROR")
        throw new WalUnavailable("只读 WAL 索引不可用");
      throw error;
    } finally {
      sql?.close();
    }
  }
  const resolvedKbDir = resolveConfiguredOrDefaultKbDir(dir, options.kbDir);
  let kbReadOnlyCache:
    | { memory: MarkdownStore; ledger: LedgerStore; workflows: WorkflowStore; renewals: RenewalStore }
    | undefined;
  const getKbReadOnly = () =>
    (kbReadOnlyCache ??= (() => {
      const memory = new MarkdownStore(dir, resolvedKbDir, {
        extraReadOnlyShelves: options.extraReadOnlyShelves,
        kbWriteMode: "read-only",
      });
      return {
        memory,
        ledger: new LedgerStore(memory, dir),
        workflows: new WorkflowStore(memory, () => {
          try {
            return withIndex((db) => db?.projects() ?? []);
          } catch (err) {
            console.warn("[observer] 读取项目列表以汇聚项目工作流失败，已降级仅显示通用工作流:", err);
            return [];
          }
        }),
        renewals: new RenewalStore(memory),
      };
    })());
  const observerDb = (db?: IndexDb): IndexDb =>
    db ??
    ({
      projects: () => [],
      threads: () => [],
      schedules: () => [],
      tools: () => [],
      bots: () => [],
      notifications: () => [],
      touched: () => [],
      project: () => {
        throw httpError(404, "Unknown project");
      },
      thread: () => {
        throw httpError(404, "Unknown thread");
      },
    } as unknown as IndexDb);
  async function delegateObserverGet(
    url: URL,
    handler: (ctx: KernelContext, req: import("./modules/context").DomainRequest) => Promise<unknown>,
    opts?: { withKb?: boolean },
  ) {
    return withIndexAsync(async (rawDb) => {
      const db = observerDb(rawDb);
      const kb = opts?.withKb ? getKbReadOnly() : undefined;
      const [, section = "", id = "", action = "", sub = "", ...rest] = url.pathname.slice(1).split("/");
      const ctx = {
        dir,
        machine,
        db,
        opsDeps: options.opsDeps,
        healthy: (modId: string) => modId !== "gateway",
        modules: () => modules,
        descriptors,
        nodeConfigs: nodes.nodeConfigs,
        nodeStatus: nodes.nodeStatus,
        get lastNodeStatus() {
          return nodes.cached;
        },
        gavel: new GavelGate(dir, undefined, { readOnly: true }),
        outbox: new NotificationOutbox(dir),
        capabilities: { listCapabilities: () => capabilities },
        scheduler: { list: () => db.schedules() },
        engine: {
          meta,
          busy: () => false,
          items: () => [],
          pending: () => [],
        },
        control: {
          listPassiveAccountsForReconcile: async () => [],
          routeMetadataPaths: { config: path.join(dir, "config") },
        },
        store: new TranscriptStore(dir, { readOnly: true }),
        ...(kb
          ? {
              memory: kb.memory,
              ledger: kb.ledger,
              workflows: kb.workflows,
              renewals: kb.renewals,
              readRenewals: () => kb.renewals.list(),
              getOverview: () => {
                const localIdentity = {
                  machineId: machine.machineId,
                  nodeId: nodes.nodeConfigs().find((n) => n.isLocal)?.nodeId,
                };
                return kb.ledger.getOverviewPayload(localIdentity);
              },
            }
          : {}),
      } as unknown as KernelContext;
      const req = {
        section,
        id: decodeURIComponent(id),
        action: decodeURIComponent(action),
        sub: decodeURIComponent(sub),
        rest: rest.map((part) => decodeURIComponent(part)),
        url,
        method: "GET",
        data: {},
        headers: {},
        cursor,
        current: () => ({ options: {} }),
        setUndo: () => {},
        versions: () => {},
        recoverModule: async () => {
          throw httpError(403, "当前节点处于只读模式");
        },
        recordConfigHash: () => {},
        createdProject: () => {},
        dispatch: async () => {
          throw httpError(403, "当前节点处于只读模式");
        },
      } as unknown as import("./modules/context").DomainRequest;
      return await handler(ctx, req);
    });
  }
  async function read(url:URL):Promise<unknown> {
    if(url.pathname.startsWith("/api/ops/"))return readOps({dir,kbDir:resolvedKbDir,deps:options.opsDeps,projects:()=>withIndex(db=>db?.projects().map(p=>p.cwd) ?? []),scheduler:{list:()=>withIndex(db=>db?.schedules() ?? [])}},url);
    const [, section] = url.pathname.slice(1).split("/");
    if (section === "inbox" || section === "alerts" || url.pathname === "/api/notifications/deliveries") {
      return delegateObserverGet(url, handleNotifications, { withKb: true });
    }
    if (section === "workflows" || section === "renewals" || section === "skills") {
      return delegateObserverGet(url, handleWorkflows, { withKb: true });
    }
    if (section === "memory" || section === "kb" || section === "overview") {
      return delegateObserverGet(url, handleMemory, { withKb: true });
    }
    if (section === "ui-meta" || url.pathname === "/api/session-history") {
      return delegateObserverGet(url, handleCore);
    }
    switch (url.pathname) {
      case "/api/modules": return modules;
      case "/api/capabilities": return capabilities;
      case "/api/capabilities/catalog": {
        const localNodeId = nodes.nodeConfigs()[0]?.nodeId ?? "local";
        const query = P.CapabilityCatalogQuery.parse({
          ...parseCatalogQuery(url),
          includeRemoteNodes: false,
        });
        const userEnv = resolveUserEnvConfig(dir);
        return buildCapabilityCatalog(
          {
            localNodeId,
            localMachine: machine.machineId,
            localMachineId: machine.machineId,
            dataDir: dir,
            readOnlyObserver: true,
            remoteServices: userEnv.ops.remoteServices,
            configuredMachines: [...collectAllowedOpsHosts(dir)],
            listCapabilities: () => capabilities,
            listTools: () => withIndex((db) => db?.tools() ?? []),
            listProjects: () => withIndex((db) => db?.projects() ?? []),
          },
          query,
        );
      }
      case "/api/entries": return descriptors();
      case "/api/settings": return meta.safeSettings();
      case "/api/redlines": return listRedlines();
      case "/api/audit": return new AuditStore(dir).list();
      case "/api/terminals": return [];
      case "/api/nodes": return nodes.nodeStatus(nodes.nodeConfigs());
      case "/api/doctor": return runDoctorChecks({dataDir:dir,kernelUrl:origin(),readOnly:true,machine,modules,nodes:nodes.cached});
      case "/api/projects": return withIndex(db=>db?.projects().map(p=>meta.project(p)) ?? []);
      case "/api/threads": return withIndex(db=>{
        const key = observerKey();
        if (observerThreadsCache && observerThreadsCache.key === key) return observerThreadsCache.value;
        const list = db?.threads().filter(t => t.originKind !== "room").map(t=>meta.thread(t)) ?? [];
        observerThreadsCache = { key, value: list };
        return list;
      });
      case "/api/tools": return withIndex(db=>db?.tools() ?? []);
      case "/api/schedules": return withIndex(db=>db?.schedules() ?? []);
      case "/api/bots": return withIndex(db=>db?.bots() ?? []);
      case "/api/notifications": return withIndex(db=>db?.notifications() ?? []);
      case "/api/snapshot": {
        const snapshot = (db?:IndexDb) => {
          const key = observerKey();
          if (observerSnapCache && observerSnapCache.key === key) return observerSnapCache.value;
          const state=meta.requireReadable(), settings=meta.safeSettings(), mode=settings.defaultPermissionMode ?? "ask";
          const threads=db?.threads().filter(t => t.originKind !== "room").map(t=>meta.thread(t,state,mode)) ?? [];
          const touchedFilesByThread: Record<string, P.TouchedFile[]> = Object.fromEntries(
            threads.map((t) => [t.threadId, []]),
          );
          if (db) {
            const rows = db.sql
              .prepare("SELECT * FROM touched_files ORDER BY thread_id, rel_path")
              .all() as Array<Record<string, unknown>>;
            for (const rawRow of rows) {
              const threadId = typeof rawRow.thread_id === "string" ? rawRow.thread_id : "";
              if (!Object.hasOwn(touchedFilesByThread, threadId)) continue;
              touchedFilesByThread[threadId].push(
                P.TouchedFile.parse({
                  ...(rawRow.run_id != null ? { runId: rawRow.run_id } : {}),
                  threadId,
                  relPath: rawRow.rel_path,
                  action: rawRow.action,
                  updatedAt: rawRow.updated_at,
                }),
              );
            }
          }
          const built = P.KernelSnapshot.parse({...cursor,version:getAppVersion(),machine,modules,entries:descriptors(),settings,
            projects:db?.projects().map(p=>meta.project(p,state,mode)) ?? [],threads,
            schedules:db?.schedules(),bots:db?.bots(),tools:db?.tools(),notifications:db?.notifications(),
            pendingApprovals:[],touchedFilesByThread});
          observerSnapCache = { key, value: built };
          return built;
        };
        try { return lastSnapshot = withIndex(snapshot); }
        catch (error) {
          if (error instanceof WalUnavailable) return {...(lastSnapshot ?? snapshot()), stale:true};
          throw error;
        }
      }
    }
    const gitInfo=/^\/api\/projects\/([\w-]+)\/git-info$/.exec(url.pathname);
    if (gitInfo) {
      const project=withIndex(db=>db?.project(gitInfo[1]));
      if (!project) throw httpError(404,"Unknown project");
      return projectGitInfo(project.cwd);
    }
    const worktree=/^\/api\/threads\/([\w-]+)\/worktree$/.exec(url.pathname);
    if (worktree) {
      const id=worktree[1];
      const project=withIndex(db=>{
        if (!db) return undefined;
        const record=db.thread(id);
        if (record.originKind === "room") throw httpError(404, "Thread not found");
        return db.project(record.projectId);
      });
      const wt=meta.requireReadable().threads[id]?.worktree;
      if (!project || !wt) throw httpError(404,"此对话没有工作副本");
      return worktreeStatus(project.cwd,wt);
    }
    const thread=/^\/api\/threads\/([\w-]+)$/.exec(url.pathname);
    if (thread) return withIndex(db=>{
      if (!db) throw httpError(404,"Unknown thread");
      const record=db.thread(thread[1]);
      if (record.originKind === "room") throw httpError(404, "Thread not found");
      const metaRead = fs.lstatSync(path.join(dir,"threads"),{throwIfNoEntry:false})?.isDirectory()
        ? new TranscriptStore(dir,{readOnly:true}).readWithMeta(record.threadId)
        : { items: [], skippedLines: 0 };
      return {
        ...cursor,
        thread: meta.thread(record),
        ...threadPage(metaRead.items, url.searchParams, undefined, record),
        ...(metaRead.skippedLines > 0 ? { skippedLines: metaRead.skippedLines } : {}),
        pendingApprovals: [],
        touchedFiles: db.touched(record.threadId),
      };
    });
    throw httpError(503,"此接口依赖的服务未在只读内核中启动");
  }
  class ObserverClient extends RemoteKernelClient {
    override async request<T>(pathname:string,schema:z.ZodType<T>,init:RequestInit={}) {
      if (init.method && init.method !== "GET") throw httpError(403, "当前节点处于只读模式");
      return schema.parse(await read(new URL(pathname,"http://localhost")));
    }
  }
  const client = new ObserverClient("http://localhost");
  async function handle(req:http.IncomingMessage) {
    const url=new URL(req.url ?? "/","http://localhost");
    if (req.method === "GET" && url.pathname === "/api/health")
      return {...cursor,machine,version:getAppVersion(),ok:true,readOnlyMode:true,protocolVersion:1,uptimeMs:Date.now()-started};
    const raw=/^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (!raw || !acceptsReadOnlyToken(dir,raw,options.authToken)) throw httpError(401,"Unauthorized");
    if (req.method === "GET") return read(url);
    const capability=/^\/api\/capabilities\/([\w.-]+)\/invoke$/.exec(url.pathname);
    const command=url.pathname === "/api/commands/invoke";
    if (req.method !== "POST" || (!capability && !command)) throw httpError(403, "当前节点处于只读模式");
    const body=await readRequestBody(req);
    let id=command ? body.commandId : capability![1];
    let input=body.input ?? {};
    for (let depth=0; depth<8 && (id === "invoke_capability" || id === "invoke_command"); depth++) {
      id=id === "invoke_command" ? input.commandId : input.id;
      input=input.input ?? {};
    }
    if (!readable.includes(id)) throw httpError(403, "当前节点处于只读模式");
    const result=await capabilityTools.get(id)!.run({client,source:"cli",listNodes:async()=>(await client.listNodes()).nodes},input);
    return command ? {ok:true,result} : {result,idempotentReplay:false};
  }
  return (req:http.IncomingMessage,res:http.ServerResponse)=> {
    const isReadOnlyAuthorized = () => {
      const raw = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
      return Boolean(raw && acceptsReadOnlyToken(dir, raw, options.authToken));
    };
    if (!isKernelRequestOriginAllowed(req, isReadOnlyAuthorized)) {
      res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "Invalid origin" }));
      return;
    }
    res.setHeader("cache-control", "no-store");
    return handle(req).then(value=>sendJsonResponse(req,res,200,kernelRedactionExit.businessJson(value)))
      .catch(e=>sendJsonResponse(req,res,e.status ?? e.statusCode ?? (e instanceof ZodError ? 400 : 503),
        JSON.stringify(kernelRedactionExit.diagnosticValue({error:e.status || e.statusCode ? e.message : "只读查询失败",code:e.code,ruleId:e.ruleId}))));
  };
}

async function listenReadOnly(dir:string,options:KernelOptions,port:number) {
  const host = new ModuleHost<KernelContext>();
  let baseUrl = "";
  const server = http.createServer(createObserverRoute(dir,options,()=>baseUrl));
  server.listen(port,options.host ?? process.env.SYN_V2_HOST ?? "127.0.0.1");
  await once(server,"listening");
  const address=server.address() as import("node:net").AddressInfo;
  baseUrl="http://"+(address.family==="IPv6" ? "["+address.address+"]" : address.address)+":"+address.port;
  return {moduleHost:host,tripModule:(id:string,reason:unknown)=>host.tripModule(id,reason),port:address.port,baseUrl,
    authInitialized:false,authFile:path.join(dir,"auth.json"),async dispose(){
      if (!server.listening) return;
      const closed=once(server,"close");
      server.close();
      server.closeAllConnections();
      await closed;
    }};
}
