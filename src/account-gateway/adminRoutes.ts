import { createHmac, timingSafeEqual } from "node:crypto";
import { statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { z } from "zod";
import { liveFeed, publicField } from "../adapters/legacy-magpie/liveFeed";
import { addTombstone } from "../adapters/legacy-magpie/tombstones";
import { readFileTail } from "../infra/fileProjectionCache";
import { redeemConsumedAccountDeleteViaKernel } from "../infra/gateway/gavelGate";
import { assertNotClaudeTeamSource, RedlineBlockedError } from "../infra/gateway/redlineGate";
import { canonicalAgent, clearLockedIfMatches, lockedAccount, readSelector, removed, updateSelector } from "../infra/gateway/selector";
import { fail, isRow, type Row } from "../infra/gateway/storage";
import { unsealGcm } from "../infra/secretBox";
import { readProtectedFile } from "../infra/secretStore";
import { GatewayAgyPrepareHomeRequest, GatewayAgyPrepareHomeResponse, GatewayAgySyncAccessRequest, GatewayAgySyncAccessResponse, GatewayLeaseRequest, isLegacyPluginSource, SYN_RENEWABLE_PROVIDERS } from "../shared/gatewayVaultProtocol";
import { ClearLennyCooldownRequestSchema, ReportLennyCooldownRequestSchema } from "../shared/contracts/lenny";
import { GatewayAccountInputs, GatewayNativeIdentity, GatewayPluginCollectRequest, GatewayPluginsStatusResponse, GatewayPluginUsageCollectResponse, SetRoutingStrategyRequest, type CapabilitySource, type RoutingStrategyId } from "../shared/protocol";
import { redactSecrets, type TargetedPayload } from "../shared/redaction";
import { AccountOwnerInput, assertSynRenewalProvider, DefaultOwnerInput, readRenewalOwnershipStatus, renewalOwnershipPath, saveRenewalOwnershipPolicy, setAccountRenewalOwner, setDefaultRenewalOwner } from "../shared/renewalOwnership";
import { getAppVersion } from "../shared/serviceUnit";
import type { AccountLoginManager } from "./accountLogin";
import { accountKey, accountPatch, authExpiry, authString, DEFAULT_AGY_PROJECT, isNativeProvider, maskAccountSecrets, publicAccountText, sanitizeAccountOutput } from "./accountVault";
import type { AccountsEngine } from "./accountsEngine";
import { AGY_NATIVE_REFRESH_NOTE, computeAgyGrantFingerprint, deactivateAgyNativeRefreshAccount, isAgyNativeRefreshEnabled, prepareManagedAgyHome, readAgyNativeRefreshState } from "./agyNativeRefresh";
import { PLUGIN_CONTRACTS } from "./capabilityCatalog";
import { discoverLocalCliCredentials, importCredentialFiles } from "./cliDiscovery";
import { GatewayDevinPrepareHomeRequest, prepareManagedDevinHome, removeManagedDevinHome } from "./devinNativeHome";
import {
  GatewayCursorPrepareHomeRequest,
  GatewayFactoryPrepareHomeRequest,
  prepareManagedCursorHome,
  prepareManagedFactoryHome,
  removeManagedCursorHome,
  removeManagedFactoryHome,
} from "./nativeProviders";
import { createGatewayTargetedPayload, gatewayRedactionExit } from "./gatewayRedactionExit";
import { assertMagpieStopped, canResumeMigrationOwnership, magpieMigrationInput, magpieRollbackInput, migrateAccountFromMagpie, rollbackAccountMigration, verifyAccountMigration } from "./magpieCutover";
import type { McpHub } from "./mcpHub";
import { resolveAgyOAuthClient, type NativeAdapters } from "./nativeAdapters";
import type { PluginHost, Source } from "./pluginHost";
import { normalizePluginQuota, sanitizeQuotaLastError, type QuotaEntry } from "./quotaCache";
import type { Options } from "./server";
import { handleApiKeyProviderAdminRoute } from "./apiKeyProviders";
import { mergeApiKeyCatalogModels, mergeApiKeyOpenAiModels } from "./proxyHandler";
import { exportBundle, type SyncUndoJournal } from "./syncBundle";

export function failedQuotaEntry(provider: string, accountId: string, timedOut: boolean, error?: string, nowIso = new Date().toISOString()): QuotaEntry {
  const safeError =
    typeof error === "string" && error.trim()
      ? sanitizeQuotaLastError(error, timedOut ? "timeout" : "quota_collection_failed")
      : undefined;
  return { provider, accountId, readAt: nowIso, lastAttemptAt: nowIso, windows: [], lastErrorCode: timedOut ? "timeout" : "upstream_error", ...(safeError ? { lastError: safeError } : {}) };
}

function isTargetedPayload(value: unknown): value is TargetedPayload<unknown> {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    (value as { tier?: unknown }).tier === "targeted" &&
    typeof (value as { unwrap?: unknown }).unwrap === "function"
  );
}

export function json(res: ServerResponse, data: unknown, status = 200) {
  const body = isTargetedPayload(data)
    ? JSON.stringify(data.unwrap())
    : gatewayRedactionExit.businessJson(data);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(body);
}

function buildCodexAuthoritativeAccounts<T extends { accountId: string; on?: boolean; held?: boolean; poolRemoved?: boolean; needsReauth?: boolean }>(
  engine: AccountsEngine,
  accounts: T[],
) {
  const selector = readSelector(engine.dataDir);
  const codexView = engine.explain().routing.codex;
  const savedOrder = selector.order.codex ?? [];
  const savedPos = new Map(savedOrder.map((u, i) => [u.toLowerCase(), i]));
  const locked = lockedAccount(selector, "codex") ?? null;
  const strategy = (selector.strategy?.codex || codexView.strategy || "") as RoutingStrategyId;
  const bySavedOrder = [...accounts].sort((a, b) => {
    const ia = savedPos.get(a.accountId.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
    const ib = savedPos.get(b.accountId.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
    return ia - ib;
  });
  const viewByUser = new Map(codexView.accounts.map((r) => [r.user.toLowerCase(), r]));
  const eligible = bySavedOrder.filter((a) => {
    if (a.on === false || a.held || a.poolRemoved || a.needsReauth) return false;
    const vr = viewByUser.get(a.accountId.toLowerCase());
    return !vr || !["off", "needsLogin", "ineligible"].includes(vr.state);
  });
  const readyCandidates: Array<{ account: T; source: string; accountKey: string; model: string; left?: number; hoursToReset?: number }> = [];
  const exhaustedAccounts: T[] = [];
  for (const a of eligible) {
    const vr = viewByUser.get(a.accountId.toLowerCase());
    const pools = vr?.pools ?? [];
    const finiteLefts = pools.flatMap((w) => (typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct) ? [w.remainingPct] : []));
    const left = finiteLefts.length ? Math.min(...finiteLefts) : (typeof vr?.left === "number" && Number.isFinite(vr.left) ? vr.left : undefined);
    if (vr?.state === "exhausted" || (left !== undefined && left <= 0)) {
      exhaustedAccounts.push(a);
    } else {
      const resets = pools.flatMap((w) => (w.resetsAt ? [Date.parse(w.resetsAt)] : [])).filter(Number.isFinite);
      const reset = resets.length ? Math.min(...resets) : NaN;
      readyCandidates.push({
        account: a,
        source: "codex",
        accountKey: a.accountId,
        model: "codex",
        left,
        hoursToReset: Number.isFinite(reset) ? (reset - Date.now()) / 3600000 : undefined,
      });
    }
  }
  const rankedReady = readyCandidates.length
    ? engine.router.rank("codex", readyCandidates, strategy, "off", {}).map((c) => c.account)
    : [];
  const lockedLower = locked?.toLowerCase();
  const orderedEligible = lockedLower
    ? [
        ...rankedReady.filter((a) => a.accountId.toLowerCase() === lockedLower),
        ...rankedReady.filter((a) => a.accountId.toLowerCase() !== lockedLower),
        ...exhaustedAccounts.filter((a) => a.accountId.toLowerCase() === lockedLower),
        ...exhaustedAccounts.filter((a) => a.accountId.toLowerCase() !== lockedLower),
      ]
    : [...rankedReady, ...exhaustedAccounts];
  const recommendedOrder = orderedEligible.map((a) => a.accountId);
  const recRank = new Map(recommendedOrder.map((u, i) => [u.toLowerCase(), i]));
  const orderedAccounts = [...bySavedOrder].sort((a, b) => {
    const ia = recRank.get(a.accountId.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
    const ib = recRank.get(b.accountId.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
    return ia - ib;
  });
  return {
    accounts: orderedAccounts,
    recommendedOrder,
    selectorPolicy: {
      strategy: strategy || "order",
      order: savedOrder,
      locked,
      excluded: selector.excluded.codex ?? [],
      updatedAt: selector.updatedAt,
    },
  };
}

function readTurnUsageReceipts(stateDir: string, turnId: string) {
  const usageFile = join(stateDir, "usage.jsonl");
  const st = statSync(usageFile, { throwIfNoEntry: false });
  if (!st || !st.isFile()) return [];
  const raw = readFileTail(usageFile, 512 * 1024, { skipFirstPartialLine: st.size > 512 * 1024, rejectSymlink: true });
  if (!raw) return [];
  const out: Row[] = [];
  for (const line of raw.split("\n")) {
    if (!line.includes(turnId)) continue;
    try {
      const row = JSON.parse(line);
      if (isRow(row) && row.turnId === turnId) out.push(row);
    } catch { continue; }
  }
  return out;
}

export async function readJsonBodyWithRaw(req: IncomingMessage): Promise<{ body: Row; rawText: string }> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) fail("Expected JSON", 415);
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > 8 * 1024 * 1024) fail("Too large", 413);
    parts.push(part);
  }
  const rawText = Buffer.concat(parts).toString();
  let value: unknown;
  try { value = JSON.parse(rawText); } catch { fail("Invalid JSON"); }
  return { body: isRow(value) ? value : fail("Invalid body"), rawText };
}

export const bodyOf = async (req: IncomingMessage) => (await readJsonBodyWithRaw(req)).body;
export const optionalBody = async (req: IncomingMessage): Promise<Row> =>
  !req.headers["transfer-encoding"] && !Number(req.headers["content-length"]) ? {} : bodyOf(req);

function isLoopbackHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "::1", "[::1]"].includes(u.hostname);
  } catch { return false; }
}

function resolveLocalKernelTarget(engineDataDir: string, env: NodeJS.ProcessEnv): { baseUrl?: string; dataDir?: string } {
  const seen = new Set<string>();
  const dirs = [env.SYN_V2_DATA_DIR, dirname(engineDataDir), engineDataDir].filter((d): d is string => typeof d === "string" && d.trim().length > 0);
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    try {
      const buf = readProtectedFile(join(dir, "kernel-endpoint.json"), false);
      if (!buf) continue;
      const endpoint = JSON.parse(buf.toString("utf8")) as { pid?: unknown; baseUrl?: unknown };
      if (typeof endpoint.pid !== "number" || !Number.isSafeInteger(endpoint.pid) || endpoint.pid <= 0 || typeof endpoint.baseUrl !== "string" || !isLoopbackHttpUrl(endpoint.baseUrl)) continue;
      const lockBuf = readProtectedFile(join(dir, "kernel.lock"), false);
      if (lockBuf) {
        const lock = JSON.parse(lockBuf.toString("utf8")) as { pid?: unknown } | number;
        if ((typeof lock === "number" ? lock : lock?.pid) !== endpoint.pid) continue;
      }
      process.kill(endpoint.pid, 0);
      return { baseUrl: endpoint.baseUrl, dataDir: dir };
    } catch { /* Ignore missing/stale endpoint files or exited processes. */ }
  }
  return {};
}

function readLocalKernelCallerToken(dataDir: string): string | undefined {
  try {
    const authBuf = readProtectedFile(join(dataDir, "auth.json"), false);
    if (!authBuf) return undefined;
    const data = JSON.parse(authBuf.toString("utf8")) as Record<string, unknown>;
    if (data.version === undefined || data.version === 1) {
      const active = Array.isArray(data.activeTokens) ? data.activeTokens : [];
      const revoked = new Set(Array.isArray(data.revokedTokens) ? data.revokedTokens : []);
      return active.find((t): t is string => typeof t === "string" && !revoked.has(t));
    }
    const localSealed = isRow(data.localSealed) ? data.localSealed : undefined;
    const tokens = Array.isArray(data.tokens) ? data.tokens : [];
    const machineBuf = readProtectedFile(join(dataDir, "machine.json"), false);
    const sealBuf = readProtectedFile(join(dataDir, "auth.seal"), false);
    if (!localSealed || !machineBuf || !sealBuf || sealBuf.length !== 32) return undefined;
    const machine = JSON.parse(machineBuf.toString("utf8")) as { machineId?: string };
    if (typeof machine.machineId !== "string" || !machine.machineId) return undefined;
    const key = createHmac("sha256", sealBuf).update(machine.machineId).digest();
    for (const caller of ["mcp", "cli", "desktop"] as const) {
      const box = localSealed[caller];
      if (!isRow(box) || box.alg !== "aes-256-gcm" || typeof box.iv !== "string" || typeof box.tag !== "string" || typeof box.ciphertext !== "string") continue;
      try {
        const raw = unsealGcm(key, { alg: box.alg, iv: box.iv, tag: box.tag, ciphertext: box.ciphertext }, caller).toString("utf8");
        const active = tokens.some((rec) => {
          if (!isRow(rec) || rec.revokedAt !== undefined || typeof rec.salt !== "string" || typeof rec.hash !== "string") return false;
          const expected = createHmac("sha256", Buffer.from(rec.salt, "hex")).update(raw).digest();
          const actual = Buffer.from(rec.hash, "hex");
          return expected.length === actual.length && timingSafeEqual(expected, actual);
        });
        if (active) return raw;
      } catch { /* try next caller */ }
    }
    return undefined;
  } catch { return undefined; }
}

function removeAccountRenewalOwner(dataDir: string, provider: string, accountId: string) {
  const policy = readRenewalOwnershipStatus(dataDir).policy;
  if (!policy) return;
  const normProv = provider.trim().toLowerCase().replace(/^plugin:/, ""), normId = accountId.trim().toLowerCase();
  const nextAccounts = policy.accounts.filter((e) => !(e.provider.trim().toLowerCase().replace(/^plugin:/, "") === normProv && e.accountId.trim().toLowerCase() === normId));
  if (nextAccounts.length !== policy.accounts.length) {
    saveRenewalOwnershipPolicy(dataDir, { ...policy, accounts: nextAccounts, updatedAt: new Date().toISOString() });
  }
}

export interface AdminRouteDeps {
  options: Options;
  engine: AccountsEngine;
  native: NativeAdapters;
  hub: McpHub;
  plugins: PluginHost;
  accountLogin: AccountLoginManager;
  syncUndo: SyncUndoJournal;
  migrationPaths: { configHome: string; dataDir: string; stateDir: string };
  cutovers: Set<Promise<unknown>>;
  logging: Set<Promise<void>>;
  since: number;
  getMainPort: () => number;
  getMcpPort: () => number;
  isMcpListening: () => boolean;
  writeQuota: (groups: QuotaEntry[][]) => { state: { revision: number }; wrote: Set<string>; byResult: QuotaEntry[][] };
  refreshAccountQuotaAsync: (provider: string, accountId: string) => void;
  ensureCapabilitiesDiscovered: (force?: boolean) => Promise<{ discoveredSlots: number; errors: Array<{ source: CapabilitySource; accountKey: string; error: string }> }>;
  getCachedOwnershipSummary: () => { fingerprint: string; value: unknown; expiresAt: number } | undefined;
  setCachedOwnershipSummary: (v: { fingerprint: string; value: unknown; expiresAt: number }) => void;
  getCachedLiveFeedPayload: () => { eventsRef: unknown; json: string } | undefined;
  setCachedLiveFeedPayload: (v: { eventsRef: unknown; json: string }) => void;
}

export function createAdminRouteHandler(deps: AdminRouteDeps) {
  const {
    options, engine, native, hub, plugins, accountLogin, syncUndo, migrationPaths, cutovers, logging, since,
    getMainPort, getMcpPort, isMcpListening, writeQuota, refreshAccountQuotaAsync, ensureCapabilitiesDiscovered,
    getCachedOwnershipSummary, setCachedOwnershipSummary, getCachedLiveFeedPayload, setCachedLiveFeedPayload,
  } = deps;

  async function handleAccountPatch(provider: string, accountId: string, body: Row) {
    assertNotClaudeTeamSource(body);
    const { first, locked: lockedRaw, expected: compare, restoreSelector: restore, ...patch } = body;
    const restoreSelector = z.boolean().optional().parse(restore);
    const parsedLocked = lockedRaw === undefined ? undefined : z.boolean().parse(lockedRaw);
    if (restoreSelector && patch.on !== true) fail("Selector restoration requires enabling the account");
    const expected = z.strictObject({
      alias: z.string().nullable().optional(),
      on: z.boolean().optional(),
      first: z.string().nullable().optional(),
      locked: z.union([z.boolean(), z.string(), z.null()]).optional(),
    }).optional().parse(compare);
    const assertExpectedLock = (s: ReturnType<typeof readSelector>, prov: string, cid: string) => {
      if (expected?.locked === undefined) return;
      const currentLocked = lockedAccount(s, prov) ?? null;
      if (typeof expected.locked === "boolean") {
        if (expected.locked !== (currentLocked?.toLowerCase() === cid.toLowerCase())) fail("账号锁定状态已更新", 409);
      } else if ((expected.locked?.toLowerCase() ?? null) !== (currentLocked?.toLowerCase() ?? null)) {
        fail("账号锁定状态已更新", 409);
      }
    };
    const clearAlias = patch.alias === null;
    if (clearAlias) delete patch.alias;
    const parsedFirst = first === undefined ? undefined : z.boolean().parse(first);
    const wantFirst = patch.preferred === true || parsedFirst === true;
    if (wantFirst && patch.on === false) fail("停用账号不能同时设为首选", 400);
    if (parsedLocked === true && patch.on === false) fail("停用账号不能锁定", 400);

    if (isNativeProvider(provider)) {
      const fields = accountPatch.parse(parsedFirst === undefined ? patch : { ...patch, preferred: patch.preferred ?? parsedFirst });
      if (fields.preferred === true && fields.on === false) fail("停用账号不能同时设为首选", 400);
      const touchesSelector = wantFirst || typeof fields.on === "boolean" || restoreSelector === true || parsedLocked !== undefined;
      engine.assertAccountAllowed(provider, accountId);
      const rows = engine.listAccounts(provider);
      const account = rows.find((a) => a.accountId.toLowerCase() === accountId.toLowerCase());
      if (account && account.storage !== "vault") {
        const definedFieldKeys = Object.entries(fields).filter(([, v]) => v !== undefined).map(([k]) => k);
        const isPurePreferredOrLockOnly = !clearAlias && restoreSelector === undefined && parsedFirst !== false &&
          (wantFirst || parsedLocked !== undefined) && definedFieldKeys.every((k) => k === "preferred") && (definedFieldKeys.length === 0 || fields.preferred === true);
        const isPureSelectorPoolPatch = !clearAlias && !wantFirst && parsedFirst === undefined && parsedLocked === undefined &&
          definedFieldKeys.every((k) => k === "on") && (fields.on !== undefined || restoreSelector !== undefined);
        if (!isPurePreferredOrLockOnly && !isPureSelectorPoolPatch) fail("托管账号只支持设置首选、锁定或号池开关", 409);
      }
      if (!touchesSelector) {
        return engine.vault.patch(provider, accountId, fields, { clearAlias, expected: expected ? { alias: expected.alias, on: expected.on } : undefined });
      }
      if (!account) fail(wantFirst || parsedLocked === true ? "账号不可用" : "Account not found", wantFirst || parsedLocked === true ? 409 : 404);
      if ((wantFirst || parsedLocked === true) && (account.held || (account.poolRemoved && fields.on !== true && !restoreSelector))) fail("账号不可用", 409);
      if ((expected?.alias !== undefined && expected.alias !== (account.alias ?? null)) || (expected?.on !== undefined && expected.on !== account.on)) {
        fail("账号配置已更新", 409);
      }
      const canonicalId = account.accountId;
      const vaultPreimage = account.storage === "vault" ? engine.vault.snapshotProviderPreimage(provider) : undefined;
      let vaultApplied = false, selectorPrimaryCommitted = false;
      let patchedVault: Record<string, unknown> | undefined;
      try {
        updateSelector(engine.dataDir, (s) => {
          assertExpectedLock(s, provider, canonicalId);
          if (expected?.first !== undefined) {
            const head = s.order[provider]?.[0];
            const shown = head && rows.some((a) => a.accountId.toLowerCase() === head.toLowerCase()) ? head : null;
            if ((expected.first?.toLowerCase() ?? null) !== (shown?.toLowerCase() ?? null)) fail("账号顺序已更新", 409);
          }
          if (account.storage === "vault" && (clearAlias || Object.keys(fields).length > 0)) {
            patchedVault = engine.vault.patch(provider, canonicalId, fields, { clearAlias, expected: { alias: expected?.alias, on: expected?.on } }) as unknown as Record<string, unknown>;
            vaultApplied = true;
          }
          if (wantFirst || parsedLocked === true) {
            const baseOrder = s.order[provider] ?? rows.map((a) => a.accountId);
            s.order[provider] = [canonicalId, ...baseOrder.filter((id) => id.toLowerCase() !== canonicalId.toLowerCase())];
          }
          if (parsedLocked === true) s.locked = { ...(s.locked ?? {}), [provider]: canonicalId };
          else if (parsedLocked === false) clearLockedIfMatches(s, provider, canonicalId);
          if (fields.on === false) {
            if (!removed(s, provider, canonicalId)) (s.excluded[provider] ??= []).push(canonicalId);
            clearLockedIfMatches(s, provider, canonicalId);
          }
          if (restoreSelector || fields.on === true) {
            s.excluded[provider] = (s.excluded[provider] ?? []).filter((id) => id.toLowerCase() !== canonicalId.toLowerCase());
          }
        }, { onPrimaryCommitted: () => { selectorPrimaryCommitted = true; } });
      } catch (err) {
        if (vaultApplied && !selectorPrimaryCommitted && vaultPreimage) {
          try { engine.vault.restoreProviderPreimage(provider, vaultPreimage); } catch { fail("选号配置写入失败且账号库回滚未完成，请立即检查账号状态", 500); }
        }
        throw err;
      }
      if (provider === "antigravity" && (fields.on === false || fields.held === true)) {
        engine.deactivateExcludedAgyAccount(canonicalId, fields.on === false ? "账号已停用" : "账号已暂挂");
      }
      const src = patchedVault ?? account;
      return {
        provider, accountId: canonicalId,
        ...(typeof src.alias === "string" && src.alias ? { alias: src.alias } : {}),
        ...(wantFirst ? { preferred: true } : typeof src.preferred === "boolean" ? { preferred: src.preferred } : {}),
        ...(parsedLocked !== undefined ? { locked: parsedLocked } : {}),
        ...(typeof src.on === "boolean" ? { on: src.on } : {}),
        ...(typeof src.held === "boolean" ? { held: src.held } : {}),
        ...(typeof src.plan === "string" && src.plan ? { plan: src.plan } : {}),
        ...(typeof src.subscriptionType === "string" && src.subscriptionType ? { subscriptionType: src.subscriptionType } : {}),
      };
    }

    const parsedFields = accountPatch.parse(parsedFirst === undefined ? patch : { ...patch, preferred: patch.preferred ?? parsedFirst });
    const rows = engine.listAccounts(provider);
    const account = rows.find((a) => a.accountId.toLowerCase() === accountId.toLowerCase());
    if (parsedLocked === true) {
      if (!account) fail("Account not found", 404);
      if (account.held || account.poolRemoved || parsedFields.on === false) fail("停用或移出号池的账号不能锁定", 409);
    }
    const canonicalId = account?.accountId ?? accountId;
    if (expected?.locked !== undefined) assertExpectedLock(readSelector(engine.dataDir), provider, canonicalId);
    const hasVaultPatch = clearAlias || Object.keys(parsedFields).length > 0;
    const isMagpieOnlySelectorPatch =
      account?.storage === "magpie" &&
      !clearAlias &&
      Object.keys(parsedFields).every((k) => k === "on" || k === "preferred") &&
      (parsedFields.preferred !== false || Object.keys(parsedFields).some((k) => k === "on"));
    let result: Record<string, unknown>;
    if (hasVaultPatch && !isMagpieOnlySelectorPatch) {
      result = engine.vault.patch(provider, accountId, parsedFields, {
        clearAlias, expected: expected ? { alias: expected.alias, on: expected.on, first: expected.first } : undefined,
      }) as unknown as Record<string, unknown>;
    } else {
      if (!account) fail("Account not found", 404);
      result = {
        provider,
        accountId: account.accountId,
        ...(parsedFields.on !== undefined ? { on: parsedFields.on } : {}),
        ...(wantFirst ? { preferred: true } : {}),
      };
    }
    if (
      wantFirst ||
      parsedLocked !== undefined ||
      parsedFields.on === false ||
      restoreSelector ||
      (isMagpieOnlySelectorPatch && parsedFields.on === true)
    ) {
      updateSelector(engine.dataDir, (s) => {
        assertExpectedLock(s, provider, canonicalId);
        if (wantFirst || parsedLocked === true) {
          const baseOrder = s.order[provider] ?? rows.map((a) => a.accountId);
          s.order[provider] = [canonicalId, ...baseOrder.filter((id) => id.toLowerCase() !== canonicalId.toLowerCase())];
        }
        if (parsedLocked === false || parsedFields.on === false) clearLockedIfMatches(s, provider, canonicalId);
        if (parsedLocked === true) s.locked = { ...(s.locked ?? {}), [provider]: canonicalId };
        if (isMagpieOnlySelectorPatch && parsedFields.on === false && !removed(s, provider, canonicalId)) (s.excluded[provider] ??= []).push(canonicalId);
        if (restoreSelector || (isMagpieOnlySelectorPatch && parsedFields.on === true)) {
          s.excluded[provider] = (s.excluded[provider] ?? []).filter((a) => a.toLowerCase() !== canonicalId.toLowerCase());
        }
      });
    }
    return parsedLocked !== undefined ? { ...result, locked: parsedLocked } : result;
  }

  async function handleAccountDelete(provider: string, accountId: string, req: IncomingMessage) {
    if (engine.vault.hasAccountAuthOp(provider, accountId)) fail("Account operation in progress", 409);
    if (!Number(req.headers["content-length"] ?? 0) && !req.headers["transfer-encoding"]) fail("彻底删除账号需要通过内核二级落槌票据确认", 428);
    const rawBody = await bodyOf(req);
    if (rawBody.disabledConfirmed === true) fail("彻底删除账号不再允许跳过落槌票据，请携带内核核发票据", 428);
    const approval = z.strictObject({ ticketId: z.uuid(), input: GatewayAccountInputs.delete, target: z.string() }).parse(rawBody);
    if (canonicalAgent(approval.input.agent) !== provider || approval.input.email.toLowerCase() !== accountId.toLowerCase() ||
        req.headers["x-syn-storage-id"] !== engine.storageId || !approval.target.endsWith(" · storageId=" + engine.storageId)) {
      fail("删除票据与目标账号不匹配", 409);
    }
    const releaseDeleteLock = engine.vault.acquireDeleteLock(provider, accountId);
    let result: unknown;
    try {
      const vaultAccount = engine.vault.list().find((a) => a.provider === provider && a.accountId.toLowerCase() === accountId.toLowerCase());
      const listedAccount = engine.listAccounts(provider).find((a) => a.accountId.toLowerCase() === accountId.toLowerCase());
      if (!vaultAccount && !listedAccount) fail("Account not found", 404);
      const canonicalId = vaultAccount?.accountId ?? listedAccount?.accountId ?? accountId;
      const selectorBefore = readSelector(engine.dataDir);
      const poolRemovedSnapshot = Boolean(
        listedAccount?.poolRemoved || listedAccount?.on === false || removed(selectorBefore, provider, canonicalId) || (vaultAccount && vaultAccount.on === false),
      );
      const priorVaultAuth = vaultAccount ? engine.vault.getAccountAuthWithEpoch(provider, canonicalId) : undefined;
      const priorOwnershipPolicy = readRenewalOwnershipStatus(engine.dataDir).policy;
      const hadMagpieOrOther = Boolean(!vaultAccount || listedAccount?.storage === "magpie");

      const env = options.nativeEnv ?? process.env;
      const discoveredKernel = resolveLocalKernelTarget(engine.dataDir, env);
      const kernelBaseUrl = options.kernelBaseUrl?.trim() || env.SYN_KERNEL_URL?.trim() || env.SYN_V2_URL?.trim() ||
        (env.SYN_V2_PORT && Number(env.SYN_V2_PORT) > 0 ? `http://127.0.0.1:${Number(env.SYN_V2_PORT)}` : undefined) ||
        discoveredKernel.baseUrl;
      const tokenCandidateDirs = [discoveredKernel.dataDir, env.SYN_V2_DATA_DIR, dirname(engine.dataDir), engine.dataDir]
        .filter((d): d is string => typeof d === "string" && d.trim().length > 0);
      const kernelAuthToken = options.kernelAuthToken ?? env.SYN_V2_AUTH_TOKEN ?? tokenCandidateDirs.map((d) => readLocalKernelCallerToken(d)).find(Boolean);

      // A guessed port can belong to another installation. Verify and redeem on the same kernel.
      const redeem = (verifyOnly: boolean, poolRemoved?: boolean) => {
        if (!kernelBaseUrl) return fail("无法确认本机 Syn 后台，未删除账号。请检查目标机器的服务连接。", 409);
        return redeemConsumedAccountDeleteViaKernel({
          kernelBaseUrl, token: kernelAuthToken, ticketId: approval.ticketId, input: approval.input,
          target: approval.target, verifyOnly, poolRemoved, fetchImpl: options.fetch,
        });
      };
      if (!options.redeemAccountDelete) await redeem(true);

      updateSelector(engine.dataDir, (s) => {
        if (!removed(s, provider, canonicalId)) (s.excluded[provider] ??= []).push(canonicalId);
        clearLockedIfMatches(s, provider, canonicalId);
      });
      let deleteTombstoneEpoch: number | undefined;
      if (vaultAccount) {
        try {
          const deleted = engine.vault.delete(provider, canonicalId, false, { deferCleanup: true });
          deleteTombstoneEpoch = deleted.tombstoneEpoch;
          result = { ok: deleted.ok };
        } catch (deleteErr) {
          const err = deleteErr as { statusCode?: number; status?: number; message?: string };
          if (err?.statusCode === 404 || err?.status === 404) throw deleteErr;
          updateSelector(engine.dataDir, (s) => { s.order = selectorBefore.order; s.excluded = selectorBefore.excluded; s.locked = selectorBefore.locked; });
          fail("已回滚账号删除，凭据清理失败，请重试：" + redactSecrets(err?.message ?? "未知错误"), err?.statusCode ?? 500);
        }
        engine.invalidate();
      }

      try {
        const poolRemoved = poolRemovedSnapshot || removed(readSelector(engine.dataDir), provider, canonicalId);
        if (options.redeemAccountDelete) {
          await options.redeemAccountDelete({ ...approval, poolRemoved });
        } else {
          await redeem(false, poolRemoved);
        }
      } catch (redeemErr) {
        try {
          if (vaultAccount && priorVaultAuth) engine.vault.upsert(vaultAccount, priorVaultAuth.auth);
          if (priorOwnershipPolicy) saveRenewalOwnershipPolicy(engine.dataDir, priorOwnershipPolicy);
          updateSelector(engine.dataDir, (s) => { s.order = selectorBefore.order; s.excluded = selectorBefore.excluded; s.locked = selectorBefore.locked; });
          engine.invalidate();
        } catch { /* best-effort rollback */ }
        throw redeemErr;
      }

      engine.quotaCache.delete(provider, canonicalId);
      if (provider === "antigravity") {
        deactivateAgyNativeRefreshAccount({
          dataDir: engine.dataDir, accountId: canonicalId,
          newAuthEpoch: Math.max(1, deleteTombstoneEpoch ?? (priorVaultAuth?.authEpoch ?? 0) + 1),
          reason: "账号已删除", allowedRoots: engine.allowedAgyHomeRoots(options.nativeEnv), deleted: true,
        });
      }
      if (provider === "devin") removeManagedDevinHome(engine.dataDir, canonicalId);
      if (provider === "factory") removeManagedFactoryHome(engine.dataDir, canonicalId);
      if (provider === "cursor") removeManagedCursorHome(engine.dataDir, canonicalId);
      const stillListed = hadMagpieOrOther || engine.listAccounts(provider).some((a) => a.accountId.toLowerCase() === canonicalId.toLowerCase());
      if (stillListed) { addTombstone({ dataDir: engine.dataDir }, provider, canonicalId); result ??= { ok: true }; }
      try { removeAccountRenewalOwner(engine.dataDir, provider, canonicalId); } catch { console.warn("账号已删除，续期归属表尚未清理"); }
      engine.invalidate();
      try {
        const otherSource = engine.listAccounts(provider).some((a) => a.accountId.toLowerCase() === canonicalId.toLowerCase());
        updateSelector(engine.dataDir, (s) => {
          const keep = (id: string) => id.toLowerCase() !== canonicalId.toLowerCase();
          if (s.order[provider]) s.order[provider] = s.order[provider].filter(keep);
          if (!otherSource && s.excluded[provider]) s.excluded[provider] = s.excluded[provider].filter(keep);
        });
      } catch { console.warn("账号已删除，选号配置尚未清理"); }
    } finally { releaseDeleteLock(); }
    return result;
  }

  return async function handleAdminRoute(req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<boolean> {
    const resetRoute = /^\/api\/accounts\/codex\/([^/]+)\/reset-credits(\/consume)?$/.exec(path);
    if (resetRoute) {
      const accountId = decodeURIComponent(resetRoute[1]);
      engine.assertAccountAllowed("codex", accountId);
      if (req.method === "GET" && !resetRoute[2]) { json(res, sanitizeAccountOutput(await native.getResetCredits(accountId))); return true; }
      if (req.method === "POST" && resetRoute[2]) {
        await native.consumeResetCredit(accountId, await bodyOf(req), async () => { writeQuota([[await native.collect("codex", accountId)]]); engine.invalidate(); });
        json(res, { ok: true });
        return true;
      }
      fail("Method not allowed", 405);
    }

    if (path === "/api/accounts/discover" && req.method === "GET") {
      const env = options.nativeEnv ?? process.env;
      json(res, sanitizeAccountOutput(discoverLocalCliCredentials({ homeDir: env.HOME, env, vault: engine.vault })));
      return true;
    }
    if (path === "/api/accounts/import" && req.method === "POST") {
      const body = await bodyOf(req);
      assertNotClaudeTeamSource(body);
      const parsed = GatewayAccountInputs.import.parse(body), env = options.nativeEnv ?? process.env;
      const imported = importCredentialFiles({
        provider: parsed.agent, files: parsed.files, accessOnly: parsed.accessOnly, strictCliDirsOnly: true,
        env, vault: engine.vault, dataDir: engine.dataDir, homeDir: env.HOME,
      });
      engine.invalidate();
      for (const item of imported.imported) refreshAccountQuotaAsync(item.provider, item.accountId);
      json(res, sanitizeAccountOutput(imported));
      return true;
    }
    if (path === "/api/accounts/login" && req.method === "POST") {
      const body = await bodyOf(req);
      assertNotClaudeTeamSource(body);
      const parsed = GatewayAccountInputs.login.parse(body);
      const started = await accountLogin.start({
        ...parsed,
        ...(typeof body.callbackUrl === "string" && body.callbackUrl ? { callbackUrl: body.callbackUrl } : {}),
        ...(body.relayCallback === true ? { relayCallback: true } : {}),
      });
      json(res, sanitizeAccountOutput(started));
      return true;
    }

    const loginSession = /^\/api\/accounts\/login\/([a-f0-9-]{36})(\/cancel|\/complete)?$/i.exec(path);
    if (loginSession) {
      if (req.method === "GET" && !loginSession[2]) { json(res, sanitizeAccountOutput(accountLogin.status(loginSession[1]))); return true; }
      if (req.method === "POST" && loginSession[2] === "/cancel") { json(res, sanitizeAccountOutput(accountLogin.cancel(loginSession[1]))); return true; }
      if (req.method === "POST" && loginSession[2] === "/complete") {
        const completeBody = z.strictObject({
          code: z.string().optional(), state: z.string().optional(), relayToken: z.string().optional(),
          error: z.string().optional(), errorDescription: z.string().optional(),
        }).parse(await bodyOf(req));
        json(res, sanitizeAccountOutput(await accountLogin.complete(loginSession[1], completeBody)));
        return true;
      }
    }

    const account = /^\/api\/accounts\/([^/]+)\/([^/]+)$/.exec(path);
    if (account && (req.method === "PATCH" || req.method === "DELETE")) {
      let provider: string, accountId: string;
      try { provider = decodeURIComponent(account[1]); accountId = decodeURIComponent(account[2]); } catch { return fail("Invalid account identifier"); }
      assertNotClaudeTeamSource({ provider, accountId });
      const result = req.method === "PATCH" ? await handleAccountPatch(provider, accountId, await bodyOf(req)) : await handleAccountDelete(provider, accountId, req);
      engine.invalidate();
      json(res, sanitizeAccountOutput(result));
      return true;
    }

    const lease = /^\/api\/leases\/([a-f0-9-]{36})$/i.exec(path);
    if (lease && req.method === "DELETE") { json(res, { ok: engine.vault.revokeLease(lease[1]) }); return true; }
    if (await handleApiKeyProviderAdminRoute({ req, res, path, dataDir: engine.dataDir, readBody: bodyOf, sendJson: json, fetchImpl: options.fetch, storageId: engine.storageId })) return true;

    if (req.method === "GET") {
      if (path === "/api/plugins/status") {
        json(res, GatewayPluginsStatusResponse.parse({
          plugins: plugins.getPluginStatuses()
            .filter((w) => isLegacyPluginSource(w.source))
            .map((w) => ({ ...w, lastError: w.lastError === null ? null : redactSecrets(maskAccountSecrets(w.lastError)) })),
        }));
        return true;
      }
      if (path === "/status") {
        const observe = <T,>(read: () => T): T | undefined => { try { return read(); } catch { return undefined; } };
        let routing: "unavailable" | undefined, sources: string[] = [];
        try { sources = engine.explain(true).routing.lenny.sources.filter((s) => s.enabled).map((s) => s.id); } catch { routing = "unavailable"; }
        const nowMs = Date.now();
        const ownershipStat = statSync(renewalOwnershipPath(engine.dataDir), { throwIfNoEntry: false });
        const ownershipFp = ownershipStat ? `${ownershipStat.mtimeMs}:${ownershipStat.size}` : "0";
        let cachedOwnershipSummary = getCachedOwnershipSummary();
        if (!cachedOwnershipSummary || cachedOwnershipSummary.fingerprint !== ownershipFp || cachedOwnershipSummary.expiresAt <= nowMs) {
          const summary = observe(() => readRenewalOwnershipStatus(engine.dataDir).summary);
          if (summary !== undefined) {
            cachedOwnershipSummary = { fingerprint: ownershipFp, value: summary, expiresAt: nowMs + 5000 };
            setCachedOwnershipSummary(cachedOwnershipSummary);
          }
        }
        const pluginWorkers = observe(() => plugins.getPluginStatuses()
          .filter((w) => isLegacyPluginSource(w.source))
          .reduce((s, w) => {
          if (w.state === "degraded") s.degraded++;
          else if (w.lastOkAt !== null && w.state !== "stopped") s.healthy++;
          s.timeoutCount += w.timeoutCount; s.crashCount += w.crashCount;
          return s;
        }, { healthy: 0, degraded: 0, timeoutCount: 0, crashCount: 0 }));
        const status = {
          ok: true, pluginWorkers, mcpHubUrl: "http://127.0.0.1:" + getMcpPort() + "/mcp/hub",
          port: getMainPort(), mcpPort: getMcpPort(), mcpRunning: isMcpListening(), uptimeMs: nowMs - since,
          backend: "syn-account-gateway", storageId: engine.storageId, selectorMode: engine.selectorMode,
          selectorModeOverride: !!process.env.SYN_GATEWAY_BACKEND, vault: observe(() => engine.vaultStatus()),
          version: getAppVersion(), routing, sources, mcpCount: observe(() => hub.connections().length),
          renewalOwnership: cachedOwnershipSummary?.value,
        };
        if (req.headers.accept?.includes("text/plain") && !req.headers.accept.includes("application/json")) {
          res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("syn-account-gateway OK · " + status.port + " · MCP " + status.mcpPort + "\n");
          return true;
        }
        json(res, status);
        return true;
      }
      if (path === "/api/vault/status") { json(res, engine.vaultStatus()); return true; }
      if (path === "/api/live-feed") {
        await Promise.all(logging);
        const turnIdQuery = url.searchParams.get("turnId")?.trim();
        if (turnIdQuery) {
          const calls = readTurnUsageReceipts(options.stateDir, turnIdQuery);
          const succeededCalls = calls.filter((c) => c.complete === true || (typeof c.status === "number" && c.status >= 200 && c.status < 300 && c.complete !== false)).length;
          const failedCalls = calls.filter((c) => c.complete === false || (typeof c.status === "number" && c.status >= 400)).length;
          json(res, sanitizeAccountOutput({
            turnId: turnIdQuery,
            calls,
            totalCalls: calls.length,
            succeededCalls,
            failedCalls,
            allFailed: calls.length > 0 && succeededCalls === 0 && failedCalls === calls.length,
          }));
          return true;
        }
        const feed = liveFeed(options.configHome, options.stateDir, Date.now(), undefined, engine.codexRoutingIdMap());
        let cached = getCachedLiveFeedPayload();
        if (!cached || cached.eventsRef !== feed.events) {
          cached = { eventsRef: feed.events, json: gatewayRedactionExit.businessJson(sanitizeAccountOutput(feed)) };
          setCachedLiveFeedPayload(cached);
        }
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(cached.json);
        return true;
      }
      if (path === "/api/accounts") {
        res.setHeader("X-Syn-Agy-Native-Refresh", isAgyNativeRefreshEnabled(engine.dataDir, options.nativeEnv) ? "1" : "0");
        const providerFilter = url.searchParams.get("provider") ?? undefined;
        const listed = engine.listAccounts(providerFilter);
        const wireAccounts = listed.map(({ autoSwitchEnabled: _autoSwitchEnabled, ...row }) => row);
        if (providerFilter === "codex") {
          json(res, sanitizeAccountOutput(buildCodexAuthoritativeAccounts(engine, wireAccounts)));
          return true;
        }
        json(res, sanitizeAccountOutput({ accounts: wireAccounts }));
        return true;
      }
      if (path === "/api/native/agy/status") {
        const { exists, state } = readAgyNativeRefreshState(engine.dataDir);
        json(res, sanitizeAccountOutput({ exists, enabled: isAgyNativeRefreshEnabled(engine.dataDir, options.nativeEnv), renewalNote: AGY_NATIVE_REFRESH_NOTE, state }));
        return true;
      }
      if (path === "/api/leases") { json(res, { leases: engine.vault.listActiveLeases() }); return true; }
      if (path === "/api/groups") { json(res, sanitizeAccountOutput({ groups: engine.readGroups() })); return true; }
      if (path === "/v1/magpie/quotas") { json(res, sanitizeAccountOutput(engine.magpieQuotas(url.searchParams.get("kept") === "1"))); return true; }
      if (path === "/api/quotas/cache") { json(res, sanitizeAccountOutput(engine.legacyQuotas(url.searchParams.get("kept") === "1"))); return true; }
      if (path === "/api/renewal-ownership") { json(res, sanitizeAccountOutput(engine.renewalOwnership())); return true; }
      if (path === "/api/capabilities" || path === "/api/models/enabled" || path === "/v1/models") {
        await ensureCapabilitiesDiscovered(url.searchParams.get("refresh") === "1");
      }
      const { routing, quotas, catalogModels, openAiModels, capabilitySnapshot, routes, catalogAvailable } = engine.explain();
      switch (path) {
        case "/api/capabilities": json(res, sanitizeAccountOutput({ snapshot: capabilitySnapshot, contracts: PLUGIN_CONTRACTS })); return true;
        case "/api/routing": json(res, sanitizeAccountOutput({ ...routing, mcpConnections: hub.connections() })); return true;
        case "/api/quotas": json(res, sanitizeAccountOutput(quotas)); return true;
        case "/api/models/enabled": json(res, { snapshotVersion: capabilitySnapshot.snapshotVersion, models: mergeApiKeyCatalogModels(engine.dataDir, catalogModels, catalogAvailable) }); return true;
        case "/v1/models": json(res, { object: "list", snapshot_version: capabilitySnapshot.snapshotVersion, data: mergeApiKeyOpenAiModels(engine.dataDir, openAiModels), route_aliases: [...routes].filter(([, r]) => r.offers.length).map(([id]) => id) }); return true;
        case "/api/sync/export": json(res, createGatewayTargetedPayload(exportBundle(engine, hub), "sync-export")); return true;
      }
      return false;
    }

    if (req.method === "PUT" && path === "/api/renewal-ownership") {
      const body = await bodyOf(req);
      assertNotClaudeTeamSource(body);
      const defaults = DefaultOwnerInput.safeParse(body);
      if (defaults.success) {
        const result = setDefaultRenewalOwner(engine.dataDir, defaults.data.defaultOwner);
        engine.invalidate();
        json(res, sanitizeAccountOutput(result));
        return true;
      }
      const entry = AccountOwnerInput.safeParse(body);
      if (!entry.success) fail("续期归属配置无效，只允许单条账号归属或合法默认归属", 409);
      if (entry.data.owner === "syn-gateway") assertSynRenewalProvider(entry.data.provider);
      const { provider, accountId, owner } = entry.data;
      if (engine.vault.hasAccountAuthOp(provider, accountId)) fail("Account renewal still in progress", 409);
      if (owner === "syn-gateway") {
        const auth = engine.vault.getAuth(provider, accountId);
        if (auth && engine.vault.owner(provider, accountId) === "magpie" && !canResumeMigrationOwnership({ ...migrationPaths, provider, accountId })) {
          fail("Use the single-account cutover before transferring renewal from Magpie", 409);
        }
      }
      const result = setAccountRenewalOwner(engine.dataDir, entry.data);
      engine.invalidate();
      json(res, sanitizeAccountOutput(result));
      return true;
    }

    if (req.method !== "POST") return false;

    if (path === "/api/capabilities/discover") {
      const discovered = await ensureCapabilitiesDiscovered(true);
      const snap = engine.explain();
      json(res, sanitizeAccountOutput({
        ok: true, snapshotVersion: snap.capabilitySnapshot.snapshotVersion, discoveredSlots: discovered.discoveredSlots,
        errors: discovered.errors.map((e) => ({ source: e.source, accountKey: publicField(maskAccountSecrets(e.accountKey)) ?? "unknown", error: "插件目录拉取失败" })),
        contracts: PLUGIN_CONTRACTS,
      }));
      return true;
    }

    if (path === "/api/plugins/usage/collect") {
      const input = await optionalBody(req);
      if (Array.isArray(input.sources)) for (const source of input.sources) assertNotClaudeTeamSource({ source });
      const body = GatewayPluginCollectRequest.parse(input);
      for (const source of body.sources ?? []) assertSynRenewalProvider(source);
      const sources: readonly (typeof SYN_RENEWABLE_PROVIDERS)[number][] = body.sources
        ? [...new Set(z.array(z.enum(SYN_RENEWABLE_PROVIDERS)).parse(body.sources))]
        : SYN_RENEWABLE_PROVIDERS;
      if (body.accountId) engine.assertAccountAllowed(sources[0], body.accountId);
      const pluginSources = sources.filter((source): source is Source => !isNativeProvider(source));
      const nativeSources = sources.filter(isNativeProvider);
      const accounts = nativeSources.length ? engine.vault.list() : [];
      const selector = readSelector(engine.dataDir);
      const [pluginResults, nativeResults] = await Promise.all([
        pluginSources.length
          ? (
              await Promise.all(
                pluginSources.map(async (source) => {
                  const start = Date.now();
                  try {
                    return await plugins.collectAllUsage([source], body.accountId, true);
                  } catch (error) {
                    if (error instanceof RedlineBlockedError) throw error;
                    const rawMsg = error instanceof Error ? error.message : String(error ?? "Plugin quota collection failed");
                    const timedOut = (error as Row)?.statusCode === 504;
                    const safeErr = sanitizeQuotaLastError(rawMsg, timedOut ? "插件调用超时" : "Plugin quota collection failed");
                    return [{ source, accountId: body.accountId, ok: false, durationMs: Date.now() - start, timedOut: timedOut || undefined, error: safeErr }];
                  }
                }),
              )
            ).flat()
          : [],
        Promise.all(nativeSources.flatMap((source) => {
          const ids = body.accountId ? [body.accountId] : accounts.filter((a) => a.provider === source && a.on !== false && !a.held && !removed(selector, source, a.accountId)).map((a) => a.accountId);
          return ids.map(async (accountId) => {
            const start = Date.now();
            try {
              const entry = await native.collect(source, accountId);
              return { source, accountId: entry.accountId ?? undefined, ok: true, durationMs: Date.now() - start, entries: [entry] };
            } catch (error) {
              if (error instanceof RedlineBlockedError) throw error;
              const rawMsg = error instanceof Error ? error.message : "Native quota collection failed";
              const timedOut = (error as Row)?.statusCode === 504;
              const safeErr = sanitizeQuotaLastError(rawMsg, timedOut ? "插件调用超时" : "Native quota collection failed");
              return { source, accountId, ok: false, durationMs: Date.now() - start, entries: [failedQuotaEntry(source, accountId, timedOut, safeErr)], timedOut: timedOut || undefined, error: safeErr };
            }
          });
        })),
      ]);
      type UsageResult = Omit<(typeof pluginResults)[number], "source"> & { source: string; entries: QuotaEntry[] };
      const results = sources.flatMap<UsageResult>((source) =>
        isNativeProvider(source)
          ? nativeResults.filter((r) => r.source === source)
          : pluginResults.filter((r) => r.source === source).map((r) => {
              if (r.ok && r.data) {
                try {
                  return { ...r, entries: normalizePluginQuota(r.source, r.data, r.accountId) };
                } catch (error) {
                  if (error instanceof RedlineBlockedError) throw error;
                  const rawMsg = error instanceof Error ? error.message : String(error ?? "Plugin quota normalization failed");
                  const safeErr = sanitizeQuotaLastError(rawMsg, "Plugin quota normalization failed");
                  return {
                    ...r,
                    ok: false,
                    error: safeErr,
                    entries: r.accountId ? [failedQuotaEntry(r.source, r.accountId, false, safeErr)] : [],
                  };
                }
              }
              const safeErr = r.error !== undefined ? sanitizeQuotaLastError(r.error, r.timedOut ? "插件调用超时" : "Plugin quota collection failed") : undefined;
              return {
                ...r,
                ...(safeErr !== undefined ? { error: safeErr } : {}),
                entries: !r.ok && r.accountId ? [failedQuotaEntry(r.source, r.accountId, Boolean(r.timedOut), safeErr)] : [],
              };
            }),
      );
      const { state, wrote, byResult } = writeQuota(results.map((r) => r.entries));
      json(res, GatewayPluginUsageCollectResponse.parse({
        quotaRevision: state.revision,
        results: results.map(({ data, error, accountId, entries: _entries, ...result }, index) => ({
          ...result,
          accountId: accountId && maskAccountSecrets(accountId) === accountId && GatewayNativeIdentity.shape.accountId.safeParse(accountId).success ? accountId : undefined,
          wrote: byResult[index].some((entry) => wrote.has(accountKey(entry.provider, entry.accountId ?? ""))),
          error: error === undefined ? undefined : result.timedOut ? "插件调用超时" : sanitizeQuotaLastError(error, "quota_collection_failed"),
          data: data && Object.fromEntries(Object.entries(data).filter(([, v]) => typeof v === "number" && Number.isFinite(v)).map(([k, v]) => [maskAccountSecrets(k), v])),
        })),
      }));
      return true;
    }

    if (path === "/api/groups/sync") {
      const input = await optionalBody(req);
      json(res, !Object.keys(input).length ? engine.syncGroups() : engine.replaceGroups(z.strictObject({ groups: z.array(z.unknown()) }).parse(input).groups));
      return true;
    }

    if (![
      "/api/accounts/migrate", "/api/accounts/migrate/rollback", "/api/accounts/migrate/verify", "/api/leases",
      "/api/native/agy/prepare-home", "/api/native/agy/sync-access", "/api/native/devin/prepare-home",
      "/api/native/factory/prepare-home", "/api/native/cursor/prepare-home",
      "/api/sync/apply", "/api/sync/undo",
      "/api/routing/order", "/api/routing/strategy", "/api/routing/lenny/cooldown", "/api/routing/lenny/uncooldown", "/api/models",
    ].includes(path)) return false;

    const body = await bodyOf(req);
    assertNotClaudeTeamSource(body);

    if (["/api/accounts/migrate", "/api/accounts/migrate/rollback", "/api/accounts/migrate/verify"].includes(path)) {
      if (path.endsWith("/verify")) { json(res, sanitizeAccountOutput(verifyAccountMigration({ ...migrationPaths, ...GatewayNativeIdentity.parse(body) }, engine.vault))); return true; }
      if (!path.endsWith("/rollback")) { assertMagpieStopped(body); assertSynRenewalProvider(body.provider); }
      engine.assertAccountAllowed(body.provider, body.accountId, body);
      const task = path.endsWith("/rollback")
        ? rollbackAccountMigration({ ...migrationPaths, ...magpieRollbackInput.parse(body) }, engine.vault)
        : migrateAccountFromMagpie({ ...migrationPaths, onLog: options.onLog, ...magpieMigrationInput.parse(body) }, engine.vault);
      cutovers.add(task);
      try {
        const result = await task;
        engine.invalidate();
        json(res, sanitizeAccountOutput(result));
        return true;
      } finally { cutovers.delete(task); }
    }

    if (path === "/api/leases") {
      const request = GatewayLeaseRequest.parse(body);
      if (removed(readSelector(engine.dataDir), request.provider, request.accountId)) fail("Account is excluded", 409);
      engine.assertAccountAllowed(request.provider, request.accountId);
      const { access, idToken, ...leaseOut } = await engine.vault.issueLease(request);
      if (res.destroyed) return true;
      json(res, createGatewayTargetedPayload({ ...sanitizeAccountOutput(leaseOut), access, idToken }, `lease:${request.provider}`), 201);
      return true;
    }

    if (path === "/api/native/devin/prepare-home") {
      const request = GatewayDevinPrepareHomeRequest.parse(body);
      engine.assertAccountAllowed("devin", request.accountId);
      const prepared = prepareManagedDevinHome({ dataDir: engine.dataDir, configHome: options.configHome, vault: engine.vault, accountId: request.accountId });
      json(res, sanitizeAccountOutput(prepared), 200);
      return true;
    }

    if (path === "/api/native/factory/prepare-home") {
      const request = GatewayFactoryPrepareHomeRequest.parse(body);
      engine.assertAccountAllowed("factory", request.accountId);
      if (engine.vault.owner("factory", request.accountId) === "syn-gateway") {
        await native.renew("factory", request.accountId);
      }
      const prepared = prepareManagedFactoryHome({ dataDir: engine.dataDir, vault: engine.vault, accountId: request.accountId });
      json(res, sanitizeAccountOutput(prepared), 200);
      return true;
    }

    if (path === "/api/native/cursor/prepare-home") {
      const request = GatewayCursorPrepareHomeRequest.parse(body);
      engine.assertAccountAllowed("cursor", request.accountId);
      const prepared = prepareManagedCursorHome({ dataDir: engine.dataDir, vault: engine.vault, accountId: request.accountId });
      json(res, sanitizeAccountOutput(prepared), 200);
      return true;
    }

    if (path === "/api/native/agy/prepare-home") {
      if (body.provider !== undefined && body.provider !== "antigravity") fail("Only antigravity supports native home preparation", 403);
      const request = GatewayAgyPrepareHomeRequest.parse(body);
      engine.assertAccountAllowed("antigravity", request.accountId);
      if (!isAgyNativeRefreshEnabled(engine.dataDir, options.nativeEnv)) fail("Antigravity native refresh is disabled", 409);
      const env = options.nativeEnv ?? process.env;
      const prepared = prepareManagedAgyHome({
        dataDir: engine.dataDir, accountId: request.accountId, homeDir: request.homeDir, runHomeDir: request.runHomeDir,
        allowedRoots: engine.allowedAgyHomeRoots(options.nativeEnv),
        oauthClient: resolveAgyOAuthClient(options.stateDir, options.lennyHome, env),
        tokenUri: env.SYN_AGY_OAUTH_URL ?? "https://oauth2.googleapis.com/token",
        verifyLiveAccount: () => {
          if (removed(readSelector(engine.dataDir), "antigravity", request.accountId)) fail("Account is excluded", 409);
          const snap = engine.vault.getAccountAuthWithEpoch("antigravity", request.accountId);
          if (!snap) fail("Unknown vault account", 404);
          if (snap.metadata.on === false || snap.metadata.held || engine.vault.owner("antigravity", snap.metadata.accountId) !== "syn-gateway") fail("Account is disabled, held or not owned by Syn Gateway", 409);
          const refresh = authString(snap.auth.refresh);
          if (!refresh) fail("Antigravity account has no refresh grant", 409);
          const expMs = authExpiry(snap.auth, "antigravity");
          return {
            accountId: snap.metadata.accountId, authEpoch: snap.authEpoch, access: authString(snap.auth.access),
            refresh, idToken: authString(snap.auth.idToken),
            expiresMs: Number.isFinite(expMs) && expMs > 0 ? expMs : undefined,
            project: publicAccountText(snap.auth.project) ?? DEFAULT_AGY_PROJECT,
          };
        },
      });
      if (prepared.syncedDiskAccess) {
        try { engine.vault.syncAgyNativeAccess(prepared.accountId, prepared.authEpoch, prepared.grantFingerprint, prepared.syncedDiskAccess.access, prepared.syncedDiskAccess.expiresMs, env); } catch { /* stale disk sync ignored */ }
      }
      engine.invalidate();
      json(res, sanitizeAccountOutput(GatewayAgyPrepareHomeResponse.parse({
        ok: true, provider: "antigravity", accountId: prepared.accountId, mode: "native-refresh",
        homeDir: prepared.homeDir, authEpoch: prepared.authEpoch, grantFingerprint: prepared.grantFingerprint,
        expiryTimestamp: prepared.expiryTimestamp, project: prepared.project,
      })), 200);
      return true;
    }

    if (path === "/api/native/agy/sync-access") {
      if (body.provider !== undefined && body.provider !== "antigravity") fail("Only antigravity supports native access sync", 403);
      const request = GatewayAgySyncAccessRequest.parse(body);
      engine.assertAccountAllowed("antigravity", request.accountId);
      const snap = engine.vault.getAccountAuthWithEpoch("antigravity", request.accountId);
      const refresh = snap ? authString(snap.auth.refresh) : undefined;
      if (!snap || !refresh || snap.authEpoch !== request.authEpoch || computeAgyGrantFingerprint(request.accountId, refresh) !== request.grantFingerprint) fail("Stale native access sync generation", 409);
      const updated = engine.vault.syncAgyFromManagedHome(request.accountId, options.nativeEnv ?? process.env);
      const current = engine.vault.getAccountAuthWithEpoch("antigravity", request.accountId);
      if (updated) engine.invalidate();
      json(res, GatewayAgySyncAccessResponse.parse({ ok: true, authEpoch: current?.authEpoch ?? request.authEpoch, updated }));
      return true;
    }

    if (path === "/api/sync/apply") {
      if (!Object.hasOwn(body, "bundle")) { json(res, syncUndo.apply(body)); return true; }
      const { bundle, storageId } = z.strictObject({ bundle: z.unknown(), storageId: z.uuid() }).parse(body);
      if (storageId !== engine.storageId) fail("Account gateway storage changed", 409);
      json(res, syncUndo.apply(bundle));
      return true;
    }
    if (path === "/api/sync/undo") {
      const { undoId, storageId } = z.strictObject({ undoId: z.uuid(), storageId: z.uuid() }).parse(body);
      if (storageId !== engine.storageId) fail("Account gateway storage changed", 409);
      json(res, syncUndo.undo(undoId));
      return true;
    }
    if (path === "/api/routing/lenny/cooldown") {
      const reqBody = ReportLennyCooldownRequestSchema.parse(body);
      engine.assertAccountAllowed(reqBody.source, reqBody.accountId);
      engine.circuitBreaker.reportCooldown(reqBody);
      engine.invalidate();
      json(res, sanitizeAccountOutput({
        ok: true,
        lennyCooldowns: engine.circuitBreaker.listActiveCooldowns(),
        ...(engine.state.lennyChannelOrder ? { lennyChannelOrder: engine.state.lennyChannelOrder } : {}),
        ...(engine.state.lennyPausedSources ? { lennyPausedSources: engine.state.lennyPausedSources } : {}),
      }));
      return true;
    }
    if (path === "/api/routing/lenny/uncooldown") {
      const reqBody = ClearLennyCooldownRequestSchema.parse(body);
      if (reqBody.source) engine.assertAccountAllowed(reqBody.source, reqBody.accountId);
      engine.circuitBreaker.clearCooldown(reqBody);
      engine.invalidate();
      json(res, sanitizeAccountOutput({
        ok: true,
        lennyCooldowns: engine.circuitBreaker.listActiveCooldowns(),
        ...(engine.state.lennyChannelOrder ? { lennyChannelOrder: engine.state.lennyChannelOrder } : {}),
        ...(engine.state.lennyPausedSources ? { lennyPausedSources: engine.state.lennyPausedSources } : {}),
      }));
      return true;
    }
    if (path === "/api/routing/strategy") {
      const parsed = SetRoutingStrategyRequest.parse(body);
      if (parsed.vendorAutoSwitch) {
        for (const provider of Object.keys(parsed.vendorAutoSwitch)) {
          assertNotClaudeTeamSource({ provider });
        }
      }
      if (parsed.accountAutoSwitch) {
        assertNotClaudeTeamSource({
          provider: canonicalAgent(parsed.accountAutoSwitch.provider),
          accountId: parsed.accountAutoSwitch.account,
        });
      }
      json(res, engine.write(path, body));
      return true;
    }
    if (["/api/routing/order", "/api/models"].includes(path)) { json(res, engine.write(path, body)); return true; }
    return false;
  };
}
