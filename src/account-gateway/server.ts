import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdir, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { warmRouterMetadata } from "../adapters/legacy-magpie/routerStateProjection";
import { publicField } from "../infra/gateway/publicField";
import { isLegacyPluginSource, LEGACY_PLUGIN_SOURCES } from "../shared/gatewayVaultProtocol";
import { assertNotClaudeTeamSource, RedlineBlockedError } from "../infra/gateway/redlineGate";
import { canonicalAgent, lockedAccount, readSelector, removed } from "../infra/gateway/selector";
import { fail, type Row } from "../infra/gateway/storage";
import { ERROR_CODE_TO_HTTP_STATUS } from "../shared/errorEnvelope";
import type { CapabilitySource } from "../shared/protocol";
import { redactGatewayDiagnosticText } from "./gatewayRedactionExit";
import { RenewalPolicyError, validateRefreshIdentity } from "../shared/renewalOwnership";
import { AlreadyRunningError } from "../shared/serviceUnit";
import { AccountLoginManager } from "./accountLogin";
import { AccountsEngine, type Paths } from "./accountsEngine";
import {
  accountKey, authExpiry, InvalidGrantError, isNativeProvider, maskAccountSecrets,
  registerAccountSecrets, sanitizeAccountOutput, StaleAuthWriteError, TransientRenewalError, type AuthOp,
} from "./accountVault";
import { bodyOf, createAdminRouteHandler, failedQuotaEntry, json } from "./adminRoutes";
import { isAgyNativeRefreshActive } from "./agyNativeRefresh";
import { MigrationSlotConflict, MigrationVerifyError } from "./magpieCutover";
import { McpHub, type McpLog } from "./mcpHub";
import { createMcpRouteHandler, MCP_OAUTH_CALLBACK_PATHS } from "./mcpRoutes";
import { NativeAdapters } from "./nativeAdapters";
import { PluginHost, PluginTimeoutError, type AuthContext, type HostOptions, type Source } from "./pluginHost";
import { PluginRefreshScheduler } from "./pluginRefreshScheduler";
import { detectNativeProtocolEndpoint } from "./lenny/nativeProtocol";
import { createChatProxyHandler, PROVIDER_USAGE_CAPABILITIES } from "./proxyHandler";
import { normalizePluginQuota, sanitizeQuotaLastError, type QuotaEntry } from "./quotaCache";
import { probeAndReconcileDevinAccountTier, syncDevinVaultPlanIfChanged } from "./devinTierReconcile";
import { SyncUndoJournal } from "./syncBundle";

export const DEFAULT_REFRESH_MS = 300_000;
export { PROVIDER_USAGE_CAPABILITIES };

export interface Options extends Paths, HostOptions {
  host?: string;
  port?: number;
  mcpPort?: number;
  onLog?: McpLog;
  refresh?: (paths: Paths & Required<Pick<HostOptions, "getAuth" | "setAuth">>, signal: AbortSignal) => Promise<void>;
  firstChunkMs?: number;
  streamIdleMs?: number;
  refreshMs?: number;
  nativeTimeoutMs?: number;
  nativeEnv?: NodeJS.ProcessEnv;
  maxAttempts?: number;
  kernelBaseUrl?: string;
  kernelAuthToken?: string;
  redeemAccountDelete?: (opts: {
    ticketId: string;
    input: unknown;
    target: string;
    poolRemoved?: boolean;
  }) => Promise<{ ok: boolean }>;
}

export async function startGateway(options: Options) {
  await mkdir(options.stateDir, { recursive: true, mode: 0o700 });
  const lease = new DatabaseSync(join(options.stateDir, "instance.lock"));
  try {
    try {
      lease.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      if ((error as { errcode?: number }).errcode === 5) throw new AlreadyRunningError("Account gateway already running");
      throw error;
    }
    for (const name of [
      "mcp/vault.lock", "mcp/overrides.lock", "accounts/vault.json.lock", "accounts/cutover/migration.lock",
      "quotas-cache.json.lock", "sync-undo/sync.lock", "sync.lock", "storage-id.json.lock",
      "state.json.lock", "groups.json.lock", "plugin-keepalive-state.json.lock",
    ]) await rm(join(options.stateDir, name), { force: true });
    const resolvedStateDir = resolve(options.stateDir);
    const dataDir =
      options.dataDir ?? (basename(resolvedStateDir) === "account-gateway" ? dirname(resolvedStateDir) : resolvedStateDir);
    await rm(join(dataDir, "modules/account-gateway/selector-overrides.json.lock"), { force: true });
    const server = await listenGateway(options);
    let closing: Promise<void> | undefined;
    return {
      ...server,
      close() {
        return (closing ??= server.close().finally(() => lease.close()));
      },
    };
  } catch (e) {
    lease.close();
    throw e;
  }
}

async function listenGateway(options: Options) {
  const { host = "127.0.0.1", port = 3460, mcpPort = 3450 } = options;
  if (
    !["127.0.0.1", "::1"].includes(host) ||
    [port, mcpPort].some((p) => !Number.isInteger(p) || p < 0 || p > 65535 || [3425, 3430, 3446].includes(p))
  ) {
    fail("Invalid listener");
  }

  const engine = new AccountsEngine(options, async (provider, accountId, leadMs) => {
    if (isNativeProvider(provider)) return native.renew(provider, accountId, leadMs);
    if (!isLegacyPluginSource(provider)) return;
    try {
      await plugins.refreshAuth(provider, accountId, leadMs);
    } catch (error) {
      const row = error as { status?: number; statusCode?: number; code?: string; cause?: { code?: string }; message?: string };
      if (
        error instanceof RenewalPolicyError || error instanceof RedlineBlockedError ||
        error instanceof StaleAuthWriteError || error instanceof InvalidGrantError
      ) throw error;
      const errCode = typeof row?.cause?.code === "string" ? row.cause.code : typeof row?.code === "string" ? row.code : undefined;
      if (
        (errCode && /^(?:invalid_grant|refresh_token_reused|refresh_token_expired|refresh_token_invalidated|auth_expired|unauthorized|invalid_token)$/i.test(errCode)) ||
        /\b(?:invalid_grant|refresh_token_reused|refresh_token_expired|refresh_token_invalidated)\b/i.test(row?.message ?? "")
      ) throw error;
      const explicitStatus =
        typeof row?.status === "number" ? row.status
          : typeof row?.statusCode === "number" ? row.statusCode
            : typeof errCode === "string" ? (ERROR_CODE_TO_HTTP_STATUS[errCode] ?? ERROR_CODE_TO_HTTP_STATUS[errCode.toUpperCase()]) : undefined;
      if (explicitStatus === 401) throw error;
      if (error instanceof PluginTimeoutError || (explicitStatus !== undefined && explicitStatus >= 500 && explicitStatus < 600))
        throw new TransientRenewalError("插件续期服务暂时不可用");
      throw error;
    }
  });

  const native = new NativeAdapters(engine.vault, {
    lennyHome: options.lennyHome,
    configHome: options.configHome,
    fetch: options.fetch,
    timeoutMs: options.nativeTimeoutMs,
    env: options.nativeEnv,
  });

  const devinTierProbes = new Map<string, Promise<void>>();
  function scheduleDevinTierReconcile(accountId: string) {
    const cleanId = accountId.trim();
    if (!cleanId || shutdown.signal.aborted) return;
    const key = cleanId.toLowerCase();
    if (devinTierProbes.has(key)) return;
    const job = probeAndReconcileDevinAccountTier({
      dataDir: engine.dataDir,
      configHome: options.configHome,
      engine,
      accountId: cleanId,
      timeoutMs: 4000,
      signal: shutdown.signal,
      env: options.nativeEnv,
    })
      .then(() => undefined, (err) => {
        if (!shutdown.signal.aborted) {
          options.onLog?.(
            "warn",
            `Devin tier reconcile failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      })
      .finally(() => {
        devinTierProbes.delete(key);
      });
    devinTierProbes.set(key, job);
  }

  function writeQuota(groups: QuotaEntry[][]) {
    const live = groups.some((entries) => entries.some((e) => isNativeProvider(e.provider)))
      ? new Set(engine.vault.list().map((a) => accountKey(a.provider, a.accountId)))
      : undefined;
    const byResult = groups.map((entries) =>
      entries.filter((e) => !isNativeProvider(e.provider) || live?.has(accountKey(e.provider, e.accountId ?? ""))),
    );
    const flatEntries = byResult.flat();
    const { state, wrote } = engine.quotaCache.updateWithChanges(flatEntries);
    const acceptedDevinEntries = wrote.size
      ? state.entries.filter(
          (e) => e.provider === "devin" && e.accountId && wrote.has(accountKey(e.provider, e.accountId)),
        )
      : [];
    const devinPlanSynced = acceptedDevinEntries.length
      ? syncDevinVaultPlanIfChanged(engine.vault, acceptedDevinEntries)
      : false;
    if (wrote.size || devinPlanSynced) engine.invalidate();
    for (const entry of flatEntries) {
      if (entry.provider === "devin" && entry.accountId && !entry.plan) {
        scheduleDevinTierReconcile(entry.accountId);
      }
    }
    return { state, wrote, byResult };
  }

  function refreshAccountQuotaAsync(provider: string, accountId: string) {
    if (shutdown.signal.aborted) return;
    const canon = canonicalAgent(provider);
    engine.invalidate();
    if (canon === "devin" && accountId.trim()) {
      scheduleDevinTierReconcile(accountId);
    }
    if (isNativeProvider(canon)) {
      const beforeEpoch = engine.vault.getAccountAuthWithEpoch(canon, accountId)?.authEpoch;
      void native.collect(canon, accountId).then((entry) => {
        if (shutdown.signal.aborted) return;
        const currentEpoch = engine.vault.getAccountAuthWithEpoch(canon, accountId)?.authEpoch;
        if (beforeEpoch !== undefined && currentEpoch !== beforeEpoch && (entry.needsReauth === true || entry.authState === "expired")) return;
        writeQuota([[entry.needsReauth === true && currentEpoch !== undefined ? { ...entry, expiredAuthEpoch: currentEpoch } : entry]]);
      }).catch((err) => {
        if (shutdown.signal.aborted) return;
        const currentEpoch = engine.vault.getAccountAuthWithEpoch(canon, accountId)?.authEpoch;
        if (beforeEpoch !== undefined && currentEpoch !== beforeEpoch) return;
        writeQuota([[failedQuotaEntry(canon, accountId, (err as Row)?.statusCode === 504, sanitizeQuotaLastError(err instanceof Error ? err.message : "", "Native quota collection failed"))]]);
      });
    } else if (isLegacyPluginSource(canon)) {
      void plugins.collectAllUsage([canon as Source], accountId, false).then((results) => {
        if (shutdown.signal.aborted) return;
        const entries = results.flatMap((r) => {
          if (r.ok && r.data) return normalizePluginQuota(r.source, r.data, r.accountId);
          if (!r.ok && (r.accountId ?? accountId))
            return [failedQuotaEntry(r.source, r.accountId ?? accountId, Boolean(r.timedOut), r.error ? sanitizeQuotaLastError(r.error, "Plugin quota collection failed") : undefined)];
          return [];
        });
        if (entries.length) writeQuota([entries]);
      }).catch(() => {});
    }
  }

  const accountLogin = new AccountLoginManager({
    vault: engine.vault,
    dataDir: engine.dataDir,
    stateDir: options.stateDir,
    lennyHome: options.lennyHome,
    configHome: options.configHome,
    env: options.nativeEnv,
    fetch: options.fetch,
    plugins: options.plugins,
    onCompleted: (provider, accountId) => refreshAccountQuotaAsync(provider, accountId),
  });
  engine.vault.setAllowedAgyHomeRoots(engine.allowedAgyHomeRoots(options.nativeEnv));
  const migrationPaths = { configHome: options.configHome, dataDir: engine.dataDir, stateDir: options.stateDir };

  const dataDir =
    options.dataDir ?? (basename(resolve(options.stateDir)) === "account-gateway" ? dirname(resolve(options.stateDir)) : resolve(options.stateDir));
  const hub = new McpHub(options.lennyHome, undefined, undefined, undefined, options.onLog, {
    stateDir: options.stateDir,
    dataDir,
    configHome: options.configHome,
    fetch: options.fetch,
    kernelBaseUrl: options.kernelBaseUrl,
    kernelAuthToken: options.kernelAuthToken,
  });
  const syncUndo = new SyncUndoJournal(engine, hub);
  const attribution = new AsyncLocalStorage<{ account?: string }>();
  const bindings = new WeakMap<AuthContext, { accountId: string; op?: AuthOp; revision?: number; writeSeq: number }>();
  const tokenValue = (value: unknown) => (typeof value !== "string" || !value ? undefined : value);
  const adapterContexts = new WeakSet<AuthContext>();
  const externalRevisions = new Map<string, number>();
  const externalWrites = new Set<string>();

  const plugins = new PluginHost(options.configHome, {
    ...options,
    getAuth,
    setAuth,
    accountRemoved: (source, id) => removed(readSelector(engine.dataDir), source, id),
    listAccounts(source) {
      const selector = readSelector(engine.dataDir);
      const vaultIds = engine.vault
        .list()
        .filter((a) => a.provider === source && a.on !== false && !a.held && !removed(selector, source, a.accountId))
        .map((a) => a.accountId);
      return [...vaultIds, ...(options.listAccounts?.(source) ?? [])];
    },
  });
  engine.setExternalAccountsProvider((source) => plugins.usageAccountIds(source));

  let discoveryFlight:
    | Promise<{ discoveredSlots: number; errors: Array<{ source: CapabilitySource; accountKey: string; error: string }> }>
    | undefined;
  async function ensureCapabilitiesDiscovered(force = false) {
    if (discoveryFlight && !force) return discoveryFlight;
    const snap = engine.explain();
    const hasDiscoverable = LEGACY_PLUGIN_SOURCES.some(
      (s) => (snap.eligibleAccountsBySource.get(s)?.length ?? 0) > 0 && plugins.hasConfiguredPlugin(s),
    );
    if (!hasDiscoverable) return { discoveredSlots: 0, errors: [] };
    const run = engine.capabilityCatalog
      .discover({
        accountsBySource: snap.eligibleAccountsBySource,
        callPluginModels: (source, key) => plugins.models(source, key),
        hasPlugin: (source) => plugins.hasConfiguredPlugin(source),
        annotations: snap.annotations,
        force,
      })
      .then((res) => {
        if (res.discoveredSlots > 0) engine.invalidate();
        return res;
      })
      .finally(() => {
        if (discoveryFlight === run) discoveryFlight = undefined;
      });
    discoveryFlight = run;
    return run;
  }

  async function getAuth(source: Source, context?: AuthContext): Promise<Row> {
    assertNotClaudeTeamSource({ source });
    if (!context || context.signal.aborted) throw new StaleAuthWriteError();
    const previous = bindings.get(context);
    const selector = readSelector(engine.dataDir);
    const rows = engine.vault.list().filter((a) => a.provider === source);
    const lockedId = lockedAccount(selector, source);
    const enforceLock = context.kind === "request" && !previous;
    const selectedId =
      previous?.accountId ?? context.accountId ?? context.resolvedAccountId ?? (enforceLock ? lockedId : undefined);
    if (enforceLock && lockedId && selectedId && selectedId.toLowerCase() !== lockedId.toLowerCase()) {
      fail("该来源已手动锁定其他账号", 409);
    }
    const order = new Map((selector.order[source] ?? []).map((id, i) => [id.toLowerCase(), i]));
    const selected = selectedId
      ? rows.find((a) => a.accountId.toLowerCase() === selectedId.toLowerCase())
      : rows
          .filter((a) => a.on !== false && !a.held && !removed(selector, source, a.accountId))
          .sort(
            (a, b) =>
              Number(!!b.preferred) - Number(!!a.preferred) ||
              (order.get(a.accountId.toLowerCase()) ?? Infinity) - (order.get(b.accountId.toLowerCase()) ?? Infinity),
          )[0];
    if (
      ((previous?.op || (context.kind === "refresh" && context.accountId)) && !selected) ||
      (selected && (selected.held || selected.on === false || removed(selector, source, selected.accountId)))
    ) {
      fail("Vault account unavailable", 409);
    }
    const observed = selected ? undefined : new Map(externalRevisions);
    const handle = selected
      ? engine.vault.getAuth(source, selected.accountId)!
      : (await options.getAuth?.(source, context)) ?? plugins.slotReadAuth(source, context) ?? {};
    if (selected) {
      if (
        handle.accountId !== undefined &&
        (typeof handle.accountId !== "string" || handle.accountId.toLowerCase() !== selected.accountId.toLowerCase())
      ) {
        throw new StaleAuthWriteError();
      }
      handle.accountId = selected.accountId;
    }
    registerAccountSecrets(handle);
    if (context.signal.aborted) throw new StaleAuthWriteError();
    engine.assertAccountAllowed(source, handle.accountId, handle);
    if (selector.excluded[source]?.length && (!handle.accountId || removed(selector, source, handle.accountId))) {
      fail("账号已移出号池或无法确认账号", 409);
    }
    if (!selected && typeof handle.accountId === "string" && rows.some((a) => a.accountId.toLowerCase() === handle.accountId.toLowerCase())) {
      fail("Vault account unavailable", 409);
    }
    const hasBackingAuthStore =
      rows.length > 0 || Boolean(options.getAuth) || Object.keys(handle).length > 0 || plugins.usageAccountIds(source).length > 0;
    if (selectedId && hasBackingAuthStore && (typeof handle.accountId !== "string" || handle.accountId.toLowerCase() !== selectedId.toLowerCase())) {
      throw new StaleAuthWriteError();
    }
    if (selectedId && !hasBackingAuthStore && handle.accountId === undefined) handle.accountId = selectedId;
    const route = attribution.getStore();
    if (route) route.account = typeof handle.accountId === "string" ? (publicField(maskAccountSecrets(handle.accountId)) ?? undefined) : undefined;
    if (typeof handle.accountId === "string") context.resolvedAccountId = handle.accountId;
    const renewable = handle.rotating || handle.refresh || handle.refresh_token || handle.refreshToken;
    const access = tokenValue(handle.access) ?? tokenValue(handle.access_token) ?? tokenValue(handle.accessToken);
    const apiKeyVal = tokenValue(handle.key) ?? tokenValue(handle.apiKey) ?? tokenValue(handle.api_key);
    const end = authExpiry(handle);
    const owner = selected ? engine.vault.owner(source, selected.accountId) : undefined;
    if ((selected && owner !== "syn-gateway") || (!renewable && typeof access === "string" && Number.isFinite(end))) {
      if (apiKeyVal && (!Number.isFinite(end) || end > Date.now())) {
        return {
          type: handle.type,
          accountId: handle.accountId,
          key: handle.key,
          apiKey: handle.apiKey ?? handle.api_key,
          access,
          project: handle.project,
          metadata: handle.metadata,
        };
      }
      if (typeof access !== "string" || !Number.isFinite(end) || end <= Date.now()) {
        throw new RenewalPolicyError("借用的临时通行证已过期或缺失，请向归属方重新借用");
      }
      return { type: handle.type, accountId: handle.accountId, access, project: handle.project };
    }
    if (selected || Number.isFinite(end) || renewable) {
      const accountId = validateRefreshIdentity(source, handle);
      engine.assertCanRenewAccount(source, accountId);
      const bound = bindings.get(context);
      if (bound && bound.accountId.toLowerCase() !== accountId.toLowerCase()) throw new StaleAuthWriteError();
      if (!bound) {
        if (selected) {
          const op = engine.vault.beginAuthOp(source, accountId, {
            opId: context.opId,
            exclusive: adapterContexts.has(context),
            retainUntilFinished: true,
          });
          context.keepAuthUntil = Date.now() + 300_000;
          context.onAuthFinished = () => {
            engine.vault.cancelAuthOp(op.opId);
          };
          bindings.set(context, { accountId, op, writeSeq: 0 });
        } else {
          if (!options.setAuth) fail("续期需要账号持久化回调", 503);
          bindings.set(context, { accountId, revision: observed?.get(source + "/" + accountId.toLowerCase()) ?? 0, writeSeq: 0 });
        }
      }
    }
    const refresh = handle.refresh ?? handle.refresh_token ?? handle.refreshToken;
    return selected ? { ...handle, access, refresh, expires: end } : handle;
  }

  async function setAuth(source: Source, value: Row, context?: AuthContext) {
    registerAccountSecrets(value);
    engine.assertAccountAllowed(source, value.accountId, value);
    const binding = context && bindings.get(context);
    if (
      !binding ||
      (!binding.op && context?.signal.aborted) ||
      (value.accountId !== undefined && (typeof value.accountId !== "string" || value.accountId.toLowerCase() !== binding.accountId.toLowerCase()))
    ) {
      throw new StaleAuthWriteError();
    }
    const { accountId, op } = binding;
    validateRefreshIdentity(source, { ...value, accountId });
    engine.assertCanRenewAccount(source, accountId);
    if (!op && removed(readSelector(engine.dataDir), source, accountId)) throw new StaleAuthWriteError();
    if (op) {
      const committed = engine.vault.commitAuthOp(source, accountId, op.opId, op.authEpoch, value);
      op.authEpoch = committed.authEpoch;
      binding.writeSeq++;
      engine.invalidate();
      return;
    }
    const key = source + "/" + accountId.toLowerCase();
    const revision = externalRevisions.get(key) ?? 0;
    if (binding.revision !== revision || externalWrites.has(key)) throw new StaleAuthWriteError();
    if (!options.setAuth) fail("续期需要账号持久化回调", 503);
    externalWrites.add(key);
    const nextRevision = revision + 1;
    externalRevisions.set(key, nextRevision);
    binding.revision = nextRevision;
    binding.writeSeq++;
    try {
      await options.setAuth(source, { ...value, accountId }, context);
    } finally {
      externalWrites.delete(key);
    }
  }

  const since = Date.now(),
    logging = new Set<Promise<void>>(),
    chats = new Set<Promise<void>>(),
    cutovers = new Set<Promise<unknown>>();

  function logUsage(record: Row) {
    const line = JSON.stringify(sanitizeAccountOutput(record)) + "\n",
      dir = join(options.stateDir, "routing");
    const task = mkdir(dir, { recursive: true, mode: 0o700 })
      .then(async () => {
        await Promise.all(
          [join(options.stateDir, "usage.jsonl"), join(dir, record.t.slice(0, 10) + ".jsonl")].map((f) =>
            appendFile(f, line, { mode: 0o600 }),
          ),
        );
      })
      .catch(() => console.error("Gateway usage log write failed"))
      .finally(() => logging.delete(task));
    logging.add(task);
  }

  const address = (server: http.Server) => (server.address() as AddressInfo).port;
  let cachedOwnershipSummary: { fingerprint: string; value: unknown; expiresAt: number } | undefined;
  let cachedLiveFeedPayload: { eventsRef: unknown; json: string } | undefined;

  const mcpRoutes = createMcpRouteHandler({
    stateDir: options.stateDir,
    host,
    hub,
    getMcpPort: () => address(mcp),
    storageId: engine.storageId,
    dataDir: engine.dataDir,
  });
  const chatProxy = createChatProxyHandler({
    engine, plugins, attribution, ensureCapabilitiesDiscovered, logUsage, sendJson: json,
    firstChunkMs: options.firstChunkMs, streamIdleMs: options.streamIdleMs, maxAttempts: options.maxAttempts,
  });
  const handleAdminRoute = createAdminRouteHandler({
    options, engine, native, hub, plugins, accountLogin, syncUndo, migrationPaths, cutovers, logging, since,
    getMainPort: () => address(main), getMcpPort: () => address(mcp), isMcpListening: () => mcp.listening,
    writeQuota, refreshAccountQuotaAsync, ensureCapabilitiesDiscovered,
    getCachedOwnershipSummary: () => cachedOwnershipSummary, setCachedOwnershipSummary: (v) => { cachedOwnershipSummary = v; },
    getCachedLiveFeedPayload: () => cachedLiveFeedPayload, setCachedLiveFeedPayload: (v) => { cachedLiveFeedPayload = v; },
  });

  function listener(mcpOnly: boolean) {
    return http.createServer(async (req, res) => {
      try {
        const authority = /^(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})$/.exec(req.headers.host ?? "");
        const url = new URL(req.url ?? "/", "http://localhost");
        const path = url.pathname;
        const callback = req.method === "GET" && MCP_OAUTH_CALLBACK_PATHS.has(path);
        if (!authority || Number(authority[1]) > 65535 || (!callback && req.headers.origin && req.headers.origin !== "http://" + req.headers.host)) {
          fail("Invalid origin", 403);
        }
        const site = req.headers["sec-fetch-site"];
        if (
          (/^\/api\/(?:vault|accounts|leases|sync|native|api-key-providers)(?:\/|$)/.test(path) ||
            path === "/api/mcp/import" ||
            path === "/api/mcp/probe-all" ||
            path === "/api/mcp/vault/sync-apply") &&
          (site === "cross-site" || (site === "same-site" && !req.headers.origin))
        ) {
          fail("Invalid origin", 403);
        }
        if (/^\/api\/native(?:\/|$)/.test(path)) {
          const remoteAddr = req.socket.remoteAddress ?? "";
          if (
            !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remoteAddr) ||
            req.headers.origin !== undefined ||
            site !== undefined ||
            req.headers.referer !== undefined
          ) {
            fail("Loopback native client required", 403);
          }
        }
        if (!mcpOnly && req.headers["x-syn-storage-id"] !== undefined && req.headers["x-syn-storage-id"] !== engine.storageId) {
          fail("Account gateway storage changed", 409);
        }
        if (await mcpRoutes.handle(req, res, path, url)) return;
        if (mcpOnly) fail("Not found", 404);
        const protoMatch = req.method === "POST" ? detectNativeProtocolEndpoint(path, url.search) : null;
        if (protoMatch) {
          const body = await bodyOf(req);
          assertNotClaudeTeamSource(body);
          const task = chatProxy(body, req, res, protoMatch).finally(() => chats.delete(task));
          chats.add(task);
          return await task;
        }
        if (await handleAdminRoute(req, res, path, url)) return;
        fail("Not found", 404);
      } catch (e) {
        if (res.headersSent) { res.destroy(); return; }
        if (e instanceof RedlineBlockedError) return json(res, { error: { code: e.code, ruleId: e.ruleId, reason: e.reason, message: e.reason } }, 403);
        if (e instanceof MigrationSlotConflict) return json(res, { error: { code: e.code, message: e.message, slots: e.slots } }, 409);
        if (e instanceof MigrationVerifyError) return json(res, { error: { reason: e.reason, message: e.message } }, 409);
        const status =
          e instanceof z.ZodError ? 400
            : Number.isInteger((e as Row)?.statusCode) && (e as Row).statusCode >= 400 && (e as Row).statusCode <= 599 ? (e as Row).statusCode : 500;
        json(res, {
          error: {
            ...(typeof (e as Row)?.code === "string" ? { code: (e as Row).code } : {}),
            message: status !== 500 && !(e instanceof z.ZodError) && typeof (e as Error)?.message === "string"
              ? redactGatewayDiagnosticText((e as Error).message).split(/[\r\n]/, 1)[0].slice(0, 240)
              : "Gateway request failed",
          },
        }, status);
      }
    });
  }

  const main = listener(false),
    mcp = listener(true);
  const listen = async (server: http.Server, p: number) => {
    server.listen(p, host);
    await once(server, "listening");
  };
  try {
    await listen(mcp, mcpPort);
    await listen(main, port);
  } catch (e) {
    main.close();
    mcp.closeAllConnections();
    mcp.close();
    hub.close();
    await plugins.close();
    throw e;
  }

  const shutdown = new AbortController();
  const warmDone = Promise.resolve()
    .then(async () => {
      if (shutdown.signal.aborted) return;
      warmRouterMetadata(options.configHome);
      await accountLogin.warm(shutdown.signal);
    })
    .catch(() => {});
  const pluginRefreshScheduler = new PluginRefreshScheduler({ engine, plugins, writeQuota, onLog: options.onLog });
  let refresh: Promise<void> | undefined;
  const pluginTimers = new Map<Source, NodeJS.Timeout>();
  const pluginJobs = new Set<Promise<void>>();
  function schedulePlugin(source: Source, first: boolean, previousStart = Date.now()) {
    const minutes = 24 + Math.random() * (first ? 10 : 12);
    pluginTimers.set(source, setTimeout(() => {
      const started = Date.now();
      const job = (async () => {
        const configured = engine.explain().providers.find((p) => p.id === source);
        if (configured?.off || (!configured && !plugins.usageAccountIds(source).length && !options.plugins?.[source])) return;
        const results = await plugins.collectAllUsage([source]);
        if (!shutdown.signal.aborted) {
          writeQuota(results.map((r) => {
            if (r.ok && r.data) return normalizePluginQuota(source, r.data, r.accountId);
            if (!r.ok && r.accountId)
              return [failedQuotaEntry(source, r.accountId, Boolean(r.timedOut), r.error ? sanitizeQuotaLastError(r.error, "Plugin quota collection failed") : undefined)];
            return [];
          }));
        }
      })().catch(() => options.onLog?.("warn", "Plugin quota collection failed")).finally(() => {
        pluginJobs.delete(job);
        if (!shutdown.signal.aborted) schedulePlugin(source, false, started);
      });
      pluginJobs.add(job);
    }, Math.max(0, previousStart + minutes * 60_000 - Date.now())).unref());
  }
  if (options.refreshMs !== 0) for (const source of LEGACY_PLUGIN_SOURCES) schedulePlugin(source, true);

  let round = 0;
  const eligibleNative = () => {
    const selector = readSelector(engine.dataDir);
    const quotaByAccount = new Map(engine.quotaCache.read().entries.map((e) => [accountKey(e.provider, e.accountId ?? ""), e]));
    return engine.vault.list().filter((a) => isNativeProvider(a.provider) && a.on !== false && !a.held &&
      engine.vault.owner(a.provider, a.accountId) === "syn-gateway" && !removed(selector, a.provider, a.accountId) &&
      !native.isReauthPaused(a.provider, a.accountId, quotaByAccount.get(accountKey(a.provider, a.accountId))));
  };
  const timer =
    options.refreshMs && options.refreshMs > 0
      ? setInterval(() => {
          if (refresh || shutdown.signal.aborted) return;
          const collectQuota = (round = (round + 1) % 3) === 0;
          const contexts = new Map<string, AuthContext>();
          const task = new AbortController();
          const signal = AbortSignal.any([task.signal, shutdown.signal]);
          const timeout = setTimeout(() => task.abort(), 300_000).unref();
          refresh = Promise.resolve()
            .then(async () => {
              const formatNativeFailure = (event: "native_refresh_failed" | "native_quota_failed", provider: string, err: unknown) => {
                const row = (err && typeof err === "object" ? err : {}) as { code?: unknown; statusCode?: unknown; status?: unknown };
                const status = typeof row.statusCode === "number" ? row.statusCode : typeof row.status === "number" ? row.status : undefined;
                const rawCode = err instanceof InvalidGrantError ? err.code : row.code;
                const code = typeof rawCode === "string" && rawCode.trim() ? rawCode.trim() : status === 504 ? "timeout" : "upstream_error";
                const fallbackMsg = event === "native_refresh_failed" ? "Native provider refresh failed" : "Native quota collection failed";
                const safeMessage = sanitizeQuotaLastError(err instanceof Error ? err.message : fallbackMsg, fallbackMsg);
                return {
                  code,
                  safeMessage,
                  timedOut: status === 504 || code === "ETIMEDOUT",
                  logLine: JSON.stringify({ event, provider, code, ...(status !== undefined ? { status } : {}), message: safeMessage }),
                };
              };
              const nativeWork = (async () => {
                const failed = new Set<string>();
                await Promise.all(
                  eligibleNative().map(async ({ provider, accountId }) => {
                    if (provider === "antigravity" && isAgyNativeRefreshActive(engine.dataDir, accountId, undefined, options.nativeEnv)) {
                      engine.vault.syncAgyFromManagedHome(accountId, options.nativeEnv);
                      return;
                    }
                    const beforeEpoch = engine.vault.getAccountAuthWithEpoch(provider, accountId)?.authEpoch;
                    try {
                      await native.renew(provider, accountId);
                    } catch (err) {
                      const currentEpoch = engine.vault.getAccountAuthWithEpoch(provider, accountId)?.authEpoch;
                      if (!currentEpoch || (beforeEpoch !== undefined && currentEpoch !== beforeEpoch)) return;
                      failed.add(accountKey(provider, accountId));
                      const detail = formatNativeFailure("native_refresh_failed", provider, err);
                      const entry = failedQuotaEntry(provider, accountId, detail.timedOut, detail.safeMessage);
                      const expiredEpoch = err instanceof InvalidGrantError ? currentEpoch : undefined;
                      writeQuota([[err instanceof InvalidGrantError ? { ...entry, authState: "expired", lastErrorCode: "auth_expired", needsReauth: true, ...(expiredEpoch !== undefined ? { expiredAuthEpoch: expiredEpoch } : {}) } : entry]]);
                      if (!signal.aborted) options.onLog?.("warn", detail.logLine);
                    }
                  }),
                );
                if (!collectQuota || signal.aborted) return;
                await Promise.all(
                  eligibleNative().map(async ({ provider, accountId }) => {
                    if (signal.aborted || failed.has(accountKey(provider, accountId)) || engine.vault.owner(provider, accountId) !== "syn-gateway") {
                      return;
                    }
                    const beforeEpoch = engine.vault.getAccountAuthWithEpoch(provider, accountId)?.authEpoch;
                    try {
                      const collected = await native.collect(provider, accountId);
                      const currentEpoch = engine.vault.getAccountAuthWithEpoch(provider, accountId)?.authEpoch;
                      if (beforeEpoch !== undefined && currentEpoch !== beforeEpoch && (collected.needsReauth === true || collected.authState === "expired")) return;
                      const expiredEpoch = collected.needsReauth === true ? currentEpoch : undefined;
                      writeQuota([[expiredEpoch !== undefined ? { ...collected, expiredAuthEpoch: expiredEpoch } : collected]]);
                    } catch (err) {
                      const currentEpoch = engine.vault.getAccountAuthWithEpoch(provider, accountId)?.authEpoch;
                      if (beforeEpoch !== undefined && currentEpoch !== beforeEpoch) return;
                      if (!signal.aborted) {
                        const detail = formatNativeFailure("native_quota_failed", provider, err);
                        options.onLog?.("warn", detail.logLine);
                        writeQuota([[failedQuotaEntry(provider, accountId, detail.timedOut, detail.safeMessage)]]);
                      }
                    }
                  }),
                );
              })();
              const schedulerWork = pluginRefreshScheduler.runCycle(signal);
              const pluginWork = Promise.resolve().then(() =>
                options.refresh?.(
                  {
                    stateDir: options.stateDir,
                    dataDir: engine.dataDir,
                    lennyHome: options.lennyHome,
                    configHome: options.configHome,
                    async getAuth(source) {
                      assertNotClaudeTeamSource({ source });
                      if (!isLegacyPluginSource(source)) throw new RenewalPolicyError("未知续期来源");
                      const context = contexts.get(source) ?? { opId: randomUUID(), signal, kind: "refresh" as const };
                      contexts.set(source, context);
                      adapterContexts.add(context);
                      const value = await getAuth(source, context);
                      engine.assertCanRenewAccount(source, validateRefreshIdentity(source, value));
                      return value;
                    },
                    async setAuth(source, value) {
                      await setAuth(source, value, contexts.get(source));
                    },
                  },
                  signal,
                ),
              );
              for (const result of await Promise.allSettled([nativeWork, schedulerWork, pluginWork])) {
                if (result.status === "rejected") throw result.reason;
              }
            })
            .then(() => {
              if (!signal.aborted) engine.invalidate();
            })
            .catch(() => {
              if (!signal.aborted) console.error("Quota refresh failed");
            })
            .finally(() => {
              clearTimeout(timeout);
              task.abort();
              for (const context of contexts.values()) context.onAuthFinished?.();
              refresh = undefined;
            });
        }, options.refreshMs).unref()
      : undefined;

  return {
    port: address(main),
    mcpPort: address(mcp),
    async close() {
      clearInterval(timer);
      for (const handle of pluginTimers.values()) clearTimeout(handle);
      shutdown.abort();
      const nativeDone = native.close();
      const loginDone = accountLogin.close();
      const pending = refresh;
      let timeout: NodeJS.Timeout | undefined;
      const refreshDone = pending
        ? Promise.race([pending, new Promise<void>((resolve) => { timeout = setTimeout(resolve, 5000); })]).finally(() => clearTimeout(timeout))
        : Promise.resolve();
      hub.close();
      mcpRoutes.clearSessions();
      await Promise.all([
        plugins.close(),
        ...[main, mcp].map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections(); })),
      ]);
      await Promise.allSettled([...chats, ...cutovers]);
      await Promise.all(logging);
      await Promise.all([refreshDone, nativeDone, loginDone, warmDone, ...pluginJobs, ...devinTierProbes.values()]);
      engine.vault.close();
    },
  };
}
