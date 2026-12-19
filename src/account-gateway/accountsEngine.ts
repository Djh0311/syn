import { createHash, randomUUID } from "node:crypto";
import { detectSelector } from "../adapters/external-bridges/lennyMigrationBridge";
import { filterTombstoned, readTombstones } from "../adapters/legacy-magpie/tombstones";
import { CONFLICT_ERROR_CODES } from "../shared/errorEnvelope";
import { protectedDirectory, readProtectedFile } from "../infra/secretStore";
import { AccountVault, accountKey, rosterRow, publicText, publicAccountText, isNativeProvider, type AccountMetadata } from "./accountVault";
import {
  AGY_NATIVE_REFRESH_NOTE,
  collectAllowedAgyHomeRoots,
  getAgyNativeRefreshAccount,
  isAgyNativeRefreshEnabled,
} from "./agyNativeRefresh";
import { QuotaCache } from "./quotaCache";
import { accountCutoverPhase } from "./magpieCutover";
import { atomicWriteSync, withSyncLock } from "./mcpVault";
import { liveFeed } from "../adapters/legacy-magpie/liveFeed";
import { loadGatewayRuntimeSettings as loadRuntimeSettings } from "../infra/gateway/runtimeSettings";
import { canonicalAgent, selectorInstalled, readSelector, removed, updateSelector, lockedAccount, isAccountLocked, isAccountAutoSwitchExcluded, setVendorAutoSwitchInSelector, setAccountAutoSwitchInSelector } from "../infra/gateway/selector";
import { RedlineBlockedError, guardAccount, assertNotClaudeTeamSource } from "../infra/gateway/redlineGate";
import fs from "node:fs";
import os from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
  GatewayRoutingResponse,
  GatewayQuotasResponse,
  SetAccountOrderRequest,
  SetRoutingStrategyRequest,
  UpdateModelsRequest,
} from "../shared/protocol";
import { atomic, fail, isRow, rowsOf, type Row } from "../infra/gateway/storage";
import {
  annotateModelCatalog,
  annotateQuotas,
  annotateRouting,
  AGY_CODEX_STRATEGIES,
} from "../infra/gateway/ssot";
import {
  cachedAccounts,
  quotaSources,
  LENNY_SOURCES,
} from "../infra/gateway/quotas";
import {
  catalogModel,
  groupRow,
  prefs,
  safeGroup,
  type State,
} from "../infra/gateway/preferences";
import { isDeprecatedLennySource } from "../shared/gatewayVaultProtocol";
import type { CapabilityOffer, CapabilitySource } from "../shared/protocol";
import {
  CapabilityCatalog,
  buildWeakAnnotationIndex,
  projectExecutableCatalog,
} from "./capabilityCatalog";
import { engineView, picked, type Model } from "../infra/gateway/routing";
import {
  assertProgramCanRenew, loadRenewalOwnershipPolicy, readRenewalOwnershipStatus,
  resolveAccountRenewalOwner, RenewalAccountIdentity, RenewalPolicyError, SYN_RENEWABLE_PROVIDERS,
} from "../shared/renewalOwnership";
import { evaluateCandidateEligibility } from "../shared/contracts/lenny";
import { LennyCircuitBreaker } from "./lenny/circuitBreaker";
import { enrichLennyCatalogAndOpenAiModels } from "./lenny/modelMetadata";
import { Router, candidateSlotKey } from "./router";
import { metadata, type Shape } from "./metadata";
import { readLocalCodexModelsCache } from "./nativeAdapters";

export { catalogModel, groupRow, prefs, safeGroup, type State };
const providerShape = {
  id: true,
  off: true,
  accountOrder: true,
  routing: true,
  noModels: true,
  models: { id: true, $scalar: true },
  accounts: { accountId: true, alias: true, first: true, held: true, on: true, lapsed: true, plan:true, subscriptionType:true },
  cost: true,
  free: true,
} as const;
const quotaShape: Shape = {
  "*": {
    at: true,
    readAt: true,
    quota: {
      user: true,
      plan: true,
      readAt: true,
      windows: {
        pool: true,
        family: true,
        name: true,
        used: true,
        remainingPct: true,
        left: true,
        resetsAt: true,
        scope: true,
      },
    },
  },
};
const groupShape = { id: true, family: true, members: true, routing: true, strategy: true, affinity: true } as const;
const catalogShape = {
  groups: groupShape,
  models: {
    id: true,
    key: true,
    name: true,
    vendor: true,
    levels: true,
    routes: { "*": true },
    default: true,
    defaultEffort: true,
    context: true,
    output: true,
    sources: { provider: true, id: true, levels: true, free: true, cost: true },
  },
} as const;
export interface Paths {
  stateDir: string;
  dataDir?: string;
  accountStrategyPath?: string;
  configHome: string;
  lennyHome: string;
  discoveryTtlMs?: number;
  negativeTtlMs?: number;
  nativeEnv?: NodeJS.ProcessEnv;
}
export class AccountsEngine {
  private stateFile: string;
  readonly vault: AccountVault;
  readonly quotaCache: QuotaCache;
  readonly capabilityCatalog: CapabilityCatalog;
  readonly circuitBreaker = new LennyCircuitBreaker();
  readonly router = new Router();
  readonly storageId: string;
  private extraSlotsProvider?: (source: CapabilitySource) => string[];
  state: State;
  private cache?: {
    selectorRevision: string;
    ownMode: boolean;
    fingerprint: string;
    until: number;
    value: ReturnType<AccountsEngine["snapshot"]>;
  };
  private cachedVaultStatus?: {
    fingerprint: string;
    value: {
      backend: string;
      accountCount: number;
      synOwnedCount: number;
      activeLeaseCount: number;
      quotaRevision: number;
    };
  };
  private cachedCodexRoutingIdMap?: {
    fingerprint: string;
    value: Map<string, string>;
  };
  constructor(readonly paths: Paths, renew?: (provider: string, accountId: string, leadMs: number) => Promise<void>) {
    this.vault = new AccountVault({ stateDir: paths.stateDir, dataDir: this.dataDir }, renew);
    this.vault.setAllowedAgyHomeRoots(this.allowedAgyHomeRoots());
    this.quotaCache = new QuotaCache(paths.stateDir);
    this.capabilityCatalog = new CapabilityCatalog({
      discoveryTtlMs: paths.discoveryTtlMs,
      negativeTtlMs: paths.negativeTtlMs,
    });
    const file = join(paths.stateDir, "storage-id.json");
    this.storageId = withSyncLock(file + ".lock", () => {
      const raw = readProtectedFile(file);
      if (raw) return z.uuid().parse(JSON.parse(raw.toString()).storageId);
      const storageId = randomUUID();
      atomicWriteSync(file, JSON.stringify({ storageId }));
      return storageId;
    });
    this.stateFile = join(paths.stateDir, "state.json");
    this.state = fs.existsSync(this.stateFile)
      ? prefs.parse(metadata(paths.stateDir, "state.json", {
          catalog: catalogShape.models, accountOrder: { "*": true }, routing: { "*": true }, affinity: true, affinityConfigured: true,
          disabledModels: { "*": true }, lennyChannelOrder: true, lennyPausedSources: true, revision: true,
        }))
      : { accountOrder: {}, routing: {}, affinity: "", disabledModels: {}, revision: 0 };
  }
  get selectorMode() { return process.env.SYN_GATEWAY_BACKEND ?? loadRuntimeSettings(this.dataDir).gatewayBackend ?? "magpie"; }
  private get ownMode() { return this.selectorMode === "own"; }
  private providersRoutingDigest() {
    const legacy = metadata(this.paths.configHome, "providers.json", {
      providers: { id: true, routing: true },
      groups: { id: true, family: true, members: true, routing: true, affinity: true },
    });
    const provs = rowsOf(legacy?.providers)
      .map((p) => [String(p.id ?? ""), String(p.routing ?? "")])
      .sort((a, b) => a[0].localeCompare(b[0]));
    const grps = rowsOf(legacy?.groups)
      .filter((g) => g.family === "lenny" && Array.isArray(g.members) && g.members.length >= 2)
      .map((g) => [String(g.id ?? ""), String(g.routing ?? ""), String(g.affinity ?? "")])
      .sort((a, b) => a[0].localeCompare(b[0]));
    return createHash("sha256").update(JSON.stringify({ provs, grps })).digest("hex").slice(0, 10);
  }
  private routingRevision(updatedAt: string) {
    const base = updatedAt ? this.state.revision + "/" + updatedAt : String(this.state.revision);
    return this.ownMode ? base : base + "~" + this.providersRoutingDigest();
  }
  get dataDir() {
    const stateDir = resolve(this.paths.stateDir);
    return this.paths.dataDir ?? (basename(stateDir) === "account-gateway" ? dirname(stateDir) : stateDir);
  }
  allowedAgyHomeRoots(nativeEnv?: NodeJS.ProcessEnv) {
    return collectAllowedAgyHomeRoots({
      dataDir: this.dataDir,
      configHome: this.paths.configHome,
      lennyHome: this.paths.lennyHome,
      nativeEnv,
    });
  }
  deactivateExcludedAgyAccount(accountId: string, reason: string) {
    this.assertAccountAllowed("antigravity", accountId);
    this.vault.deactivateAgyPoolAccount(accountId, reason);
    this.invalidate();
  }
  readGroups() {
    const own = metadata(this.paths.stateDir, "groups.json", { groups: groupShape });
    const legacy = () => metadata(this.paths.configHome, "providers.json", { groups: groupShape });
    return rowsOf((own ?? legacy())?.groups).flatMap(row => {
      try { return safeGroup(row); }
      catch (error) { if (error instanceof RedlineBlockedError) return []; throw error; }
    });
  }
  replaceGroups(groups: unknown) {
    const parsedRows = z.array(groupRow).parse(groups);
    if (new Set(parsedRows.map(g => g.id)).size !== parsedRows.length) fail("Duplicate group");
    const rows = parsedRows.flatMap(row => {
      try { return safeGroup(row); }
      catch (error) { if (error instanceof RedlineBlockedError) return []; throw error; }
    });
    withSyncLock(join(this.paths.stateDir, "groups.json.lock"), () => {
      atomicWriteSync(join(this.paths.stateDir, "groups.json"), JSON.stringify({ groups: rows }));
    });
    this.invalidate();
    return { groups: rows };
  }
  syncGroups() {
    const legacy = metadata(this.paths.configHome, "providers.json", { groups: groupShape });
    return this.replaceGroups(rowsOf(legacy?.groups).flatMap(row => {
      try { return safeGroup(row); }
      catch (error) { if (error instanceof RedlineBlockedError) return []; throw error; }
    }));
  }
  setExternalAccountsProvider(fn: (source: CapabilitySource) => string[]) {
    this.extraSlotsProvider = fn;
    this.invalidate();
  }
  portableRoster() {
    const dir = join(this.paths.stateDir, "accounts");
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return [];
    protectedDirectory(dir);
    const bytes = readProtectedFile(join(dir, "synced-roster.json"));
    return rowsOf(bytes && JSON.parse(bytes.toString())).flatMap(row => {
      if (isDeprecatedLennySource(row?.provider)) return [];
      const parsed = rosterRow.safeParse(row);
      if (!parsed.success) return [];
      guardAccount(row.provider, row.accountId, row);
      return [parsed.data];
    });
  }
  syncRoster() {
    const rows = [...this.portableRoster(), ...this.vault.list().filter(r => !isDeprecatedLennySource(r.provider))];
    return [...new Map(rows.map(row => [accountKey(row.provider, row.accountId), row])).values()];
  }
  replacePortableRoster(rows: AccountMetadata[], restoreVault?: AccountMetadata[]) {
    const cleanRows = rows.filter(r => !isDeprecatedLennySource(r.provider));
    const parsed = z.array(rosterRow).parse(cleanRows);
    parsed.forEach(a => guardAccount(a.provider, a.accountId, a));
    this.vault.applyRoster((restoreVault ?? parsed).filter(r => !isDeprecatedLennySource(r.provider)), restoreVault !== undefined);
    protectedDirectory(join(this.paths.stateDir, "accounts"));
    atomicWriteSync(join(this.paths.stateDir, "accounts/synced-roster.json"), JSON.stringify(parsed));
    this.invalidate();
  }
  listAccounts(filter?: string) {
    if (filter !== undefined) {
      guardAccount(filter);
      if (isDeprecatedLennySource(filter)) return [];
    }
    const vault = new Set(this.vault.list().filter(a => !isDeprecatedLennySource(a.provider)).map(a => accountKey(a.provider, a.accountId)));
    const selector = readSelector(this.dataDir);
    const policy = readRenewalOwnershipStatus(this.dataDir).policy;
    return this.explain().accounts.flatMap(a => {
      if (isDeprecatedLennySource(a.agent)) return [];
      if (filter !== undefined && a.agent !== filter) return [];
      const fields = rosterRow.safeParse({ provider: a.agent, accountId: a.user, alias: a.alias, preferred: a.first,
        on: a.vaultOn ?? a.on, held: a.held, plan: a.plan, subscriptionType: a.subscriptionType });
      if (!fields.success) return [];
      const { provider, accountId } = fields.data;
      const local = vault.has(accountKey(provider, accountId));
      const native = isNativeProvider(provider);
      const nativeAuth = native && local ? this.vault.getAuth(provider, accountId) : undefined;
      const project = provider === "antigravity" ? publicAccountText(nativeAuth?.project) : undefined;
      const cutoverPhase = accountCutoverPhase({ ...this.paths, dataDir: this.dataDir, provider, accountId });
      const agyRecord = provider === "antigravity" && local ? getAgyNativeRefreshAccount(this.dataDir, accountId) : undefined;
      const agyActive = Boolean(agyRecord && isAgyNativeRefreshEnabled(this.dataDir) && agyRecord.nativeRefresh && !agyRecord.needsReauth);
      const agyFields = agyRecord
        ? {
            nativeRefresh: agyActive,
            ...(agyRecord.needsReauth ? { needsReauth: true } : {}),
            ...(agyRecord.needsReauth
              ? { renewalNote: agyRecord.statusNote }
              : agyActive
                ? { renewalNote: AGY_NATIVE_REFRESH_NOTE }
                : {}),
          }
        : {};
      return [{ ...fields.data, ...(cutoverPhase ? { cutoverPhase } : {}), ...(native ? { first: selector.order[provider]?.[0]?.toLowerCase() === accountId.toLowerCase(), preferred: selector.order[provider]?.[0]?.toLowerCase() === accountId.toLowerCase(),
        held: !!fields.data.held, on: fields.data.on !== false, project, models: a.models ?? [] } : {}),
        ...(provider === "codex" && { routingId: publicAccountText(nativeAuth?.routingId), routingHome: publicAccountText(nativeAuth?.routingHome) }),
        ...agyFields,
        ...(agyRecord?.needsReauth || a.needsReauth || a.authState === "expired"
          ? { needsReauth: true }
          : {}),
        storage: local ? "vault" : "magpie",
        ...(isAccountLocked(selector, provider, accountId) ? { locked: true } : {}),
        poolRemoved: removed(selector, provider, accountId) || (local && fields.data.on === false),
        autoSwitchEnabled: !isAccountAutoSwitchExcluded(selector, provider, accountId),
        renewalOwner: policy ? resolveAccountRenewalOwner(policy, provider, accountId).owner : null }];
    });
  }
  codexRoutingIdMap(): Map<string, string> {
    const statTag = (file: string) => {
      const st = fs.statSync(file, { throwIfNoEntry: false });
      return st ? `${st.mtimeMs}:${st.size}` : "0";
    };
    const fp = `${statTag(join(this.paths.stateDir, "accounts", "vault.json"))}|${statTag(join(this.paths.stateDir, "accounts", "vault.enc"))}`;
    if (this.cachedCodexRoutingIdMap && this.cachedCodexRoutingIdMap.fingerprint === fp) {
      return this.cachedCodexRoutingIdMap.value;
    }
    const map = new Map<string, string>();
    for (const entry of this.vault.list()) {
      if (entry.provider !== "codex") continue;
      const auth = this.vault.getAuth("codex", entry.accountId);
      const rid = publicAccountText(auth?.routingId);
      if (rid) map.set(rid, entry.accountId);
      const home = publicAccountText(auth?.routingHome);
      if (home) {
        const base = basename(home);
        if (/^[a-f0-9]{16}$/i.test(base) && !map.has(base)) map.set(base, entry.accountId);
      }
    }
    this.cachedCodexRoutingIdMap = { fingerprint: fp, value: map };
    return map;
  }
  private snapshotFingerprint(): string {
    const statTag = (file: string) => {
      const st = fs.statSync(file, { throwIfNoEntry: false });
      return st ? `${st.mtimeMs}:${st.size}` : "0";
    };
    return [
      statTag(join(this.paths.configHome, "providers.json")),
      statTag(join(this.paths.configHome, "logins.json")),
      statTag(join(this.paths.configHome, "quotas.json")),
      statTag(join(this.paths.stateDir, "quotas-cache.json")),
      String(this.quotaCache.currentRevision()),
      statTag(join(this.paths.stateDir, "accounts", "vault.json")),
      statTag(join(this.paths.stateDir, "accounts", "vault.enc")),
      statTag(join(this.dataDir, "modules", "account-gateway", "selector-overrides.json")),
      statTag(join(this.dataDir, "modules", "account-gateway", "agy-native-refresh.json")),
      statTag(join(this.dataDir, "settings.json")),
      statTag(this.stateFile),
    ].join("|");
  }
  vaultStatus() {
    const fp = this.snapshotFingerprint();
    const activeLeaseCount = this.vault.listActiveLeases().length;
    const quotaRevision = this.quotaCache.read().revision;
    if (this.cachedVaultStatus && this.cachedVaultStatus.fingerprint === fp) {
      return {
        ...this.cachedVaultStatus.value,
        activeLeaseCount,
        quotaRevision,
      };
    }
    const rows = this.vault.list().filter(a => !isDeprecatedLennySource(a.provider));
    const policy = readRenewalOwnershipStatus(this.dataDir).policy;
    const { backend } = this.vault.describeSecretBackend();
    const value = {
      backend,
      accountCount: rows.length,
      synOwnedCount: rows.filter(a => policy && resolveAccountRenewalOwner(policy, a.provider, a.accountId).owner === "syn-gateway").length,
      activeLeaseCount,
      quotaRevision,
    };
    this.cachedVaultStatus = { fingerprint: fp, value };
    return value;
  }
  assertAccountAllowed(provider: string, accountId?: string, handle?: Row) {
    guardAccount(provider, accountId, handle);
    if (typeof accountId === "string") {
      const row = this.explain().identities.find(
        (a) => a.agent === provider && a.user.toLowerCase() === accountId.toLowerCase(),
      );
      if (row) guardAccount(provider, accountId, row);
    }
  }
  assertCanRenewAccount(provider: string, accountId: string) {
    this.assertAccountAllowed(provider, accountId);
    if (
      !(SYN_RENEWABLE_PROVIDERS as readonly string[]).includes(provider) ||
      typeof accountId !== "string" ||
      !/^[a-z0-9@._+ ·-]{1,240}$/i.test(accountId) ||
      !RenewalAccountIdentity.safeParse({ provider, accountId }).success ||
      !accountId.trim()
    )
      throw new RenewalPolicyError("缺少有效的续期账号标识，禁止网关续期");
    assertProgramCanRenew(loadRenewalOwnershipPolicy(this.dataDir), "syn-gateway", provider, accountId);
  }
  renewalOwnership() {
    const status = readRenewalOwnershipStatus(this.dataDir);
    const policy = status.policy;
    const resolvedAccounts = policy ? this.explain().knownAccounts.map(({ provider, accountId }) => ({
      provider, accountId, ...resolveAccountRenewalOwner(policy, provider, accountId),
    })) : [];
    return { ...status, resolvedAccounts };
  }
  replace(next: State) {
    const state = prefs.parse({ ...next, revision: this.state.revision + 1 });
    withSyncLock(this.stateFile + ".lock", () => {
      atomic(this.stateFile, JSON.stringify(state));
    });
    this.state = state;
    this.invalidate();
  }
  invalidate() {
    this.cache = undefined;
    this.cachedVaultStatus = undefined;
  }
  private refreshPending = false;
  explain(observe = false) {
    const selectorRevision = readSelector(this.dataDir).updatedAt;
    const fingerprint = this.snapshotFingerprint();
    const ownMode = this.ownMode;
    const cached = this.cache;
    const matches =
      cached &&
      cached.ownMode === ownMode &&
      cached.selectorRevision === selectorRevision &&
      cached.fingerprint === fingerprint;
    if (observe && matches && cached.until <= Date.now()) {
      if (!this.refreshPending) {
        this.refreshPending = true;
        setImmediate(() => {
          try { this.explain(); } catch { /* Keep the last observation. Decisions still refresh synchronously. */ }
          finally { this.refreshPending = false; }
        });
      }
      return cached.value;
    }
    if (!matches || cached.until <= Date.now()) {
      const now = Date.now();
      const value = this.snapshot();
      const nextCooldownExpiryMs = this.circuitBreaker.earliestActiveCooldownUntilMs(now);
      const until = nextCooldownExpiryMs !== null ? Math.min(now + 60_000, nextCooldownExpiryMs) : now + 60_000;
      const next = { ownMode, selectorRevision, fingerprint, until, value };
      this.cache = next;
      return next.value;
    }
    return cached.value;
  }
  private snapshot() {
    const { configHome: c, lennyHome: l } = this.paths;
    const cfg = metadata(c, "providers.json", {
      providers: providerShape,
      groups: groupShape,
    });
    // Magpie's legacy display roster can contain its own official Claude seat.
    // Ignore it in this snapshot only; explicit plugin sources, forwarding,
    // renewal, and portable catalog writes still go through the redline gate.
    const providers = rowsOf(cfg?.providers).filter((provider) => {
      if (isDeprecatedLennySource(provider.id)) return false;
      try { assertNotClaudeTeamSource({ provider: provider.id }); return true; }
      catch (error) {
        if (error instanceof RedlineBlockedError && error.ruleId === "claude_team") return false;
        throw error;
      }
    });
    const plugins = rowsOf(metadata(c, "plugin-providers.json", providerShape)).filter(provider => {
      if (isDeprecatedLennySource(provider.id)) return false;
      try { assertNotClaudeTeamSource({provider:provider.id}); return true; } catch (error) {
        if (error instanceof RedlineBlockedError && error.ruleId === "claude_team") return false;
        throw error;
      }
    });
    const loginRowShape = {
      agent: true, provider: true, user: true, accountId: true, alias: true, first: true,
      on: true, held: true, lapsed: true, plan: true, subscriptionType: true,
    } as const;
    let liveLogins: Row[] | undefined;
    try {
      const rawLogins = metadata(c, "logins.json", loginRowShape);
      if (Array.isArray(rawLogins) && rawLogins.length > 0) {
        liveLogins = rawLogins
          .filter((r): r is Row => isRow(r) && typeof (r.agent ?? r.provider) === "string" && typeof (r.user ?? r.accountId) === "string")
          .map((r) => ({
            ...r,
            agent: String(r.agent ?? r.provider).replace(/^plugin:/, ""),
            user: String(r.user ?? r.accountId),
            on: r.held ? false : r.on === true,
            lapsed: Boolean(r.lapsed),
          }));
      }
    } catch { /* Non-array or unreadable legacy logins.json falls back cleanly. */ }
    const identities = cachedAccounts(
      metadata(c, "quotas.json", quotaShape) ?? {},
      [...providers, ...plugins],
      liveLogins,
      metadata(
        c,
        "plugins/lenny-subscriptions/state/agy-quotas.json",
        quotaShape,
      ) ??
        metadata(c, "state/agy-quotas.json", quotaShape) ??
        metadata(l, "state/agy-quotas.json", quotaShape) ??
        {},
    );
    for (const id of ["antigravity", "codex"]) {
      const roster = providers.find((p) => p.id === id)?.accountOrder ?? [];
      for (const user of roster)
        if (
          typeof user === "string" &&
          !identities.some(
            (a) =>
              a.agent === id && a.user.toLowerCase() === user.toLowerCase(),
          )
        )
          identities.push({ agent: id, user });
    }
    const vaultRows = this.vault.list().filter(a => !isDeprecatedLennySource(a.provider));
    for (const id of new Set(vaultRows.map(a => a.provider))) {
      if (!providers.some(p => p.id === id)) providers.push({ id });
    }
    const externalCredentialSlots = new Map<CapabilitySource, Set<string>>();
    if (this.extraSlotsProvider) {
      for (const src of LENNY_SOURCES) {
        const slotIds = this.extraSlotsProvider(src) ?? [];
        externalCredentialSlots.set(src, new Set(slotIds.map(id => id.toLowerCase())));
        if (slotIds.length && !providers.some(p => p.id === src)) providers.push({ id: src });
        for (const sid of slotIds) {
          if (!identities.some(a => a.agent === src && a.user.toLowerCase() === sid.toLowerCase())) {
            identities.push({ agent: src, user: sid, on: true });
          }
        }
      }
    }
    const policy = readRenewalOwnershipStatus(this.dataDir).policy;
    const keyed = new Map(identities.map(a => [accountKey(a.agent, a.user), a]));
    const overlays = (a: AccountMetadata, local: boolean) => {
      const key = accountKey(a.provider, a.accountId);
      const existing = keyed.get(key);
      if (!existing && !local) return; // synced metadata cannot create a usable account
      const row: Row = { ...existing, agent: a.provider, user: a.accountId };
      if (a.alias !== undefined) row.alias = a.alias;
      if (a.preferred !== undefined) row.first = a.preferred;
      if (a.on !== undefined) row.on = a.on;
      if (a.held !== undefined) row.held = a.held;
      if (a.plan !== undefined) row.plan = a.plan;
      if (a.subscriptionType !== undefined) row.subscriptionType = a.subscriptionType;
      if (local) {
        const agyNeedsReauth = a.provider === "antigravity" && getAgyNativeRefreshAccount(this.dataDir, a.accountId)?.needsReauth === true;
        row.needsLogin = agyNeedsReauth;
        row.vaultOn = a.on ?? true;
        row.on = a.on ?? true;
      }
      if (row.held) row.on = false;
      keyed.set(key, row);
    };
    for (const a of this.portableRoster()) overlays(a, false);
    for (const a of vaultRows) overlays(a, true);
    for (const p of [...providers, ...plugins]) for (const a of rowsOf(p.accounts)) {
      if (!a.held || typeof a.accountId !== "string") continue;
      const row = keyed.get(accountKey(p.id.replace(/^plugin:/, ""), a.accountId));
      if (row && row.vaultOn === undefined) { row.held = true; row.on = false; }
    }
    const vaultKeys = new Set(vaultRows.map(a => accountKey(a.provider, a.accountId)));
    for (const [key, row] of keyed) {
      if (vaultKeys.has(key) || (policy && resolveAccountRenewalOwner(policy, row.agent, row.user).owner === "syn-gateway"))
        delete row.resets;
    }
    const cachedQuota = this.quotaCache.read();
    const providerQuota = [];
    for (const quota of cachedQuota.entries) {
      if (!quota.accountId) { providerQuota.push(quota); continue; }
      const key = accountKey(quota.provider, quota.accountId);
      const prior = keyed.get(key);
      const owned = vaultKeys.has(key) || (policy && resolveAccountRenewalOwner(policy, quota.provider, quota.accountId).owner === "syn-gateway");
      if (owned || !prior?.readAt || Date.parse(quota.readAt) >= (Date.parse(prior.readAt) || 0)) {
        keyed.set(key, {
          ...prior,
          agent: quota.provider,
          user: prior?.user ?? quota.accountId,
          readAt: quota.readAt,
          windows: quota.windows,
          resets: owned ? quota.resetCards : (quota.resetCards ?? prior?.resets),
          plan: quota.plan ?? prior?.plan,
          models: quota.models ?? prior?.models,
          ...(quota.authState !== undefined ? { authState: quota.authState } : {}),
          ...(quota.lastErrorCode !== undefined ? { lastErrorCode: quota.lastErrorCode } : {}),
          ...(quota.lastAttemptAt !== undefined ? { lastAttemptAt: quota.lastAttemptAt } : {}),
          ...(quota.lastError !== undefined ? { lastError: quota.lastError } : {}),
          ...(quota.needsReauth === true ? { needsReauth: true, needsLogin: true } : quota.authState === "ok" ? { needsReauth: false } : {}),
        });
      }
    }
    const tombstones = readTombstones({ dataDir: this.dataDir });
    const accounts = filterTombstoned(
      tombstones,
      [...keyed.values()].filter(a => {
        if (isDeprecatedLennySource(a.agent)) return false;
        try { guardAccount(a.agent, a.user, a); return true; }
        catch (error) { if (error instanceof RedlineBlockedError) return false; throw error; }
      }),
      a => ({
        provider: a.agent,
        accountId: a.user,
        storage: vaultKeys.has(accountKey(a.agent, a.user)) ? "vault" : "magpie",
      }),
      { onlyStorage: "magpie" },
    );
    const agy = providers.find(p => p.id === "antigravity");
    const selector=readSelector(this.dataDir);
    for (const row of accounts) if (isNativeProvider(row.agent))
      row.first = selector.order[row.agent]?.[0]?.toLowerCase() === row.user.toLowerCase();
    const discovered = [...new Set(accounts.filter(a => a.agent === "antigravity" && a.on !== false && !a.held && !removed(selector, a.agent, a.user))
      .flatMap(a => a.models ?? []))];
    if (agy && !agy.models && discovered.length) agy.models = discovered;
    const codexProvider = providers.find(p => p.id === "codex");
    const codexDiscovered = [...new Set(accounts.filter(a => a.agent === "codex" && a.on !== false && !a.held && !removed(selector, a.agent, a.user))
      .flatMap(a => a.models ?? []))];
    if (codexProvider && !codexProvider.models) {
      if (codexDiscovered.length) {
        codexProvider.models = codexDiscovered;
      } else {
        const cachedCodexModels = readLocalCodexModelsCache(this.paths.nativeEnv ?? process.env);
        if (cachedCodexModels.length) codexProvider.models = cachedCodexModels;
      }
    }
    const catalog = metadata(l, "unified-catalog.json", catalogShape) ??
      metadata(c, "plugins/lenny-subscriptions/catalog.json", catalogShape);
    const groupMap = new Map<string, Row>(rowsOf(catalog?.groups).map(g => [g.id, g]));
    for (const g of this.readGroups()) {
      if (groupMap.has(g.id) || fs.existsSync(join(this.paths.stateDir, "groups.json")) || /^lenny/.test(g.family ?? "")) {
        groupMap.set(g.id, { ...groupMap.get(g.id), ...g });
      }
    }
    const groups = [...groupMap.values()];
    const localModels: Model[] = rowsOf(catalog?.models)
      .filter((m) => m.id && m.name && Array.isArray(m.sources))
      .flatMap((m) => {
        const rawSources = rowsOf(m.sources);
        const keptSources = rawSources.filter((s) => !isDeprecatedLennySource(s.provider));
        if (rawSources.length > 0 && keptSources.length === 0) return [];
        return [
          {
            ...m,
            sources: keptSources,
            defaultEffort: m.default ?? m.defaultEffort,
          } as Model,
        ];
      });
    const localById = new Map(localModels.map((m) => [m.id, m]));
    const models: Model[] = [...localModels];
    for (const remote of this.state.catalog ?? []) {
      const local = localById.get(remote.id);
      if (local)
        Object.assign(local, {
          name: remote.name,
          vendor: remote.vendor ?? local.vendor,
        });
      else models.push(remote);
    }
    const sources = annotateQuotas(quotaSources(accounts.map(a=>({...a,poolRemoved:removed(selector,a.agent,a.user),autoSwitchExcluded:isAccountAutoSwitchExcluded(selector,a.agent,a.user)})), providers, loadRuntimeSettings(this.dataDir).quotaTierWeights));
    const at = new Date().toISOString(),
      hostname = os.hostname();
    const machine = {
      machineId: hostname,
      displayName: hostname,
      hostname,
      osKind:
        process.platform === "darwin"
          ? "mac"
          : process.platform === "win32"
            ? "win"
            : os.release().toLowerCase().includes("microsoft")
              ? "wsl"
              : "linux",
    };
    for (const data of providerQuota) {
      const source = sources.find(s => s.id === data.provider);
      if (!source || source.accounts.length) continue;
      // Anonymous plugin results can describe source-level capacity, but must
      // never invent a selectable account or override account-specific data.
      const anonymous = annotateQuotas(quotaSources([{ agent: data.provider, user: "provider", windows: data.windows, readAt: data.readAt }], providers, loadRuntimeSettings(this.dataDir).quotaTierWeights)).find(s => s.id === source.id);
      if (anonymous) Object.assign(source, { pools: anonymous.pools, readAt: anonymous.readAt, stale: anonymous.stale,
        bottleneckPct: anonymous.bottleneckPct, remainingPct: anonymous.remainingPct });
    }
    const quotas = GatewayQuotasResponse.parse({ at, machine, sources });
    const canonicalStaticId = (m: Model) => m.key ?? m.id.replace(/^lenny:model\//, "").replace(/^lenny\//, "");
    const stripModelPrefix = (id: string) => id.replace(/^lenny(?::model)?\//, "");
    const computeEffectiveDisabledModels = (liveCapabilityOffers: readonly CapabilityOffer[] = []) => {
      const effective: Partial<Record<(typeof LENNY_SOURCES)[number], string[]>> = {};
      for (const source of LENNY_SOURCES) {
        const explicit = this.state.disabledModels[source];
        if (explicit !== undefined) {
          effective[source] = [...explicit];
          continue;
        }
        const provider = providers.find((p) => p.id === source);
        const staticModels = models.filter((m) => m.sources.some((offer) => offer.provider === source));
        const liveOffers = liveCapabilityOffers.filter((offer) => offer.source === source);
        if (!provider || provider.noModels === true) {
          effective[source] = [...new Set([
            ...staticModels.map(canonicalStaticId),
            ...liveOffers.map((offer) => offer.displayId),
          ])].sort();
          continue;
        }
        if (Array.isArray(provider.models) && provider.models.length) {
          const pickedSet = picked(provider, models, source);
          const isPicked = (id: string) =>
            pickedSet.has(id) || pickedSet.has(`lenny/${id}`) || pickedSet.has(`lenny:model/${id}`) ||
            [...pickedSet].some((pickedId) => stripModelPrefix(pickedId) === stripModelPrefix(id));
          const disabled = new Set<string>();
          for (const m of staticModels) {
            if (![m.id, canonicalStaticId(m), ...m.sources.filter((o) => o.provider === source).map((o) => o.id)].some(isPicked)) disabled.add(canonicalStaticId(m));
          }
          for (const offer of liveOffers) {
            if (![offer.displayId, offer.modelId, ...offer.routeAliases].some(isPicked)) disabled.add(offer.displayId);
          }
          effective[source] = [...disabled].sort();
        } else effective[source] = [];
      }
      return effective;
    };
    const preliminaryEffectiveDisabledModels = computeEffectiveDisabledModels();
    const enabledOffers = new Map(
      models.map((m) => [
        m.id,
        m.sources.filter((o) => {
          const source = o.provider as (typeof LENNY_SOURCES)[number];
          if (
            !LENNY_SOURCES.includes(source) ||
            !providers.some((p) => p.id === source && !p.off)
          )
            return false;
          const disabled = new Set((preliminaryEffectiveDisabledModels[source] ?? []).map(stripModelPrefix));
          return ![m.id, canonicalStaticId(m), o.id].some((id) => disabled.has(stripModelPrefix(id)));
        }),
      ]),
    );
    const routes = new Map<string, { model: Model; group: Row; offers: (Model["sources"][number] & {effort?: string})[] }>();
    for (const model of models) {
      for (const route of Object.values(model.routes ?? {})) {
        const id = route.replace(/^custom:magpie\//, "");
        const group = groupMap.get(id.replace(/^group\//, ""));
        if (!Array.isArray(group?.members)) continue;
        const offers = group.members.flatMap((member: string) => {
          const available = enabledOffers.get(model.id)!;
          const offer = available.find(o => member === o.provider + "/" + o.id)
            ?? available.find(o => member.startsWith(o.provider + "/" + o.id + ":"));
          if (!offer) return [];
          const effort = member.slice(offer.provider.length + offer.id.length + 2);
          return [{ ...offer, effort: effort || undefined }];
        });
        routes.set(id, { model, group: group!, offers });
      }
    }
    const annotations = buildWeakAnnotationIndex(models);
    const pausedLennySet = new Set((this.state.lennyPausedSources ?? []).map((s) => s.toLowerCase()));
    const eligibleAccountsBySource = new Map<CapabilitySource, string[]>();
    const eligibleSlotKeys = new Set<string>();
    const nowForEligibility = Date.now();
    for (const src of LENNY_SOURCES) {
      if (providers.some((p) => p.id === src && p.off) || pausedLennySet.has(src)) continue;
      const lockedId = lockedAccount(selector, src);
      const activeRows = accounts.filter((a) => {
        if (a.agent !== src || a.lapsed || removed(selector, src, a.user)) return false;
        const hasCred = vaultKeys.has(accountKey(src, a.user)) || externalCredentialSlots.get(src)?.has(String(a.user).toLowerCase()) === true;
        if (!hasCred) return false;
        const cb = this.circuitBreaker.getCooldownState({ source: src, accountId: a.user, nowMs: nowForEligibility });
        return evaluateCandidateEligibility({
          source: src, accountId: a.user, nowMs: nowForEligibility, enabled: a.on !== false, held: !!a.held,
          lockedAccountId: lockedId, cooldownUntilMs: cb.cooldownUntilMs, probeAllowed: cb.probeAllowed,
          authState: a.needsLogin ? "expired" : a.authState, quotaCollectionTimedOut: a.lastErrorCode === "timeout",
        }).eligible;
      });
      const seen = new Map<string, string>();
      for (const row of activeRows) {
        if (typeof row.user === "string" && row.user.trim()) {
          seen.set(row.user.toLowerCase(), row.user);
        }
      }
      const list = [...seen.values()];
      eligibleAccountsBySource.set(src, list);
      for (const accKey of list) {
        eligibleSlotKeys.add(candidateSlotKey(src, accKey));
      }
    }

    const nowMs = Date.now();
    const hasLiveDiscovery = this.capabilityCatalog.hasAnyLiveDiscovery();
    // Static unified-catalog rows are weak annotations only. They may improve
    // display names/vendors, but they never grant executability by themselves:
    // every routable offer must come from a successful plugin/source discovery.

    const effectiveEligibleSlotKeys = eligibleSlotKeys;
    const rawCapabilitySnapshot = this.capabilityCatalog.snapshot([], nowMs, {
      eligibleSlots: [...effectiveEligibleSlotKeys].sort(),
    });
    const effectiveDisabledModels = computeEffectiveDisabledModels(rawCapabilitySnapshot.offers);
    const capabilitySnapshot = this.capabilityCatalog.snapshot([], nowMs, {
      eligibleSlots: [...effectiveEligibleSlotKeys].sort(),
      disabledModels: effectiveDisabledModels,
    });
    const projectedCatalog = projectExecutableCatalog({
      snapshot: capabilitySnapshot,
      nowMs,
      eligibleSlotKeys: effectiveEligibleSlotKeys,
      disabledModels: effectiveDisabledModels,
    });
    const staticCatalogRows = models.flatMap((m) => {
      const key = m.key ?? m.id.replace(/^lenny:model\//, "");
      const offers = /^swe-/i.test(key) ? [] : enabledOffers.get(m.id)!;
      if (!offers.length) return [];
      const levels = m.routes
        ? Object.entries(m.routes).filter(([,id]) => routes.get(id.replace(/^custom:magpie\//,""))?.offers.length).map(([level]) => level)
        : [...new Set(offers.flatMap((o) => o.levels ?? []))];
      if (m.routes && !levels.length) return [];
      const efforts = m.levels?.filter((e) => !levels.length || levels.includes(e)) ?? levels;
      return [{ modelId: "lenny/" + key, name: m.name, vendor: m.vendor, efforts, defaultEffort: efforts.includes(m.defaultEffort!) ? m.defaultEffort : efforts[0] }];
    });
    const dynamicCatalogRows = projectedCatalog.map((p) => p.descriptor);
    const staticOnlyRows = hasLiveDiscovery ? [] : staticCatalogRows.filter((row) => !dynamicCatalogRows.some((d) => d.modelId === row.modelId));
    const { catalogModels, openAiModels } = enrichLennyCatalogAndOpenAiModels({
      catalogModels: annotateModelCatalog([...dynamicCatalogRows, ...staticOnlyRows]),
      openAiModels: [
        ...projectedCatalog.map((p) => p.openAiModel),
        ...staticOnlyRows.map((row) => ({ id: row.modelId, object: "model", created: 0, owned_by: row.vendor ?? "lenny" })),
      ],
      capabilitySnapshot, quotaSources: sources, circuitBreaker: this.circuitBreaker, pausedSources: this.state.lennyPausedSources, nowMs,
    });

    const staticViews = models.map((m) => ({
      id: m.id,
      name: m.name,
      vendor: m.vendor,
      contextTokens: m.context,
      outputTokens: m.output,
      offers: [...new Set(m.sources.map((o) => o.provider))]
        .filter((s) => (LENNY_SOURCES as readonly string[]).includes(s))
        .map((source) => ({
          source,
          enabled: m.sources.some(
            (offer) => offer.provider === source && enabledOffers.get(m.id)?.includes(offer),
          ),
        })),
    }));
    // Management rows are intentionally broader than executable rows. A
    // dynamically discovered model remains visible/manageable after being
    // disabled (including when that was its only usable offer), while the
    // executable projection above still drops it. Static annotations never
    // create new dynamic rows.
    const dynamicBySlug = new Map<string, CapabilityOffer[]>();
    if (hasLiveDiscovery) {
      for (const offer of capabilitySnapshot.offers) {
        const slug = offer.displayId;
        const staticModel = models.find((m) => (m.key ?? m.id.replace(/^lenny:model\//, "")) === slug || m.id === slug);
        if (staticModel) {
          const view = staticViews.find((row) => row.id === staticModel.id);
          if (view && !view.offers.some((row) => row.source === offer.source)) {
            view.offers.push({
              source: offer.source,
              enabled: !(effectiveDisabledModels[offer.source] ?? []).some((id) =>
                id === slug || id === offer.modelId || id.replace(/^lenny(?::model)?\//, "") === slug.replace(/^lenny(?::model)?\//, ""),
              ),
            });
          }
          continue;
        }
        const list = dynamicBySlug.get(slug) ?? [];
        list.push(offer);
        dynamicBySlug.set(slug, list);
      }
    }
    const liveOnlyViews = [...dynamicBySlug.entries()].map(([slug, offers]) => {
      const first = offers[0];
      const knownContexts = offers.map((o) => o.contextLength).filter((n): n is number => typeof n === "number" && n > 0);
      const knownOutputs = offers.map((o) => o.maxOutputTokens).filter((n): n is number => typeof n === "number" && n > 0);
      return {
        id: slug,
        name: first.displayName,
        vendor: first.vendor ?? undefined,
        contextTokens: knownContexts.length ? Math.max(...knownContexts) : undefined,
        outputTokens: knownOutputs.length ? Math.max(...knownOutputs) : undefined,
        offers: [...new Set(offers.map((o) => o.source))].map((source) => ({
          source,
          enabled: !(effectiveDisabledModels[source] ?? []).some((id) => id === slug || id.replace(/^lenny(?::model)?\//, "") === slug.replace(/^lenny(?::model)?\//, "")),
        })),
      };
    });
    const views = [...staticViews, ...liveOnlyViews];
    const engine = (id: "agy" | "codex") => {
      const agent = id === "agy" ? "antigravity" : id,
        p = providers.find((p) => p.id === agent);
      const view = engineView(
        id === "agy",
        {},
        {
          ...p, routing:(this.ownMode ? selector.strategy?.[agent] : undefined) ?? p?.routing,selectorOrder:selector.order[agent],excluded:selector.excluded[agent],
        },
        c,
        accounts.filter((a) => a.agent === agent),
        [],
      );
      // A snapshot forecasts the next eligible account for each independent pool.
      const strategy = z
        .enum(AGY_CODEX_STRATEGIES)
        .catch("")
        .parse(view.strategy);
      for (const pool of view.nextPools) {
        const lockedId = lockedAccount(selector, agent);
        const candidates = view.accounts.flatMap((a) => {
          if (["off", "needsLogin", "ineligible"].includes(a.state) || a.stale)
            return [];
          if (lockedId && a.user.toLowerCase() !== lockedId.toLowerCase())
            return [];
          const windows = a.pools.filter(
            (w) => id === "codex" || w.group === pool.label,
          );
          if (
            !windows.length ||
            windows.some((w) => w.state !== "ready" || w.remainingPct == null)
          )
            return [];
          const left = Math.min(...windows.map((w) => w.remainingPct!));
          const reset = Math.min(
            ...windows.flatMap((w) =>
              w.resetsAt ? [Date.parse(w.resetsAt)] : [],
            ),
          );
          return [
            {
              accountId: a.user,
              accountKey: a.user,
              source: agent,
              model: id,
              left,
              hoursToReset: (reset - Date.now()) / 3600000,
            },
          ];
        });
        const first = this.router.rank(
          id,
          candidates,
          strategy,
          "off",
          {},
        )[0];
        if (!first) continue;
        const account = view.accounts.find((a) => a.user === first.accountId)!;
        pool.user = account.user;
        pool.name = account.name;
        pool.why = "额度快照预计剩余 " + Math.round(first.left!) + "%";
        account.nextFor.push(pool.label);
        account.nextWhy = pool.why;
      }
      view.nextSummary =
        view.nextPools
          .filter((p) => p.user)
          .map((p) => p.label + " · " + p.name)
          .join("，") || null;
      return view;
    };
    const codexIdMap = this.codexRoutingIdMap();
    const knownCodexAccounts = new Set(accounts.filter(a => a.agent === "codex").map(a => a.user.toLowerCase()));
    const events = liveFeed(c, this.paths.stateDir, Date.now(), undefined, codexIdMap, knownCodexAccounts).events;
    const routing = annotateRouting(
      GatewayRoutingResponse.parse({
        at,
        machine,
        lennyCooldowns: this.circuitBreaker.listActiveCooldowns(nowMs),
        ...(this.state.lennyChannelOrder ? { lennyChannelOrder: this.state.lennyChannelOrder } : {}),
        ...(this.state.lennyPausedSources ? { lennyPausedSources: this.state.lennyPausedSources } : {}),
        revision: this.routingRevision(selector.updatedAt),
        poolExcluded:Object.entries(selector.excluded).filter(([provider])=>!isDeprecatedLennySource(provider)).flatMap(([provider,users])=>users.map(account=>({provider,account}))),
        vendorAutoSwitch: selector.vendorAutoSwitch ?? {},
        autoSwitchExcluded: Object.entries(selector.autoSwitchExcluded ?? {})
          .filter(([provider]) => !isDeprecatedLennySource(provider))
          .flatMap(([provider, users]) =>
            users.filter((u) => typeof u === "string" && u.trim().length > 0).map((account) => ({ provider, account })),
          ),
        canArrangeAccounts:this.ownMode || selectorInstalled(this.paths.accountStrategyPath ?? join(l,"scripts/account_strategy.py")),
        entriesSummary:["agy","codex","lenny"].map(entryId=>{
          const event=events.find(e=>e.entryId===entryId && e.account) ?? events.find(e=>e.entryId===entryId),id=entryId==="agy"?"antigravity":entryId;
          const enabled = (provider:string) => providers.some(p => p.id === provider && !p.off);
          const rawCount=entryId==="lenny"?views.filter(v=>v.offers.some(o=>o.enabled && enabled(o.source))).length:enabled(id)?picked(providers.find(p=>p.id===id),models,id).size:0;
          const usable=sources.some(q=>q.accounts.some(a=>a.available) && (entryId==="lenny"
            ? q.kind==="lenny" && enabled(q.id) && views.some(v=>v.offers.some(o=>o.enabled && o.source===q.id)) : q.id===entryId));
          const modelCount = rawCount;
          return {entryId,account:event?.account ?? null,health:usable && modelCount ? "ready":"warn",modelCount,
            lastRoutedAt:event?.at ?? null,why:event?.why ?? null};
        }),
        canChange: [dirname(this.stateFile), join(c, "providers.json")].some(file => {
          try { fs.accessSync(file, fs.constants.W_OK); return true; }
          catch { return false; }
        }),
        claudeNote: "Claude Team 使用独立官方入口",
        agy: engine("agy"),
        codex: engine("codex"),
        models: views,
        mcpConnections: [],
        lenny: {
          groups: groups.length,
          multi: groups.filter((g) => g.members?.length > 1).length,
          mixed: (this.state.routing.lenny === undefined && new Set(groups.map(g=>g.routing ?? g.strategy ?? "")).size > 1) || (!(this.state.affinityConfigured ?? !!this.state.affinity) && new Set(groups.map(g=>g.affinity ?? "")).size > 1),
          routing: this.state.routing.lenny ?? groups[0]?.routing ?? groups[0]?.strategy ?? "",
          affinity: (this.state.affinityConfigured ?? !!this.state.affinity)
            ? this.state.affinity
            : (groups[0]?.affinity ?? ""),
          sources: sources
            .filter((q) => q.kind === "lenny")
            .map((q) => ({
              ...q,
              enabled: providers.some((p) => p.id === q.id && !p.off),
              revision: String(this.state.revision),
              modelCount: views.filter((v) =>
                v.offers.some((o) => o.source === q.id && o.enabled),
              ).length,
            })),
        },
      }),
    );
    const knownAccounts = accounts.flatMap(a => {
      const identity = RenewalAccountIdentity.safeParse({ provider: a.agent, accountId: a.user });
      return identity.success ? [identity.data] : [];
    });
    return {
      identities,
      accounts,
      knownAccounts,
      routing,
      quotas,
      catalogModels,
      openAiModels,
      capabilitySnapshot,
      effectiveDisabledModels,
      eligibleAccountsBySource,
      eligibleSlotKeys: effectiveEligibleSlotKeys,
      annotations,
      hasLiveDiscovery,
      models,
      enabledOffers,
      providers,
      routes,
      catalogAvailable: hasLiveDiscovery || Array.isArray(catalog?.models) || this.state.catalog !== undefined,
    };
  }
  legacyQuotas(kept: boolean) {
    const { accounts } = this.explain();
    const selector = readSelector(this.dataDir);
    return Object.fromEntries(accounts.filter(a => a.readAt && (!kept || (a.on !== false && !removed(selector, a.agent, a.user))))
      .map(a => [accountKey(a.agent, a.user), { at: a.readAt, quota: { user: a.user, plan: a.plan, windows: a.windows ?? [], readAt: a.readAt } }]));
  }
  magpieQuotas(kept: boolean) {
    const { accounts } = this.explain();
    const selector = readSelector(this.dataDir);
    return { data: accounts.filter(a => a.readAt && (!kept || (a.on !== false && !removed(selector, a.agent, a.user)))).map(a => ({
      provider: a.agent, user: a.user, plan: a.plan ?? null, readAt: a.readAt,
      windows: rowsOf(a.windows).map(w => {
        const remaining = w.remainingPct ?? w.remaining ?? w.left;
        const used = typeof remaining === "number" && Number.isFinite(remaining) ? 100 - remaining : w.used;
        return { name: w.name, pool: w.pool ?? null, family: a.agent === "antigravity" && w.family === w.pool ? null : w.family ?? null,
          used: typeof used === "number" && Number.isFinite(used) ? Math.max(0, Math.min(100, used)) : null,
          resetsAt: w.resetsAt ?? null };
      }),
    })) };
  }
  write(path: string, body: Row) {
    assertNotClaudeTeamSource(body);
    if (body.engine) guardAccount(body.engine, body.user);
    const { routing } = this.explain(), next = structuredClone(this.state);
    const parsedStrategyReq = path === "/api/routing/strategy" ? SetRoutingStrategyRequest.parse(body) : undefined;
    const isNativeStrategy = parsedStrategyReq !== undefined && parsedStrategyReq.engine !== "lenny" &&
      (parsedStrategyReq.routing !== undefined || parsedStrategyReq.affinity !== undefined);
    const isAutoSwitchOnly = parsedStrategyReq !== undefined && parsedStrategyReq.routing === undefined &&
      parsedStrategyReq.affinity === undefined && parsedStrategyReq.lennyChannelOrder === undefined &&
      parsedStrategyReq.lennyPausedSources === undefined &&
      ((parsedStrategyReq.vendorAutoSwitch !== undefined && Object.keys(parsedStrategyReq.vendorAutoSwitch).length > 0) || parsedStrategyReq.accountAutoSwitch !== undefined);
    if (path !== "/api/routing/order" && !isNativeStrategy && !isAutoSwitchOnly && body.revision !== undefined && String(body.revision) !== routing.revision) {
      throw Object.assign(new Error("配置已在别处更新，请刷新后重试"), { status: 409, statusCode: 409, code: CONFLICT_ERROR_CODES.REVISION_CONFLICT });
    }
    if (path === "/api/routing/order") {
      const { engine, user, users } = SetAccountOrderRequest.parse(body);
      if (!!user === !!users) fail("请指定首选账号或顺序");
      for (const u of users ?? [user!]) this.assertAccountAllowed(engine === "agy" ? "antigravity" : engine, u);
      if (!this.ownMode && !routing.canArrangeAccounts) fail("选号脚本尚未安装 Syn 补丁，请先安装补丁，再保存账号顺序", 409);
      const known = routing[engine].accounts.map((a) => a.user);
      const requested = (users ?? [user!]).map((u) => known.find((k) => k.toLowerCase() === u.toLowerCase()) ?? fail("账号无效"));
      if (!requested.length || new Set(requested).size !== requested.length) fail("账号顺序无效");
      updateSelector(this.dataDir, (s) => {
        const supplied = String(body.revision ?? "").split("~")[0];
        const stamp = /^\d+\//.test(supplied) ? supplied.slice(supplied.indexOf("/")+1) : /^\d+$/.test(supplied) ? "" : supplied;
        if (body.revision !== undefined && stamp !== s.updatedAt) {
          throw Object.assign(new Error("账号顺序已更新，请刷新后重试"), { status: 409, statusCode: 409, code: CONFLICT_ERROR_CODES.REVISION_CONFLICT });
        }
        s.order[engine === "agy" ? "antigravity" : engine] = [...new Set([...requested, ...known])];
      });
      const provider = engine === "agy" ? "antigravity" : "codex";
      try {
        if (this.vault.list().some(a=>a.provider === provider && a.accountId === requested[0])) this.vault.setPreferred(provider, requested[0], true);
      } catch { console.warn("首选顺序已保存，账号镜像尚未同步"); }
      return this.explain().routing;
    } else if (path === "/api/routing/strategy") {
      const { engine, routing: strategy, affinity, lennyChannelOrder, lennyPausedSources, vendorAutoSwitch, accountAutoSwitch } = parsedStrategyReq!;
      if (vendorAutoSwitch) for (const provider of Object.keys(vendorAutoSwitch)) assertNotClaudeTeamSource({ provider });
      if (accountAutoSwitch) this.assertAccountAllowed(canonicalAgent(accountAutoSwitch.provider), accountAutoSwitch.account);
      const hasAutoSwitch = (vendorAutoSwitch !== undefined && Object.keys(vendorAutoSwitch).length > 0) || accountAutoSwitch !== undefined;
      const applyAutoSwitch = (s: ReturnType<typeof readSelector>) => {
        if (vendorAutoSwitch) for (const [provider, enabled] of Object.entries(vendorAutoSwitch)) setVendorAutoSwitchInSelector(s, provider, enabled);
        if (accountAutoSwitch) setAccountAutoSwitchInSelector(s, accountAutoSwitch.provider, accountAutoSwitch.account, accountAutoSwitch.enabled);
      };
      if (isAutoSwitchOnly) {
        updateSelector(this.dataDir, (s) => {
          if (body.revision !== undefined && String(body.revision) !== this.routingRevision(s.updatedAt)) {
            throw Object.assign(new Error("配置已在别处更新，请刷新后重试"), { status: 409, statusCode: 409, code: CONFLICT_ERROR_CODES.REVISION_CONFLICT });
          }
          applyAutoSwitch(s);
        });
        this.invalidate();
        return this.explain().routing;
      }
      if (engine !== "lenny") {
        if (!this.ownMode) {
          const script = this.paths.accountStrategyPath ?? join(this.paths.lennyHome, "scripts/account_strategy.py");
          const detection = detectSelector(script);
          if (detection.state === "drifted" || detection.state === "blocked") {
            throw Object.assign(new Error(`选号脚本状态异常（${detection.state}：${detection.reason}），请升级 Syn 选号策略补丁后再保存`),
              { status: 409, statusCode: 409, code: CONFLICT_ERROR_CODES.MIGRATION_PENDING });
          }
          if (detection.state === "pending") {
            throw Object.assign(new Error(`请升级 Syn 选号策略补丁后再保存（当前状态：${detection.state}）`),
              { status: 409, statusCode: 409, code: CONFLICT_ERROR_CODES.MIGRATION_PENDING });
          }
          fail("请通过 Hybrid 网关的 Magpie 启动器保存此策略", 501);
        }
        const value = z.enum(AGY_CODEX_STRATEGIES).parse(strategy);
        if (affinity !== undefined) fail("此来源不支持亲和设置");
        const provider = engine === "agy" ? "antigravity" : "codex";
        updateSelector(this.dataDir, (s) => {
          if (!this.ownMode || (body.revision !== undefined && String(body.revision) !== this.routingRevision(s.updatedAt))) {
            throw Object.assign(new Error("模式或策略已变化，请重新读取再保存"), { status: 409, statusCode: 409, code: CONFLICT_ERROR_CODES.REVISION_CONFLICT });
          }
          s.strategy = { ...s.strategy, [provider]: value };
          if (hasAutoSwitch) applyAutoSwitch(s);
        });
        this.invalidate();
        return this.explain().routing;
      }
      if (strategy === undefined && affinity === undefined && lennyChannelOrder === undefined && lennyPausedSources === undefined) fail("Invalid strategy");
      if (hasAutoSwitch) updateSelector(this.dataDir, (s) => { applyAutoSwitch(s); });
      if (strategy !== undefined) next.routing[engine] = strategy;
      if (affinity !== undefined) { next.affinity = affinity; next.affinityConfigured = true; }
      if (lennyChannelOrder !== undefined) next.lennyChannelOrder = lennyChannelOrder.filter((s) => (LENNY_SOURCES as readonly string[]).includes(s));
      if (lennyPausedSources !== undefined) next.lennyPausedSources = lennyPausedSources.filter((s) => (LENNY_SOURCES as readonly string[]).includes(s));
    } else {
      const req = UpdateModelsRequest.parse(body);
      if (!req.sources.length || new Set(req.sources.map((s) => s.source)).size !== req.sources.length) fail("Invalid sources");
      for (const s of req.sources) {
        assertNotClaudeTeamSource({ source: s.source });
        const source = z.enum(LENNY_SOURCES).parse(s.source);
        if (String(next.revision) !== s.revision) {
          throw Object.assign(new Error("模型配置已在别处更新，请刷新后重试"), { status: 409, statusCode: 409, code: CONFLICT_ERROR_CODES.REVISION_CONFLICT });
        }
        if (!s.changes.length || new Set(s.changes.map((c) => c.id)).size !== s.changes.length) fail("Invalid changes");
        const known = routing.models.filter((m) => m.offers.some((o) => o.source === source));
        const effectiveSeed = this.explain().effectiveDisabledModels[source] ?? [];
        const disabled = new Set(this.state.disabledModels[source] ?? effectiveSeed);
        for (const ch of s.changes) {
          if (!known.some((m) => m.id === ch.id)) fail("Unknown offer");
          const canonicalId = ch.id.replace(/^lenny(?::model)?\//, "");
          if (ch.enabled) { disabled.delete(ch.id); disabled.delete(canonicalId); } else disabled.add(canonicalId);
        }
        next.disabledModels[source] = [...disabled].sort();
      }
    }
    this.replace(next);
    return this.explain().routing;
  }
}
