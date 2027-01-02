import path from "node:path";
import { SingleflightSwrCache } from "../../infra/singleflight";
import { approvedAccountTarget, assertAccountTarget, atAccountTarget } from "../gavelGate";
import { readLocalUsage, clearUsageFileStamps, usageFileStamp } from "../usage/readLocalUsage";
import { guardAccount, assertNotClaudeTeamSource } from "../../infra/gateway/redlineGate";
import { OperationFailure, defineDomain } from "./domain";
import type { KernelContext, DomainRequest } from "./context";
import { registerPreSerializedJson } from "./core";
import {
  ApiKeyProviderUpsertInput,
  ApiKeyProviderVerifyInput,
} from "../../shared/contracts/apiKeyProviders";
import {
  executeApiKeyProviderUpsert,
  executeApiKeyProviderVerify,
} from "../gateway/apiKeyProviderCapabilities";
import { legacyStatus } from "../gateway/gatewayService";
import { probeClaudeUsageQuota, setClaudeMode, splitModelEffort } from "../claudeAdapter";
import * as P from "../../shared/protocol";
import { httpError } from "../db";
import { canonicalAgent } from "../../infra/gateway/selector";
import { resolveMagpiePaths } from "../../adapters/legacy-magpie/paths";
import {
  createOfficialTerminalLoginManager,
  type OfficialTerminalLoginManager,
} from "../agent/officialTerminalLogin";
function upstreamGatewayFailure(error: unknown): OperationFailure | undefined {
  if (!error || typeof error !== "object") return undefined;
  const err = error as { status?: number; statusCode?: number; name?: string; message?: string; code?: string };
  const status = err.status ?? err.statusCode;
  if (typeof status === "number" && status >= 500 && status < 600) {
    return new OperationFailure(httpError(status, err.message ?? "网关上游请求失败"));
  }
  const msg = err.message ?? "";
  if (err.name === "TimeoutError" || err.name === "AbortError" || /timeout|aborted|ECONNREFUSED|ECONNRESET|fetch failed/i.test(msg)) {
    return new OperationFailure(httpError(504, msg || "网关上游请求超时"));
  }
  return undefined;
}
const gatewayReadCaches = new WeakMap<object, SingleflightSwrCache<string, unknown>>();
const officialLoginManagers = new WeakMap<KernelContext, OfficialTerminalLoginManager>();

function getOfficialLoginManager(ctx: KernelContext): OfficialTerminalLoginManager {
  let mgr = officialLoginManagers.get(ctx);
  if (!mgr) {
    mgr = createOfficialTerminalLoginManager({
      machineId: ctx.machine.machineId,
      dataDir: ctx.dir,
      lookupEntry: (entryId) => ctx.entry(entryId),
      onCompleted: () => {
        invalidateGatewayReadCache(ctx);
        ctx.bus.emit({ type: "gateway-updated", at: new Date().toISOString() });
      },
    });
    officialLoginManagers.set(ctx, mgr);
    ctx.shutdown?.signal?.addEventListener("abort", () => {
      mgr?.dispose();
    }, { once: true });
  }
  return mgr;
}

export function invalidateGatewayReadCache(ctx: object): void {
  gatewayReadCaches.get(ctx)?.clear();
  clearUsageFileStamps();
}

export async function handle(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const {
    db,
    dir,
    bus,
    control,
    bots,
    descriptors,
    usageRange,
    gatewayStatus,
    gateway,
    upgrades,
    claudeStatus,
    claudeTerminal,
    engine,
    syncLenny,
    probe,
  } = ctx;
  const { section, id, action, sub, url, method, data, recordConfigHash } = req;
  if (section === "gateway" && (
    id === "vault" && action === "status" && method === "GET" ||
    id === "leases" && !action && method === "GET" ||
    id === "sync" && (action === "export" && method === "GET" || action === "apply" && method === "POST") ||
    id === "accounts" && action === "migrate" && (!sub || sub === "rollback" || sub === "verify") && method === "POST"
  )) {
    const own = control.requireAccountGateway();
    const updated = () => {
      invalidateGatewayReadCache(ctx);
      bus.emit({ type: "gateway-updated", at: new Date().toISOString() });
    };
    try {
      if (id === "vault") return await own.getVaultStatus();
      if (id === "leases") return await own.listLeases();
      if (id === "sync" && action === "export") return await own.exportSync();
      if (id === "sync") {
        const bundle = P.gatewayControlCapabilities.gateway_sync_apply.input.parse(data).bundle;
        const { undoId, target, ...result } = await own.withAccountTarget(async (storageId, target) => ({ ...(await own.applySync(bundle, storageId)), target }));
        if (!undoId) throw httpError(502, "网关未返回同步撤销点");
        req.setUndo({ kind: "custom", section: "gateway-sync", undoId, accountTarget: target });
        updated();
        return result;
      }
      if (sub === "verify") {
        const identity = P.GatewayNativeIdentity.parse(data);
        guardAccount(identity.provider, identity.accountId);
        return await own.verifyAccountMigration(identity);
      }
      if (!req.current().cutoverConfirmed) throw httpError(428, "迁移或回退需要落槌确认");
      const result = await own.withAccountTarget(async storageId => sub === "rollback"
        ? own.rollbackAccount(P.GatewayMigrationRollbackRequest.parse(data), storageId)
        : own.migrateAccount(P.GatewayMigrationRequest.parse(data), storageId));
      if (!("dryRun" in result) || !result.dryRun) updated();
      return result;
    } catch (error) {
      const failure = upstreamGatewayFailure(error);
      if (failure) return failure;
      throw error;
    }
  }
  if (
    section === "gateway" &&
    (id === "apikey-providers" || id === "api-key-providers") &&
    !req.rest.length
  ) {
    const apiKeyDeps = {
      getGatewayBaseUrl: () =>
        (gateway as { ownGatewayUrl?: string }).ownGatewayUrl ??
        control.ownGatewayUrl ??
        process.env.SYN_OWN_GATEWAY_URL ??
        "http://127.0.0.1:3460",
      onProvidersChanged: async () => {
        invalidateGatewayReadCache(ctx);
        await syncLenny();
        bus.emit({ type: "entries-updated", entries: descriptors() });
      },
    };
    const authCtx = { caller: req.auth?.caller, headers: req.headers, viaCapability: false };
    try {
      if (method === "POST" && !action && !sub) {
        const input = ApiKeyProviderUpsertInput.parse(data);
        return await executeApiKeyProviderUpsert(apiKeyDeps, input, authCtx);
      }
      if (method === "PUT" && action && !sub) {
        const providerId = decodeURIComponent(action);
        const input = ApiKeyProviderUpsertInput.parse({ ...(data ?? {}), providerId });
        return await executeApiKeyProviderUpsert(apiKeyDeps, input, authCtx);
      }
      if (method === "POST" && action && sub === "verify") {
        const providerId = decodeURIComponent(action);
        const input = ApiKeyProviderVerifyInput.parse({ ...(data ?? {}), providerId });
        return await executeApiKeyProviderVerify(apiKeyDeps, input, authCtx);
      }
    } catch (error) {
      const failure = upstreamGatewayFailure(error);
      if (failure) return failure;
      throw error;
    }
    throw httpError(404, "Not found");
  }
  if (section === "gateway" && id === "plugins" && !sub) {
    try {
      if (action === "status" && method === "GET") return await control.getPluginStatuses();
      if (action === "collect" && method === "POST") {
        const { sources, accountId } = P.GatewayPluginCollectRequest.parse(data);
        for (const source of sources ?? []) assertNotClaudeTeamSource({ source });
        const result = await control.collectPluginUsage(
          sources,
          () => {
            invalidateGatewayReadCache(ctx);
            bus.emit({ type: "gateway-updated", at: new Date().toISOString() });
          },
          accountId,
        );
        invalidateGatewayReadCache(ctx);
        bus.emit({ type: "gateway-updated", at: new Date().toISOString() });
        return result;
      }
    } catch (error) {
      const failure = upstreamGatewayFailure(error);
      if (failure) return failure;
      throw error;
    }
    throw httpError(404, "Not found");
  }
  if (section === "usage" && method === "GET" && !action) {
    const range = usageRange.parse(url.searchParams.get("range") ?? undefined);
    const offset = url.searchParams.get("offset");
    if (id === "ledger" && offset !== null) {
      const cutoff = Date.parse(url.searchParams.get("cutoff") ?? "");
      if (!/^\d{1,7}$/.test(offset) || !Number.isFinite(cutoff) || cutoff <= 0 || cutoff > Date.now()) {
        throw httpError(400, "Invalid ledger page");
      }
      return readLocalUsage(ctx, range, id, { offset: Number(offset), cutoff });
    }
    return id ? readLocalUsage(ctx, range, id) : registerPreSerializedJson(await readLocalUsage(ctx, range));
  }
  if (section === "gateway" && id === "official-login" && !req.rest.length) {
    const mgr = getOfficialLoginManager(ctx);
    if (method === "POST" && action === "start" && !sub) {
      return await mgr.start(data);
    }
    if (method === "GET" && action && !sub) {
      return mgr.getSession(action);
    }
    if (method === "POST" && action && sub === "callback") {
      const result = await mgr.submitCallback(action, data);
      if (result.session.status === "completed") {
        invalidateGatewayReadCache(ctx);
        bus.emit({ type: "gateway-updated", at: new Date().toISOString() });
      }
      return result;
    }
    if (method === "POST" && action && sub === "cancel") {
      return await mgr.cancel(action);
    }
    throw httpError(404, "Not found");
  }
  if (
    section === "gateway" &&
    id === "accounts" &&
    action === "login" &&
    sub &&
    ((method === "GET" && !req.rest.length) ||
      (method === "POST" && req.rest.length === 1 && (req.rest[0] === "cancel" || req.rest[0] === "complete")))
  ) {
    try {
      if (method === "POST" && req.rest[0] === "complete") {
        if (!control.accountAdmin.completeLogin) {
          throw Object.assign(httpError(409, "当前网关不支持跨机登录回调转接"), { code: "UNSUPPORTED" });
        }
        const body = P.GatewayLoginCompleteRequest.parse(data);
        const result = await control.accountAdmin.completeLogin(sub, body);
        if (result.state === "completed") {
          invalidateGatewayReadCache(ctx);
          bus.emit({ type: "gateway-updated", at: new Date().toISOString() });
        }
        return result;
      }
      return await control.accountAdmin.loginStatus(sub, method === "POST");
    } catch (error) {
      const failure = upstreamGatewayFailure(error);
      if (failure) return failure;
      throw error;
    }
  }
  if (section === "gateway" && id === "mcp" && action === "oauth" && sub === "complete" && method === "POST") {
    try {
      const body = P.GatewayMcpOAuthCompleteRequest.parse(data);
      const result = await control.completeMcpOAuth(body);
      if (result.ok) ctx.publishGatewayMcp();
      return result;
    } catch (error) {
      const failure = upstreamGatewayFailure(error);
      if (failure) return failure;
      throw error;
    }
  }
  if (
    section === "gateway" &&
    id === "routing" &&
    action === "lenny" &&
    (sub === "cooldown" || sub === "uncooldown") &&
    !req.rest.length &&
    method === "POST"
  ) {
    try {
      const own = control.requireAccountGateway();
      if (sub === "cooldown") {
        const parsed = P.ReportLennyCooldownRequestSchema.parse(data);
        guardAccount(parsed.source, parsed.accountId);
        const result = await own.reportLennyCooldown(parsed);
        invalidateGatewayReadCache(ctx);
        bus.emit({ type: "gateway-updated", at: new Date().toISOString() });
        return result;
      }
      const parsed = P.ClearLennyCooldownRequestSchema.parse(data);
      if (parsed.source) guardAccount(parsed.source, parsed.accountId);
      const result = await own.clearLennyCooldown(parsed);
      invalidateGatewayReadCache(ctx);
      bus.emit({ type: "gateway-updated", at: new Date().toISOString() });
      return result;
    } catch (error) {
      const failure = upstreamGatewayFailure(error);
      if (failure) return failure;
      throw error;
    }
  }
  if (section === "gateway" && sub === undefined) {
    if (method === "GET" && id === "accounts" && action === "discover") {
      try {
        if (control.accountAdmin.discoverAccounts) {
          return await control.accountAdmin.discoverAccounts();
        }
        return { items: [] };
      } catch (error) {
        const failure = upstreamGatewayFailure(error);
        if (failure) return failure;
        throw error;
      }
    }
    if (method === "GET" && action === undefined) {
      try {
        if (id==="accounts") {
          const rawProvider = url.searchParams.get("provider")?.trim();
          const result = await control.accountAdmin.listAccounts();
          if (!rawProvider) return result;
          const canonicalProvider = canonicalAgent(rawProvider.toLowerCase());
          guardAccount(canonicalProvider);
          const filtered = result.accounts.filter((a) => canonicalAgent(a.agent.toLowerCase()) === canonicalProvider);
          let recommendedOrder: string[] | undefined;
          let selectorPolicy: Record<string, unknown> | undefined;
          if (control.ownGatewayUrl) {
            try {
              const gwOrigin = new URL(control.ownGatewayUrl);
              if (["127.0.0.1", "localhost", "[::1]"].includes(gwOrigin.hostname)) {
                const gwRes = await fetch(new URL(`/api/accounts?provider=${encodeURIComponent(canonicalProvider)}`, gwOrigin), {
                  redirect: "error",
                  signal: AbortSignal.timeout(2000),
                });
                if (gwRes.ok) {
                  const gwJson = (await gwRes.json().catch(() => null)) as {
                    recommendedOrder?: unknown;
                    selectorPolicy?: unknown;
                  } | null;
                  if (Array.isArray(gwJson?.recommendedOrder) && gwJson.recommendedOrder.every((x) => typeof x === "string")) {
                    recommendedOrder = gwJson.recommendedOrder;
                  }
                  if (gwJson?.selectorPolicy && typeof gwJson.selectorPolicy === "object") {
                    selectorPolicy = gwJson.selectorPolicy as Record<string, unknown>;
                  }
                }
              }
            } catch (err) {
              console.warn("[gateway] 无法直连账号网关读取排序策略，回退至本地路由投影:", err instanceof Error ? err.message : String(err));
            }
          }
          if (!recommendedOrder || !selectorPolicy) {
            const routingSnap = await gateway.getRouting().catch(() => null);
            const providerRouting =
              routingSnap && typeof routingSnap === "object"
                ? (routingSnap as Record<string, any>)[canonicalProvider]
                : undefined;
            const eligible = filtered.filter((a) => !a.poolRemoved && !a.needsReauth);
            const lockedEmail =
              typeof providerRouting?.locked === "string"
                ? providerRouting.locked
                : filtered.find((a) => a.locked)?.email ?? null;
            const lockedLower = lockedEmail?.toLowerCase();
            const preferredOrder = [
              ...eligible.filter((a) => lockedLower && a.email.toLowerCase() === lockedLower),
              ...eligible.filter((a) => (!lockedLower || a.email.toLowerCase() !== lockedLower) && a.preferred),
              ...eligible.filter((a) => (!lockedLower || a.email.toLowerCase() !== lockedLower) && !a.preferred),
            ];
            recommendedOrder ??= preferredOrder.map((a) => a.email);
            selectorPolicy ??= {
              strategy: typeof providerRouting?.strategy === "string" && providerRouting.strategy ? providerRouting.strategy : "order",
              order: Array.isArray(providerRouting?.order) ? providerRouting.order : [],
              locked: lockedEmail,
              excluded: Array.isArray(providerRouting?.excluded) ? providerRouting.excluded : [],
            };
          }
          const recRank = new Map(recommendedOrder.map((u, i) => [u.toLowerCase(), i]));
          const sortedAccounts = [...filtered].sort((a, b) => {
            const ia = recRank.get(a.email.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
            const ib = recRank.get(b.email.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
            return ia - ib;
          });
          return { ...result, accounts: sortedAccounts, recommendedOrder, selectorPolicy };
        }
        if (id==="live-feed" || id === "status" || id === "quotas" || id === "routing") {
          const loadGatewayRead = async () => {
            const payload =
              id === "live-feed"
                ? await control.accountAdmin.getLiveFeed()
                : id === "status"
                  ? await gatewayStatus()
                  : id === "quotas"
                    ? await gateway.getQuotas()
                    : await gateway.getRouting();
            return payload && typeof payload === "object" ? registerPreSerializedJson(payload) : payload;
          };
          const allowGatewayReadCache =
            gateway === control && !process.env.VITEST && process.env.NODE_ENV !== "test";
          if (!allowGatewayReadCache) return await loadGatewayRead();
          let gwCache = gatewayReadCaches.get(ctx);
          if (!gwCache) {
            gwCache = new SingleflightSwrCache<string, unknown>({
              ttlMs: 5000,
              swr: true,
              maxEntries: 16,
              onError: (key, err) => console.warn("网关只读缓存刷新失败，保留最近观测:", key, err.message),
            });
            gatewayReadCaches.set(ctx, gwCache);
          }
          const magpiePaths = resolveMagpiePaths({
            magpieConfigDir: control.routeMetadataPaths.config,
            stateDir: control.routeMetadataPaths.stateDir,
            dataDir: dir,
          });
          const gwReadKey = [
            id,
            bus.epoch,
            String(ctx.readModelIndex?.getRevision("gateway") ?? bus.seq),
            String(ctx.readModelIndex?.getRevision("system") ?? 0),
            usageFileStamp(control.routeMetadataPaths.config),
            usageFileStamp(magpiePaths.routerStateFile),
            usageFileStamp(magpiePaths.routerEventsFile),
            usageFileStamp(path.join(dir, "gateway", "claude-mode.json")),
            usageFileStamp(path.join(dir, "gateway", "claude-rate-limit.json")),
            usageFileStamp(path.join(dir, "account-gateway", "state.json")),
            usageFileStamp(path.join(dir, "account-gateway", "accounts", "vault.json")),
            usageFileStamp(path.join(dir, "account-gateway", "accounts", "roster.json")),
            usageFileStamp(path.join(dir, "account-gateway", "quotas-cache.json")),
            usageFileStamp(path.join(dir, "modules", "account-gateway", "selector-overrides.json")),
          ].join("\0");
          const meta = await gwCache.loadWithMeta(gwReadKey, loadGatewayRead);
          if (meta.lastError && meta.value && typeof meta.value === "object") {
            return { ...(meta.value as Record<string, unknown>), stale: true, refreshError: meta.lastError.message };
          }
          return meta.value;
        }
        if (id === "realtime-state") {
          const detailParam = url.searchParams.get("detail");
          const incParam = url.searchParams.get("includePermissions");
          const entryIdParam = url.searchParams.get("entryId")?.trim() || undefined;
          const sourceParam = url.searchParams.get("source")?.trim() || undefined;
          const renewalItems = (() => {
            try {
              return ctx.renewals?.list().items ?? [];
            } catch {
              return [];
            }
          })();
          const rtOpts = {
            ...(detailParam === "full" || detailParam === "summary" ? { detail: detailParam as "summary" | "full" } : {}),
            ...(incParam !== null ? { includePermissions: incParam === "true" || incParam === "1" } : {}),
            ...(entryIdParam ? { entryId: entryIdParam } : {}),
            ...(sourceParam ? { source: sourceParam } : {}),
            renewalItems,
          };
          if ("getRealtimeState" in gateway && typeof gateway.getRealtimeState === "function") {
            return await gateway.getRealtimeState(descriptors(), req.signal, rtOpts);
          }
          return await control.getRealtimeState(descriptors(), req.signal, rtOpts);
        }
        if (id === "upgrades") return await upgrades.getUpgrades();
      } catch (error) {
        const failure = upstreamGatewayFailure(error);
        if (failure) return failure;
        throw error;
      }
    }
    if (id === "claude" && action === "mode" && (method === "PUT" || method === "POST")) {
      setClaudeMode(dir, P.SetClaudeModeRequest.parse(data));
      recordConfigHash();
      invalidateGatewayReadCache(ctx);
      // Preserve the cached CLI auth probe; claudeStatus() already reads fresh getClaudeMode(dir).
      return claudeStatus();
    }
    if (method === "POST") {
      if (
        action &&
        ((id === "accounts" && action !== "refresh") || (id === "quotas" && action === "refresh")) &&
        Object.hasOwn(P.GatewayAccountInputs, action)
      ) {
        const op = action as P.GatewayAccountAction;
        const quotaRequest = op === "refresh" ? P.GatewayAccountInputs.refresh.parse(data) : undefined;
        if ((quotaRequest?.provider === "claude" || quotaRequest?.provider === "claude-team") && !quotaRequest.account) {
          const status = await claudeStatus();
          const updated = status.loggedIn && !!status.binaryPath && await probeClaudeUsageQuota(status.binaryPath, dir);
          invalidateGatewayReadCache(ctx);
          let quotas: Awaited<ReturnType<typeof gateway.getQuotas>>;
          try {
            quotas = await gateway.getQuotas();
          } catch (error) {
            const failure = upstreamGatewayFailure(error);
            if (failure) return failure;
            throw error;
          }
          if (updated) bus.emit({ type: "gateway-updated", at: new Date().toISOString() });
          return { ...quotas, refresh: updated ? "updated" : "no-new-quota" };
        }
        let result: Awaited<ReturnType<typeof control.accountAdmin.accountAction>>;
        try {
          const target = approvedAccountTarget() ?? await control.resolveAccountTarget();
          assertAccountTarget(target);
          const admin = control.accountAdmin;
          result = await atAccountTarget(target, () => admin.accountAction(op, data, req.current().options.gavelTicketId, {
            capture: (spec) => req.setUndo(spec.kind === "custom" ? { ...spec, accountTarget: target } : spec),
          }));
        } catch (error) {
          const failure = upstreamGatewayFailure(error);
          if (failure) return failure;
          throw error;
        }
        if (quotaRequest) {
          invalidateGatewayReadCache(ctx);
          const { provider, account } = quotaRequest;
          const rows = "pluginUsage" in result ? result.pluginUsage.results.filter(row =>
            row.source === canonicalAgent(provider) && (!account || row.accountId?.toLowerCase() === account.toLowerCase())) : undefined;
          const refresh = !rows || rows.some(row => row.ok && row.wrote) ? "updated" :
            rows.some(row => row.ok) ? "no-new-quota" : "failed";
          if (refresh === "updated") bus.emit({ type: "gateway-updated", at: new Date().toISOString() });
          try {
            return { ...(await gateway.getQuotas(true)), refresh };
          } catch (error) {
            const failure = upstreamGatewayFailure(error);
            if (failure) return failure;
            throw error;
          }
        }
        invalidateGatewayReadCache(ctx);
        bus.emit({ type: "gateway-updated", at: new Date().toISOString() });
        return result;
      }
      if (id === "magpie" && action === "ensure") {
        throw Object.assign(httpError(410, "Magpie 旧网关已退场，请使用 Syn 自有网关"), {
          code: "ROUTE_RETIRED",
        });
      }
      if (id === "claude" && action === "login-terminal") {
        const { projectId } = P.ClaudeLoginTerminalRequest.parse(data);
        const target =
          projectId ?? (db.projects().find((p) => !p.isSystem) ?? bots.ensureBotSystemProject()).projectId;
        return claudeTerminal(target, ["auth", "login"], "Claude 官方登录");
      }
      if (id === "claude" && action === "terminal-resume") {
        const { projectId, threadId, sessionId } = P.ClaudeTerminalResumeRequest.parse(data);
        if (threadId && engine.busy(threadId))
          throw httpError(409, "对话正在生成中，请先停止或等本轮结束后再切终端模式");
        const thread = threadId === undefined ? undefined : db.thread(threadId);
        if (thread && thread.projectId !== projectId)
          throw httpError(400, "Thread belongs to another project");
        const sid = thread?.acpSessionId ?? sessionId;
        if (sid && (sid.startsWith("-") || sid.includes("\0")))
          throw httpError(400, "Invalid Claude session ID");
        const args: string[] = [];
        if (sid) args.push("--resume", sid);
        else if (thread?.modelId) {
          const parsed = splitModelEffort(thread.modelId);
          if (parsed.model && !parsed.model.startsWith("-") && !parsed.model.includes("\0"))
            args.push("--model", parsed.model);
          if (parsed.effort && /^[a-z0-9_-]+$/i.test(parsed.effort)) args.push("--effort", parsed.effort);
        }
        return claudeTerminal(projectId, args, "Claude 终端", threadId);
      }
      if (id === "routing" && action === "strategy") {
        try {
          const result = await gateway.setRoutingStrategy(P.SetRoutingStrategyRequest.parse(data));
          invalidateGatewayReadCache(ctx);
          bus.emit({ type: "gateway-updated", at: new Date().toISOString() });
          return result;
        } catch (error) {
          const failure = upstreamGatewayFailure(error);
          if (failure) return failure;
          throw error;
        }
      }
      if (id === "routing" && (action === "order" || action === "first"))
      {
        guardAccount(String(data.engine),data.user);
        const input=P.SetAccountOrderRequest.parse(data);
        try {
          const before=await (gateway === control ? control.getAccountRouting() : gateway.getRouting());
          const previous=before[input.engine].accounts.map(a=>a.user);
          const accountTarget = previous.length ? await control.resolveAccountTarget() : undefined;
          const result=await gateway.setAccountOrder({...input,revision:input.revision ?? before.revision});
          if(accountTarget) req.setUndo({kind:"custom",section:"gateway-account",op:"order",accountTarget,input:{engine:input.engine,users:previous,revision:result.revision},expected:{value:result[input.engine].accounts.map(a=>a.user)}});
          invalidateGatewayReadCache(ctx);
          bus.emit({type:"gateway-updated",at:new Date().toISOString()});
          return result;
        } catch (error) {
          const failure = upstreamGatewayFailure(error);
          if (failure) return failure;
          throw error;
        }
      }
      if (id === "models" && action === undefined) {
        const input = P.UpdateModelsRequest.parse(data);
        try {
          return await gateway.updateModels(input);
        } catch (error) {
          if (error && typeof error === "object") {
            const upstream = error as { status?: number; statusCode?: number; message?: string };
            const status = upstream.status ?? upstream.statusCode;
            if (typeof status === "number" && status >= 400 && status < 600)
              return new OperationFailure(httpError(status, upstream.message ?? "网关请求失败"));
          }
          return new OperationFailure(httpError(502, "网关未能返回更新结果"));
        } finally {
          invalidateGatewayReadCache(ctx);
          await syncLenny();
          bus.emit({ type: "entries-updated", entries: descriptors() });
        }
      }
      if (id === "upgrades" && action === "check") return upgrades.getUpgrades();
      if (id === "upgrades" && action === "stage-verify")
        return upgrades.stageAndVerify(P.StageVerifyUpgradeRequest.parse(data));
      if (id === "upgrades" && action === "rollback")
        return upgrades.rollback(P.RollbackUpgradeRequest.parse(data));
    }
  }
  if (section === "entries") {
    if (!id && method === "GET") return descriptors();
    if (action === "probe" && !sub && method === "POST") {
      return probe(id);
    }
  }
  throw httpError(404, "Not found");
}

export default defineDomain("gateway", ["gateway", "usage", "entries"], handle, (ctx) => {
  if (ctx.gatewayInitError) throw ctx.gatewayInitError;
});
