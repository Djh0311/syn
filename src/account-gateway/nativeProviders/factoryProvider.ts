import { sealGcm, unsealGcm } from "../../infra/secretBox";
import { randomBytes, createHash } from "node:crypto";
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
import { atomicWriteSync } from "../mcpVault";
import { quotaTimestamp, type QuotaEntry } from "../quotaCache";
import type { NativeProviderContext } from "./devinProvider";

const FACTORY_WORKOS_BASE = "https://api.workos.com/user_management";
const FACTORY_API_US = "https://api.factory.ai";
const FACTORY_API_EU = "https://api.eu.factory.ai";
const FACTORY_WORKOS_CLIENT_ID = "client_01HNM792M5G5G1A2THWPXKFMXB";
const FACTORY_CLI_VERSION = "1.24.0";
const FACTORY_REFRESH_LEAD_MS = 3 * 60_000;

export const GatewayFactoryPrepareHomeRequest = z.strictObject({
  provider: z.literal("factory").optional(),
  accountId: z.string().trim().min(1).max(256),
});

export const GatewayFactoryPrepareHomeResponse = z.strictObject({
  ok: z.literal(true),
  provider: z.literal("factory"),
  accountId: z.string().min(1),
  homeDir: z.string().min(1),
  authFingerprintPath: z.string().optional(),
  authMode: z.enum(["oauth", "api-key"]),
});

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

function factoryApiBase(auth: Row, env: NodeJS.ProcessEnv): string {
  const override = authString(env.SYN_FACTORY_API_URL);
  if (override) return override.replace(/\/+$/, "");
  if (String(auth.region ?? "").toLowerCase() === "eu") return FACTORY_API_EU;
  return FACTORY_API_US;
}

function factoryWorkosBase(env: NodeJS.ProcessEnv): string {
  return (authString(env.SYN_FACTORY_WORKOS_URL) ?? FACTORY_WORKOS_BASE).replace(/\/+$/, "");
}

function factoryClientId(env: NodeJS.ProcessEnv): string {
  return authString(env.SYN_FACTORY_CLIENT_ID) ?? FACTORY_WORKOS_CLIENT_ID;
}

function factoryHeaders(access: string, auth?: Row): Headers {
  const h = new Headers({
    Authorization: `Bearer ${access}`,
    Accept: "application/json",
    "X-Factory-Client": "cli",
    "X-Client-Version": FACTORY_CLI_VERSION,
    "User-Agent": `factory-cli/${FACTORY_CLI_VERSION}`,
  });
  const orgId = authString(auth?.activeOrganizationId);
  if (orgId) h.set("X-Factory-Org-Id", orgId);
  return h;
}

function isWorkosInvalidGrant(_status: number, data: Row, rawText: string): boolean {
  const errCode = authString(data.error, data.code)?.toLowerCase() ?? "";
  if (
    ["invalid_grant", "expired_token", "invalid_refresh_token", "refresh_token_expired", "refresh_token_reused", "token_revoked", "auth_expired", "account_suspended"].includes(errCode)
  ) {
    return true;
  }
  return /\binvalid_grant\b|\brefresh token.*(?:expired|revoked|invalid)\b|\btoken_revoked\b|\bauth_expired\b/i.test(rawText);
}

async function workosPost(
  workosBase: string,
  endpointPath: string,
  form: Record<string, string>,
  opts: { fetch: typeof fetch; timeoutMs: number; signal?: AbortSignal },
): Promise<{ status: number; text: string; data: Row }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal;
  try {
    const res = await opts.fetch(`${workosBase}${endpointPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      signal,
      redirect: "error",
    });
    const text = await res.text().catch(() => "");
    let data: Row = {};
    try {
      const parsed: unknown = text ? JSON.parse(text) : undefined;
      if (isRow(parsed)) data = parsed;
    } catch {
      data = {};
    }
    return { status: res.status, text, data };
  } catch (err) {
    if (controller.signal.aborted && !opts.signal?.aborted) {
      throw Object.assign(new TransientRenewalError("Factory WorkOS 请求超时"), { statusCode: 504 });
    }
    throw new TransientRenewalError(err instanceof Error ? err.message : "无法连接 Factory WorkOS 服务");
  } finally {
    clearTimeout(timer);
  }
}

export async function renewFactoryNativeAuth(
  ctx: NativeProviderContext,
  accountId: string,
  leadMs = FACTORY_REFRESH_LEAD_MS,
): Promise<void> {
  const env = ctx.env ?? process.env;
  const fetchImpl = ctx.fetch ?? fetch;
  const timeoutMs = ctx.timeoutMs ?? 20_000;
  const auth = ctx.vault.getAuth("factory", accountId);
  if (!auth) fail("Unknown vault account", 404);
  const apiKey = authString(auth.key, auth.apiKey, auth.api_key);
  if (auth.type === "api" && apiKey) {
    registerAccountSecrets({ apiKey });
    return;
  }
  const existingAccess = authString(auth.access, auth.access_token, auth.accessToken);
  const currentExp = authExpiry(auth, "factory");
  if (existingAccess && Number.isFinite(currentExp) && currentExp > Date.now() + leadMs) {
    return;
  }
  const refresh = authString(auth.refresh, auth.refresh_token, auth.refreshToken);
  if (!refresh) {
    throw new InvalidGrantError("Factory 账号缺少刷新令牌，请前往用量页一键重新登录", "auth_expired");
  }
  registerAccountSecrets({ refresh });
  const orgId = authString(auth.orgId);
  const op = ctx.vault.beginAuthOp("factory", accountId, { exclusive: true, ttlMs: timeoutMs + 30_000 });
  try {
    const form: Record<string, string> = {
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: factoryClientId(env),
      ...(orgId ? { organization_id: orgId } : {}),
    };
    const resp = await workosPost(factoryWorkosBase(env), "/authenticate", form, {
      fetch: fetchImpl,
      timeoutMs,
      signal: ctx.signal,
    });
    registerAccountSecrets(resp.data);
    if (resp.status >= 500) {
      throw new TransientRenewalError(`Factory WorkOS 续期暂不可用 (HTTP ${resp.status})`);
    }
    if (resp.status !== 200 || resp.data.error) {
      if (isWorkosInvalidGrant(resp.status, resp.data, resp.text)) {
        throw new InvalidGrantError("Factory 登录凭据已失效（invalid_grant），请前往用量页一键重新登录", "invalid_grant");
      }
      fail(`Factory refresh failed HTTP ${resp.status}`, resp.status >= 400 ? resp.status : 502);
    }
    const nextAccess = authString(resp.data.access_token);
    const nextRefresh = authString(resp.data.refresh_token) ?? refresh;
    const expiresInSec = typeof resp.data.expires_in === "number" ? resp.data.expires_in : Number(resp.data.expires_in);
    const explicitExp = Number.isFinite(expiresInSec) && expiresInSec > 0 ? Date.now() + expiresInSec * 1000 : NaN;
    const nextExpires = authExpiry({ access: nextAccess, ...(Number.isFinite(explicitExp) ? { expires: explicitExp } : {}) }, "factory");
    if (!nextAccess || !Number.isFinite(nextExpires) || nextExpires <= Date.now()) {
      if (nextRefresh !== refresh) {
        ctx.vault.commitAuthOp("factory", accountId, op.opId, op.authEpoch, { refresh: nextRefresh });
      }
      fail("Factory 续期未返回有效访问令牌", 502);
    }
    const claims = decodeJwtPayload(nextAccess);
    const resolvedOrgId = publicAccountText(resp.data.organization_id ?? claims?.org_id ?? orgId);
    ctx.vault.commitAuthOp("factory", accountId, op.opId, op.authEpoch, {
      type: "oauth",
      access: nextAccess,
      refresh: nextRefresh,
      expires: nextExpires,
      rotating: true,
      ...(resolvedOrgId ? { orgId: resolvedOrgId } : {}),
    });
  } finally {
    ctx.vault.cancelAuthOp(op.opId);
  }
}

function parseFactoryLimitWindows(payload: Row): QuotaEntry["windows"] {
  const limits = isRow(payload.limits) ? payload.limits : payload;
  const out: QuotaEntry["windows"] = [];
  const pushPool = (poolObj: unknown, prefix: string) => {
    if (!isRow(poolObj)) return;
    const specs: Array<[unknown, string]> = [
      [poolObj.fiveHour, "5 hours"],
      [poolObj.weekly, "7 days"],
      [poolObj.monthly, "30 days"],
    ];
    for (const [win, label] of specs) {
      if (!isRow(win)) continue;
      const used = typeof win.usedPercent === "number" && Number.isFinite(win.usedPercent) ? win.usedPercent : 0;
      const remainingPct = Math.min(100, Math.max(0, 100 - used));
      const resetsAt = quotaTimestamp(win.windowEnd);
      out.push({
        name: prefix ? `${prefix} · ${label}` : label,
        remainingPct,
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
  };
  pushPool(limits.standard, "");
  pushPool(limits.core ?? limits.droidCore, "Droid Core");
  return out;
}

export async function collectFactoryNativeQuota(
  ctx: NativeProviderContext,
  accountId: string,
): Promise<QuotaEntry> {
  const env = ctx.env ?? process.env;
  const fetchImpl = ctx.fetch ?? fetch;
  const timeoutMs = ctx.timeoutMs ?? 15_000;
  const owner = ctx.vault.owner("factory", accountId);

  const loadToken = async (forceRefresh: boolean): Promise<{ token: string; auth: Row }> => {
    if (owner === "syn-gateway") {
      const current = ctx.vault.getAuth("factory", accountId);
      const isApi = current?.type === "api" && Boolean(authString(current.key, current.apiKey, current.api_key));
      if (!isApi && (forceRefresh || authExpiry(current ?? {}, "factory") <= Date.now() + FACTORY_REFRESH_LEAD_MS)) {
        const renewLead = forceRefresh ? Infinity : FACTORY_REFRESH_LEAD_MS;
        if (ctx.renewAccount) await ctx.renewAccount(accountId, renewLead);
        else await renewFactoryNativeAuth(ctx, accountId, renewLead);
      }
    }
    const auth = ctx.vault.getAuth("factory", accountId);
    if (!auth) fail("Unknown vault account", 404);
    const token = authString(auth.access, auth.access_token, auth.accessToken, auth.key, auth.apiKey, auth.api_key);
    if (!token) fail("Factory 账号缺少访问令牌", 409);
    registerAccountSecrets({ access: token });
    return { token, auth };
  };

  const fetchLimits = async (token: string, auth: Row) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const signal = ctx.signal ? AbortSignal.any([controller.signal, ctx.signal]) : controller.signal;
    try {
      const res = await fetchImpl(`${factoryApiBase(auth, env)}/api/billing/limits`, {
        method: "GET",
        headers: factoryHeaders(token, auth),
        signal,
        redirect: "error",
      });
      const text = await res.text().catch(() => "");
      return { status: res.status, text };
    } catch (err) {
      if (controller.signal.aborted && !ctx.signal?.aborted) {
        throw Object.assign(new TransientRenewalError("Factory 额度查询超时"), { statusCode: 504 });
      }
      throw new TransientRenewalError(err instanceof Error ? err.message : "无法连接 Factory 额度服务");
    } finally {
      clearTimeout(timer);
    }
  };

  const reconcileWhoami = async (token: string, auth: Row): Promise<Row> => {
    if (auth.type === "api") return auth;
    if (authString(auth.activeOrganizationId) && authString(auth.region)) return auth;
    try {
      const h: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        "X-Factory-Whoami-Extended": "true",
      };
      const existingOrg = authString(auth.activeOrganizationId);
      if (existingOrg) h["X-Factory-Org-Id"] = existingOrg;
      const res = await fetchImpl(`${factoryApiBase(auth, env)}/api/cli/whoami`, {
        method: "GET",
        headers: h,
        signal: ctx.signal ? AbortSignal.any([AbortSignal.timeout(8_000), ctx.signal]) : AbortSignal.timeout(8_000),
        redirect: "error",
      });
      if (!res.ok) return auth;
      const who = (await res.json().catch(() => null)) as Row | null;
      const resolvedOrg = isRow(who) ? authString(who.orgId, who.activeOrganizationId) : undefined;
      if (!isRow(who) || !resolvedOrg) return auth;
      return {
        ...auth,
        activeOrganizationId: resolvedOrg,
        ...(authString(who.region) ? { region: authString(who.region) } : {}),
      };
    } catch {
      return auth;
    }
  };

  let { token, auth } = await loadToken(false);
  auth = await reconcileWhoami(token, auth);
  let resp = await fetchLimits(token, auth);
  if (resp.status === 401 && owner === "syn-gateway" && auth.type !== "api") {
    ({ token, auth } = await loadToken(true));
    auth = await reconcileWhoami(token, auth);
    resp = await fetchLimits(token, auth);
  }
  if (resp.status >= 500) {
    throw new TransientRenewalError(`Factory 额度服务暂不可用 (HTTP ${resp.status})`);
  }
  if (resp.status !== 200) {
    fail(`Factory billing limits failed HTTP ${resp.status}`, resp.status >= 400 ? resp.status : 502);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(resp.text);
  } catch {
    fail("Factory 额度响应不是有效 JSON", 502);
  }
  if (!isRow(payload)) fail("Factory 额度响应格式无效", 502);
  const windows = parseFactoryLimitWindows(payload);
  if (!windows.length) fail("Factory 未返回有效额度窗口", 502);
  const nowIso = new Date().toISOString();
  const plan = publicAccountText(payload.plan ?? payload.planName ?? payload.tier);
  return {
    provider: "factory",
    accountId,
    readAt: nowIso,
    lastAttemptAt: nowIso,
    ...(plan ? { plan } : {}),
    windows,
    authState: "ok",
    needsReauth: false,
  };
}

export interface FactoryDeviceLoginStart {
  url: string;
  userCode: string;
  instructions: string;
  poll: (signal: AbortSignal) => Promise<{ accountId: string; plan?: string; auth: Row }>;
}

export async function startFactoryNativeDeviceLogin(opts: {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}): Promise<FactoryDeviceLoginStart> {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetch ?? fetch;
  const workos = factoryWorkosBase(env);
  const clientId = factoryClientId(env);
  const resp = await workosPost(workos, "/authorize/device", { client_id: clientId }, {
    fetch: fetchImpl,
    timeoutMs: 20_000,
    signal: opts.signal,
  });
  if (resp.status !== 200 || !authString(resp.data.device_code) || !authString(resp.data.user_code)) {
    fail(`Factory 设备码登录初始化失败 (HTTP ${resp.status})`, resp.status >= 400 && resp.status < 500 ? resp.status : 502);
  }
  const deviceCode = String(resp.data.device_code);
  const userCode = String(resp.data.user_code);
  const url = authString(resp.data.verification_uri_complete, resp.data.verification_uri) ?? "https://app.factory.ai";
  let intervalMs = Math.max(Number(resp.data.interval) || 2, 1) * 1000;
  const deadline = Date.now() + (Math.max(Number(resp.data.expires_in) || 300, 120) + 15) * 1000;

  return {
    url,
    userCode,
    instructions: `请在浏览器打开 Factory 登录页并确认设备码 ${userCode}。`,
    async poll(signal: AbortSignal) {
      let consecutiveErrors = 0;
      while (!signal.aborted) {
        await new Promise<void>((resolve) => {
          const onAbort = () => { clearTimeout(t); resolve(); };
          const t = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, intervalMs);
          signal.addEventListener("abort", onAbort, { once: true });
        });
        if (signal.aborted) fail("登录已取消", 409);
        if (Date.now() > deadline) fail("Factory 设备码已过期，请重新发起登录", 408);
        let tokenResp: { status: number; text: string; data: Row };
        try {
          tokenResp = await workosPost(
            workos,
            "/authenticate",
            {
              grant_type: "urn:ietf:params:oauth:grant-type:device_code",
              device_code: deviceCode,
              client_id: clientId,
            },
            { fetch: fetchImpl, timeoutMs: 20_000, signal },
          );
          consecutiveErrors = 0;
        } catch (err) {
          if (signal.aborted) fail("登录已取消", 409);
          if (++consecutiveErrors >= 5) {
            fail(err instanceof Error ? err.message : "连续连接 Factory 授权服务失败", 502);
          }
          continue;
        }
        const err = authString(tokenResp.data.error);
        if (err === "authorization_pending") continue;
        if (err === "slow_down") {
          intervalMs += 1000;
          continue;
        }
        if (err === "expired_token") fail("Factory 设备码已过期，请重新发起登录", 408);
        if (err === "access_denied") fail("Factory 登录授权被拒绝", 403);
        const access = authString(tokenResp.data.access_token);
        if (err || !access) fail(`Factory 登录换取令牌失败：${err ?? "未返回访问令牌"}`, 502);
        registerAccountSecrets(tokenResp.data);
        const refresh = authString(tokenResp.data.refresh_token);
        const userObj = isRow(tokenResp.data.user) ? tokenResp.data.user : {};
        const claims = decodeJwtPayload(access);
        const email =
          publicAccountText(userObj.email ?? claims?.email ?? claims?.sub) ??
          `factory-${createHash("sha256").update(access).digest("hex").slice(0, 8)}`;
        const expiresInSec = typeof tokenResp.data.expires_in === "number" ? tokenResp.data.expires_in : Number(tokenResp.data.expires_in);
        const explicitExp = Number.isFinite(expiresInSec) && expiresInSec > 0 ? Date.now() + expiresInSec * 1000 : NaN;
        const expires = authExpiry({ access, ...(Number.isFinite(explicitExp) ? { expires: explicitExp } : {}) }, "factory");
        const orgId = publicAccountText(tokenResp.data.organization_id ?? claims?.org_id);
        const auth: Row = {
          type: "oauth",
          access,
          ...(refresh ? { refresh } : {}),
          ...(Number.isFinite(expires) && expires > 0 ? { expires } : {}),
          rotating: true,
          ...(orgId ? { orgId } : {}),
          accountId: email,
          metadata: { email },
        };
        return { accountId: email, auth };
      }
      fail("登录已取消", 409);
    },
  };
}

function assertNoSymlinkDir(dirPath: string): void {
  const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isDirectory())) {
    fail("Refusing symlinked or non-directory Factory managed home path", 403);
  }
}

export function removeManagedFactoryHome(dataDir: string, accountId: string): void {
  const clean = accountId.trim().toLowerCase();
  if (!clean) return;
  const homeDir = path.join(path.resolve(dataDir), "factory-homes", createHash("sha256").update(clean).digest("hex").slice(0, 20));
  try {
    const st = fs.lstatSync(homeDir, { throwIfNoEntry: false });
    if (st && !st.isSymbolicLink() && st.isDirectory()) fs.rmSync(homeDir, { recursive: true, force: true });
  } catch (err) {
    console.warn(`[factory-home] cleanup skipped: ${publicAccountText(err instanceof Error ? err.message : String(err))}`);
  }
}

export function prepareManagedFactoryHome(opts: {
  dataDir: string;
  vault: AccountVault;
  accountId: string;
}): z.infer<typeof GatewayFactoryPrepareHomeResponse> {
  const target = opts.accountId.trim();
  if (!target) fail("请指定目标 Factory 账号", 400);
  const sel = readSelector(opts.dataDir);
  if (removed(sel, "factory", target)) fail("该 Factory 账号已移出号池", 409);
  const item = opts.vault.list().find(
    (a) => a.provider === "factory" && a.accountId.toLowerCase() === target.toLowerCase(),
  );
  if (!item) fail(`未找到 Factory 账号（${target}）`, 404);
  if (item.on === false || item.held) fail("该 Factory 账号已停用或暂挂", 409);
  const auth = opts.vault.getAuth("factory", item.accountId);
  if (!auth) fail("该 Factory 账号缺少凭据", 409);

  const apiKey = authString(auth.key, auth.apiKey, auth.api_key);
  const access = authString(auth.access, auth.access_token, auth.accessToken);
  if (!apiKey && !access) fail("该 Factory 账号缺少有效凭据，请重新登录", 409);

  const resolvedDataDir = path.resolve(opts.dataDir);
  const root = path.join(resolvedDataDir, "factory-homes");
  const bucket = createHash("sha256").update(item.accountId.toLowerCase()).digest("hex").slice(0, 20);
  const homeDir = path.join(root, bucket);
  const dotFactory = path.join(homeDir, ".factory");
  for (const d of [resolvedDataDir, root, homeDir, dotFactory]) {
    assertNoSymlinkDir(d);
    protectedDirectory(d);
  }
  const authMode: "oauth" | "api-key" = apiKey && !access ? "api-key" : "oauth";
  const legacy = path.join(dotFactory, "auth.json");
  const keyPath = path.join(dotFactory, "auth.v2.key");
  const authFingerprintPath = path.join(dotFactory, "auth.v2.file");
  for (const file of [legacy, keyPath, authFingerprintPath]) {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1)) fail("Refusing unsafe Factory auth file", 403);
    if (st && (file === legacy || authMode === "api-key")) fs.unlinkSync(file);
  }
  if (authMode === "oauth" && access) {
    const org = authString(auth.activeOrganizationId, auth.active_organization_id, auth.orgId, auth.organization_id);
    const payload = JSON.stringify({ access_token: access, ...(org ? { active_organization_id: org, organization_id: org } : {}) });
    // Reuse identical ciphertext so rotation checks don't mistake a fresh IV for a new credential.
    let key = fs.existsSync(keyPath) ? Buffer.from(fs.readFileSync(keyPath, "utf8"), "base64") : Buffer.alloc(0);
    if (key.length !== 32) {
      key = randomBytes(32);
      atomicWriteSync(keyPath, key.toString("base64"));
    }
    fs.chmodSync(keyPath, 0o600);
    let unchanged = false;
    if (fs.existsSync(authFingerprintPath)) {
      fs.chmodSync(authFingerprintPath, 0o600);
      const [nonce, tag, data, extra] = fs.readFileSync(authFingerprintPath, "utf8").trim().split(":");
      try {
        unchanged = extra === undefined && Boolean(nonce && tag && data) && Buffer.from(nonce, "base64").length === 16 &&
          unsealGcm(key, { nonce, tag, data }, undefined, 16).toString("utf8") === payload;
      } catch {
        console.warn("[factory-home] 隔离凭据损坏，已从网关重新生成");
      }
    }
    if (!unchanged) {
      const box = sealGcm(key, payload, undefined, 16);
      atomicWriteSync(authFingerprintPath, [box.nonceB64, box.tagB64, box.dataB64].join(":"));
    }
  }
  return GatewayFactoryPrepareHomeResponse.parse({
    ok: true,
    provider: "factory",
    accountId: item.accountId,
    homeDir,
    ...(authMode === "oauth" ? { authFingerprintPath } : {}),
    authMode,
  });
}
