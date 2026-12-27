import { createHash, randomBytes } from "node:crypto";
import { fail, isRow, type Row } from "../../infra/gateway/storage";
import { normalizeDevinPlanTier } from "../../shared/devinAuthParser";
import {
  authString,
  InvalidGrantError,
  publicAccountText,
  registerAccountSecrets,
  TransientRenewalError,
  type AccountVault,
} from "../accountVault";
import { prepareManagedDevinHome } from "../devinNativeHome";
import { quotaTimestamp, type QuotaEntry } from "../quotaCache";

const DEFAULT_DEVIN_SERVER = "https://server.codeium.com";
const DEFAULT_DEVIN_AUTH_URL = "https://app.devin.ai/auth/cli/continue";
const DEVIN_EXCHANGE_PATH = "/exa.seat_management_pb.SeatManagementService/ExchangeDevinCLIPKCECode";
const DEVIN_USER_STATUS_PATH = "/exa.seat_management_pb.SeatManagementService/GetUserStatus";
const DEVIN_CLI_VERSION = "3000.18.13";

export interface NativeProviderContext {
  vault: AccountVault;
  dataDir?: string;
  configHome?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  renewAccount?: (accountId: string, leadMs?: number) => Promise<void>;
}

function devinServerOf(auth: Row | undefined, env: NodeJS.ProcessEnv): string {
  const meta = isRow(auth?.metadata) ? auth.metadata : {};
  const raw =
    authString(
      env.SYN_DEVIN_API_SERVER_URL,
      env.WINDSURF_API_SERVER_URL,
      auth?.api_server_url,
      meta.api_server_url,
      meta.server,
    ) ?? DEFAULT_DEVIN_SERVER;
  return raw.replace(/\/+$/, "");
}

function devinKeyOf(auth: Row | undefined): string | undefined {
  if (!auth) return undefined;
  return authString(auth.key, auth.windsurf_api_key, auth.apiKey, auth.api_key);
}

function numVal(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v);
  return 0;
}

function extractDevinWho(userStatus: Row): {
  accountId?: string;
  email?: string;
  plan?: string;
  orgId?: string;
  teamId?: string;
} {
  const base = authString(userStatus.email, userStatus.name);
  const planStatus = isRow(userStatus.planStatus) ? userStatus.planStatus : {};
  const planInfo = isRow(planStatus.planInfo) ? planStatus.planInfo : {};
  const devinInfo = isRow(planInfo.devinInfo) ? planInfo.devinInfo : {};
  const org = authString(devinInfo.accountDisplayName, planInfo.teamName, userStatus.teamName);
  const orgId = authString(devinInfo.orgId, userStatus.teamId);
  const teamId = authString(userStatus.teamId);
  const rawTier = authString(userStatus.teamsTier, planInfo.teamsTier, planInfo.planName);
  const cleanedTier = rawTier?.replace(/^TEAMS_TIER_(?:DEVIN_)?/i, "").replace(/_/g, " ");
  const plan = normalizeDevinPlanTier(cleanedTier ?? rawTier)?.planLabel ?? publicAccountText(cleanedTier ?? rawTier);
  const named = Boolean(base && org && org.toLowerCase() !== base.toLowerCase());
  const accountId = base ? publicAccountText(named ? `${base} · ${org}` : base) : undefined;
  return {
    ...(accountId ? { accountId } : {}),
    ...(base ? { email: publicAccountText(base) } : {}),
    ...(plan ? { plan } : {}),
    ...(orgId ? { orgId: publicAccountText(orgId) } : {}),
    ...(teamId ? { teamId: publicAccountText(teamId) } : {}),
  };
}

function isDevinAuthRejected(status: number, bodyText: string): boolean {
  if (status === 401) return true;
  const lower = bodyText.toLowerCase();
  return (
    lower.includes("unauthenticated") ||
    lower.includes("account unavailable") ||
    lower.includes("invalid api key") ||
    lower.includes("failed to validate devin token") ||
    lower.includes("api key was rejected")
  );
}

async function fetchDevinUserStatus(
  key: string,
  server: string,
  opts: { fetch: typeof fetch; timeoutMs: number; signal?: AbortSignal },
): Promise<{ status: number; text: string; data?: Row }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal;
  try {
    const res = await opts.fetch(`${server}${DEVIN_USER_STATUS_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
      },
      body: JSON.stringify({
        metadata: {
          ideName: "devin-cli",
          ideVersion: DEVIN_CLI_VERSION,
          extensionName: "devin-cli",
          extensionVersion: DEVIN_CLI_VERSION,
          apiKey: key,
          locale: "en",
          os: process.platform,
        },
      }),
      signal,
      redirect: "error",
    });
    const text = await res.text().catch(() => "");
    let data: Row | undefined;
    try {
      const parsed: unknown = text ? JSON.parse(text) : undefined;
      if (isRow(parsed)) data = parsed;
    } catch {
      data = undefined;
    }
    return { status: res.status, text, data };
  } catch (err) {
    if (controller.signal.aborted && !opts.signal?.aborted) {
      throw Object.assign(new TransientRenewalError("Devin 状态请求超时"), { statusCode: 504 });
    }
    throw new TransientRenewalError(err instanceof Error ? err.message : "无法连接 Devin 服务");
  } finally {
    clearTimeout(timer);
  }
}

export async function renewDevinNativeAuth(
  ctx: NativeProviderContext,
  accountId: string,
): Promise<void> {
  const auth = ctx.vault.getAuth("devin", accountId);
  if (!auth) fail("Unknown vault account", 404);
  const key = devinKeyOf(auth);
  if (!key) {
    throw new InvalidGrantError("Devin 账号缺少 API Key 凭据，请前往用量页一键重新登录", "auth_expired");
  }
  registerAccountSecrets({ apiKey: key });
}

export async function collectDevinNativeQuota(
  ctx: NativeProviderContext,
  accountId: string,
): Promise<QuotaEntry> {
  const env = ctx.env ?? process.env;
  const fetchImpl = ctx.fetch ?? fetch;
  const timeoutMs = ctx.timeoutMs ?? 15_000;
  const auth = ctx.vault.getAuth("devin", accountId);
  if (!auth) fail("Unknown vault account", 404);
  const key = devinKeyOf(auth);
  if (!key) {
    throw new InvalidGrantError("Devin 账号缺少 API Key 凭据，请前往用量页一键重新登录", "auth_expired");
  }
  registerAccountSecrets({ apiKey: key });
  const server = devinServerOf(auth, env);
  const resp = await fetchDevinUserStatus(key, server, {
    fetch: fetchImpl,
    timeoutMs,
    signal: ctx.signal,
  });
  const nowIso = new Date().toISOString();
  if (isDevinAuthRejected(resp.status, resp.text)) {
    return {
      provider: "devin",
      accountId,
      readAt: nowIso,
      lastAttemptAt: nowIso,
      windows: [],
      authState: "expired",
      lastErrorCode: "auth_expired",
      lastError: "Devin 登录凭据已失效，请前往用量页一键重新登录",
      needsReauth: true,
    };
  }
  if (resp.status >= 500) {
    throw new TransientRenewalError(`Devin 状态接口暂不可用 (HTTP ${resp.status})`);
  }
  if (resp.status >= 400 || !resp.data) {
    fail(`Devin quota request failed HTTP ${resp.status}`, resp.status >= 400 ? resp.status : 502);
  }

  const userStatus = isRow(resp.data.userStatus) ? resp.data.userStatus : resp.data;
  const who = extractDevinWho(userStatus);
  const planStatus = isRow(userStatus.planStatus) ? userStatus.planStatus : {};
  const planInfo = isRow(planStatus.planInfo) ? planStatus.planInfo : {};
  const isQuotaBilled = planInfo.billingStrategy === "BILLING_STRATEGY_QUOTA";
  const windows: QuotaEntry["windows"] = [];

  const specs: Array<[string, unknown, unknown, unknown]> = [
    ["1 day", planStatus.dailyQuotaRemainingPercent, planStatus.dailyQuotaResetAtUnix, planInfo.hideDailyQuota],
    ["7 days", planStatus.weeklyQuotaRemainingPercent, planStatus.weeklyQuotaResetAtUnix, planInfo.hideWeeklyQuota],
  ];
  for (const [name, rawLeft, rawReset, hide] of specs) {
    const resetUnix = numVal(rawReset);
    if (hide === true) continue;
    if ((rawLeft === undefined || rawLeft === null) && !(isQuotaBilled && resetUnix > 0)) continue;
    const remainingPct = Math.min(100, Math.max(0, numVal(rawLeft)));
    windows.push({
      name,
      remainingPct,
      ...(resetUnix > 0 ? { resetsAt: quotaTimestamp(resetUnix) } : {}),
    });
  }

  const acuLimit = numVal(planStatus.acuLimit);
  if (acuLimit > 0 && windows.length === 0) {
    const acuConsumed = numVal(planStatus.acuConsumed);
    const remainingPct = Math.min(100, Math.max(0, 100 - (100 * acuConsumed) / acuLimit));
    windows.push({
      name: "ACUs",
      remainingPct,
      ...(planStatus.planEnd ? { resetsAt: quotaTimestamp(planStatus.planEnd) } : {}),
    });
  }

  const existingMeta = ctx.vault.list().find(
    (a) => a.provider === "devin" && a.accountId.toLowerCase() === accountId.toLowerCase(),
  );
  const plan = who.plan ?? existingMeta?.plan;
  return {
    provider: "devin",
    accountId,
    readAt: nowIso,
    lastAttemptAt: nowIso,
    ...(plan ? { plan } : {}),
    windows,
    authState: "ok",
    needsReauth: false,
  };
}

export interface DevinNativeLoginStart {
  url: string;
  state: string;
  instructions: string;
  exchangeCode: (code: string, redirectUri: string, signal?: AbortSignal) => Promise<{
    accountId: string;
    plan?: string;
    auth: Row;
  }>;
}

export function createDevinNativeLoginFlow(opts: {
  redirectUri: string;
  state?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}): DevinNativeLoginStart {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetch ?? fetch;
  const verifier = randomBytes(48).toString("base64url");
  const state = opts.state || randomBytes(24).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const server = (authString(env.SYN_DEVIN_API_SERVER_URL, env.WINDSURF_API_SERVER_URL) ?? DEFAULT_DEVIN_SERVER).replace(/\/+$/, "");
  const authBase = authString(env.SYN_DEVIN_AUTH_URL) ?? DEFAULT_DEVIN_AUTH_URL;
  const exchangeUrl = authString(env.SYN_DEVIN_EXCHANGE_URL) ?? `${server}${DEVIN_EXCHANGE_PATH}`;

  const url = new URL(authBase);
  url.searchParams.set("redirect_uri", opts.redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("prompt", "select_account");
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("cli_pkce_marker", "1");

  return {
    url: url.toString(),
    state,
    instructions: "请在浏览器中完成 Devin 官方账号授权，授权完成后将自动写入 Syn 密库。",
    async exchangeCode(code: string, redirectUri: string, signal?: AbortSignal) {
      const res = await fetchImpl(exchangeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ code, code_verifier: verifier, redirect_uri: redirectUri }),
        signal: signal ?? AbortSignal.timeout(30_000),
        redirect: "error",
      });
      const text = await res.text().catch(() => "");
      if (!res.ok) fail(`Devin OAuth 换取令牌失败 (HTTP ${res.status})`, res.status >= 400 && res.status < 500 ? res.status : 502);
      let payload: Row = {};
      try {
        const parsed: unknown = JSON.parse(text);
        if (isRow(parsed)) payload = parsed;
      } catch {
        payload = {};
      }
      const key = authString(payload.sessionToken, payload.session_token, payload.windsurf_api_key, payload.key);
      if (!key) fail("Devin 授权未返回有效会话令牌", 502);
      registerAccountSecrets({ apiKey: key });

      const statusRes = await fetchDevinUserStatus(key, server, {
        fetch: fetchImpl,
        timeoutMs: 15_000,
        signal,
      });
      if (isDevinAuthRejected(statusRes.status, statusRes.text)) {
        fail("Devin 返回的令牌未能通过身份校验，请重试登录", 401);
      }
      const userStatus = statusRes.data && isRow(statusRes.data.userStatus) ? statusRes.data.userStatus : statusRes.data ?? {};
      const who = extractDevinWho(userStatus);
      const accountId =
        who.accountId ??
        `devin-${createHash("sha256").update(server + "\0" + key).digest("hex").slice(0, 12)}`;
      const metadata: Row = {
        email: who.email ?? accountId,
        ...(who.plan ? { plan: who.plan } : {}),
        ...(who.orgId ? { orgId: who.orgId } : {}),
        ...(who.teamId ? { teamId: who.teamId } : {}),
        ...(server !== DEFAULT_DEVIN_SERVER ? { server } : {}),
      };
      const auth: Row = {
        type: "api",
        key,
        accountId,
        ...(server !== DEFAULT_DEVIN_SERVER ? { api_server_url: server } : {}),
        ...(publicAccountText(payload.devinWebappHost) ? { devin_webapp_host: publicAccountText(payload.devinWebappHost) } : {}),
        ...(publicAccountText(payload.devinApiUrl) ? { devin_api_url: publicAccountText(payload.devinApiUrl) } : {}),
        metadata,
      };
      return { accountId, ...(who.plan ? { plan: who.plan } : {}), auth };
    },
  };
}

export { prepareManagedDevinHome };
