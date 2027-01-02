import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readSelector, removed } from "../../infra/gateway/selector";
import { fail, isRow, type Row } from "../../infra/gateway/storage";
import { protectedDirectory } from "../../infra/secretStore";
import {
  authExpiry,
  authString,
  InvalidGrantError,
  jwtExpiry,
  publicAccountText,
  registerAccountSecrets,
  TransientRenewalError,
  type AccountVault,
} from "../accountVault";
import { quotaTimestamp, type QuotaEntry } from "../quotaCache";
import type { NativeProviderContext } from "./devinProvider";

const CURSOR_API_BASE = "https://api2.cursor.sh";
const CURSOR_WEB_BASE = "https://cursor.com";
const CURSOR_CONNECT_UA = "connect-es/1.6.1";

export const GatewayCursorPrepareHomeRequest = z.strictObject({
  provider: z.literal("cursor").optional(),
  accountId: z.string().trim().min(1).max(256),
});

export const GatewayCursorPrepareHomeResponse = z.strictObject({
  ok: z.literal(true),
  provider: z.literal("cursor"),
  accountId: z.string().min(1),
  homeDir: z.string().min(1),
  xdgConfigHome: z.string().min(1),
  xdgDataHome: z.string().min(1),
});

function cursorApiBase(env: NodeJS.ProcessEnv): string {
  return (authString(env.SYN_CURSOR_API_URL) ?? CURSOR_API_BASE).replace(/\/+$/, "");
}

function cursorWebBase(env: NodeJS.ProcessEnv): string {
  return (authString(env.SYN_CURSOR_WEB_URL) ?? CURSOR_WEB_BASE).replace(/\/+$/, "");
}

function cursorConnectHeaders(access: string): Record<string, string> {
  return {
    Authorization: `Bearer ${access}`,
    "Content-Type": "application/json",
    "Connect-Protocol-Version": "1",
    "user-agent": CURSOR_CONNECT_UA,
    "x-cursor-client-type": "cli",
    "x-ghost-mode": "true",
  };
}

function decodeJwtPayload(token: string | undefined): Row | undefined {
  if (!token || typeof token !== "string") return undefined;
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return isRow(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function exchangeCursorApiKey(
  apiKey: string,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ access: string; expires?: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const sig = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  try {
    const res = await fetchImpl(`${cursorApiBase(env)}/auth/exchange_user_api_key`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: "{}",
      signal: sig,
      redirect: "error",
    });
    if (res.status === 429 || res.status >= 500) {
      throw new TransientRenewalError(`Cursor API key 交换暂不可用 (HTTP ${res.status})`);
    }
    const rawText = await res.text().catch(() => "");
    let payload: Row | null = null;
    try {
      const parsed: unknown = rawText ? JSON.parse(rawText) : null;
      if (isRow(parsed)) payload = parsed;
    } catch {
      payload = null;
    }
    const access = payload ? authString(payload.accessToken, payload.access_token) : undefined;
    if (!res.ok || !access) {
      const errCode = payload ? authString(payload.code, payload.error, payload.error_code)?.toLowerCase() ?? "" : "";
      const permanent =
        ["invalid_grant", "invalid_api_key", "api_key_invalid", "token_revoked", "auth_expired", "invalid_refresh_token", "refresh_token_invalidated", "account_suspended", "relogin_required"].includes(errCode) ||
        /\b(?:invalid_grant|invalid_api_key|api_key_invalid|token_revoked|auth_expired|refresh_token_invalidated|account_suspended|relogin_required)\b|api\s*key.*(?:invalid|revoked|expired)/i.test(rawText);
      if (permanent) {
        throw new InvalidGrantError("Cursor API Key 无效或已失效，请前往用量页重新登录", errCode || "invalid_grant");
      }
      throw Object.assign(new TransientRenewalError(`Cursor API key 交换暂失败 (HTTP ${res.status})`), { statusCode: res.status || 502 });
    }
    registerAccountSecrets({ access });
    const exp = jwtExpiry(access);
    return { access, ...(exp ? { expires: exp } : {}) };
  } catch (err) {
    if (err instanceof InvalidGrantError || err instanceof TransientRenewalError) throw err;
    if (controller.signal.aborted && !signal?.aborted) {
      throw Object.assign(new TransientRenewalError("Cursor 令牌交换超时"), { statusCode: 504 });
    }
    throw new TransientRenewalError(err instanceof Error ? err.message : "无法连接 Cursor 认证服务");
  } finally {
    clearTimeout(timer);
  }
}

export async function renewCursorNativeAuth(
  ctx: NativeProviderContext,
  accountId: string,
  leadMs = 5 * 60_000,
): Promise<void> {
  const env = ctx.env ?? process.env;
  const fetchImpl = ctx.fetch ?? fetch;
  const timeoutMs = ctx.timeoutMs ?? 15_000;
  const auth = ctx.vault.getAuth("cursor", accountId);
  if (!auth) fail("Unknown vault account", 404);
  const existingAccess = authString(auth.access, auth.access_token, auth.accessToken);
  const currentExp = authExpiry(auth, "cursor");
  if (existingAccess && Number.isFinite(currentExp) && currentExp > Date.now() + leadMs) {
    return;
  }
  const apiKey = authString(auth.key, auth.apiKey, auth.api_key);
  if (apiKey) {
    registerAccountSecrets({ apiKey });
    const op = ctx.vault.beginAuthOp("cursor", accountId, { exclusive: true, ttlMs: timeoutMs + 30_000 });
    try {
      const exchanged = await exchangeCursorApiKey(apiKey, env, fetchImpl, timeoutMs, ctx.signal);
      ctx.vault.commitAuthOp("cursor", accountId, op.opId, op.authEpoch, {
        access: exchanged.access,
        ...(exchanged.expires ? { expires: exchanged.expires } : {}),
      });
      return;
    } finally {
      ctx.vault.cancelAuthOp(op.opId);
    }
  }
  // Access-only OAuth JWT cannot silently refresh; keep honoring it until actual exp (P1-3).
  if (existingAccess && Number.isFinite(currentExp) && currentExp > Date.now()) {
    return;
  }
  throw new InvalidGrantError(
    "Cursor 登录凭据已过期且上游不支持无交互静默刷新，请前往用量页点击一键重新登录",
    "auth_expired",
  );
}

function pctRemainingFromUsed(usedRaw: unknown): number {
  const used = typeof usedRaw === "number" && Number.isFinite(usedRaw) ? usedRaw : 0;
  return Math.min(100, Math.max(0, 100 - used));
}

export async function collectCursorNativeQuota(
  ctx: NativeProviderContext,
  accountId: string,
): Promise<QuotaEntry> {
  const env = ctx.env ?? process.env;
  const fetchImpl = ctx.fetch ?? fetch;
  const timeoutMs = ctx.timeoutMs ?? 15_000;
  const auth = ctx.vault.getAuth("cursor", accountId);
  if (!auth) fail("Unknown vault account", 404);
  const apiKey = authString(auth.key, auth.apiKey, auth.api_key);
  let access = authString(auth.access, auth.access_token, auth.accessToken);
  let exp = authExpiry(auth, "cursor");
  if ((!access || !Number.isFinite(exp) || exp <= Date.now()) && apiKey) {
    const exchanged = await exchangeCursorApiKey(apiKey, env, fetchImpl, timeoutMs, ctx.signal);
    access = exchanged.access;
    exp = exchanged.expires ?? jwtExpiry(access) ?? NaN;
  } else if (!access || (Number.isFinite(exp) && exp <= Date.now())) {
    const nowIso = new Date().toISOString();
    return {
      provider: "cursor",
      accountId,
      readAt: nowIso,
      lastAttemptAt: nowIso,
      windows: [],
      authState: "expired",
      lastErrorCode: "auth_expired",
      lastError: "Cursor 登录凭据已过期，请前往用量页点击一键重新登录",
      needsReauth: true,
    };
  }
  registerAccountSecrets({ access });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const sig = ctx.signal ? AbortSignal.any([controller.signal, ctx.signal]) : controller.signal;
  const apiBase = cursorApiBase(env);
  const headers = cursorConnectHeaders(access);
  try {
    const [usageRes, planRes] = await Promise.all([
      fetchImpl(`${apiBase}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`, {
        method: "POST",
        headers,
        body: "{}",
        signal: sig,
        redirect: "error",
      }),
      fetchImpl(`${apiBase}/aiserver.v1.DashboardService/GetPlanInfo`, {
        method: "POST",
        headers,
        body: "{}",
        signal: sig,
        redirect: "error",
      }).catch(() => undefined),
    ]);
    if (usageRes.status === 401) {
      const nowIso = new Date().toISOString();
      const jwtExpired = Number.isFinite(exp) && exp <= Date.now();
      return {
        provider: "cursor",
        accountId,
        readAt: nowIso,
        lastAttemptAt: nowIso,
        windows: [],
        lastErrorCode: jwtExpired ? "auth_expired" : "upstream_error",
        lastError: jwtExpired
          ? "Cursor 登录凭据已过期，请前往用量页点击一键重新登录"
          : "Cursor 额度接口返回 HTTP 401（暂未覆盖原有有效状态，请稍后重试或检查登录）",
        ...(jwtExpired ? { authState: "expired" as const, needsReauth: true } : {}),
      };
    }
    if (usageRes.status === 429 || usageRes.status >= 500) {
      throw new TransientRenewalError(`Cursor 额度接口暂不可用 (HTTP ${usageRes.status})`);
    }
    if (!usageRes.ok) fail(`Cursor usage failed HTTP ${usageRes.status}`, usageRes.status);

    const data = (await usageRes.json().catch(() => null)) as Row | null;
    if (!isRow(data)) fail("Cursor 额度响应无效", 502);
    const planInfo = planRes?.ok ? ((await planRes.json().catch(() => null)) as Row | null) : null;
    const planObj = isRow(planInfo?.planInfo) ? planInfo.planInfo : {};
    const plan = publicAccountText(planObj.planName);
    const isMerged = planInfo?.isMerged === true;
    const periodRaw = String(planObj.includedUsagePeriod ?? "").toLowerCase();
    const resetsAt = quotaTimestamp(data.billingCycleEnd);

    const finiteNum = (v: unknown): number | undefined =>
      typeof v === "number" && Number.isFinite(v) ? v : undefined;

    const windows: QuotaEntry["windows"] = [];
    const planUsage = isRow(data.planUsage) ? data.planUsage : undefined;
    if (planUsage) {
      const autoUsed = finiteNum(planUsage.autoPercentUsed);
      const apiUsed = finiteNum(planUsage.apiPercentUsed);
      const totalUsed = finiteNum(planUsage.totalPercentUsed);
      const hasSplitFields = autoUsed !== undefined || apiUsed !== undefined;
      if (isMerged || !hasSplitFields) {
        if (totalUsed !== undefined) {
          const name = periodRaw.includes("week") ? "Weekly" : periodRaw.includes("month") ? "Monthly" : "Included";
          windows.push({
            name,
            pool: name,
            remainingPct: pctRemainingFromUsed(totalUsed),
            ...(resetsAt ? { resetsAt } : {}),
          });
        }
      } else {
        if (autoUsed !== undefined) {
          windows.push({
            name: "Cursor Models",
            pool: "Cursor Models",
            remainingPct: pctRemainingFromUsed(autoUsed),
            ...(resetsAt ? { resetsAt } : {}),
          });
        }
        if (apiUsed !== undefined) {
          windows.push({
            name: "Other Models",
            pool: "Other Models",
            remainingPct: pctRemainingFromUsed(apiUsed),
            ...(resetsAt ? { resetsAt } : {}),
          });
        }
      }
    }
    const freeGrant = isRow(data.freeUsage) ? data.freeUsage : undefined;
    if (freeGrant && typeof freeGrant.usedPercent === "number") {
      windows.push({
        name: "Free usage",
        pool: "Free usage",
        remainingPct: pctRemainingFromUsed(freeGrant.usedPercent),
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
    if (!windows.length && !plan) fail("Cursor 未返回可用额度池信息", 502);
    const nowIso = new Date().toISOString();
    return {
      provider: "cursor",
      accountId,
      readAt: nowIso,
      lastAttemptAt: nowIso,
      ...(plan ? { plan } : {}),
      windows,
      authState: "ok",
      needsReauth: false,
    };
  } catch (err) {
    if (err instanceof InvalidGrantError || err instanceof TransientRenewalError) throw err;
    if (isRow(err) && typeof (err as { statusCode?: unknown }).statusCode === "number") throw err;
    if (controller.signal.aborted && !ctx.signal?.aborted) {
      throw Object.assign(new TransientRenewalError("Cursor 额度查询超时"), { statusCode: 504 });
    }
    throw new TransientRenewalError(err instanceof Error ? err.message : "无法连接 Cursor 额度服务");
  } finally {
    clearTimeout(timer);
  }
}

export interface CursorBrowserLoginStart {
  url: string;
  instructions: string;
  poll: (signal: AbortSignal) => Promise<{ accountId: string; plan?: string; auth: Row }>;
}

export function createCursorNativeBrowserLogin(opts: {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}): CursorBrowserLoginStart {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetch ?? fetch;
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const uuid = randomUUID();
  const apiBase = cursorApiBase(env);
  const url = new URL("/loginDeepControl", cursorWebBase(env));
  url.searchParams.set("challenge", challenge);
  url.searchParams.set("uuid", uuid);
  url.searchParams.set("mode", "login");
  url.searchParams.set("redirectTarget", "cli");

  return {
    url: url.toString(),
    instructions: "请在浏览器中完成 Cursor 官方登录，授权后 Syn 密库将自动拉取并保存访问令牌。",
    async poll(signal: AbortSignal) {
      let errors = 0;
      for (let attempt = 0; attempt < 150 && !signal.aborted; attempt++) {
        const waitMs = Math.min(1000 * 1.2 ** attempt, 8000);
        let res: Response;
        try {
          res = await fetchImpl(`${apiBase}/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`, {
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
            redirect: "error",
          });
        } catch {
          if (signal.aborted) break;
          if (++errors >= 3) fail("无法连接 Cursor 授权轮询接口", 502);
          await new Promise<void>((r) => setTimeout(r, waitMs));
          continue;
        }
        if (res.status === 404) {
          errors = 0;
          await new Promise<void>((r) => setTimeout(r, waitMs));
          continue;
        }
        if (!res.ok) {
          if (res.status === 403 || ++errors >= 3) {
            fail(`Cursor 登录授权失败 (HTTP ${res.status})`, res.status === 403 ? 403 : 502);
          }
          await new Promise<void>((r) => setTimeout(r, waitMs));
          continue;
        }
        const payload = (await res.json().catch(() => null)) as Row | null;
        const access = payload && isRow(payload) ? authString(payload.accessToken, payload.access_token) : undefined;
        if (!access) fail("Cursor 登录未返回有效访问令牌", 502);
        registerAccountSecrets(payload ?? {});
        const rawRefresh = payload && isRow(payload) ? authString(payload.refreshToken, payload.refresh_token) : undefined;
        const refresh = rawRefresh && rawRefresh !== "cursor-agent" && rawRefresh !== "none" && rawRefresh !== access ? rawRefresh : undefined;
        const headers = cursorConnectHeaders(access);
        const [meRes, planRes] = await Promise.all([
          fetchImpl(`${apiBase}/aiserver.v1.DashboardService/GetMe`, { method: "POST", headers, body: "{}", signal }).catch(() => undefined),
          fetchImpl(`${apiBase}/aiserver.v1.DashboardService/GetPlanInfo`, { method: "POST", headers, body: "{}", signal }).catch(() => undefined),
        ]);
        const me = meRes?.ok ? ((await meRes.json().catch(() => null)) as Row | null) : null;
        const planData = planRes?.ok ? ((await planRes.json().catch(() => null)) as Row | null) : null;
        const planInfo = isRow(planData?.planInfo) ? planData.planInfo : {};
        const jwt = decodeJwtPayload(access);
        const accountId =
          publicAccountText(me?.email ?? jwt?.email) ??
          `cursor-${createHash("sha256").update(access).digest("hex").slice(0, 8)}`;
        const plan = publicAccountText(planInfo.planName);
        const expires = jwtExpiry(access) ?? Date.now() + 30 * 24 * 3600_000;
        const auth: Row = {
          type: "oauth",
          access,
          ...(refresh ? { refresh } : {}),
          expires,
          accountId,
          metadata: { email: accountId },
        };
        return { accountId, ...(plan ? { plan } : {}), auth };
      }
      fail(signal.aborted ? "登录已取消" : "Cursor 登录超时，请重试", signal.aborted ? 409 : 408);
    },
  };
}

function assertNoSymlinkDir(dirPath: string): void {
  const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isDirectory())) {
    fail("Refusing symlinked or non-directory Cursor managed home path", 403);
  }
}

export function removeManagedCursorHome(dataDir: string, accountId: string): void {
  const clean = accountId.trim().toLowerCase();
  if (!clean) return;
  const homeDir = path.join(path.resolve(dataDir), "cursor-homes", createHash("sha256").update(clean).digest("hex").slice(0, 20));
  try {
    const st = fs.lstatSync(homeDir, { throwIfNoEntry: false });
    if (st && !st.isSymbolicLink() && st.isDirectory()) fs.rmSync(homeDir, { recursive: true, force: true });
  } catch (err) {
    console.warn(`[cursor-home] cleanup skipped: ${publicAccountText(err instanceof Error ? err.message : String(err))}`);
  }
}

export function prepareManagedCursorHome(opts: {
  dataDir: string;
  vault: AccountVault;
  accountId: string;
}): z.infer<typeof GatewayCursorPrepareHomeResponse> {
  const target = opts.accountId.trim();
  if (!target) fail("请指定目标 Cursor 账号", 400);
  const sel = readSelector(opts.dataDir);
  if (removed(sel, "cursor", target)) fail("该 Cursor 账号已移出号池", 409);
  const item = opts.vault.list().find(
    (a) => a.provider === "cursor" && a.accountId.toLowerCase() === target.toLowerCase(),
  );
  if (!item) fail(`未找到 Cursor 账号（${target}）`, 404);
  if (item.on === false || item.held) fail("该 Cursor 账号已停用或暂挂", 409);

  const resolvedDataDir = path.resolve(opts.dataDir);
  const root = path.join(resolvedDataDir, "cursor-homes");
  const bucket = createHash("sha256").update(item.accountId.toLowerCase()).digest("hex").slice(0, 20);
  const homeDir = path.join(root, bucket);
  const xdgConfigHome = path.join(homeDir, "config");
  const xdgDataHome = path.join(homeDir, "data");
  for (const d of [resolvedDataDir, root, homeDir, xdgConfigHome, xdgDataHome]) {
    assertNoSymlinkDir(d);
    protectedDirectory(d);
  }
  return GatewayCursorPrepareHomeResponse.parse({
    ok: true,
    provider: "cursor",
    accountId: item.accountId,
    homeDir,
    xdgConfigHome,
    xdgDataHome,
  });
}
