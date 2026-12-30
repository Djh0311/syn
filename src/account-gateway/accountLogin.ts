import { createHash, randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import type { z } from "zod";
import type { GatewayLoginSession } from "../shared/protocol";
type GatewayLoginSessionPayload = z.infer<typeof GatewayLoginSession>;
import { fail, isRow, serialize, type Row } from "../infra/gateway/storage";
import { assertNotClaudeTeamSource, guardAccount } from "../infra/gateway/redlineGate";
import { canonicalAgent } from "../infra/gateway/selector";
import { isDeprecatedLennySource, LEGACY_PLUGIN_SOURCES, SYN_RENEWABLE_PROVIDERS } from "../shared/gatewayVaultProtocol";
import { AGY_OAUTH_SCOPE_STRING, CODEX_OAUTH_CLIENT_ID } from "../shared/providerProfiles";
import { setAccountRenewalOwner } from "../shared/renewalOwnership";
import { formatStrictOAuthPortBusyMessage, resolveOAuthLoopbackPolicy } from "../shared/oauthProviderPolicy";
import { redactSecrets } from "../shared/redaction";
import {
  AccountVault,
  authString,
  normalizeNativeAuth,
  publicAccountText,
  registerAccountSecrets,
} from "./accountVault";
import { resolveAgyOAuthClient, resolveAgyOAuthClientOptional } from "./nativeAdapters";
import {
  createCursorNativeBrowserLogin,
  createDevinNativeLoginFlow,
  startFactoryNativeDeviceLogin,
} from "./nativeProviders";
import { resolvePluginFactory, type Plugin } from "./pluginWorker";
import type { Source } from "./pluginHost";

const SESSION_TTL_MS = 10 * 60_000;
const MAX_ACTIVE_SESSIONS = 10;
const loopbackSessions = new Set<InternalSession>();
const CODEX_CLIENT_ID = CODEX_OAUTH_CLIENT_ID;
const AGY_SCOPES = AGY_OAUTH_SCOPE_STRING;
const CODEX_SCOPES = "openid profile email offline_access";

interface PluginAuthMethod {
  type?: string;
  label?: string;
  authorize?: (inputs?: Row) => Promise<{
    url?: string;
    instructions?: string;
    userCode?: string;
    code?: string;
    method?: string;
    callback?: () => Promise<Row>;
  }>;
}

interface InternalSession {
  sessionId: string;
  provider: string;
  state: "running" | "completed" | "cancelled" | "failed";
  url?: string;
  userCode?: string;
  instructions?: string;
  account?: string;
  warning?: string;
  error?: string;
  errorCode?: string;
  callbackMode?: "loopback" | "relay" | "code";
  expectedState?: string;
  targetAccount?: string;
  relayToken?: string;
  redirectUri?: string;
  onCode?: (code: string, redirectUri: string) => Promise<void>;
  createdAt: number;
  controller: AbortController;
  server?: http.Server;
  listenPort?: number;
}

export interface AccountLoginManagerOptions {
  vault: AccountVault;
  dataDir: string;
  stateDir: string;
  lennyHome: string;
  configHome: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  plugins?: Partial<Record<Source, Plugin>>;
  onCompleted?: (provider: string, accountId: string) => void;
}

function base64Url(buf: Buffer): string {
  return buf.toString("base64url");
}

function makePkce() {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function decodeJwtPayload(token: string | undefined): Row | undefined {
  if (!token) return undefined;
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return isRow(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function extractEmail(payload: Row | undefined): string | undefined {
  if (!payload) return undefined;
  const profile = isRow(payload["https://api.openai.com/profile"])
    ? payload["https://api.openai.com/profile"]
    : undefined;
  return publicAccountText(payload.email ?? profile?.email ?? payload.preferred_username ?? payload.sub);
}

function extractChatgptAccountId(payload: Row | undefined): string | undefined {
  if (!payload) return undefined;
  const auth = isRow(payload["https://api.openai.com/auth"])
    ? payload["https://api.openai.com/auth"]
    : undefined;
  return publicAccountText(auth?.chatgpt_account_id ?? payload.chatgpt_account_id);
}

function extractUserCode(explicit: unknown, instructions: string | undefined): string | undefined {
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim().slice(0, 64);
  if (!instructions) return undefined;
  const m = /(?:code|代码|授权码)\s*[:：]?\s*([A-Z0-9]{4,6}-[A-Z0-9]{4,6}|[A-Z0-9]{6,12})/i.exec(instructions);
  return m?.[1];
}

function renderCallbackHtml(ok: boolean, detail?: string): string {
  const safeDetail = detail ? redactSecrets(detail).replace(/[<>&"']/g, "") : "";
  const msg = ok
    ? "授权成功，账号已安全写入 Syn 密库，可关闭此标签页。"
    : `授权未完成${safeDetail ? "：" + safeDetail : ""}，请返回 Syn 重试。`;
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Syn 账号授权</title><body style="font-family:system-ui,sans-serif;padding:32px;max-width:520px;margin:0 auto"><h2>${ok ? "授权成功" : "授权失败"}</h2><p>${msg}</p></body></html>`;
}

function isSafeLoopbackCallbackUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail("Invalid relay callback URL", 400);
  }
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.port
  ) {
    fail("Invalid relay callback URL", 400);
  }
  return url.href;
}

function oauthExchangeFailure(providerLabel: string, status: number, data: Row): never {
  const errRaw = data.error;
  const errCode = isRow(errRaw)
    ? authString(errRaw.code, errRaw.status, errRaw.type)
    : authString(errRaw);
  const errDesc =
    authString(data.error_description, data.message) ??
    (isRow(errRaw) ? authString(errRaw.message) : undefined);
  const safeCode = errCode ? redactSecrets(errCode) : undefined;
  const safeDesc = errDesc ? redactSecrets(errDesc) : undefined;
  const detail = [safeCode, safeDesc].filter(Boolean).join(": ");
  const outStatus = status >= 400 && status < 500 ? status : 502;
  const err = new Error(
    detail
      ? `${providerLabel} OAuth 令牌换取失败 (HTTP ${status}, ${detail})`
      : `${providerLabel} OAuth 令牌换取失败 (HTTP ${status})`,
  );
  Object.assign(err, {
    status: outStatus,
    statusCode: outStatus,
    code: safeCode ?? "oauth_exchange_failed",
    ...(safeDesc ? { errorDescription: safeDesc } : {}),
  });
  throw err;
}

function toPublicSession(s: InternalSession, includeRelaySecret = false): GatewayLoginSessionPayload & {
  callbackMode?: "loopback" | "relay" | "code";
  relayToken?: string;
  callbackState?: string;
  errorCode?: string;
} {
  return {
    sessionId: s.sessionId,
    state: s.state,
    ...(s.state === "completed" ? { ok: true } : {}),
    ...(s.url ? { url: s.url } : {}),
    ...(s.userCode ? { userCode: s.userCode } : {}),
    ...(s.instructions ? { instructions: s.instructions } : {}),
    ...(s.account ? { account: s.account } : {}),
    provider: s.provider,
    ...(s.warning ? { warning: s.warning } : {}),
    ...(s.error ? { error: s.error } : {}),
    ...(s.errorCode ? { errorCode: s.errorCode } : {}),
    ...(s.callbackMode && s.callbackMode !== "loopback" ? { callbackMode: s.callbackMode } : {}),
    ...(includeRelaySecret && s.relayToken ? { relayToken: s.relayToken, callbackState: s.expectedState } : {}),
  };
}

export class AccountLoginManager {
  private readonly sessions = new Map<string, InternalSession>();
  private cachedAgyOAuthClient?: { key: string; client: ReturnType<typeof resolveAgyOAuthClient> };
  private readonly cachedPluginHooks = new Map<Source, { file: string; hooks: Row }>();
  private readonly inFlightPluginHooks = new Map<Source, Promise<Row>>();

  constructor(private readonly options: AccountLoginManagerOptions) {}

  async warm(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    try {
      const env = this.getEnv();
      const clientKey = `${this.options.stateDir}\0${this.options.lennyHome}\0${env.SYN_AGY_OAUTH_CLIENT_ID ?? ""}\0${env.SYN_AGY_OAUTH_CLIENT_SECRET ?? ""}`;
      if (!this.cachedAgyOAuthClient || this.cachedAgyOAuthClient.key !== clientKey) {
        const resolved = resolveAgyOAuthClientOptional(this.options.stateDir, this.options.lennyHome, env);
        if (resolved) this.cachedAgyOAuthClient = { key: clientKey, client: resolved };
      }
    } catch {
      /* optional */
    }
    for (const source of LEGACY_PLUGIN_SOURCES) {
      if (signal?.aborted) return;
      await this.loadPluginHooks(source).catch(() => undefined);
    }
  }

  private pruneExpired() {
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (now - session.createdAt > SESSION_TTL_MS) {
        if (session.state === "running") {
          session.state = "failed";
          session.error = "登录会话已超时，请重新发起登录";
          session.controller.abort();
        }
        this.closeServer(session);
        if (now - session.createdAt > SESSION_TTL_MS * 2) this.sessions.delete(id);
      }
    }
  }

  private closeServer(session: InternalSession) {
    void this.closeServerAndWait(session);
  }

  private async closeServerAndWait(session: InternalSession) {
    const server = session.server;
    if (!server) return;
    loopbackSessions.delete(session);
    session.server = undefined;
    session.listenPort = undefined;
    await new Promise<void>(resolve => {
      const timeout = setTimeout(resolve, 500);
      const done = () => { clearTimeout(timeout); resolve(); };
      try {
        server.close(done);
        server.closeAllConnections?.();
      } catch {
        done();
      }
    });
  }

  private async releaseOwnPortSessions(port: number) {
    const previous = [...loopbackSessions].filter(s => s.listenPort === port);
    await Promise.all(previous.map(session => {
      if (session.state === "running") {
        session.state = "cancelled";
        session.controller.abort();
      }
      return this.closeServerAndWait(session);
    }));
  }

  private getFetch() {
    return this.options.fetch ?? fetch;
  }

  private getEnv() {
    return this.options.env ?? process.env;
  }

  private commitVaultAccount(
    session: InternalSession,
    provider: string,
    accountId: string,
    meta: { plan?: string },
    auth: Row,
  ) {
    if (session.state !== "running" || session.controller.signal.aborted || Date.now() - session.createdAt > SESSION_TTL_MS) {
      fail("登录会话已结束，原账号未修改", 409);
    }
    if (session.targetAccount && session.targetAccount.toLowerCase() !== accountId.toLowerCase()) {
      fail("登录返回的账号与所选账号不同，原账号未修改。请使用原账号重新登录", 409);
    }
    const existingMeta = this.options.vault.list().find(
      (a) => a.provider === provider && a.accountId.toLowerCase() === accountId.toLowerCase(),
    );
    const existingAuth = this.options.vault.getAccountAuthWithEpoch(provider, accountId);
    this.options.vault.upsert({ provider, accountId, on: existingMeta?.on ?? true, ...meta }, auth);
    try {
      setAccountRenewalOwner(this.options.dataDir, {
        provider,
        accountId,
        owner: "syn-gateway",
      });
    } catch (error) {
      try {
        if (!existingMeta || !existingAuth) {
          this.options.vault.delete(provider, accountId, false);
        } else {
          this.options.vault.upsert(existingMeta, existingAuth.auth);
        }
      } catch {
        // best-effort rollback
      }
      throw error;
    }
  }

  async start(input: {
    agent: string;
    email?: string;
    method?: string;
    host?: string;
    callbackUrl?: string;
    relayCallback?: boolean;
  }): Promise<ReturnType<typeof toPublicSession>> {
    this.pruneExpired();
    const provider = canonicalAgent(input.agent.toLowerCase());
    assertNotClaudeTeamSource({ provider, accountId: input.email });
    if (isDeprecatedLennySource(provider) || !(SYN_RENEWABLE_PROVIDERS as readonly string[]).includes(provider)) {
      fail("此来源暂不支持自有网关原生登录：" + provider, 400);
    }

    const activeCount = [...this.sessions.values()].filter((s) => s.state === "running").length;
    if (activeCount >= MAX_ACTIVE_SESSIONS) {
      fail("同时进行的登录会话过多，请先完成或取消现有登录", 429);
    }

    const safeCallbackUrl =
      typeof input.callbackUrl === "string" && input.callbackUrl.trim()
        ? isSafeLoopbackCallbackUrl(input.callbackUrl.trim())
        : undefined;

    const sessionId = randomUUID();
    const session: InternalSession = {
      sessionId,
      provider,
      targetAccount: input.email?.trim(),
      state: "running",
      createdAt: Date.now(),
      controller: new AbortController(),
    };
    this.sessions.set(sessionId, session);
    setTimeout(() => this.pruneExpired(), SESSION_TTL_MS + 1000).unref();

    try {
      if (provider === "antigravity") {
        await this.startAgyOAuth(session, input.email, safeCallbackUrl);
      } else if (provider === "codex") {
        await this.startCodexOAuth(session, input.email, safeCallbackUrl);
      } else if (provider === "devin") {
        await this.startDevinNativeOAuth(session, safeCallbackUrl);
      } else if (provider === "factory") {
        await this.startFactoryNativeOAuth(session);
      } else if (provider === "cursor") {
        await this.startCursorNativeOAuth(session);
      } else {
        await this.startPluginOAuth(session, provider as Source);
      }
      return toPublicSession(session, Boolean(safeCallbackUrl || input.relayCallback));
    } catch (error) {
      session.state = "failed";
      session.error = redactSecrets(error instanceof Error ? error.message : "启动登录失败");
      session.errorCode = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : undefined;
      this.closeServer(session);
      throw error;
    }
  }

  async complete(
    sessionId: string,
    input: { code?: string; state?: string; relayToken?: string; error?: string; errorDescription?: string },
  ): Promise<ReturnType<typeof toPublicSession>> {
    this.pruneExpired();
    const session = this.sessions.get(sessionId);
    if (!session) fail("找不到登录会话或会话已过期", 404);
    if (session.state !== "running") fail("登录会话已结束", 409);

    if (session.relayToken && input.relayToken !== session.relayToken) {
      fail("Invalid OAuth relay token", 403);
    }
    if (session.expectedState && input.state !== session.expectedState) {
      fail("OAuth 回调 state 校验未通过", 400);
    }
    if (input.error) {
      session.state = "failed";
      session.errorCode = redactSecrets(input.error);
      session.error = redactSecrets(input.errorDescription || input.error);
      this.closeServer(session);
      return toPublicSession(session);
    }
    const code = typeof input.code === "string" ? input.code.trim() : "";
    if (!code) fail("缺少授权码 code", 400);
    if (!session.onCode) fail("该登录会话不支持手动回填或跨机转接", 400);

    try {
      await session.onCode(code, session.redirectUri ?? "");
      this.closeServer(session);
      return toPublicSession(session);
    } catch (error) {
      if (session.state !== "running") return toPublicSession(session);
      session.state = "failed";
      session.error = redactSecrets(error instanceof Error ? error.message : "换取令牌失败");
      session.errorCode = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : undefined;
      this.closeServer(session);
      throw error;
    }
  }

  status(sessionId: string): GatewayLoginSessionPayload {
    this.pruneExpired();
    const session = this.sessions.get(sessionId);
    if (!session) fail("找不到登录会话或会话已过期", 404);
    return toPublicSession(session);
  }

  cancel(sessionId: string): GatewayLoginSessionPayload {
    this.pruneExpired();
    const session = this.sessions.get(sessionId);
    if (!session) fail("找不到登录会话或会话已过期", 404);
    if (session.state === "running") {
      session.state = "cancelled";
      session.controller.abort();
      this.closeServer(session);
    }
    return toPublicSession(session);
  }

  async close(): Promise<void> {
    for (const session of this.sessions.values()) {
      if (session.state === "running") {
        session.state = "cancelled";
        session.controller.abort();
      }
      this.closeServer(session);
    }
    this.sessions.clear();
  }

  private async startLoopbackServer(
    session: InternalSession,
    callbackPath: string,
    expectedState: string,
    onCode: (code: string, redirectUri: string) => Promise<void>,
    opts?: { port?: number; hostLabel?: string; strictPort?: boolean },
  ): Promise<string> {
    let redirectUri = "";
    const listenPort = opts?.port ?? 0;
    const hostLabel = opts?.hostLabel ?? "127.0.0.1";
    const server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname !== callbackPath) {
        res.writeHead(404).end("Not found");
        return;
      }
      if (session.state !== "running") {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(renderCallbackHtml(false, "会话已结束"));
        return;
      }
      const state = reqUrl.searchParams.get("state");
      const code = reqUrl.searchParams.get("code");
      const errParam = reqUrl.searchParams.get("error");
      if (!state || state !== expectedState) {
        // Ignore stray or stale callbacks without terminating the active login session.
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(
          renderCallbackHtml(false, "OAuth 回调 state 校验未通过，请继续在原窗口完成授权"),
        );
        return;
      }
      if (errParam) {
        session.state = "failed";
        session.error = redactSecrets(reqUrl.searchParams.get("error_description") || errParam);
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(renderCallbackHtml(false, session.error));
        this.closeServer(session);
        return;
      }
      if (!code) {
        // Ignore stray or stale callbacks without terminating the active login session.
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(
          renderCallbackHtml(false, "OAuth 回调缺少 code 参数，请继续在原窗口完成授权"),
        );
        return;
      }
      try {
        await onCode(code, redirectUri);
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(renderCallbackHtml(true));
      } catch (error) {
        if (session.state === "running") {
          session.state = "failed";
          session.error = redactSecrets(error instanceof Error ? error.message : "换取令牌失败");
        }
        res.writeHead(500, { "content-type": "text/html; charset=utf-8" }).end(renderCallbackHtml(false, session.error));
      } finally {
        this.closeServer(session);
      }
    });

    const bind = async () => {
      if (session.controller.signal.aborted) fail("登录会话已取消", 409);
      if (listenPort > 0) await this.releaseOwnPortSessions(listenPort);
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(listenPort, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
          });
        });
      } catch (error) {
        server.close();
        if ((error as NodeJS.ErrnoException)?.code !== "EADDRINUSE" || listenPort <= 0) throw error;
        if (opts?.strictPort) fail(formatStrictOAuthPortBusyMessage(listenPort, session.provider), 409);
        return this.startLoopbackServer(session, callbackPath, expectedState, onCode, { ...opts, port: 0 });
      }
      const addr = server.address();
      if (!addr || typeof addr === "string" || session.controller.signal.aborted) {
        server.close();
        if (session.controller.signal.aborted) fail("登录会话已取消", 409);
        fail("无法分配本地 OAuth 回调端口", 500);
      }
      session.server = server;
      session.listenPort = addr.port;
      loopbackSessions.add(session);
      redirectUri = `http://${hostLabel}:${addr.port}${callbackPath}`;
      return redirectUri;
    };
    return listenPort > 0 ? serialize(`oauth-loopback:${listenPort}`, bind) : bind();
  }

  private async startAgyOAuth(session: InternalSession, loginHint?: string, relayCallbackUrl?: string) {
    const env = this.getEnv();
    const clientKey = `${this.options.stateDir}\0${this.options.lennyHome}\0${env.SYN_AGY_OAUTH_CLIENT_ID ?? ""}\0${env.SYN_AGY_OAUTH_CLIENT_SECRET ?? ""}`;
    const client =
      this.cachedAgyOAuthClient && this.cachedAgyOAuthClient.key === clientKey
        ? this.cachedAgyOAuthClient.client
        : (() => {
            const resolved = resolveAgyOAuthClient(this.options.stateDir, this.options.lennyHome, env);
            this.cachedAgyOAuthClient = { key: clientKey, client: resolved };
            return resolved;
          })();
    const { verifier, challenge } = makePkce();
    const state = base64Url(randomBytes(24));
    const authBase = env.SYN_AGY_AUTH_URL ?? "https://accounts.google.com/o/oauth2/v2/auth";
    const tokenUrl = env.SYN_AGY_OAUTH_URL ?? "https://oauth2.googleapis.com/token";
    const userinfoUrl = env.SYN_AGY_USERINFO_URL ?? "https://www.googleapis.com/oauth2/v2/userinfo";

    const exchangeCode = async (code: string, cbUri: string) => {
      const form = new URLSearchParams({
        code,
        client_id: client.clientId,
        client_secret: client.clientSecret,
        redirect_uri: cbUri,
        grant_type: "authorization_code",
        code_verifier: verifier,
      });
      const resp = await this.getFetch()(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        signal: session.controller.signal,
      });
      const data = (await resp.json().catch(() => ({}))) as Row;
      if (!resp.ok || !authString(data.access_token, data.refresh_token)) {
        oauthExchangeFailure("Google", resp.status, data);
      }
      registerAccountSecrets(data);
      const idPayload = decodeJwtPayload(authString(data.id_token));
      let email = extractEmail(idPayload);
      if (!email && authString(data.access_token)) {
        try {
          const uiResp = await this.getFetch()(userinfoUrl, {
            headers: { authorization: `Bearer ${data.access_token}` },
            signal: session.controller.signal,
          });
          if (uiResp.ok) {
            const uiData = (await uiResp.json().catch(() => ({}))) as Row;
            email = publicAccountText(uiData.email);
          }
        } catch {
          // fallback below
        }
      }
      if (!email) fail("Google OAuth 未返回账号邮箱", 502);
      const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 3600;
      const auth = normalizeNativeAuth("antigravity", {
        access: data.access_token,
        refresh: data.refresh_token,
        idToken: data.id_token,
        expires: Date.now() + expiresIn * 1000,
      });
      guardAccount("antigravity", email, auth);
      this.commitVaultAccount(session, "antigravity", email, {}, auth);
      session.account = email;
      session.state = "completed";
      this.options.onCompleted?.("antigravity", email);
    };

    session.expectedState = state;
    session.onCode = exchangeCode;
    let redirectUri: string;
    if (relayCallbackUrl) {
      session.callbackMode = "relay";
      session.relayToken = base64Url(randomBytes(24));
      session.redirectUri = relayCallbackUrl;
      redirectUri = relayCallbackUrl;
    } else {
      session.callbackMode = "loopback";
      const policy = resolveOAuthLoopbackPolicy(session.provider);
      redirectUri = await this.startLoopbackServer(session, policy.callbackPath, state, exchangeCode, {
        port: policy.defaultPort, hostLabel: policy.hostLabel, strictPort: policy.strictPort,
      });
      session.redirectUri = redirectUri;
    }

    const url = new URL(authBase);
    url.searchParams.set("client_id", client.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", AGY_SCOPES);
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent select_account");
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    if (loginHint?.trim()) url.searchParams.set("login_hint", loginHint.trim());
    session.url = url.toString();
    session.instructions = relayCallbackUrl
      ? "请在当前桌面浏览器完成 Google 账号授权，主进程将安全转接回调到远端网关完成入库。"
      : "请在浏览器中完成 Google 账号授权，授权完成后页面会自动通知 Syn 密库。";
  }

  private async startCodexOAuth(session: InternalSession, loginHint?: string, relayCallbackUrl?: string) {
    const env = this.getEnv();
    const clientId = env.SYN_CODEX_CLIENT_ID ?? CODEX_CLIENT_ID;
    const authBase = env.SYN_CODEX_AUTH_URL ?? "https://auth.openai.com/oauth/authorize";
    const tokenUrl = env.SYN_CODEX_OAUTH_URL ?? "https://auth.openai.com/oauth/token";
    const { verifier, challenge } = makePkce();
    const state = base64Url(randomBytes(24));

    const policy = resolveOAuthLoopbackPolicy("codex");
    const configured = env.SYN_CODEX_CALLBACK_PORT?.trim();
    const port = Number(configured);
    const codexPort = configured === "0" ? 0
      : Number.isInteger(port) && port > 0 && port <= 65535 ? port : policy.defaultPort;

    const exchangeCode = async (code: string, cbUri: string) => {
      const form = new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        code_verifier: verifier,
        redirect_uri: cbUri,
      });
      const resp = await this.getFetch()(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        signal: session.controller.signal,
      });
      const data = (await resp.json().catch(() => ({}))) as Row;
      if (!resp.ok || !authString(data.access_token, data.refresh_token)) {
        oauthExchangeFailure("Codex", resp.status, data);
      }
      registerAccountSecrets(data);
      const idPayload = decodeJwtPayload(authString(data.id_token));
      const accessPayload = decodeJwtPayload(authString(data.access_token));
      const email =
        extractEmail(idPayload) ??
        extractEmail(accessPayload) ??
        extractChatgptAccountId(idPayload);
      if (!email) fail("Codex OAuth 未返回可识别账号邮箱", 502);
      const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 3600;
      const auth = normalizeNativeAuth("codex", {
        access: data.access_token,
        refresh: data.refresh_token,
        idToken: data.id_token,
        chatgptAccountId: extractChatgptAccountId(idPayload) ?? extractChatgptAccountId(accessPayload),
        expires: Date.now() + expiresIn * 1000,
        lastRefresh: new Date().toISOString(),
      });
      guardAccount("codex", email, auth);
      this.commitVaultAccount(session, "codex", email, {}, auth);
      session.account = email;
      session.state = "completed";
      this.options.onCompleted?.("codex", email);
    };

    session.expectedState = state;
    session.onCode = exchangeCode;
    let redirectUri: string;
    if (relayCallbackUrl) {
      session.callbackMode = "relay";
      session.relayToken = base64Url(randomBytes(24));
      session.redirectUri = relayCallbackUrl;
      redirectUri = relayCallbackUrl;
    } else {
      session.callbackMode = "loopback";
      redirectUri = await this.startLoopbackServer(session, policy.callbackPath, state, exchangeCode, {
        port: codexPort,
        hostLabel: policy.hostLabel,
        strictPort: codexPort > 0 && policy.strictPort,
      });
      session.redirectUri = redirectUri;
    }

    const url = new URL(authBase);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("scope", CODEX_SCOPES);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("id_token_add_organizations", "true");
    url.searchParams.set("codex_cli_simplified_flow", "true");
    url.searchParams.set("originator", "codex_cli_rs");
    if (loginHint?.trim()) url.searchParams.set("login_hint", loginHint.trim());
    session.url = url.toString();
    session.instructions = "请在浏览器中完成 OpenAI/Codex 授权，将签发独立刷新令牌并安全存入 Syn 密库。";
  }

  private async startDevinNativeOAuth(session: InternalSession, relayCallbackUrl?: string) {
    const env = this.getEnv();
    const fetchImpl = this.getFetch();
    const state = base64Url(randomBytes(24));
    let flow!: ReturnType<typeof createDevinNativeLoginFlow>;
    const onCode = async (code: string, cbUri: string) => {
      const done = await flow.exchangeCode(code, cbUri, session.controller.signal);
      guardAccount("devin", done.accountId, done.auth);
      this.commitVaultAccount(session, "devin", done.accountId, done.plan ? { plan: done.plan } : {}, done.auth);
      session.account = done.accountId;
      session.state = "completed";
      this.options.onCompleted?.("devin", done.accountId);
    };
    let redirectUri: string;
    if (relayCallbackUrl) {
      session.callbackMode = "relay";
      session.relayToken = base64Url(randomBytes(24));
      redirectUri = relayCallbackUrl;
    } else {
      session.callbackMode = "loopback";
      redirectUri = await this.startLoopbackServer(session, "/callback", state, onCode);
    }
    flow = createDevinNativeLoginFlow({ redirectUri, state, env, fetch: fetchImpl });
    session.url = flow.url;
    session.expectedState = flow.state;
    session.redirectUri = redirectUri;
    session.onCode = onCode;
    session.instructions = flow.instructions;
  }

  private async startFactoryNativeOAuth(session: InternalSession) {
    const started = await startFactoryNativeDeviceLogin({
      env: this.getEnv(),
      fetch: this.getFetch(),
      signal: session.controller.signal,
    });
    session.url = started.url;
    session.userCode = started.userCode;
    session.instructions = started.instructions;
    void started
      .poll(session.controller.signal)
      .then((done) => {
        if (session.controller.signal.aborted || session.state !== "running") return;
        guardAccount("factory", done.accountId, done.auth);
        this.commitVaultAccount(session, "factory", done.accountId, done.plan ? { plan: done.plan } : {}, done.auth);
        session.account = done.accountId;
        session.state = "completed";
        this.options.onCompleted?.("factory", done.accountId);
      })
      .catch((error) => {
        if (session.controller.signal.aborted || session.state !== "running") return;
        session.state = "failed";
        session.error = redactSecrets(error instanceof Error ? error.message : "Factory 登录失败");
      });
  }

  private async startCursorNativeOAuth(session: InternalSession) {
    const started = createCursorNativeBrowserLogin({
      env: this.getEnv(),
      fetch: this.getFetch(),
    });
    session.url = started.url;
    session.instructions = started.instructions;
    void started
      .poll(session.controller.signal)
      .then((done) => {
        if (session.controller.signal.aborted || session.state !== "running") return;
        guardAccount("cursor", done.accountId, done.auth);
        this.commitVaultAccount(session, "cursor", done.accountId, done.plan ? { plan: done.plan } : {}, done.auth);
        session.account = done.accountId;
        session.state = "completed";
        this.options.onCompleted?.("cursor", done.accountId);
      })
      .catch((error) => {
        if (session.controller.signal.aborted || session.state !== "running") return;
        session.state = "failed";
        session.error = redactSecrets(error instanceof Error ? error.message : "Cursor 登录失败");
      });
  }

  private async loadPluginHooks(source: Source): Promise<Row> {
    const { fn, fileKey } = await resolvePluginFactory(
      this.options.configHome,
      source,
      this.options.plugins?.[source],
      `未找到 ${source} 订阅插件，请先安装对应插件或改用「导入账号」`,
      400,
    );
    const cached = this.cachedPluginHooks.get(source);
    if (cached && cached.file === fileKey) return cached.hooks;

    const existing = this.inFlightPluginHooks.get(source);
    if (existing) return existing;

    const loadTask = (async () => {
      const client = {
        auth: {
          set: async () => {
            // Vault write happens cleanly once callback resolves.
          },
        },
      };
      const hooks = (await fn({ client, directory: this.options.configHome, worktree: this.options.configHome }, {})) as Row;
      this.cachedPluginHooks.set(source, { file: fileKey, hooks });
      return hooks;
    })();
    this.inFlightPluginHooks.set(source, loadTask);
    try {
      return await loadTask;
    } finally {
      if (this.inFlightPluginHooks.get(source) === loadTask) {
        this.inFlightPluginHooks.delete(source);
      }
    }
  }

  private async startPluginOAuth(session: InternalSession, source: Source) {
    const hooks = await this.loadPluginHooks(source);
    const authHook = isRow(hooks.auth) ? hooks.auth : undefined;
    const methods = Array.isArray(authHook?.methods) ? (authHook.methods as PluginAuthMethod[]) : [];
    const oauthMethod = methods.find((m) => m && m.type === "oauth" && typeof m.authorize === "function");
    if (!oauthMethod?.authorize) {
      fail(`${source} 插件未提供原生 OAuth/设备码登录接口，请改用「导入账号」`, 400);
    }

    const authStart = await oauthMethod.authorize();
    if (!authStart || typeof authStart !== "object") {
      fail(`${source} 插件未能生成登录授权链接`, 502);
    }
    session.url = typeof authStart.url === "string" ? authStart.url : undefined;
    session.instructions =
      typeof authStart.instructions === "string" && authStart.instructions.trim()
        ? redactSecrets(authStart.instructions.trim())
        : undefined;
    session.userCode = extractUserCode(authStart.userCode ?? authStart.code, session.instructions);

    const callback = authStart.callback as ((code?: string) => Promise<Row>) | undefined;
    if (typeof callback !== "function") {
      fail(`${source} 插件缺少 OAuth 回调轮询函数`, 502);
    }

    const finalizePluginResult = (result: Row) => {
      if (!isRow(result) || result.type === "failed" || result.type === "error") {
        session.state = "failed";
        session.error = redactSecrets(
          authString(result?.error, result?.message) ?? `${source} 登录授权失败`,
        );
        return;
      }
      registerAccountSecrets(result);
      const rawMeta = isRow(result.metadata) ? { ...result.metadata } : {};
      delete rawMeta.cli;
      const access = authString(result.access, result.access_token);
      const rawRefresh = authString(result.refresh, result.refresh_token);
      const refresh = rawRefresh === "cursor-agent" ? undefined : rawRefresh;
      const apiKey = authString(result.key, result.apiKey);
      if (!access && !refresh && !apiKey) {
        session.state = "failed";
        session.error = `${source} 授权成功但未返回有效令牌`;
        return;
      }
      const accountId =
        publicAccountText(result.accountId ?? rawMeta.email ?? result.email) ??
        extractEmail(decodeJwtPayload(access)) ??
        `${source}-${createHash("sha256").update(access || refresh || apiKey || session.sessionId).digest("hex").slice(0, 8)}`;
      const storedAuth: Row = apiKey && !access
        ? { type: "api", key: apiKey, accountId, metadata: { ...rawMeta, email: accountId } }
        : {
            type: "oauth",
            ...(access ? { access } : {}),
            ...(refresh ? { refresh } : {}),
            ...(result.expires ? { expires: result.expires } : {}),
            ...(authHook?.rotating ? { rotating: true } : {}),
            accountId,
            metadata: { ...rawMeta, email: accountId },
          };
      guardAccount(source, accountId, storedAuth);
      const plan = publicAccountText(result.plan ?? rawMeta.plan);
      this.commitVaultAccount(session, source, accountId, plan ? { plan } : {}, storedAuth);
      session.account = accountId;
      session.state = "completed";
      this.options.onCompleted?.(source, accountId);
    };

    if (authStart.method === "code") {
      session.callbackMode = "code";
      session.onCode = async (code: string) => {
        const result = await callback(code);
        finalizePluginResult(result);
        if (session.state === "failed") {
          fail(session.error ?? `${source} 登录授权失败`, 502);
        }
      };
      return;
    }

    // Poll plugin OAuth callback asynchronously while honoring session cancellation.
    void Promise.resolve()
      .then(async () => {
        const result = await callback();
        if (session.controller.signal.aborted || session.state !== "running") return;
        finalizePluginResult(result);
      })
      .catch((error) => {
        if (session.controller.signal.aborted || session.state !== "running") return;
        session.state = "failed";
        session.error = redactSecrets(error instanceof Error ? error.message : `${source} 登录失败`);
      });
  }
}
