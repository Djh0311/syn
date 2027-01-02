import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { constants } from "node:fs";
import { access as checkAccess, stat, mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { fail, isRow, type Row } from "../infra/gateway/storage";
import {
  resolveExternalCodexModelsCachePath,
  resolveLegacyAgyBinFallback,
  resolveLegacyAgyHomeTokenPaths,
  resolveLegacyAgyRouterPath,
  resolveLegacyLennyPlatformFile,
} from "../adapters/legacy-magpie/paths";
import { guardAccount } from "../infra/gateway/redlineGate";
import { readSelector, removed } from "../infra/gateway/selector";
import { readProtectedFile } from "../infra/secretStore";
import {
  AccountVault, InvalidGrantError, TransientRenewalError, accountKey, authExpiry, authString, DEFAULT_AGY_PROJECT, isNativeProvider, codexExpiry,
  maskAccountSecrets, NATIVE_LEAD_MS, publicAccountText, registerAccountSecrets, type NativeProvider,
} from "./accountVault";
import { redactSecrets } from "../shared/redaction";
import {
  collectAllowedAgyHomeRoots,
  computeAgyGrantFingerprint,
  hasReclaimedAgyInvalidGrant,
  reclaimAgyInvalidGrantOnce,
} from "./agyNativeRefresh";
import { CODEX_OAUTH_CLIENT_ID } from "../shared/providerProfiles";
import { quotaModelId, quotaTimestamp, type QuotaEntry } from "./quotaCache";
import {
  collectExtraNativeProviderQuota,
  isExtraNativeProvider,
  renewExtraNativeProvider,
} from "./nativeProviders";

const CODEX_CLIENT_ID = CODEX_OAUTH_CLIENT_ID;
const activeTempHomes = new Set<string>();
let tempCleanupArmed = false;
function registerTempAgyHome(dir: string) {
  activeTempHomes.add(dir);
  if (tempCleanupArmed) return;
  tempCleanupArmed = true;
  process.once("exit", () => {
    for (const home of activeTempHomes) {
      try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
    activeTempHomes.clear();
  });
}

function decodeJwtClaims(token: string | undefined): Row | undefined {
  if (!token || typeof token !== "string") return undefined;
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return isRow(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function extractChatgptAccountIdFromJwt(token: string | undefined): string | undefined {
  const payload = decodeJwtClaims(token);
  if (!payload) return undefined;
  const authClaim = isRow(payload["https://api.openai.com/auth"]) ? payload["https://api.openai.com/auth"] : undefined;
  return publicAccountText(authClaim?.chatgpt_account_id ?? payload.chatgpt_account_id);
}
export type NativeAdapterOptions = {
  lennyHome: string;
  configHome?: string;
  agyBinary?: string;
  agyRunner?: typeof runAgyProbe;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  readQuota?: (provider: string, accountId: string) => QuotaEntry | undefined;
};

const PERMANENT_AUTH_FAILURE_CODE_RE =
  /^(?:invalid_grant|refresh_token_reused|refresh_token_expired|refresh_token_invalidated|invalid_refresh_token|token_revoked|auth_expired|account_suspended|relogin_required)$/i;
const PERMANENT_AUTH_FAILURE_MSG_RE =
  /\b(?:invalid_grant|refresh_token_reused|refresh_token_expired|refresh_token_invalidated|invalid_refresh_token|token_revoked|auth_expired|account_suspended|relogin_required)\b|不支持无交互静默刷新/i;

export function isNativeAuthFailure(error: unknown): boolean {
  if (error instanceof TransientRenewalError) return false;
  if (error instanceof InvalidGrantError) return true;
  if (!isRow(error)) return false;
  const status = error.statusCode ?? error.status;
  if (typeof status === "number" && status >= 500) return false;
  if (error.signIn === "expired") return true;
  const codes = [error.code, error.cause?.code, error.error?.code];
  if (codes.some((code) => typeof code === "string" && PERMANENT_AUTH_FAILURE_CODE_RE.test(code))) {
    return true;
  }
  const msg = typeof error.message === "string" ? error.message : "";
  return PERMANENT_AUTH_FAILURE_MSG_RE.test(msg);
}
type OAuthClient = { clientId: string; clientSecret: string };
class NativeTimeoutError extends TransientRenewalError {
  override readonly statusCode = 504;
  constructor() { super("Native provider deadline exceeded"); }
}
function agyClient(stateDir: string, lennyHome: string, env: NodeJS.ProcessEnv): OAuthClient {
  function pair(id: unknown, secret: unknown) {
    const clientId = authString(id), clientSecret = authString(secret);
    if (!clientId || !clientSecret) return fail("Antigravity OAuth client configuration is incomplete", 409);
    registerAccountSecrets({ clientSecret });
    return { clientId, clientSecret };
  }
  if (env.SYN_AGY_OAUTH_CLIENT_ID !== undefined || env.SYN_AGY_OAUTH_CLIENT_SECRET !== undefined)
    return pair(env.SYN_AGY_OAUTH_CLIENT_ID, env.SYN_AGY_OAUTH_CLIENT_SECRET);
  try {
    const raw = readProtectedFile(join(stateDir, "agy-oauth-client.json"));
    if (raw) {
      const client = JSON.parse(raw.toString("utf8"));
      return pair(client?.clientId ?? client?.client_id, client?.clientSecret ?? client?.client_secret);
    }
  } catch { return fail("Antigravity OAuth client file is invalid; require a private 0600 file", 409); }
  let source: string | undefined;
  try { source = readProtectedFile(resolveLegacyAgyRouterPath(lennyHome), false)?.toString("utf8"); }
  catch { return fail("Antigravity OAuth client configuration is unavailable", 409); }
  // Accept only a unique top-level assignment to a simple quoted constant (single-line or parenthesized). Never execute Python.
  const constant = (name: string) => {
    if (!source || source.length > 1024 * 1024) return undefined;
    const assignments = [...source.matchAll(new RegExp("^" + name + "[ \\t]*=[ \\t]*(?:\\([\\s\\S]*?\\)|[^\\r\\n]*)", "gm"))];
    if (assignments.length !== 1) return undefined;
    const rhs = assignments[0][0].slice(assignments[0][0].indexOf("=") + 1).trim();
    const single = /^(["'])([A-Za-z0-9._-]+)\1[ \t]*(?:#.*)?$/.exec(rhs);
    if (single) return single[2];
    const paren = /^\([\s\r\n]*(["'])([A-Za-z0-9._-]+)\1[\s\r\n]*\)$/.exec(rhs);
    return paren?.[2];
  };
  return pair(constant("OAUTH_CLIENT_ID"), constant("OAUTH_CLIENT_SECRET"));
}
export function resolveAgyOAuthClient(stateDir: string, lennyHome: string, env: NodeJS.ProcessEnv): OAuthClient {
  return agyClient(stateDir, lennyHome, env);
}
export function resolveAgyOAuthClientOptional(stateDir: string, lennyHome: string, env: NodeJS.ProcessEnv): OAuthClient | undefined {
  try { return agyClient(stateDir, lennyHome, env); }
  catch { return undefined; }
}

const pct = (v: unknown, max: number) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max;
type Window = QuotaEntry["windows"][number];
export function parseCodexModels(data: unknown): string[] {
  if (!isRow(data)) return [];
  const rawList = Array.isArray(data.models) ? data.models : Array.isArray(data.data) ? data.data : [];
  const visible = new Set<string>();
  const all = new Set<string>();
  for (const item of rawList) {
    const rawId = typeof item === "string" ? item : isRow(item) ? (item.slug ?? item.id ?? item.modelId) : undefined;
    const id = quotaModelId(rawId);
    if (!id) continue;
    all.add(id);
    const vis = isRow(item) && typeof item.visibility === "string" ? item.visibility.toLowerCase() : undefined;
    if (vis !== "hide" && vis !== "hidden") visible.add(id);
  }
  const chosen = visible.size ? visible : all;
  return [...chosen].sort();
}
export function readLocalCodexModelsCache(env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    const file = resolveExternalCodexModelsCachePath(env);
    const statInfo = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!statInfo || statInfo.isSymbolicLink() || !statInfo.isFile() || statInfo.size > 4 * 1024 * 1024) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parseCodexModels(parsed);
  } catch {
    return [];
  }
}
export function codexWindowName(limitWindowSeconds: unknown, fallback: string): string | undefined {
  if (limitWindowSeconds === undefined) return fallback;
  if (limitWindowSeconds === 18000) return "5 hours";
  if (limitWindowSeconds === 604800) return "7 days";
  if (limitWindowSeconds === 2592000) return "30 days";
  if (limitWindowSeconds === 86400) return "24 hours";
  if (limitWindowSeconds === 3600) return "1 hour";
  return typeof limitWindowSeconds === "number" && Number.isSafeInteger(limitWindowSeconds) && limitWindowSeconds > 0
    ? limitWindowSeconds + " seconds"
    : undefined;
}

function codexUsage(data: Row): Pick<QuotaEntry, "plan" | "windows" | "models"> {
  const limits = data.rate_limit;
  const windows = ([["primary_window", "5 hours"], ["secondary_window", "7 days"]] as const).flatMap(([key, fallback]) => {
    const w = limits?.[key];
    if (!isRow(w) || !pct(w.used_percent, 100)) return [];
    const name = !Object.hasOwn(w, "limit_window_seconds")
      ? fallback
      : codexWindowName(w.limit_window_seconds, fallback);
    if (!name) return [];
    return [{ name, remainingPct: 100 - w.used_percent, resetsAt: quotaTimestamp(w.reset_at) }];
  });
  return { plan: publicAccountText(data.plan_type), windows };
}

const AGY_TIER_PLAN_MAP: Record<string, string> = {
  "g1-ultra-tier": "Google AI Ultra",
  "g1-pro-tier": "Google AI Pro",
  "standard-tier": "Google AI Standard",
};

export function mapAgyTierIdToPlan(tierId: unknown): string | undefined {
  if (typeof tierId !== "string") return undefined;
  const trimmed = tierId.trim();
  if (!trimmed) return undefined;
  return AGY_TIER_PLAN_MAP[trimmed.toLowerCase()] ?? publicAccountText(trimmed);
}

export async function fetchAgySubscriptionPlan(
  accessToken: string,
  opts?: { fetch?: typeof fetch; url?: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<string | undefined> {
  if (!accessToken || opts?.signal?.aborted) return undefined;
  const controller = new AbortController();
  const timeoutMs = opts?.timeoutMs ?? 4000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = opts?.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal;
  try {
    const url = opts?.url ?? "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
    const resp = await (opts?.fetch ?? fetch)(url, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + accessToken,
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "antigravity",
      },
      body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
      signal,
      redirect: "error",
    });
    if (!resp.ok) {
      void resp.body?.cancel().catch(() => {});
      return undefined;
    }
    const payload: unknown = await resp.json().catch(() => undefined);
    if (!isRow(payload)) return undefined;
    const paidTier = isRow(payload.paidTier) ? payload.paidTier : undefined;
    const currentTier = isRow(payload.currentTier) ? payload.currentTier : undefined;
    return (
      mapAgyTierIdToPlan(paidTier?.id ?? currentTier?.id) ??
      mapAgyTierIdToPlan(paidTier?.name ?? currentTier?.name)
    );
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
export function parseOfficialAgyUsage(data: unknown): Window[] {
  if (!isRow(data) || data.status !== "SUCCESS" ||
      data.usage?.total_tokens !== 0 || data.command?.name !== "usage") return [];
  const known = new Map([
    ["gemini-5h", ["Gemini", "5 hours"]], ["gemini-weekly", ["Gemini", "7 days"]],
    ["3p-5h", ["Claude & GPT", "5 hours"]], ["3p-weekly", ["Claude & GPT", "7 days"]],
  ]);
  const windows = new Map<string, Window>();
  const groups = data.command.data?.groups;
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      if (!isRow(bucket) || !pct(bucket.remaining_fraction, 1)) continue;
      const [pool, name] = known.get(bucket.id) ?? [publicAccountText(group.name),
        bucket.window === "weekly" ? "7 days" : bucket.window === "5h" ? "5 hours" : undefined];
      if (!pool || !name) continue;
      const reset = bucket.reset_time;
      windows.set(bucket.id ?? pool + name, { pool, family: pool, name, remainingPct: bucket.remaining_fraction * 100,
        resetsAt: typeof reset === "string" && /(?:Z|[+-]\d\d:?\d\d)$/.test(reset) ? quotaTimestamp(reset) : undefined });
    }
  }
  return [...windows.values()];
}

const AGY_PROBE_MIN_EXPIRY_MS = 360_000;
const AGY_OAUTH_PROMPT_RE =
  /accounts\.google\.com\/o\/oauth2|oauth2\/(?:v2\/)?auth|Please open the following URL|Please visit the URL to log in|Opening browser|Sign in with Google|Authentication required\.\s*Please visit|ANTIGRAVITY_OPEN_URL:/i;

export function runAgyProbe(binary: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(Error("AGY probe aborted"));
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let settled = false;
    const kill = () => {
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch { try { child.kill("SIGKILL"); } catch { /* already exited */ } }
      }
    };
    const finish = (err?: Error, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(value ?? "");
    };
    const onAbort = () => { kill(); finish(Error("AGY probe aborted")); };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(kill, 35_000);
    const chunks: Buffer[] = [];
    let size = 0;
    let stdoutTail = "";
    let stderrTail = "";
    const checkOAuthPrompt = (tail: string, chunk: Buffer): string => {
      const next = (tail + chunk.toString("utf8")).slice(-4096);
      if (AGY_OAUTH_PROMPT_RE.test(next)) {
        kill();
        finish(Error("AGY probe aborted: OAuth login required"));
      }
      return next;
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutTail = checkOAuthPrompt(stdoutTail, chunk);
      if (settled) return;
      size += chunk.length;
      if (size > 1024 * 1024) kill();
      else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (settled) return;
      stderrTail = checkOAuthPrompt(stderrTail, chunk);
    });
    child.once("error", () => finish(Error("AGY probe unavailable")));
    child.once("close", code => {
      if (code === 0 && size <= 1024 * 1024) finish(undefined, Buffer.concat(chunks).toString("utf8"));
      else finish(Error("AGY probe unavailable"));
    });
  });
}

export function agyUsage(data: Row): Pick<QuotaEntry, "plan" | "windows" | "models"> {
  if (data.command) return { windows: parseOfficialAgyUsage(data) };
  const windows = new Map<string, Window>();
  const models = new Set<string>();
  const hasModels = isRow(data.models) || Array.isArray(data.models);
  const family = (id: unknown) => {
    const name = typeof id === "string" ? id.split("/").at(-1) ?? "" : "";
    return /^gemini(?:[-_. ]|$)/i.test(name) ? "Gemini" :
      /^(?:claude|gpt)(?:[-_. +&]|$)/i.test(name) ? "Claude & GPT" : undefined;
  };
  const period = (value: unknown) => {
    if (typeof value === "number") return value === 18000 ? "5 hours" : value === 604800 ? "7 days" : undefined;
    if (typeof value !== "string") return undefined;
    if (/^(?:5\s*(?:h|hours?)|18000s|PT5H)$/i.test(value)) return "5 hours";
    if (/^(?:7\s*(?:d|days?)|604800s|P7D)$/i.test(value)) return "7 days";
  };
  const add = (w: Row, id?: string, hint?: string) => {
    const pool = family(w.pool ?? w.family) || family(id);
    const explicit = w.window ?? w.period ?? w.windowSeconds ?? w.duration ?? w.limitWindowSeconds ?? hint ??
      (period(w.name) ? w.name : undefined);
    // fetchAvailableModels and retrieveUserQuota often have no period metadata;
    // keep unlabeled primary/secondary as 5 hours, while explicit secondary_window
    // without seconds maps to 7 days rather than mislabeling as 5 hours.
    const explicitStr = explicit === undefined ? "" : String(explicit).trim();
    const name =
      explicit === undefined || /^primary(_window)?$/i.test(explicitStr) || /^secondary$/i.test(explicitStr)
        ? "5 hours"
        : /^secondary_window$/i.test(explicitStr)
          ? "7 days"
          : period(explicit);
    if (!pool || !name || !pct(w.remainingFraction, 1)) return;
    const remainingPct = 100 * w.remainingFraction, resetsAt = quotaTimestamp(w.resetTime);
    const key = pool + "/" + name, prior = windows.get(key);
    if (prior?.remainingPct === undefined || remainingPct < prior.remainingPct ||
        (remainingPct === prior.remainingPct && !!resetsAt && (!prior.resetsAt || resetsAt > prior.resetsAt)))
      windows.set(key, { name, pool, family: pool, remainingPct, resetsAt });
  };
  const read = (value: unknown, id?: string) => {
    if (!isRow(value)) return;
    const context = isRow(value.quotaInfo) ? value.quotaInfo : value;
    const pool = context.pool ?? value.pool, family = context.family ?? value.family;
    const addWindow = (w: unknown, hint?: string) => { if (isRow(w)) add({ pool, family, ...w }, id, hint); };
    addWindow(context);
    if (Array.isArray(context.windows)) context.windows.forEach(w => addWindow(w));
    else if (isRow(context.windows)) for (const [key, w] of Object.entries(context.windows)) addWindow(w, key);
    for (const key of ["primary", "secondary", "primary_window", "secondary_window"]) addWindow(context[key], key);
  };
  if (hasModels) {
    const entries = Array.isArray(data.models)
      ? data.models.map((m: unknown) => [isRow(m) ? m.modelId ?? m.id : m, m] as const)
      : Object.entries(data.models);
    for (const [key, value] of entries) {
      const model = quotaModelId(typeof key === "string" ? key.replace(/^models\//, "") : key);
      if (!model) continue;
      models.add(model);
      read(value, model);
    }
  }
  for (const list of [data.buckets, data.pools]) {
    if (Array.isArray(list)) for (const bucket of list) {
      if (isRow(bucket)) read(bucket, authString(bucket.modelId, bucket.id, bucket.name));
    }
    else if (isRow(list)) for (const [id, value] of Object.entries(list)) read(value, id);
  }
  return { plan: publicAccountText(data.plan ?? data.plan_type ?? data.planType ?? data.currentTier?.id ?? data.userTier?.id ?? data.tier?.id),
    windows: [...windows.values()], models: hasModels ? [...models].sort() : undefined };
}

function resetCredits(raw: unknown): NonNullable<QuotaEntry["resetCards"]> {
  const row = isRow(raw) ? raw : {};
  const list = Array.isArray(raw) ? raw : [row.credits, row.items, row.reset_credits, row.available_credits].find(Array.isArray) ?? [];
  const cards = list.filter(isRow).map((c: Row) => ({
    id: publicAccountText(c.id ?? c.credit_id ?? c.card_id),
    until: quotaTimestamp(c.expires_at ?? c.until ?? c.valid_until),
  }));
  const n = row.count ?? row.available_credits ?? row.reset_credits;
  const count = Number.isSafeInteger(n) && n >= 0 ? n : cards.length;
  if (!count) return { count: 0, cards: [] };
  cards.sort((a: { until?: string }, b: { until?: string }) => (a.until ?? "~").localeCompare(b.until ?? "~"));
  return { count, cards, until: quotaTimestamp(row.expires_at ?? row.until ?? row.valid_until) ?? cards.find((c: { until?: string }) => c.until)?.until };
}

export class NativeAdapters {
  private readonly consumes = new Map<string, Promise<void>>();
  private readonly renewals = new Map<string, Promise<void>>();
  private readonly collections = new Map<string, Promise<QuotaEntry>>();
  private readonly invalidatedAuthEpochs = new Map<string, { authEpoch: number; fingerprint: string }>();
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private closing = false;
  private readonly collectionAbort = new AbortController();
  private agyCollections = 0;
  private readonly waitingCollections: (() => void)[] = [];
  constructor(private readonly vault: AccountVault, private readonly options: NativeAdapterOptions) {
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 300_000) fail("Invalid native provider deadline");
  }
  private async officialUsage(accountId: string, access: string, expiry?: number) {
    if (this.collectionAbort.signal.aborted) return;
    // Skip CLI probe when remaining lifetime is missing or < 6 min: officialUsage writes an access-only
    // token file (no refresh_token), and agy-bin triggers browser OAuth once remaining lifetime < 5 min.
    if (!expiry || !Number.isFinite(expiry) || expiry * 1000 - Date.now() < AGY_PROBE_MIN_EXPIRY_MS) return;
    let binary = this.options.agyBinary ?? this.env.SYN_AGY_CLI_BIN ?? this.env.AGY_CLI_REAL_BIN;
    if (!binary) {
      if (this.env.SYN_AGY_QUOTA_URL && !this.options.agyRunner) return; // A custom quota endpoint is an explicit transport override.
      let installed: unknown;
      try {
        const platform = readProtectedFile(resolveLegacyLennyPlatformFile(this.options.lennyHome), false);
        installed = platform && JSON.parse(platform.toString("utf8"))?.agy?.cli;
      } catch { /* stale platform record; continue discovery */ }
      const paths = (this.env.PATH ?? "").split(delimiter).filter(isAbsolute).map(dir => join(dir, "agy"));
      const candidates = [...(typeof installed === "string" && isAbsolute(installed) ? [installed] : []),
        ...paths, resolveLegacyAgyBinFallback(this.env.HOME)];
      for (const candidate of candidates) {
        try {
          await checkAccess(candidate, constants.X_OK);
          if ((await stat(candidate)).isFile()) { binary = candidate; break; }
        } catch { /* not installed here */ }
      }
      if (!binary && !this.options.agyRunner) return;

    }
    const home = await mkdtemp(join(tmpdir(), "syn-agy-"));
    registerTempAgyHome(home);
    try {
      const { dotGemini: gemini, cliDir: dir, cliTokenFile } = resolveLegacyAgyHomeTokenPaths(home, true);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // Empirical check on local agy-bin: no NO_BROWSER/AGY_NO_BROWSER var exists; AGY_CLI_NONINTERACTIVE_HEADLESS=1
      // and SSH_CONNECTION do not suppress OAuth login when token < 5 min; macOS calls /usr/bin/open ignoring BROWSER.
      // Keep BROWSER=/usr/bin/true for Linux xdg-open defense-in-depth alongside the 6-min entry gate and stream abort.
      const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, GEMINI_HOME: gemini,
        XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"),
        AGY_ACP_FORCE_FILE_STORAGE: "1", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true", LENNY_AGY_DIRECT: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true", BROWSER: "/usr/bin/true" };
      for (const key of ["PATH", "LANG", "LC_ALL", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
        "http_proxy", "https_proxy", "all_proxy", "no_proxy", "SSL_CERT_FILE"])
        if (this.env[key]) env[key] = this.env[key];
      await Promise.all([env.XDG_CONFIG_HOME!, env.XDG_CACHE_HOME!].map(path => mkdir(path, { mode: 0o700 })));
      await writeFile(cliTokenFile, JSON.stringify({ auth_method: "consumer", id_token_email: accountId,
        token: { access_token: access, token_type: "Bearer", expiry: new Date((expiry ?? 0) * 1000).toISOString() } }), { mode: 0o600 });
      const args = ["-p", "/usage", "--output-format", "json", "--print-timeout", "30s"];
      const output = this.options.agyRunner
        ? await this.options.agyRunner(binary ?? "agy", args, home, env)
        : await runAgyProbe(binary ?? "agy", args, home, env, this.collectionAbort.signal);
      return parseOfficialAgyUsage(JSON.parse(output));
    } finally {
      activeTempHomes.delete(home);
      await rm(home, { recursive: true, force: true });
    }
  }
  private async request(url: string, init: RequestInit, abortSignal?: AbortSignal) {
    if (abortSignal?.aborted) throw Error("Native request aborted");
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(new NativeTimeoutError()); controller.abort(); }, this.timeoutMs);
      if (abortSignal) {
        onAbort = () => { controller.abort(); reject(Error("Native request aborted")); };
        abortSignal.addEventListener("abort", onAbort, { once: true });
      }
    });
    try {
      return await Promise.race([deadline, (async () => {
        const response = await (this.options.fetch ?? fetch)(url, { ...init, signal: controller.signal, redirect: "error" }).catch(error=>{
          const code = (error as NodeJS.ErrnoException & {cause?:NodeJS.ErrnoException})?.cause?.code ?? error?.code;
          if (["ECONNRESET","ECONNREFUSED","ETIMEDOUT","EAI_AGAIN","ENETUNREACH","EHOSTUNREACH","ENOTFOUND","UND_ERR_CONNECT_TIMEOUT"].includes(code)) throw new TransientRenewalError("暂时无法连接续期服务");
          throw error;
        });
        if (!response.ok) {
          const invalidGrantCodes = new Set([
            "invalid_grant",
            "refresh_token_reused",
            "refresh_token_expired",
            "refresh_token_invalidated",
            "invalid_refresh_token",
            "token_revoked",
            "auth_expired",
            "account_suspended",
            "relogin_required",
          ]);
          const codexTokenErrorRe = /\b(refresh_token_reused|refresh_token_expired|refresh_token_invalidated|invalid_refresh_token|token_revoked|account_suspended|relogin_required)\b/i;
          const extractInvalidGrantCode = (payload: unknown, rawText: string): string | undefined => {
            // Accept structured OAuth / Codex error codes from a definitive 4xx token response,
            // plus unambiguous Codex refresh_token_* string codes; prose invalid_grant and all 5xx remain transient.
            if (isRow(payload)) {
              const errField = payload.error;
              const candidates = isRow(errField)
                ? [errField.code, errField.status, errField.type, payload.code]
                : [errField, payload.code];
              for (const candidate of candidates) {
                if (typeof candidate === "string") {
                  const normalized = candidate.trim().toLowerCase();
                  if (invalidGrantCodes.has(normalized)) return normalized;
                }
              }
              for (const msg of [isRow(errField) ? errField.message : undefined, payload.message, payload.error_description]) {
                if (typeof msg === "string") {
                  const match = codexTokenErrorRe.exec(msg);
                  if (match) return match[1].toLowerCase();
                }
              }
            } else if (typeof payload === "string") {
              const match = codexTokenErrorRe.exec(payload);
              if (match) return match[1].toLowerCase();
            }
            const rawMatch = codexTokenErrorRe.exec(rawText);
            return rawMatch ? rawMatch[1].toLowerCase() : undefined;
          };
          if (response.status === 400 || response.status === 401) {
            const rawText = (await response.text().catch(() => "")).slice(0, 65_536);
            let payload: unknown;
            try { payload = rawText ? JSON.parse(rawText) : undefined; } catch { payload = undefined; }
            const invalidGrantCode = extractInvalidGrantCode(payload, rawText);
            if (invalidGrantCode) {
              throw new InvalidGrantError(
                `OAuth refresh grant is invalid or revoked (${invalidGrantCode})`,
                invalidGrantCode,
              );
            }
            const errObj = isRow(payload) && isRow(payload.error) ? payload.error : undefined;
            const errCode = isRow(payload)
              ? (authString(errObj?.code, errObj?.status, payload.error, payload.code))
              : undefined;
            const outStatus = response.status === 401 ? 401 : 502;
            const err = new Error(`Native provider request failed HTTP ${response.status}${errCode ? ` (${errCode})` : ""}`);
            Object.assign(err, { status: outStatus, statusCode: outStatus, ...(errCode ? { code: errCode } : {}) });
            throw err;
          }
          if (response.status >= 500 && response.status <= 599) {
            void response.body?.cancel().catch(() => {});
            throw new TransientRenewalError("续期服务暂时不可用");
          }
          void response.body?.cancel().catch(() => {});
          fail(`Native provider request failed HTTP ${response.status}`, response.status);
        }
        const data: unknown = await response.json();
        if (!isRow(data)) throw Error();
        return data;
      })()]);
    } catch (error) {
      if (error instanceof TransientRenewalError || error instanceof InvalidGrantError) throw error;
      if (isRow(error) && typeof (error as { statusCode?: unknown }).statusCode === "number") throw error;
      return fail("Native provider request failed", 502);
    } finally { clearTimeout(timer); if (onAbort) abortSignal?.removeEventListener("abort", onAbort); }
  }
  private flight<T>(map: Map<string, Promise<T>>, key: string, task: () => Promise<T>) {
    if (this.closing) return fail("Native provider is closing", 503);
    const active = map.get(key);
    if (active) return active;
    const next = Promise.resolve().then(task).finally(() => {
      if (map.get(key) === next) map.delete(key);
    });
    map.set(key, next);
    return next;
  }
  private allowed(provider: string, accountId: string): asserts provider is NativeProvider {
    guardAccount(provider, accountId);
    if (!isNativeProvider(provider) && !isExtraNativeProvider(provider)) fail("Unknown native provider");
    if (removed(readSelector(this.vault.paths.dataDir), provider, accountId)) fail("Account is excluded", 409);
  }
  private extraContext(provider?: string) {
    return {
      vault: this.vault,
      dataDir: this.vault.paths.dataDir,
      configHome: this.options.configHome ?? this.options.lennyHome,
      env: this.env,
      fetch: this.options.fetch,
      timeoutMs: this.timeoutMs,
      signal: this.collectionAbort.signal,
      ...(provider ? { renewAccount: (id: string, lead?: number) => this.renew(provider, id, lead) } : {}),
    };
  }
  private credentialFingerprint(auth: Row): string {
    return createHash("sha256")
      .update(
        JSON.stringify([
          authString(auth.refresh, auth.refresh_token, auth.refreshToken) ?? "",
          authString(auth.key, auth.windsurf_api_key, auth.apiKey, auth.api_key) ?? "",
          authString(auth.access, auth.access_token, auth.accessToken) ?? "",
        ]),
      )
      .digest("hex");
  }
  private readAuthWithEpoch(provider: string, accountId: string) {
    return typeof this.vault.getAccountAuthWithEpoch === "function"
      ? this.vault.getAccountAuthWithEpoch(provider, accountId)
      : undefined;
  }
  markNeedsReauth(provider: string, accountId: string, authEpoch?: number, auth?: Row): void {
    const key = accountKey(provider, accountId);
    const latest = this.readAuthWithEpoch(provider, accountId);
    if (!latest) return;
    if (authEpoch !== undefined && latest.authEpoch !== authEpoch) return;
    if (auth && this.credentialFingerprint(latest.auth) !== this.credentialFingerprint(auth)) return;
    this.invalidatedAuthEpochs.set(key, {
      authEpoch: latest.authEpoch,
      fingerprint: this.credentialFingerprint(latest.auth),
    });
  }
  clearNeedsReauth(provider: string, accountId: string): void {
    this.invalidatedAuthEpochs.delete(accountKey(provider, accountId));
  }
  reauthQuotaFields(provider: string, accountId: string) {
    const snap = this.readAuthWithEpoch(provider, accountId);
    return {
      authState: "expired" as const,
      needsReauth: true,
      lastErrorCode: "auth_expired" as const,
      ...(snap
        ? {
            expiredAuthEpoch: snap.authEpoch,
            expiredAuthFingerprint: this.credentialFingerprint(snap.auth),
          }
        : {}),
    };
  }
  isReauthPaused(
    provider: string,
    accountId: string,
    quotaEntry?: Pick<
      QuotaEntry,
      "needsReauth" | "authState" | "expiredAuthEpoch" | "expiredAuthFingerprint" | "lastAttemptAt" | "readAt"
    >,
  ): boolean {
    const key = accountKey(provider, accountId);
    const snap = this.readAuthWithEpoch(provider, accountId);
    if (!snap) return false;
    const fp = this.credentialFingerprint(snap.auth);
    quotaEntry ??= this.options.readQuota?.(provider, accountId);
    const recorded = this.invalidatedAuthEpochs.get(key);
    if (recorded) {
      if (recorded.authEpoch === snap.authEpoch && recorded.fingerprint === fp) return true;
      this.invalidatedAuthEpochs.delete(key);
      return false;
    }
    if (quotaEntry?.needsReauth === true || quotaEntry?.authState === "expired") {
      if (quotaEntry.expiredAuthFingerprint !== undefined && quotaEntry.expiredAuthFingerprint !== fp) return false;
      if (quotaEntry.expiredAuthEpoch !== undefined) {
        if (quotaEntry.expiredAuthEpoch === snap.authEpoch) {
          this.invalidatedAuthEpochs.set(key, { authEpoch: snap.authEpoch, fingerprint: fp });
          return true;
        }
        return false;
      }
      const markedMs = Date.parse(quotaEntry.lastAttemptAt ?? quotaEntry.readAt ?? "");
      const updatedMs = snap.updatedAt ? Date.parse(snap.updatedAt) : NaN;
      if (Number.isFinite(markedMs) && (!Number.isFinite(updatedMs) || updatedMs <= markedMs)) {
        this.invalidatedAuthEpochs.set(key, { authEpoch: snap.authEpoch, fingerprint: fp });
        return true;
      }
    }
    return false;
  }
  async renew(provider: string, accountId: string, leadMs = NATIVE_LEAD_MS): Promise<void> {
    this.allowed(provider, accountId);
    const beforeSnap = this.readAuthWithEpoch(provider, accountId);
    const beforeEpoch = beforeSnap?.authEpoch;
    const flightKey = `${accountKey(provider, accountId)}:${beforeEpoch ?? "none"}`;
    return this.flight(this.renewals, flightKey, async () => {
      this.allowed(provider, accountId);
      const account = this.vault.list().find(a => accountKey(a.provider, a.accountId) === accountKey(provider, accountId));
      const snap = this.readAuthWithEpoch(provider, accountId);
      const auth = snap?.auth;
      if (!account || !auth || !snap) fail("Unknown vault account", 404);
      if (beforeEpoch !== undefined && snap.authEpoch !== beforeEpoch) {
        throw new TransientRenewalError("账号凭据已更新，请使用新凭据重试");
      }
      if (account.on === false || account.held || this.vault.owner(provider, accountId) !== "syn-gateway") fail("Account cannot be renewed by Syn", 409);
      if (this.isReauthPaused(provider, accountId)) {
        throw new InvalidGrantError(`${provider} account requires manual re-login (invalid_grant)`);
      }
      if (isExtraNativeProvider(provider)) {
        try {
          await renewExtraNativeProvider(provider, this.extraContext(provider), account.accountId, leadMs);
        } catch (err) {
          if (isNativeAuthFailure(err)) {
            const latestSnap = this.vault.getAccountAuthWithEpoch(provider, account.accountId);
            if (!latestSnap || latestSnap.authEpoch !== snap.authEpoch || (beforeEpoch !== undefined && latestSnap.authEpoch !== beforeEpoch)) {
              throw new TransientRenewalError("账号凭据已更新，已丢弃旧请求的认证失效结果");
            }
            this.markNeedsReauth(provider, account.accountId, snap.authEpoch, auth);
            if (!(err instanceof InvalidGrantError)) {
              const rawCode = isRow(err) && typeof err.code === "string" && err.code.trim() ? err.code.trim() : "auth_expired";
              const msg = err instanceof Error && err.message ? err.message : `${provider} OAuth refresh failed (${rawCode})`;
              throw new InvalidGrantError(msg, rawCode);
            }
          }
          throw err;
        }
        return;
      }
      if (provider === "antigravity" && hasReclaimedAgyInvalidGrant(this.vault.paths.dataDir, account.accountId, snap.authEpoch)) {
        throw new InvalidGrantError("Antigravity account requires manual re-login (invalid_grant)");
      }
      const expiry = authExpiry(auth, provider);
      if (auth.access && Number.isFinite(expiry) && expiry > Date.now() + leadMs) return;
      const refresh = authString(auth.refresh);
      if (!refresh) fail("Native account has no refresh grant", 409);
      const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh });
      let endpoint;
      if (provider === "codex") {
        endpoint = this.env.SYN_CODEX_OAUTH_URL ?? "https://auth.openai.com/oauth/token";
        form.set("client_id", CODEX_CLIENT_ID);
        form.set("scope", "openid profile email");
      } else {
        const client = agyClient(this.vault.paths.stateDir, this.options.lennyHome, this.env);
        endpoint = this.env.SYN_AGY_OAUTH_URL ?? "https://oauth2.googleapis.com/token";
        form.set("client_id", client.clientId);
        form.set("client_secret", client.clientSecret);
      }
      // Deliberately not linked to an HTTP client's signal. Commit a rotated
      // grant even if the original borrower has already disconnected (F7).
      const op = this.vault.beginAuthOp(provider, accountId, { exclusive: true, ttlMs: this.timeoutMs + 30_000 });
      try {
        const data = await this.request(endpoint, { method: "POST", body: form });
        registerAccountSecrets(data);
        const access = authString(data.access_token), next = authString(data.refresh_token);
        const seconds = typeof data.expires_in === "number" || typeof data.expires_in === "string" ? Number(data.expires_in) : NaN;
        const now = Date.now();
        const explicit = seconds > 0 ? now + seconds * 1000 : NaN;
        const expires = provider === "codex" ? codexExpiry(explicit, access) : explicit;
        if (!access || !Number.isFinite(expires) || expires <= now || expires >= 8.64e15) {
          if (next) this.vault.commitAuthOp(provider, accountId, op.opId, op.authEpoch, { refresh: next });
          fail("Native provider did not return a usable access grant", 502);
        }
        const newIdToken = authString(data.id_token);
        const refreshedChatgptAccountId = provider === "codex"
          ? (extractChatgptAccountIdFromJwt(newIdToken) ?? extractChatgptAccountIdFromJwt(access))
          : undefined;
        this.vault.commitAuthOp(provider, accountId, op.opId, op.authEpoch, {
          access, refresh: next, expires, idToken: newIdToken,
          ...(provider === "codex" ? { lastRefresh: new Date(now).toISOString() } : {}),
          ...(refreshedChatgptAccountId ? { chatgptAccountId: refreshedChatgptAccountId } : {}),
        });
        this.clearNeedsReauth(provider, accountId);
      } catch (error) {
        if (isNativeAuthFailure(error)) {
          const latestSnap = this.vault.getAccountAuthWithEpoch(provider, account.accountId);
          if (!latestSnap || latestSnap.authEpoch !== op.authEpoch || (beforeEpoch !== undefined && latestSnap.authEpoch !== beforeEpoch)) {
            throw new TransientRenewalError("账号凭据已更新，已丢弃旧请求的认证失效结果");
          }
          this.markNeedsReauth(provider, account.accountId, op.authEpoch, auth);
          if (provider === "antigravity") {
            reclaimAgyInvalidGrantOnce({
              dataDir: this.vault.paths.dataDir,
              accountId: account.accountId,
              authEpoch: op.authEpoch,
              grantFingerprint: computeAgyGrantFingerprint(account.accountId, refresh),
              allowedRoots: collectAllowedAgyHomeRoots({
                dataDir: this.vault.paths.dataDir,
                lennyHome: this.options.lennyHome,
                nativeEnv: this.env,
              }),
            });
          }
          if (!(error instanceof InvalidGrantError)) {
            const rawCode = isRow(error) && typeof error.code === "string" && error.code.trim() ? error.code.trim() : "auth_expired";
            const msg = error instanceof Error && error.message ? error.message : `${provider} OAuth refresh failed (${rawCode})`;
            throw new InvalidGrantError(msg, rawCode);
          }
        }
        throw error;
      } finally { this.vault.cancelAuthOp(op.opId); }
    });
  }
  private async resetRequest(accountId: string, cardId?: string): Promise<unknown> {
    this.allowed("codex", accountId);
    const lease = await this.vault.issueLease({ provider: "codex", accountId, requester: "native-reset", ttlSec: 60 });
    registerAccountSecrets(lease);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      if (!lease.chatgptAccountId) fail("Codex account identity is missing", 409);
      const headers = { Authorization: "Bearer " + lease.access, "ChatGPT-Account-Id": lease.chatgptAccountId,
        Accept: "application/json", "Content-Type": "application/json" };
      const url = cardId === undefined
        ? this.env.SYN_CODEX_RESET_CREDITS_URL ?? "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits"
        : this.env.SYN_CODEX_RESET_CONSUME_URL ?? "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume";
      const response = await (this.options.fetch ?? fetch)(url, {
        method: cardId === undefined ? "GET" : "POST",
        headers,
        body: cardId === undefined ? undefined : JSON.stringify({ credit_id: cardId }),
        signal: controller.signal,
        redirect: "error",
      });
      if (!response.ok) {
        let rawErr = "";
        try {
          rawErr = await response.text();
        } catch (readErr) {
          void readErr;
        }
        let detail = rawErr;
        if (rawErr.trim()) {
          try {
            const parsed = JSON.parse(rawErr) as Record<string, unknown>;
            const errObj = isRow(parsed.error) ? parsed.error : parsed;
            const msg = errObj.message ?? errObj.detail ?? (typeof parsed.error === "string" ? parsed.error : undefined);
            if (typeof msg === "string" && msg.trim()) detail = msg;
          } catch {
            /* keep raw error text */
          }
        }
        const safeDetail = redactSecrets(maskAccountSecrets(detail)).replace(/[\r\n]+/g, " ").trim().slice(0, 320);
        fail(safeDetail ? `Native reset request failed HTTP ${response.status}: ${safeDetail}` : `Native reset request failed HTTP ${response.status}`, response.status);
      }
      const text = await response.text();
      const data: unknown = text.trim() ? JSON.parse(text) : {};
      return data;
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (typeof status === "number") {
        const msg = error instanceof Error ? redactSecrets(maskAccountSecrets(error.message)) : "";
        return fail(msg || `Native reset request failed HTTP ${status}`, status);
      }
      return fail("Native reset request failed", controller.signal.aborted ? 504 : 502);
    } finally { clearTimeout(timer); this.vault.revokeLease(lease.leaseId); }
  }
  async getResetCredits(accountId: string) {
    try { return resetCredits(await this.resetRequest(accountId)); }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 401) throw error;
      await this.renew("codex", accountId, Infinity);
      return resetCredits(await this.resetRequest(accountId));
    }
  }
  async consumeResetCredit(accountId: string, input: { cardId?: unknown; confirmed?: unknown }, refresh?: () => Promise<unknown>) {
    if (typeof input.cardId !== "string" || !input.cardId.trim() || input.confirmed !== true)
      fail("A cardId and explicit confirmation are required", 400);
    const key = accountKey("codex", accountId);
    if (this.consumes.has(key)) fail("Reset consumption already in progress", 409);
    return this.flight(this.consumes, key, async () => {
      try { await this.resetRequest(accountId, input.cardId as string); }
      finally {
        // Read only reconciliation, even for ambiguous POST outcomes. Never replay consumption.
        try { await (refresh ? refresh() : this.getResetCredits(accountId)); } catch { /* preserve the original outcome */ }
      }
    });
  }
  private async collectOnce(provider: NativeProvider, accountId: string, allowOfficialFallbackOn401: boolean): Promise<QuotaEntry> {
    const lease = await this.vault.issueLease({ provider, accountId, requester: "native-quota", ttlSec: 60 });
    try {
      const headers = new Headers({ Authorization: "Bearer " + lease.access, Accept: "application/json" });
      let data: Row;
      let official: Window[] = [];
      const shouldProbeAgyPlan =
        provider === "antigravity" &&
        (!this.options.fetch || Boolean(this.env.SYN_AGY_LOAD_CODE_ASSIST_URL));
      const warnings: string[] = [];
      let agyPlanError: string | undefined;
      const agyPlanPromise = shouldProbeAgyPlan
        ? fetchAgySubscriptionPlan(lease.access, {
            fetch: this.options.fetch ?? fetch,
            url: this.env.SYN_AGY_LOAD_CODE_ASSIST_URL,
            timeoutMs: Math.min(4000, this.timeoutMs),
            signal: this.collectionAbort.signal,
          }).catch((err) => {
            agyPlanError = err instanceof Error ? err.message : "loadCodeAssist failed";
            return undefined;
          })
        : Promise.resolve(undefined);
      if (provider === "codex") {
        if (!lease.chatgptAccountId) fail("Codex account identity is missing", 409);
        headers.set("ChatGPT-Account-Id", lease.chatgptAccountId);
        data = await this.request(this.env.SYN_CODEX_USAGE_URL ?? "https://chatgpt.com/backend-api/wham/usage", { method: "GET", headers }, this.collectionAbort.signal);
      } else {
        try {
          official = (await this.officialUsage(lease.accountId, lease.access, lease.expiryTimestamp)) ?? [];
        } catch (officialErr) {
          warnings.push(officialErr instanceof Error ? officialErr.message : "AGY CLI usage probe failed");
        }
        headers.set("Content-Type", "application/json");
        headers.set("User-Agent", "antigravity");
        data = await this.request(this.env.SYN_AGY_QUOTA_URL ?? "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels", {
          method: "POST", headers, body: JSON.stringify({ project: lease.project ?? DEFAULT_AGY_PROJECT }),
        }, this.collectionAbort.signal).catch(error => {
          const status = (error as { statusCode?: number; status?: number })?.statusCode ??
            (error as { statusCode?: number; status?: number })?.status;
          if (official.length && (allowOfficialFallbackOn401 || status !== 401)) {
            warnings.push(error instanceof Error ? error.message : "fetchAvailableModels failed");
            return {};
          }
          throw error;
        });
      }
      guardAccount(provider, accountId, data);
      const quota = provider === "codex" ? codexUsage(data) : agyUsage(data);
      if (provider === "antigravity") {
        const detectedPlan = await agyPlanPromise;
        if (detectedPlan && !quota.plan) quota.plan = detectedPlan;
        if (agyPlanError) warnings.push(agyPlanError);
      }
      if (provider === "codex") {
        const modelsUrl = this.env.SYN_CODEX_MODELS_URL ?? (!this.env.SYN_CODEX_USAGE_URL ? "https://chatgpt.com/backend-api/codex/models?client_version=0.167.0" : undefined);
        if (modelsUrl) {
          try {
            const fetched = await this.request(modelsUrl, { method: "GET", headers }, this.collectionAbort.signal);
            const codexModels = parseCodexModels(fetched);
            if (codexModels.length) quota.models = codexModels;
          } catch (modelsErr) {
            // F-049: never silently substitute host ~/.codex/models_cache.json for failed remote lease model discovery.
            warnings.push(modelsErr instanceof Error ? modelsErr.message : "codex models fetch failed");
          }
        }
      }
      if (official.length) {
        const windows = new Map(quota.windows.map(w => [JSON.stringify([w.pool, w.name]), w]));
        for (const w of official) windows.set(JSON.stringify([w.pool, w.name]), w);
        quota.windows = [...windows.values()];
      }
      guardAccount(provider, accountId, quota);
      if (!quota.windows.length && !quota.plan && quota.models === undefined) fail("Native provider returned no usable quota", 502);
      let resetCards: QuotaEntry["resetCards"];
      if (provider === "codex" && (!this.env.SYN_CODEX_USAGE_URL || Boolean(this.env.SYN_CODEX_RESET_CREDITS_URL))) {
        try {
          resetCards = await this.getResetCredits(accountId);
        } catch (resetErr) {
          warnings.push(resetErr instanceof Error ? resetErr.message : "codex reset credits failed");
        }
      }
      const nowIso = new Date().toISOString();
      const safeWarning = warnings.length ? publicAccountText(warnings.join("; ").slice(0, 240)) : undefined;
      return {
        resetCards,
        provider,
        accountId: lease.accountId,
        readAt: nowIso,
        lastAttemptAt: nowIso,
        ...(safeWarning ? { lastError: safeWarning } : {}),
        ...quota,
      };
    } finally { this.vault.revokeLease(lease.leaseId); }
  }
  async collect(provider: string, accountId: string): Promise<QuotaEntry> {
    this.allowed(provider, accountId);
    return this.flight(this.collections, accountKey(provider, accountId), async () => {
      if (this.isReauthPaused(provider, accountId)) {
        throw new InvalidGrantError(`${provider} account requires manual re-login (auth_expired)`, "auth_expired");
      }
      const limited = provider === "antigravity";
      if (limited) {
        if (this.agyCollections >= 3) await new Promise<void>(ready => this.waitingCollections.push(ready));
        else this.agyCollections++;
      }
      if (this.closing) throw Error("Native adapters closed");
      let beforeSnap = this.readAuthWithEpoch(provider, accountId);
      try {
        let entry: QuotaEntry;
        if (isExtraNativeProvider(provider)) {
          entry = await collectExtraNativeProviderQuota(provider, this.extraContext(provider), accountId);
        } else {
          const canRenew =
            typeof this.vault.owner === "function" &&
            this.vault.owner(provider, accountId) === "syn-gateway";
          try {
            entry = await this.collectOnce(provider, accountId, !canRenew);
          } catch (error) {
            const status = (error as { statusCode?: number; status?: number })?.statusCode ??
              (error as { statusCode?: number; status?: number })?.status;
            if (status !== 401 || !canRenew) throw error;
            await this.renew(provider, accountId, Infinity);
            beforeSnap = this.readAuthWithEpoch(provider, accountId);
            entry = await this.collectOnce(provider, accountId, true);
          }
        }
        if (entry.needsReauth === true || entry.authState === "expired") {
          const currentSnap = this.readAuthWithEpoch(provider, accountId);
          const rotated = Boolean(
            beforeSnap &&
            (!currentSnap ||
              currentSnap.authEpoch !== beforeSnap.authEpoch ||
              this.credentialFingerprint(currentSnap.auth) !== this.credentialFingerprint(beforeSnap.auth)),
          );
          if (rotated) {
            throw new TransientRenewalError("账号凭据已更新，已丢弃旧请求的认证失效结果");
          }
          this.markNeedsReauth(provider, accountId, currentSnap?.authEpoch ?? beforeSnap?.authEpoch, currentSnap?.auth ?? beforeSnap?.auth);
          entry = { ...entry, ...this.reauthQuotaFields(provider, accountId) };
        } else if (entry.needsReauth === false && entry.authState === "ok") {
          this.clearNeedsReauth(provider, accountId);
        }
        return entry;
      } catch (error) {
        if (error instanceof InvalidGrantError) {
          const currentSnap = this.readAuthWithEpoch(provider, accountId);
          if (
            beforeSnap &&
            (!currentSnap ||
              currentSnap.authEpoch !== beforeSnap.authEpoch ||
              this.credentialFingerprint(currentSnap.auth) !== this.credentialFingerprint(beforeSnap.auth))
          ) {
            throw new TransientRenewalError("账号凭据已更新，已丢弃旧请求的认证失效结果");
          }
          this.markNeedsReauth(provider, accountId, beforeSnap?.authEpoch, beforeSnap?.auth);
        }
        throw error;
      } finally {
        if (limited) {
          const next = this.waitingCollections.shift();
          if (next) next(); else this.agyCollections--;
        }
      }
    });
  }
  async close() {
    this.closing = true;
    this.collectionAbort.abort();
    while (this.waitingCollections.length) this.waitingCollections.shift()?.();
    await Promise.allSettled([...this.consumes.values(), ...this.renewals.values(), ...this.collections.values()]);
  }
}
