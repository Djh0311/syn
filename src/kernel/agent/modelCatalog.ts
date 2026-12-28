import { loadCliAdapter } from "./cliAdapterLoader";
import { ompDefault, ompEnvironment, ompProfileId, resolveOmpProfile } from "./officialAccountCli";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { publicField } from "../../adapters/legacy-magpie/liveFeed";
import { selectorPath } from "../../infra/gateway/selector";
import { readApiKeyProviderMetadataUnlocked } from "../../infra/gateway/credentialBundleOwner";
import { parseApiKeyModelId, PURE_LABOR_POOL_PROVIDER_ID } from "../../shared/contracts/apiKeyProviders";
import { createBlackboxLogger } from "../../shared/blackbox";
import { splitHyphenEffortSuffix, splitLegacyModelEffort, stripModelEffortSuffix } from "../../shared/modelIdentity";
import { sanitizeErrorText, AcpModelDescriptor, type ErrorEnvelope, type ThreadRecord } from "../../shared/protocol";
import { isOfficialCursorEntry, isOfficialDevinEntry, isOfficialFactoryEntry, isOfficialOpenCodeEntry, type Entry } from "../acpEntries";
import {
  assertDevinSessionAuthenticated,
  isDevinAuthError,
  nativeVaultProviderForEntry,
  withCursorAntiHangEnv,
  FactoryAccountRpc, resolveNativeVaultAccount, sha256Hex,
} from "./nativeAcpAuth";
import { createNativeAccountRpc, probeDevinAuth, withDevinInProcessArgs } from "./devinAuth";
import {
  assertEntryModelEnabled,
  isEntryModelDisabled,
  type ModelEnablementCheckOptions,
  type SensitiveSourceDescriptor,
} from "../gateway/modelEnablementGuard";
import { buildThreadGuardOptions } from "./sensitiveReferenceGuard";
import {
  applyEntryModelVisibility,
  probeOpenCodeAuthStatus,
  probeOpenCodeModelsQuick,
  type ExecFileLike,
  type OpenCodeAuthStatusSnapshot,
} from "./opencodeAuth";
import { Rpc, type RpcData } from "../acpRpc";
import { ClaudeCliRunner, entryModelId, isCodexEntry, normalizeModelId, probeClaudeAuth, probeClaudeCapabilities, splitModelEffort } from "../claudeAdapter";
import { loadRuntimeSettings } from "../config";
import {
  applyConfigCatalogCompleteness,
  assertConfigWriteAllowed,
  commitSessionConfigOptions,
  findNormalizedEffortOption,
  flattenOptionChoices,
  hasAcpPrebakedEffortModelId,
  legacySetModelFallback,
  normalizeConfigOptions,
  normalizeConfigOptionsDetailed,
  projectModelsFromConfigOptions,
  sanitizeAcpModelId,
} from "./configOptions";
import {
  DEFAULT_PROBE_WAIT_MS,
  buildMcpSessionParams,
  isStickyAgyEntry,
  type EngineHost,
  type ManagedModelResolution,
  type Session,
  type SessionRpc,
} from "./types";

const execFileAsync = promisify(execFile);

const DEVIN_EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const DEVIN_STANDARD_FIVE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const DEVIN_TIER_SUFFIX_RE = /^(.*?)-(priority|fast|lightning|1m)$/i;
const DEVIN_EFFORT_SUFFIX_RE = /^(.*?)-(none|minimal|low|medium|high|xhigh|max)$/i;
const DEVIN_FIXED_LEGACY_RE =
  /^(?:adaptive|claude-(?:opus|sonnet)-4-6(?:-thinking)?(?:-1m)?|kimi-k2-[67]|swe-1-6)$/i;

export interface DevinModelFamilySpec {
  variants: Array<{
    model_uid: string;
    label?: string;
    max_context_tokens?: number;
    max_output_tokens?: number;
  }>;
}

function parseDevinModelUid(uid: string): { base: string; effort?: string; tier: string } {
  let base = uid.trim();
  let tier = "";
  const tierMatch = DEVIN_TIER_SUFFIX_RE.exec(base);
  if (tierMatch) {
    tier = tierMatch[2].toLowerCase();
    base = tierMatch[1];
  }
  const effortMatch = DEVIN_EFFORT_SUFFIX_RE.exec(base);
  if (effortMatch) {
    return { base: effortMatch[1], effort: effortMatch[2].toLowerCase(), tier };
  }
  return { base, tier };
}

function sortDevinEfforts(efforts: Iterable<string>): string[] {
  const rank = new Map<string, number>(DEVIN_EFFORT_ORDER.map((e, i) => [e, i]));
  return [...new Set([...efforts].map((e) => e.trim().toLowerCase()).filter(Boolean))].sort(
    (a, b) => (rank.get(a) ?? 99) - (rank.get(b) ?? 99),
  );
}

export async function probeDevinModelsQuick(opts: {
  bin?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  execFileImpl?: ExecFileLike;
}): Promise<DevinModelFamilySpec[] | null> {
  const binaryPath = opts.bin?.trim();
  if (!binaryPath) return null;
  const runExec: ExecFileLike =
    opts.execFileImpl ?? ((file, args, options) => execFileAsync(file, [...args], options));
  try {
    const { stdout } = await runExec(binaryPath, ["models", "list", "--format", "json"], {
      env: opts.env ?? process.env,
      timeout: opts.timeoutMs ?? 4000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    const parsed = JSON.parse(String(stdout ?? "")) as { families?: unknown };
    if (!Array.isArray(parsed?.families)) return null;
    return parsed.families.filter(
      (f): f is DevinModelFamilySpec => Boolean(f && typeof f === "object" && Array.isArray((f as DevinModelFamilySpec).variants)),
    );
  } catch (err) {
    console.warn("[modelCatalog] devin models list 探测失败，使用标准档位兜底:", err instanceof Error ? err.message : String(err));
    return null;
  }
}

export function applyDevinCatalogEfforts(
  models: readonly AcpModelDescriptor[],
  opts?: {
    devinFamilies?: DevinModelFamilySpec[] | null;
    fallbackObservedEfforts?: readonly string[];
    defaultModelId?: string;
  },
): AcpModelDescriptor[] {
  if (!models.length) return [];
  const familyByUid = new Map<string, DevinModelFamilySpec>();
  for (const fam of opts?.devinFamilies ?? []) {
    for (const v of fam.variants) {
      if (typeof v?.model_uid === "string" && v.model_uid.trim()) {
        familyByUid.set(v.model_uid.trim(), fam);
      }
    }
  }
  const hasCliFamilies = familyByUid.size > 0;
  const observedSet = new Set((opts?.fallbackObservedEfforts ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean));
  const hasIndependentEffort = observedSet.size > 0 || !hasCliFamilies;

  const baseCounts = new Map<string, number>();
  for (const m of models) {
    const h = splitHyphenEffortSuffix(m.modelId.trim());
    if (h?.baseId) {
      const k = h.baseId.trim().toLowerCase();
      baseCounts.set(k, (baseCounts.get(k) ?? 0) + 1);
    }
  }

  return models.map((m) => {
    const id = m.modelId.trim();
    if (/^fusion-/i.test(id) || DEVIN_FIXED_LEGACY_RE.test(id)) return m;
    const parsed = parseDevinModelUid(id);
    const hasSiblingVariants = Boolean(
      parsed.effort && (baseCounts.get(parsed.base.toLowerCase()) ?? 0) >= 2,
    );
    const cleanBaseFields = (): AcpModelDescriptor => {
      if (hasSiblingVariants || !m.variantEffort) return { ...m };
      const { variantEffort: _ve, familyId: _fid, ...rest } = m;
      return rest;
    };

    if (hasCliFamilies) {
      const fam = familyByUid.get(id);
      if (fam) {
        const matchingVariants = fam.variants.filter((v) => {
          const vp = parseDevinModelUid(v.model_uid);
          return vp.base === parsed.base && vp.tier === parsed.tier;
        });
        const collected = matchingVariants.map((v) => parseDevinModelUid(v.model_uid).effort).filter((e): e is string => Boolean(e));
        const hasBareVariant = matchingVariants.some((v) => !parseDevinModelUid(v.model_uid).effort);
        if (hasBareVariant && collected.length > 0) {
          const nameEffort = /\b(none|minimal|low|medium|high|xhigh|max)\b$/i.exec(m.name.trim())?.[1]?.toLowerCase();
          if (nameEffort && !collected.includes(nameEffort)) collected.push(nameEffort);
          else if (!parsed.effort && !collected.includes("high")) collected.push("high");
          else if (parsed.effort === "medium" && !collected.includes("max")) collected.push("max");
        }
        const exactVariant = fam.variants.find((v) => v.model_uid === id);
        const contextPatch = {
          ...(!m.contextWindow && exactVariant?.max_context_tokens ? { contextWindow: exactVariant.max_context_tokens } : {}),
          ...(!m.maxOutputTokens && exactVariant?.max_output_tokens ? { maxOutputTokens: exactVariant.max_output_tokens } : {}),
        };
        if (collected.length > 0) {
          const efforts = sortDevinEfforts(collected);
          const defEffort =
            m.defaultEffort ??
            parsed.effort ??
            (efforts.includes("medium") ? "medium" : efforts[0]);
          return { ...cleanBaseFields(), ...contextPatch, efforts, defaultEffort: defEffort };
        }
        return { ...m, ...contextPatch };
      }
    }

    if (!hasIndependentEffort) return m;
    if (m.efforts?.length) {
      return cleanBaseFields();
    }
    const baseEfforts = [...DEVIN_STANDARD_FIVE_EFFORTS];
    if (opts?.defaultModelId && id === opts.defaultModelId) {
      for (const e of observedSet) {
        if (!baseEfforts.includes(e as (typeof DEVIN_STANDARD_FIVE_EFFORTS)[number])) baseEfforts.push(e as (typeof DEVIN_STANDARD_FIVE_EFFORTS)[number]);
      }
    }
    const efforts = sortDevinEfforts(baseEfforts);
    const defEffort =
      m.defaultEffort ??
      parsed.effort ??
      (efforts.includes("medium") ? "medium" : efforts[0]);
    return { ...cleanBaseFields(), efforts, defaultEffort: defEffort };
  });
}

export function buildManagedSelectorEnv(dir: string): NodeJS.ProcessEnv {
  const rt = loadRuntimeSettings(dir);
  const mode = process.env.SYN_GATEWAY_BACKEND ?? rt.gatewayBackend;
  const ownUrl = (
    process.env.SYN_GATEWAY_URL ??
    process.env.SYN_OWN_GATEWAY_URL ??
    rt.ownGatewayUrl ??
    (mode === "own" ? "http://127.0.0.1:3460" : undefined)
  )?.trim();
  return {
    SYN_SELECTOR_OVERRIDES: selectorPath(dir),
    SYN_V2_DATA_DIR: dir,
    ...(mode ? { SYN_GATEWAY_BACKEND: mode } : {}),
    ...(mode === "own" && ownUrl ? { SYN_GATEWAY_URL: ownUrl } : {}),
  };
}

function isAgyAcpEntry(entry: Entry): boolean {
  if (isStickyAgyEntry(entry.id) || entry.id === "agy-acp") return true;
  const base = path.basename(entry.command || "").toLowerCase();
  return base === "agy-acp" || base === "agy-acp.exe" || base === "agy-acp.cmd" || base === "agy-acp.bat";
}

export function managedAcpEnv(dir: string, entry: Entry): NodeJS.ProcessEnv {
  return {
    ...buildManagedSelectorEnv(dir),
    ...(isAgyAcpEntry(entry) ? { SYN_ACP_NO_HOLD_END_TURN: "1" } : {}),
  };
}

type FactoryProbe = Awaited<ReturnType<typeof loadCliAdapter>> & { accountId?: string; error?: unknown };

function cachedProbeTime(dir: string, entry: Entry): string | undefined {
  if (!entry.models.length) return undefined;
  if (entry.probeCachedAt) return entry.probeCachedAt;
  const file = path.join(dir, "modules", "entries", "catalog-cache.json");
  try {
    if (!fs.existsSync(file)) return undefined;
    const row = JSON.parse(fs.readFileSync(file, "utf8"))?.[entry.id];
    if (row?.updatedAt && (!entry.version || entry.version === row.version) &&
        row.models?.length === entry.models.length && entry.models.every((m,i) => m.modelId === row.models[i]?.modelId)) {
      return new Date(row.updatedAt).toISOString();
    }
  } catch {
    console.warn("[modelCatalog] 无法读取模型缓存时间");
  }
  return undefined;
}

export async function probeEntry(
  host: EngineHost,
  probeFlights: Map<string, Promise<Entry | undefined>>,
  entry: Entry,
  cwd: string,
): Promise<Entry> {
  let factory: FactoryProbe | undefined;
  const parts: unknown[] = [entry.id, entry.command, entry.args];
  if (isOfficialFactoryEntry(entry)) {
    factory = await loadCliAdapter(host.dir);
    try {
      const account = await resolveNativeVaultAccount({ provider: "factory", dir: host.dir, ownGatewayUrl: host.getOwnGatewayUrl?.() });
      factory.accountId = account?.accountId;
    } catch (error) {
      factory.error = error;
    }
    const { adapter, adapterSha, configRev } = factory;
    let binary: fs.Stats | undefined;
    try { binary = fs.statSync(entry.command, { throwIfNoEntry: false }); }
    catch (error) { factory.error ??= error; }
    const accountScope = sha256Hex(JSON.stringify([host.getOwnGatewayUrl?.(), factory.accountId ?? host.getNativeAccountLabel?.("factory"),
      entry.env?.HOME ?? process.env.HOME, entry.env?.FACTORY_API_KEY ?? process.env.FACTORY_API_KEY, Boolean(factory.error)]));
    const ctx = { entryId: entry.id, command: entry.command, args: entry.args, cliVersion: entry.version, adapterSha, configRev, accountScope };
    parts.push(entry.version, binary?.mtimeMs, adapterSha, configRev, accountScope, ...adapter.probeCacheKeyParts(ctx));
  }
  const key = JSON.stringify(parts);
  let flight = probeFlights.get(key);
  if (!flight) {
    flight = probeOnce(host, entry, cwd, factory).finally(() => probeFlights.delete(key));
    probeFlights.set(key, flight);
  }
  const result = await flight;
  if (result) {
    const timestamp = result.probeSucceeded ? new Date().toISOString() : cachedProbeTime(host.dir, entry);
    entry.probeCachedAt = timestamp;
    // The gateway probes a shallow snapshot and copies a fixed subset of fields back.
    if (factory && host.lookup) {
      try {
        const backing = host.lookup(entry.id);
        if (backing.models === entry.models) backing.probeCachedAt = timestamp;
      } catch {
        console.warn("[modelCatalog] 探测期间入口已移除，跳过缓存时间回写");
      }
    }
  }
  if (result && result !== entry) {
    if (result.probeSucceeded || !factory) {
      entry.models = result.models;
      entry.defaultModelId = result.defaultModelId;
    }
    entry.authState = result.authState;
    entry.authDetail = result.authDetail;
    entry.version = result.version;
    entry.probeSucceeded = result.probeSucceeded;
    entry.probeError = result.probeError;
    entry.capabilitySource = result.capabilitySource;
    entry.capabilities = { ...result.capabilities };
  }
  return entry;
}

async function applyOpenCodeAuthStatus(next: Entry, authPromise: Promise<OpenCodeAuthStatusSnapshot>): Promise<void> {
  try {
    const auth = await authPromise;
    if (!next.version && auth.version) next.version = auth.version;
    if (auth.authState === "ready") {
      next.authState = "ready";
      next.authDetail = auth.providers.map((p) => p.name).join(" · ") || auth.message;
    } else if (auth.authState === "logged_out") {
      next.authState = "logged_out";
      next.authDetail = auth.message;
    } else {
      next.authState = "unknown";
      next.authDetail = auth.message;
    }
  } catch (err) {
    console.warn("[modelCatalog] OpenCode 登录状态探测异常:", err);
    next.authState = "unknown";
    next.authDetail = sanitizeErrorText(err instanceof Error ? err.message : String(err ?? "无法确认 OpenCode 登录状态"));
  }
}

async function probeOnce(host: EngineHost, entry: Entry, cwd: string, factory?: FactoryProbe): Promise<Entry> {
  if (entry.transport === "claude-cli") {
    const [status, caps] = await Promise.all([
      probeClaudeAuth(entry.command),
      probeClaudeCapabilities(entry.command, undefined, host.dir),
    ]);
    host.setClaudeAccountLabel(status.email ? [status.email, status.orgName].filter(Boolean).join(" · ") : undefined);
    entry.authState = status.error ? "unknown" : status.loggedIn ? "ready" : "logged_out";
    entry.authDetail = status.error ?? undefined;
    entry.version = status.version ?? undefined;
    const probeOk = caps.probeSucceeded !== false;
    entry.probeSucceeded = probeOk;
    entry.probeError = probeOk ? null : (caps.probeError ?? status.error ?? "模型探测未完成");
    entry.capabilitySource = probeOk ? "session_verified" : "static_seed";
    if (probeOk && caps.models.length) {
      entry.models = applyEntryModelVisibility(host.dir, entry.id, caps.models);
    }
    if (probeOk && caps.defaultModelId) entry.defaultModelId = caps.defaultModelId;
    return entry;
  }
  const next: Entry = {
    ...entry,
    capabilities: { ...entry.capabilities },
    models: [...entry.models],
  };
  let rpc: SessionRpc | undefined;
  let probeScratchDir: string | undefined;
  let opencodeAuthPromise: Promise<OpenCodeAuthStatusSnapshot> | undefined;
  let devinAuthPromise: ReturnType<typeof probeDevinAuth> | undefined;
  let devinSpawnEnv: NodeJS.ProcessEnv | undefined;
  let resolvedVaultAccount: string | undefined;
  try {
    if (factory?.error) throw factory.error;
    const probeEnv = { ...buildManagedSelectorEnv(host.dir) };
    if (entry.id === "omp") {
      const profile = resolveOmpProfile(entry, ompProfileId(ompDefault(host.dir)));
      Object.assign(probeEnv, ompEnvironment(profile));
    }
    if (isStickyAgyEntry(entry.id)) {
      probeScratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-agy-probe-"));
      probeEnv.AGY_ROUTER_STATE_PATH = path.join(probeScratchDir, "router_state.json");
      probeEnv.AGY_ROUTER_EVENTS_PATH = path.join(probeScratchDir, "router_events.jsonl");
      probeEnv.AGY_ROUTER_DISABLE_GLOBAL_SYNC = "1";
      probeEnv.SYN_PROBE_TRACELESS = "1";
    }
    const isDevin = isOfficialDevinEntry(entry);
    const isFactory = isOfficialFactoryEntry(entry);
    const isCursor = isOfficialCursorEntry(entry);
    const probeEntrySpec: Entry = isDevin
      ? { ...entry, args: withDevinInProcessArgs(entry.args) }
      : entry;
    const effectiveProbeEnv = withCursorAntiHangEnv(probeEntrySpec, probeEnv);
    const isOpenCode = isOfficialOpenCodeEntry(entry);
    opencodeAuthPromise = isOpenCode
      ? probeOpenCodeAuthStatus({
          bin: entry.command,
          env: { ...process.env, ...effectiveProbeEnv, ...entry.env },
          timeoutMs: 4000,
        })
      : undefined;
    const nativeProvider = nativeVaultProviderForEntry(probeEntrySpec);
    const receiveProbe = (m: RpcData) => {
      if (m.id != null) rpc?.send({ id: m.id, error: { code: -32601, message: "Unsupported" } });
    };
    rpc = factory
      ? new FactoryAccountRpc(probeEntrySpec, cwd, host.dir, receiveProbe, () => {}, effectiveProbeEnv,
          host.getOwnGatewayUrl?.(), factory.accountId, { factoryAdapter: factory.adapter, accountResolved: true,
            onResolvedAccount: acct => { resolvedVaultAccount = acct; } })
      : nativeProvider
      ? createNativeAccountRpc(nativeProvider, {
          entry: probeEntrySpec,
          cwd,
          dir: host.dir,
          receive: receiveProbe,
          exit: () => {},
          env: effectiveProbeEnv,
          ownGatewayUrl: host.getOwnGatewayUrl?.(),
          onResolvedAccount: (acct) => {
            resolvedVaultAccount = acct;
          },
        })
      : new Rpc(probeEntrySpec, cwd, host.dir, receiveProbe, () => {}, effectiveProbeEnv);
    host.probes.add(rpc);
    const initResult = await rpc.init();
    devinSpawnEnv =
      isDevin && "getAccountEnv" in rpc && typeof rpc.getAccountEnv === "function"
        ? (rpc.getAccountEnv as () => NodeJS.ProcessEnv | undefined)()
        : undefined;
    devinAuthPromise = isDevin ? probeDevinAuth(entry.command, undefined, devinSpawnEnv) : undefined;
    const devinModelsPromise = isDevin
      ? probeDevinModelsQuick({
          bin: entry.command,
          env: { ...process.env, ...effectiveProbeEnv, ...entry.env, ...devinSpawnEnv },
        })
      : undefined;
    const cliVersion = publicField(initResult?.agentInfo?.version);
    const agentCaps = initResult?.agentCapabilities ?? {};
    const observedCapabilities = { ...entry.capabilities };
    if (typeof agentCaps.loadSession === "boolean") observedCapabilities.loadSession = agentCaps.loadSession;
    const result = await rpc.call("session/new", buildMcpSessionParams(host.servers, entry, cwd), isCursor ? 20_000 : undefined);
    assertDevinSessionAuthenticated(entry, result.configOptions);
    const normalized = result.configOptions !== undefined ? normalizeConfigOptions(result.configOptions) : undefined;
    const parsed = factory?.adapter.parseCatalogAndEfforts(result, result.models);
    const projected = parsed ? {
      defaultModelId: parsed.defaultModelId,
      models: parsed.models.length ? AcpModelDescriptor.array().parse(parsed.models.map(m => ({
        ...m, name: m.name || m.modelId, capabilitySource: "session_verified",
      }))) : undefined,
    } : projectModelsFromConfigOptions(normalized, result.models);
    // Publication is atomic: a partial handshake from a failed probe never leaks
    // into the descriptor, and a successful probe replaces the whole public
    // catalog/capability summary in one object.
    if (projected.models !== undefined) {
      let resolvedModels = projected.models;
      if (isDevin) {
        const effortOpt = findNormalizedEffortOption(normalized);
        const devinFamilies = await devinModelsPromise;
        resolvedModels = applyDevinCatalogEfforts(resolvedModels, {
          devinFamilies,
          fallbackObservedEfforts: effortOpt ? flattenOptionChoices(effortOpt).map((c) => c.value) : undefined,
          defaultModelId: projected.defaultModelId,
        });
      }
      resolvedModels = applyEntryModelVisibility(host.dir, next.id, resolvedModels);
      if (!isDevin && !isFactory) {
        const effortOpt = findNormalizedEffortOption(normalized);
        const effortChoices = effortOpt ? flattenOptionChoices(effortOpt).map((c) => c.value) : [];
        if (effortChoices.length) {
          const defEffort = effortOpt?.currentValue || (effortChoices.includes("default") ? "default" : effortChoices[0]);
          const enabledModels = resolvedModels.filter((m) => m.enabled !== false);
          const hasLegacyModels = Array.isArray(result.models?.availableModels) && result.models.availableModels.length > 0;
          const isPrebakedEntry =
            !isOpenCode &&
            enabledModels.some(
              (m) =>
                Boolean(m.variantEffort) ||
                (hasLegacyModels && hasAcpPrebakedEffortModelId(m.modelId)),
            );
          if (!isPrebakedEntry) {
            resolvedModels = resolvedModels.map((m) => {
              if (m.efforts?.length || m.variantEffort) return m;
              if (hasLegacyModels && hasAcpPrebakedEffortModelId(m.modelId)) return m;
              if (/orchestrator/i.test(m.modelId)) return m;
              return { ...m, efforts: effortChoices, ...(defEffort ? { defaultEffort: defEffort } : {}) };
            });
          }
        }
      }
      next.models = resolvedModels;
      next.defaultModelId = projected.defaultModelId;
    } else if (projected.defaultModelId !== undefined) {
      next.defaultModelId = projected.defaultModelId;
    }
    if (isOpenCode && !next.models.length) {
      try {
        const quick = await probeOpenCodeModelsQuick({
          dir: host.dir,
          bin: entry.command,
          env: { ...process.env, ...probeEnv, ...entry.env },
        });
        if (quick.length) next.models = quick;
      } catch (quickErr) {
        console.warn("[modelCatalog] opencode models 快速种子失败:", quickErr);
      }
    }
    next.capabilities = observedCapabilities;
    if (cliVersion) next.version = cliVersion;
    else delete next.version;
    if (projected.models === undefined) {
      // A successful initialize/session handshake is not model evidence.
      // Keep the previous static rows only as static seeds and require an
      // explicit authoritative enumeration before marking verification.
      next.probeSucceeded = false;
      next.probeError = "代理握手成功但未提供模型能力枚举";
      next.capabilitySource = entry.capabilitySource === "static_seed" || entry.managedCatalog === true ? "static_seed" : "unprobed";
    } else {
      next.probeSucceeded = true;
      next.probeError = null;
      const activeModels = next.models.filter((m) => m.enabled !== false);
      const verifyTarget = activeModels.length > 0 ? activeModels : next.models;
      const allModelsVerified =
        verifyTarget.length > 0 &&
        verifyTarget.every(
          (m) =>
            m.capabilitySource === "session_verified" ||
            Boolean(m.variantEffort) ||
            Boolean(m.efforts?.length),
        );
      next.capabilitySource = allModelsVerified ? "session_verified" : "static_seed";
    }
    if (nativeProvider && resolvedVaultAccount) {
      host.setNativeAccountLabel?.(nativeProvider, resolvedVaultAccount);
    }
    if (isOfficialDevinEntry(entry)) {
      next.authState = "ready";
      next.authDetail = undefined;
      const devinAuth = await (devinAuthPromise ?? probeDevinAuth(entry.command, undefined, devinSpawnEnv));
      const devinLabel = devinAuth.email || resolvedVaultAccount;
      if (devinLabel) host.setDevinAccountLabel(devinLabel);
      if (devinAuth.tier) {
        next.authDetail = devinLabel ? `${devinLabel} · ${devinAuth.tier}` : devinAuth.tier;
        host.setDevinAccountTier?.(devinAuth.tier);
      }
    } else if ((isOfficialFactoryEntry(entry) || isOfficialCursorEntry(entry)) && next.models.length > 0) {
      next.authState = "ready";
      next.authDetail = undefined;
    }
    if (opencodeAuthPromise) {
      await applyOpenCodeAuthStatus(next, opencodeAuthPromise);
    }
    return next;
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error ?? "探测失败");
    if (isOfficialOpenCodeEntry(entry) && !next.models.length) {
      try {
        const quick = await probeOpenCodeModelsQuick({
          dir: host.dir,
          bin: entry.command,
          env: { ...process.env, ...buildManagedSelectorEnv(host.dir), ...entry.env },
        });
        if (quick.length) next.models = quick;
      } catch (quickErr) {
        console.warn("[modelCatalog] opencode models 兜底种子失败:", quickErr);
      }
    }
    const preserveStaticCatalog = entry.capabilitySource === "static_seed" || entry.managedCatalog === true || (isOfficialOpenCodeEntry(entry) && next.models.length > 0);
    next.probeSucceeded = false;
    next.probeError = sanitizeErrorText(rawMsg) || "模型探测失败";
    next.capabilitySource = preserveStaticCatalog ? "static_seed" : "probe_failed";
    const errEnv = (error as { errorEnvelope?: ErrorEnvelope })?.errorEnvelope;
    const errCode = (error as { code?: unknown })?.code;
    if (isOfficialDevinEntry(entry)) {
      const devinAuth = devinAuthPromise
        ? await devinAuthPromise.catch(() => undefined)
        : errCode === -32603 || errCode === "-32603"
          ? await probeDevinAuth(entry.command, 2500, devinSpawnEnv).catch(() => undefined)
          : undefined;
      if (isDevinAuthError(error, devinAuth) || ((errCode === -32603 || errCode === "-32603") && devinAuth?.loggedIn !== true)) {
        next.authState = "logged_out";
        next.authDetail = "请前往用量页一键重新登录或在本机终端执行 devin auth login";
      }
    } else if (isOfficialFactoryEntry(entry)) {
      if (
        errEnv?.category === "login_expired" ||
        errCode === -32000 ||
        errCode === "login_expired" ||
        /authentication required|FACTORY_API_KEY|重新登录/i.test(String(error))
      ) {
        next.authState = "logged_out";
        next.authDetail = "请前往用量页一键重新登录或运行 droid 完成官方登录";
        next.probeError = "Factory 认证失败，请在用量页检查登录状态" + (String(errCode) === "-32000" ? "（-32000）" : "");
      }
    } else if (isOfficialCursorEntry(entry)) {
      if (
        errEnv?.category === "login_expired" ||
        errCode === -32000 ||
        errCode === "login_expired" ||
        /authentication required|cursor_login|agent login|重新登录/i.test(String(error))
      ) {
        next.authState = "logged_out";
        next.authDetail = "请前往用量页一键重新登录或执行 agent login";
      }
    }
    if (opencodeAuthPromise) {
      await applyOpenCodeAuthStatus(next, opencodeAuthPromise);
    }
    return next;
  } finally {
    if (rpc) {
      await rpc.close();
      host.probes.delete(rpc);
    }
    if (probeScratchDir) {
      try {
        fs.rmSync(probeScratchDir, { recursive: true, force: true });
      } catch {
        /* best-effort scratch cleanup */
      }
    }
  }
}

export function noteSkippedEffort(dir: string, modelLabel: string, effortVal: string, customNote?: string) {
  const msg = customNote || `模型「${modelLabel}」不支持思考档位「${effortVal}」，已按模型默认运行`;
  createBlackboxLogger({ name: "kernel", dataDir: dir }).write("acp/effort", msg);
  console.info("[AcpEngine]", msg);
}

export interface TurnProjectGuardContext {
  projectName?: string | null;
  projectCwd?: string | null;
  kbDir?: string | null;
  additionalSources?: readonly SensitiveSourceDescriptor[] | null;
}

function isPureLaborCatalogDescriptor(
  modelId: string,
  desc?: Pick<AcpModelDescriptor, "apiKeyGroup">,
  dir?: string,
): boolean {
  if (desc?.apiKeyGroup === "pure_labor") return true;
  const parsed = parseApiKeyModelId(modelId);
  if (!parsed) return false;
  if (parsed.providerId === PURE_LABOR_POOL_PROVIDER_ID) return true;
  if (desc?.apiKeyGroup === "standard") return false;
  if (dir) {
    try {
      return readApiKeyProviderMetadataUnlocked(dir).some(
        (p) => p.providerId === parsed.providerId && p.group === "pure_labor",
      );
    } catch (err) {
      void err;
    }
  }
  return false;
}

function isImplicitlyExcludedApiKeyDescriptor(
  modelId: string,
  desc?: Pick<AcpModelDescriptor, "apiKeyGroup" | "isApiKeyModel">,
  dir?: string,
): boolean {
  if (desc?.isApiKeyModel === true || Boolean(parseApiKeyModelId(modelId))) return true;
  return isPureLaborCatalogDescriptor(modelId, desc, dir);
}

export async function resolveManagedModelStep(
  host: EngineHost,
  entryId: string,
  requestedModelId: string | null | undefined,
  sessionCurrentModel: string | undefined,
  requestedEffort: string | undefined,
  fallbackLabel: string,
  entry?: Entry,
  projectContext?: TurnProjectGuardContext,
): Promise<{ resolution?: ManagedModelResolution; requestedEffort: string | undefined }> {
  const resolver = host.getResolveManagedModel() as
    | ((
        entryId: string,
        requestedModelId?: string | null,
        sessionCurrentModel?: string,
        requestedEffort?: string | null,
        projectContext?: TurnProjectGuardContext,
      ) => ManagedModelResolution | Promise<ManagedModelResolution>)
    | undefined;
  const resolution = await resolver?.(entryId, requestedModelId, sessionCurrentModel, requestedEffort, projectContext);
  if (resolution?.error) {
    throw Object.assign(Error(resolution.error), {
      code: resolution.code,
      statusHint: resolution.status,
      source: "local",
      stage: "preflight",
    });
  }
  const effectiveEffort = resolution?.skippedEffort ? undefined : requestedEffort;
  if (entry) {
    const modelToCheck = resolution?.modelId ?? requestedModelId ?? sessionCurrentModel;
    if (modelToCheck) {
      assertEntryModelEnabled(entry, modelToCheck, {
        dir: host.dir,
        effort: effectiveEffort,
        ...projectContext,
      });
    }
  }
  if (resolution?.skippedEffort) {
    noteSkippedEffort(host.dir, resolution.modelId ?? fallbackLabel, resolution.skippedEffort, resolution.effortNote);
    return { resolution, requestedEffort: undefined };
  }
  return { resolution, requestedEffort };
}

function preservesBracketedEffortForEntry(entry: Entry, modelId: string): boolean {
  const bracket = splitLegacyModelEffort(modelId.trim());
  if (!bracket.effort) return false;
  const base = bracket.modelId;
  const effort = bracket.effort.toLowerCase();
  // A base that is itself a pre-baked effort variant (or another bracketed
  // value) is the double-suffix pollution this sanitizer must continue to heal.
  if (!base || hasAcpPrebakedEffortModelId(base) || /[[\]]/.test(base)) return false;
  if (entry.transport === "claude-cli") return true;
  const descriptor = (entry.models ?? []).find((m) => m.modelId === base);
  return !!descriptor?.efforts?.some((value) => value.toLowerCase() === effort);
}

/** The active session decides whether a tier is part of the ID or a separate option. */
export function acpModelSelection(
  s: Pick<Session, "modelConfigId" | "effortConfigId" | "modelOptions" | "advertisedModels">,
  wantedModel: string,
  requestedEffort?: string,
) {
  const parsed = splitModelEffort(wantedModel);
  const hyphenSplit = !parsed.effort ? splitHyphenEffortSuffix(wantedModel) : null;
  const splitBase = parsed.effort && parsed.model ? parsed.model : hyphenSplit?.baseId;
  const hasSiblingPrebakedInOptions = Boolean(
    splitBase &&
      s.modelOptions &&
      [...s.modelOptions].filter((opt) => {
        const optStripped = stripModelEffortSuffix(opt);
        return optStripped.modelId.toLowerCase() === splitBase.toLowerCase() && Boolean(optStripped.effort);
      }).length >= 2,
  );
  const hasIndependentEffortCtrl = Boolean(
    s.effortConfigId && s.modelOptions?.has(wantedModel) && !hasSiblingPrebakedInOptions,
  );
  const isPrebakedAdvertised = Boolean(
    !hasIndependentEffortCtrl &&
      (s.modelOptions?.has(wantedModel) ||
        (!s.modelOptions?.size && !s.effortConfigId && s.advertisedModels?.has(wantedModel))) &&
      hasAcpPrebakedEffortModelId(wantedModel),
  );
  const singleWireSibling =
    !s.modelOptions?.has(wantedModel) && splitBase && s.modelOptions?.size && !hasSiblingPrebakedInOptions
      ? [...s.modelOptions].find((opt) => stripModelEffortSuffix(opt).modelId.toLowerCase() === splitBase.toLowerCase())
      : undefined;
  const desiredEffort = hasIndependentEffortCtrl
    ? (parsed.effort ?? requestedEffort ?? hyphenSplit?.effort)
    : singleWireSibling
      ? (parsed.effort ?? hyphenSplit?.effort ?? requestedEffort)
      : (parsed.effort ?? hyphenSplit?.effort ?? (!isPrebakedAdvertised ? requestedEffort : undefined));
  const wantsSplit = Boolean(
    !isPrebakedAdvertised &&
      desiredEffort &&
      splitBase &&
      s.modelConfigId &&
      !s.modelOptions?.has(wantedModel) &&
      (s.modelOptions?.has(splitBase) || (!s.modelOptions?.size && Boolean(s.effortConfigId))),
  );
  const useConfig = s.modelConfigId && (!s.modelOptions?.size || s.modelOptions.has(wantedModel));
  const configModel = singleWireSibling && s.modelConfigId
    ? singleWireSibling
    : wantsSplit
      ? splitBase
      : useConfig
        ? wantedModel
        : undefined;
  return { configModel, splitBase, desiredEffort, isPrebakedAdvertised };
}

export async function negotiateTurnModelAndEffort(
  host: EngineHost,
  probeFlights: Map<string, Promise<Entry | undefined>>,
  id: string,
  thread: ThreadRecord,
  entry: Entry,
  s: Session,
  requestedEffortInput: string | undefined,
  baseGuardOverride?: ModelEnablementCheckOptions,
): Promise<void> {
  let requestedEffort = requestedEffortInput;
  const baseGuard = baseGuardOverride ?? buildThreadGuardOptions(host, thread, requestedEffort);
  const sharedGuardContext: ModelEnablementCheckOptions = {
    dir: baseGuard.dir ?? host.dir,
    projectName: baseGuard.projectName,
    projectCwd: baseGuard.projectCwd,
    kbDir: baseGuard.kbDir,
    ...(baseGuard.additionalSources ? { additionalSources: baseGuard.additionalSources } : {}),
    ...(baseGuard.projectId ? { projectId: baseGuard.projectId } : {}),
    ...(baseGuard.caller ? { caller: baseGuard.caller } : {}),
    ...(baseGuard.account !== undefined ? { account: baseGuard.account } : {}),
  };
  const guardOpts = (effort?: string): ModelEnablementCheckOptions => ({ ...sharedGuardContext, effort });
  if (!thread.modelId && s.needsDefaultProbe) {
    s.needsDefaultProbe = false;
    if (!entry.defaultModelId) {
      s.defaultProbe = probeEntry(host, probeFlights, { ...entry }, s.cwd)
        .then((result) => {
          if (result.defaultModelId) s.defaultModel = result.defaultModelId;
        })
        .catch(() => {});
    }
  }
  let resolved: ManagedModelResolution | undefined;
  const effectiveModelToCheck = thread.modelId ?? (s.sid ? s.model : undefined);
  if (entry.id === "lenny" || !s.sid) {
    const step = await resolveManagedModelStep(
      host,
      entry.id,
      thread.modelId,
      s.model,
      requestedEffort,
      thread.modelId ?? entry.id,
      entry,
      sharedGuardContext,
    );
    resolved = step.resolution;
    requestedEffort = step.requestedEffort;
  } else if (effectiveModelToCheck) {
    assertEntryModelEnabled(entry, effectiveModelToCheck, guardOpts(requestedEffort));
  }
  if (s.restored && !thread.modelId && !resolved?.modelId && !entry.defaultModelId && s.defaultProbe) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, DEFAULT_PROBE_WAIT_MS);
    });
    try {
      await Promise.race([s.defaultProbe.catch(() => {}), timeout]);
    } finally {
      clearTimeout(timer);
    }
    s.defaultProbe = undefined;
    s.defaultModel = entry.defaultModelId ?? s.defaultModel;
    if (!entry.defaultModelId) {
      createBlackboxLogger({ name: "kernel", dataDir: host.dir })
        .write("acp/model", "入口默认模型未及时确认，本轮沿用会话当前模型");
    }
  }
  const rawDefaultCandidate = entry.defaultModelId ?? s.defaultModel;
  const rawDefaultDesc = rawDefaultCandidate
    ? (entry.models ?? []).find((m) => m.modelId === rawDefaultCandidate)
    : undefined;
  const defaultCandidate =
    rawDefaultCandidate && !isImplicitlyExcludedApiKeyDescriptor(rawDefaultCandidate, rawDefaultDesc, host.dir)
      ? rawDefaultCandidate
      : undefined;
  const fallbackDefault =
    defaultCandidate && !isEntryModelDisabled(entry, defaultCandidate, guardOpts(requestedEffort))
      ? defaultCandidate
      : ((entry.models ?? []).find(
          (m) =>
            !isImplicitlyExcludedApiKeyDescriptor(m.modelId, m, host.dir) &&
            !isEntryModelDisabled(entry, m.modelId, guardOpts(requestedEffort)),
        )?.modelId ?? defaultCandidate);
  const requested = resolved?.modelId ?? thread.modelId ?? fallbackDefault;
  if (requested) {
    assertEntryModelEnabled(entry, requested, guardOpts(requestedEffort));
  }
  const liveIds = new Set([...(s.modelOptions ?? []), ...(s.advertisedModels ?? [])]);
  const model = entryModelId(entry, requested, liveIds);
  const trustedBaseIds = new Set([...liveIds, ...(entry.models ?? []).map((m) => m.modelId)]);
  const preserveBracketedEffort = !!model && preservesBracketedEffortForEntry(entry, model);
  if (preserveBracketedEffort) {
    const bracketBase = splitLegacyModelEffort(model!).modelId;
    if (bracketBase) trustedBaseIds.delete(bracketBase);
  }
  const cleanModel = model ? sanitizeAcpModelId(model, s.effortConfigId ? new Set() : trustedBaseIds) : model;
  if (model && !s.closing) {
    const wantedModel = cleanModel ?? model!;
    const { configModel, splitBase, desiredEffort, isPrebakedAdvertised } = acpModelSelection(s, wantedModel, requestedEffort);
    assertEntryModelEnabled(entry, configModel ?? wantedModel, guardOpts(desiredEffort));
    const previousModel = s.model;
    const setModel = async () => {
      assertConfigWriteAllowed(s, "model", wantedModel, false);
      const fallbackWire = preserveBracketedEffort
        ? wantedModel
        : legacySetModelFallback(wantedModel, new Set([...liveIds, ...(entry.models ?? []).map((m) => m.modelId)]));
      const wireModel = isCodexEntry(entry) ? normalizeModelId(fallbackWire, [], true) : fallbackWire;
      assertEntryModelEnabled(entry, wireModel, guardOpts(desiredEffort));
      await s.rpc.call("session/set_model", { sessionId: s.sid, modelId: wireModel });
      // Future legacy readbacks use the peer's advertised identifier, which may use -high for [high].
      s.legacyModel = wireModel;
      s.model = wantedModel;
    };
    const setConfig = async (configId: string, value: string, field: "model" | "effort") => {
      assertConfigWriteAllowed(s, field, value, false);
      const result = await s.rpc.call("session/set_config_option", { sessionId: s.sid, configId, value });
      s[field] = value;
      if (Array.isArray(result?.configOptions)) {
        const full = normalizeConfigOptionsDetailed(result.configOptions);
        applyConfigCatalogCompleteness(s, full);
        commitSessionConfigOptions(host, id, s, entry, full.options);
      } else {
        // An empty success is not a readback. Keep the prior authoritative
        // runtime instead of laundering the requested value into state.
        delete s[field === "model" ? "model" : "effort"];
      }
    };
    if (s.rpc instanceof ClaudeCliRunner) {
      const desc = (entry.models ?? []).find((m) => m.modelId === wantedModel || m.modelId === splitBase);
      let appliedEffort: string | null = desiredEffort ?? null;
      if (
        appliedEffort &&
        desc?.efforts?.length &&
        !desc.efforts.some((e) => e.toLowerCase() === appliedEffort!.toLowerCase())
      ) {
        noteSkippedEffort(host.dir, desc.name || wantedModel, appliedEffort);
        appliedEffort = null;
      }
      if (s.model !== wantedModel || s.effort !== (appliedEffort ?? undefined)) {
        await s.rpc.call("session/set_model", {
          sessionId: s.sid,
          modelId: wantedModel,
          effort: appliedEffort,
        });
        s.model = wantedModel;
        s.effort = appliedEffort ?? undefined;
      }
    } else {
      if (configModel) {
        try {
          if (s.model !== configModel) await setConfig(s.modelConfigId!, configModel, "model");
        } catch (error) {
          const code = (error as RpcData)?.code;
          if (s.closing || (code !== -32601 && code !== -32602)) throw error;
          await setModel();
        }
      } else if (s.model !== wantedModel) {
        await setModel();
      }
      if (!s.closing && desiredEffort && !isPrebakedAdvertised) {
        const modelChanged = s.model !== previousModel;
        if (s.effortConfigId) {
          if (s.effortOptions?.size && !s.effortOptions.has(desiredEffort)) {
            noteSkippedEffort(host.dir, s.model ?? wantedModel, desiredEffort);
          } else if (modelChanged || desiredEffort !== s.effort) {
            try {
              await setConfig(s.effortConfigId, desiredEffort, "effort");
            } catch (error) {
              const errCode = (error as RpcData)?.code;
              const errMsg = error instanceof Error ? error.message : String(error ?? "");
              const isEffortRejected =
                errCode === "readonly_config_option" ||
                errCode === "invalid_config_option_value" ||
                errCode === -32602 ||
                /unsupported|invalid.*effort|思考档位/i.test(errMsg);
              if (s.closing || !isEffortRejected) throw error;
              noteSkippedEffort(host.dir, s.model ?? wantedModel, desiredEffort);
            }
          }
        } else if (s.advertisedModels?.has(wantedModel) && s.model !== wantedModel) {
          // Model family exposes pre-baked effort via legacy session/set_model rather than configOptions.
          await setModel();
        } else {
          noteSkippedEffort(host.dir, s.model ?? wantedModel, desiredEffort);
        }
      }
    }
  } else if (!model && !s.closing && requestedEffort && s.rpc instanceof ClaudeCliRunner) {
    await s.rpc.call("session/set_config_option", {
      sessionId: s.sid,
      configId: "reasoning_effort",
      value: requestedEffort,
    });
    s.effort = requestedEffort;
  }
}
