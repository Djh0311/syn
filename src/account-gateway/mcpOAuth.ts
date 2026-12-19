// OAuth 2.0 authorization-code + PKCE flow for remote MCP services. Discovery
// follows RFC 9728 (protected resource metadata) and RFC 8414 / OIDC for the
// authorization server. Tokens live exclusively in McpVault; outward results
// only carry fixed diagnostics so upstream error text is never reflected.
import crypto from "node:crypto";
import net from "node:net";
import { redactSecrets } from "../shared/redaction";
import { McpVault, type McpOAuthCredentials } from "./mcpVault";

const GENERIC = "MCP authorization failed";
const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_METADATA = 1024 * 1024;
const MAX_SAME_ORIGIN_REDIRECTS = 5;

function isPrivateOrTailscaleIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918 + Win<->WSL bridge
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 Tailscale / CGNAT
  return false;
}

function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  const host = rawHostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return false;
  if (host === "localhost" || host === "host.docker.internal") return true;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".ts.net")) return true;
  const ipVer = net.isIP(host);
  if (ipVer === 4) return isPrivateOrTailscaleIpv4(host);
  if (ipVer === 6) {
    if (host === "::1") return true;
    const v4Mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host);
    if (v4Mapped) return isPrivateOrTailscaleIpv4(v4Mapped[1]);
    // ULA fc00::/7 (includes Tailscale fd7a::) or link-local fe80::/10
    if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return true;
  }
  return false;
}

export function safeMcpUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw Error("Invalid service URL");
  }
  if (url.username || url.password || url.hash)
    throw Error("Invalid service URL");
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isPrivateOrLoopbackHost(url.hostname)) {
    return url;
  }
  throw Error("Invalid service URL");
}
function normalizeResource(input: string | URL) {
  const url = typeof input === "string" ? safeMcpUrl(input) : input;
  return url.origin + url.pathname.replace(/\/+$/, "") + url.search;
}

export function matchesProtectedResource(metaResource: string, service: string | URL): boolean {
  let resourceUrl: URL;
  let serviceUrl: URL;
  try {
    resourceUrl = safeMcpUrl(metaResource);
    serviceUrl = typeof service === "string" ? safeMcpUrl(service) : service;
  } catch {
    return false;
  }
  if (normalizeResource(resourceUrl) === normalizeResource(serviceUrl)) return true;
  if (resourceUrl.origin !== serviceUrl.origin) return false;
  if (resourceUrl.search) return false;
  const resourcePath = resourceUrl.pathname.replace(/\/+$/, "");
  const servicePath = serviceUrl.pathname.replace(/\/+$/, "");
  if (resourcePath === "") return true;
  return servicePath === resourcePath || servicePath.startsWith(resourcePath + "/");
}

export type McpOAuthCallbackParams =
  | URLSearchParams
  | {
      state?: string;
      code?: string;
      error?: string;
      error_description?: string;
    };
export type McpAuthorization = {
  serviceId: string;
  state: string;
  authUrl: string;
  redirectUri: string;
  expiresAt: number;
};
export type McpOAuthCallbackResult = {
  ok: boolean;
  serviceId: string;
  error?: string;
};

type ClientAuth = Pick<McpOAuthCredentials, "clientId" | "clientSecret" | "tokenEndpointAuthMethod">;
type Registration = ClientAuth & { clientId: string };
function tokenRequest(body: Record<string, string>, client: ClientAuth): RequestInit {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (client.clientId && client.clientSecret && client.tokenEndpointAuthMethod === "client_secret_basic") {
    const formEncode = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);
    headers.authorization = "Basic " + Buffer.from(formEncode(client.clientId) + ":" + formEncode(client.clientSecret)).toString("base64");
  } else {
    if (client.clientId) body.client_id = client.clientId;
    if (client.clientSecret) body.client_secret = client.clientSecret;
  }
  return { method: "POST", headers, body: new URLSearchParams(body).toString() };
}

type PendingAuth = {
  serviceId: string;
  verifier: string;
  redirectUri: string;
  resource: string;
  clientId: string;
  tokenEndpoint: string;
  epoch: number;
  expiresAt: number;
};
type Endpoints = {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  registrationAuthMethod?: "none" | "client_secret_post" | "client_secret_basic";
};

const base64url = (buf: Buffer) =>
  buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const asObject = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

export type McpOAuthRefreshError = {
  code: string;
  status?: number;
  message: string;
  at: string;
};

export class McpOAuthManager {
  private pending = new Map<string, PendingAuth>();
  private inflight = new Map<string, Promise<string | undefined>>();
  private refreshControllers = new Map<string, AbortController>();
  private registrations = new Map<string, Registration>();
  private epochs = new Map<string, number>();
  private refreshErrors = new Map<string, McpOAuthRefreshError>();
  private closed = false;
  constructor(
    private vault: McpVault,
    private fetcher: typeof fetch = fetch,
    private timeoutMs = 15000,
  ) {}
  getLastRefreshError(serviceId: string): McpOAuthRefreshError | undefined {
    return this.refreshErrors.get(serviceId);
  }
  clearLastRefreshError(serviceId: string): void {
    this.refreshErrors.delete(serviceId);
  }
  private epochOf(serviceId: string) {
    return this.epochs.get(serviceId) ?? 0;
  }
  // Hard deadline even when a mocked fetch ignores the abort signal.
  // Follows same-origin 307/308 (and GET/HEAD 301/302) redirects safely; rejects cross-origin redirects.
  private async fetchWithin(
    url: string,
    init: RequestInit,
    ms = this.timeoutMs,
  ): Promise<Response> {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctl.abort();
        reject(Error("OAuth request timed out"));
      }, ms);
    });
    const run = async () => {
      let currentUrl = safeMcpUrl(url);
      const method = (init.method ?? "GET").toUpperCase();
      for (let hop = 0; hop <= MAX_SAME_ORIGIN_REDIRECTS; hop++) {
        const res = await Promise.resolve(
          this.fetcher(currentUrl.href, {
            ...init,
            redirect: "manual",
            signal: init.signal ? AbortSignal.any([ctl.signal, init.signal]) : ctl.signal,
          }),
        );
        const allowRedirect =
          res.status === 307 ||
          res.status === 308 ||
          ((method === "GET" || method === "HEAD") && (res.status === 301 || res.status === 302));
        if (!allowRedirect) return res;
        const location = res.headers.get("location");
        void res.body?.cancel().catch(() => {});
        if (!location || hop === MAX_SAME_ORIGIN_REDIRECTS) {
          throw Error(GENERIC);
        }
        const nextUrl = safeMcpUrl(new URL(location, currentUrl).href);
        if (nextUrl.origin !== currentUrl.origin) {
          throw Error(GENERIC);
        }
        currentUrl = nextUrl;
      }
      throw Error(GENERIC);
    };
    try {
      return await Promise.race([run(), expired]);
    } finally {
      clearTimeout(timer);
    }
  }
  private async bodyWithin(res: Response, ms = this.timeoutMs) {
    const reader = res.body?.getReader();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        reject(Error("OAuth response timed out"));
        void (reader ? reader.cancel() : res.body?.cancel())?.catch(() => {});
      }, ms);
    });
    const read = async () => {
      if (!reader) return "";
      const decoder = new TextDecoder();
      let value = "";
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return value + decoder.decode();
        value += decoder.decode(chunk.value, { stream: true });
      }
    };
    const text = await Promise.race([read(), expired]).finally(() => {
      clearTimeout(timeout);
      reader?.releaseLock();
    });
    if (text.length > MAX_METADATA) throw Error(GENERIC);
    return text;
  }
  private async jsonWithin(res: Response) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await this.bodyWithin(res));
    } catch (e) {
      if (e instanceof Error && e.message === GENERIC) throw e;
      throw Error(GENERIC);
    }
    const row = asObject(parsed);
    if (!row) throw Error(GENERIC);
    return row;
  }
  // RFC 9728: challenge resource_metadata first, then the path-aware
  // well-known location derived from the configured service URL.
  private async discoverIssuer(service: URL): Promise<{ issuer: string; scope?: string }> {
    const candidates: string[] = [];
    let scope: string | undefined;
    try {
      const res = await this.fetchWithin(service.href, { method: "GET" });
      void res.body?.cancel().catch(() => {});
      const challenge = res.headers.get("www-authenticate") ?? "";
      if (res.status === 401) scope = /\bscope\s*=\s*"([^"]+)"/i.exec(challenge)?.[1];
      const meta = /resource_metadata\s*=\s*"([^"]+)"/i.exec(challenge);
      if (meta) candidates.push(safeMcpUrl(meta[1]).href);
    } catch {
      /* Discovery continues with well-known fallbacks. */
    }
    const suffix = service.pathname === "/" ? "" : service.pathname;
    candidates.push(
      service.origin + "/.well-known/oauth-protected-resource" + suffix,
      service.origin + "/.well-known/oauth-protected-resource",
    );
    for (const candidate of candidates) {
      try {
        const res = await this.fetchWithin(candidate, { method: "GET" });
        if (!res.ok) continue;
        const meta = await this.jsonWithin(res);
        // When the document declares a resource it must match this service (exact
        // or RFC 9728 same-origin parent path prefix); other resources are rejected.
        if (
          typeof meta.resource === "string" &&
          !matchesProtectedResource(meta.resource, service)
        )
          continue;
        const servers = meta.authorization_servers;
        if (Array.isArray(servers) && typeof servers[0] === "string") {
          safeMcpUrl(servers[0]);
          const scopes = Array.isArray(meta.scopes_supported) ? meta.scopes_supported.filter(s => typeof s === "string" && s) : [];
          return { issuer: servers[0], scope: scope || scopes.join(" ") || undefined };
        }
      } catch {
        continue;
      }
    }
    throw Error(GENERIC);
  }
  // RFC 8414 inserts the well-known segment before the issuer path while OIDC
  // appends its own segment; try RFC 8414 first and verify an exact issuer.
  private async discoverEndpoints(issuer: string): Promise<Endpoints> {
    const issuerUrl = safeMcpUrl(issuer);
    const path = issuerUrl.pathname === "/" ? "" : issuerUrl.pathname;
    const candidates = [
      issuerUrl.origin + "/.well-known/oauth-authorization-server" + path,
      issuerUrl.href.replace(/\/+$/, "") + "/.well-known/openid-configuration",
    ];
    for (const candidate of candidates) {
      try {
        const res = await this.fetchWithin(candidate, { method: "GET" });
        if (!res.ok) continue;
        const meta = await this.jsonWithin(res);
        if (typeof meta.issuer === "string" && meta.issuer !== issuer) {
          const alternate = issuer.replace(/^([^?#]*?)(\/?)([?#].*)?$/, (_, path, slash, rest) =>
            path + (slash ? "" : "/") + (rest ?? ""));
          if (meta.issuer !== alternate) continue;
        }
        const authorizationEndpoint = meta.authorization_endpoint;
        const tokenEndpoint = meta.token_endpoint;
        if (
          typeof authorizationEndpoint !== "string" ||
          typeof tokenEndpoint !== "string"
        )
          continue;
        safeMcpUrl(authorizationEndpoint);
        safeMcpUrl(tokenEndpoint);
        const registrationEndpoint = meta.registration_endpoint;
        const methods = Array.isArray(meta.token_endpoint_auth_methods_supported)
          ? meta.token_endpoint_auth_methods_supported.filter((m): m is string => typeof m === "string")
          : [];
        const registrationAuthMethod: Endpoints["registrationAuthMethod"] =
          !methods.length || methods.includes("none")
            ? "none"
            : methods.includes("client_secret_post")
              ? "client_secret_post"
              : methods.includes("client_secret_basic")
                ? "client_secret_basic"
                : "none";
        return {
          authorizationEndpoint,
          tokenEndpoint,
          registrationEndpoint:
            typeof registrationEndpoint === "string"
              ? safeMcpUrl(registrationEndpoint).href
              : undefined,
          registrationAuthMethod,
        };
      } catch {
        continue;
      }
    }
    throw Error(GENERIC);
  }
  private async register(
    endpoints: Endpoints,
    redirectUri: string,
  ): Promise<Registration> {
    const cacheKey = endpoints.registrationEndpoint + "|" + redirectUri;
    const cached = this.registrations.get(cacheKey);
    if (cached) return cached;
    const res = await this.fetchWithin(endpoints.registrationEndpoint!, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Syn Account Gateway",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: endpoints.registrationAuthMethod ?? "none",
      }),
    });
    if (!res.ok) throw Error(GENERIC);
    const meta = await this.jsonWithin(res);
    if (typeof meta.client_id !== "string" || !meta.client_id)
      throw Error(GENERIC);
    const registration = {
      clientId: meta.client_id,
      clientSecret: typeof meta.client_secret === "string" ? meta.client_secret : undefined,
      tokenEndpointAuthMethod:
        typeof meta.token_endpoint_auth_method === "string"
          ? meta.token_endpoint_auth_method
          : endpoints.registrationAuthMethod,
    };
    this.registrations.set(cacheKey, registration);
    return registration;
  }
  async startAuthorization(
    serviceId: string,
    serviceUrl: string,
    callbackUrl: string,
  ): Promise<McpAuthorization> {
    if (this.closed) throw Error(GENERIC);
    for (const [state, attempt] of this.pending)
      if (attempt.expiresAt <= Date.now()) this.pending.delete(state);
    const service = safeMcpUrl(serviceUrl);
    const redirect = safeMcpUrl(callbackUrl);
    const resource = normalizeResource(service);
    let entry = this.vault.get(serviceId) ?? {};
    const resourceChanged = Boolean(entry.resource && normalizeResource(entry.resource) !== resource);
    let scope = resourceChanged ? undefined : entry.scope;
    const cachedAuthMethod =
      entry.tokenEndpointAuthMethod === "none" ||
      entry.tokenEndpointAuthMethod === "client_secret_post" ||
      entry.tokenEndpointAuthMethod === "client_secret_basic"
        ? entry.tokenEndpointAuthMethod
        : undefined;
    let discoveredThisCall = false;
    let endpoints: Endpoints;
    if (!resourceChanged && entry.authorizationEndpoint && entry.tokenEndpoint) {
      endpoints = {
        authorizationEndpoint: entry.authorizationEndpoint,
        tokenEndpoint: entry.tokenEndpoint,
        registrationEndpoint: entry.registrationEndpoint,
        registrationAuthMethod: cachedAuthMethod,
      };
    } else {
      const discovered = await this.discoverIssuer(service);
      scope = discovered.scope;
      endpoints = await this.discoverEndpoints(discovered.issuer);
      discoveredThisCall = true;
    }
    let client: ClientAuth = resourceChanged
      ? {}
      : { clientId: entry.clientId, clientSecret: entry.clientSecret, tokenEndpointAuthMethod: entry.tokenEndpointAuthMethod };
    const redirectChanged = redirect.href !== entry.registeredRedirectUri;
    if ((!client.clientId || redirectChanged) && !endpoints.registrationEndpoint && !discoveredThisCall) {
      try {
        const discovered = await this.discoverIssuer(service);
        scope = discovered.scope ?? scope;
        endpoints = await this.discoverEndpoints(discovered.issuer);
        discoveredThisCall = true;
      } catch (err) {
        if (!client.clientId) throw err;
      }
    }
    if (!client.clientId || redirectChanged) {
      if (endpoints.registrationEndpoint) {
        try {
          client = await this.register(endpoints, redirect.href);
        } catch (err) {
          if (discoveredThisCall || endpoints.registrationAuthMethod !== undefined) throw err;
          const discovered = await this.discoverIssuer(service);
          scope = discovered.scope ?? scope;
          endpoints = await this.discoverEndpoints(discovered.issuer);
          discoveredThisCall = true;
          if (endpoints.registrationEndpoint) {
            client = await this.register(endpoints, redirect.href);
          } else if (!client.clientId) {
            throw Error(GENERIC);
          }
        }
      } else if (!client.clientId) {
        throw Error(GENERIC);
      }
    }
    const clientId = client.clientId!;
    if (resourceChanged) {
      this.logout(serviceId);
    }
    this.vault.update(serviceId, {
      ...client,
      ...endpoints,
      scope,
      ...(endpoints.registrationEndpoint ? { registeredRedirectUri: redirect.href } : {}),
    });
    const verifier = base64url(crypto.randomBytes(32));
    const challenge = base64url(
      crypto.createHash("sha256").update(verifier).digest(),
    );
    const state = base64url(crypto.randomBytes(24));
    const auth = safeMcpUrl(endpoints.authorizationEndpoint);
    auth.searchParams.set("response_type", "code");
    auth.searchParams.set("client_id", clientId);
    auth.searchParams.set("redirect_uri", redirect.href);
    auth.searchParams.set("state", state);
    auth.searchParams.set("code_challenge", challenge);
    auth.searchParams.set("code_challenge_method", "S256");
    auth.searchParams.set("resource", resource);
    if (scope) auth.searchParams.set("scope", scope);
    const authUrl = auth.href;
    // A recognizable secret embedded anywhere in the outbound URL (metadata,
    // redirect target, or service query) is a hard failure, never a redirect.
    if (this.vault.redact(authUrl) !== authUrl) throw Error(GENERIC);
    const expiresAt = Date.now() + STATE_TTL_MS;
    this.pending.set(state, {
      serviceId,
      verifier,
      redirectUri: redirect.href,
      resource,
      clientId,
      tokenEndpoint: endpoints.tokenEndpoint,
      epoch: this.epochOf(serviceId),
      expiresAt,
    });
    return { serviceId, state, authUrl, redirectUri: redirect.href, expiresAt };
  }
  private callbackField(
    params: McpOAuthCallbackParams,
    key: "state" | "code" | "error" | "error_description",
  ): string | undefined {
    if (params instanceof URLSearchParams) {
      const all = params.getAll(key);
      if (all.length > 1) throw Error(GENERIC);
      return all[0] ?? undefined;
    }
    return params[key];
  }
  async handleCallback(
    params: McpOAuthCallbackParams,
  ): Promise<McpOAuthCallbackResult> {
    let pending: PendingAuth | undefined;
    try {
      const state = this.callbackField(params, "state");
      const code = this.callbackField(params, "code");
      const error = this.callbackField(params, "error");
      if (typeof state !== "string" || !state) return { ok: false, serviceId: "", error: GENERIC };
      pending = this.pending.get(state);
      if (!pending) return { ok: false, serviceId: "", error: GENERIC };
      // Consume the state before any async work so replays fail regardless.
      this.pending.delete(state);
      const serviceId = pending.serviceId;
      try {
        if (this.closed || this.epochOf(serviceId) !== pending.epoch) {
          throw Object.assign(Error("MCP authorization cancelled"), { code: "oauth_cancelled" });
        }
        if (Date.now() > pending.expiresAt) {
          throw Object.assign(Error("MCP authorization state expired"), { code: "oauth_state_expired" });
        }
        if (error !== undefined) {
          const desc = this.callbackField(params, "error_description");
          const safeMsg = redactSecrets(desc ? `${error}: ${desc}` : error).slice(0, 240);
          throw Object.assign(Error(safeMsg || GENERIC), { code: error });
        }
        if (typeof code !== "string" || !code) {
          throw Object.assign(Error("Missing authorization code"), { code: "missing_code" });
        }
        const client = this.vault.get(serviceId);
        const res = await this.fetchWithin(safeMcpUrl(pending.tokenEndpoint).href, tokenRequest({
          grant_type: "authorization_code",
          code,
          redirect_uri: pending.redirectUri,
          code_verifier: pending.verifier,
          resource: pending.resource,
        }, { ...client, clientId: pending.clientId }));
        if (!res.ok) {
          const errBody = await this.jsonWithin(res).catch(() => ({} as Record<string, unknown>));
          const oauthErr = typeof errBody.error === "string" && errBody.error ? errBody.error : `http_${res.status}`;
          const oauthDesc = typeof errBody.error_description === "string" ? errBody.error_description : "";
          const safeMsg = redactSecrets(oauthDesc ? `${oauthErr}: ${oauthDesc}` : `Token exchange failed (${oauthErr}, HTTP ${res.status})`).slice(0, 240);
          throw Object.assign(Error(safeMsg), { code: oauthErr, status: res.status });
        }
        const token = await this.jsonWithin(res);
        if (typeof token.access_token !== "string" || !token.access_token)
          throw Object.assign(Error("Token response missing access_token"), { code: "invalid_token_response" });
        // A logout during the exchange must not resurrect authorization.
        if (this.closed || this.epochOf(serviceId) !== pending.epoch)
          throw Object.assign(Error("MCP authorization cancelled"), { code: "oauth_cancelled" });
        this.vault.update(serviceId, {
          accessToken: token.access_token,
          refreshToken: typeof token.refresh_token === "string" ? token.refresh_token : undefined,
          tokenType:
            typeof token.token_type === "string" ? token.token_type : "Bearer",
          scope: typeof token.scope === "string" ? token.scope : client?.scope,
          expiresAt:
            typeof token.expires_in === "number"
              ? Date.now() + token.expires_in * 1000
              : undefined,
          tokenEndpoint: pending.tokenEndpoint,
          clientId: pending.clientId,
          resource: pending.resource,
          everAuthenticated: true,
        });
        this.refreshErrors.delete(serviceId);
        this.epochs.set(serviceId, this.epochOf(serviceId) + 1);
        return { ok: true, serviceId };
      } catch (err) {
        const msg = err instanceof Error ? redactSecrets(err.message).slice(0, 240) : GENERIC;
        return { ok: false, serviceId, error: msg || GENERIC };
      }
    } catch {
      return { ok: false, serviceId: pending?.serviceId ?? "", error: GENERIC };
    }
  }
  // Gateway-internal token resolution; never surfaced to outward APIs.
  async getValidAccessToken(
    serviceId: string,
    serviceUrl: string,
    forceRefresh = false,
  ): Promise<string | undefined> {
    if (this.closed) return undefined;
    const service = safeMcpUrl(serviceUrl);
    const entry = this.vault.get(serviceId);
    if (!entry) return undefined;
    // Tokens are bound to the configured resource; a changed target never
    // receives credentials issued for another service address.
    if (
      entry.resource &&
      normalizeResource(entry.resource) !== normalizeResource(service)
    )
      return undefined;
    if (
      !forceRefresh &&
      entry.accessToken &&
      (!entry.expiresAt || entry.expiresAt > Date.now() + 30_000)
    )
      return entry.accessToken;
    if (!entry.refreshToken || !entry.tokenEndpoint) return undefined;
    return (
      this.inflight.get(serviceId) ?? this.refresh(serviceId, entry.tokenEndpoint, normalizeResource(service))
    );
  }
  private refresh(serviceId: string, tokenEndpoint: string, resource: string) {
    const epoch = this.epochOf(serviceId);
    const controller = new AbortController();
    this.refreshControllers.set(serviceId, controller);
    const task = (async (): Promise<string | undefined> => {
      try {
        const entry = this.vault.get(serviceId);
        if (!entry?.refreshToken) return undefined;
        const request = tokenRequest({
          grant_type: "refresh_token",
          refresh_token: entry.refreshToken,
          resource,
        }, entry);
        const res = await this.fetchWithin(safeMcpUrl(tokenEndpoint).href, { ...request, signal: controller.signal });
        if (controller.signal.aborted) return undefined;
        if (!res.ok) {
          const errBody = await this.jsonWithin(res).catch(() => ({} as Record<string, unknown>));
          const oauthErr = typeof errBody.error === "string" && errBody.error ? errBody.error : `http_${res.status}`;
          const oauthDesc = typeof errBody.error_description === "string" ? errBody.error_description : "";
          // F-069: NEVER erase refreshToken on 401 or non-invalid_grant 400 (e.g. refresh_token_reused / transient errors).
          // Only confirmed OAuth2 RFC 6749 invalid_grant (HTTP 400 + error === "invalid_grant") revokes refreshToken.
          const invalidGrant = res.status === 400 && oauthErr === "invalid_grant";
          if (invalidGrant && this.epochOf(serviceId) === epoch &&
              this.vault.get(serviceId)?.refreshToken === entry.refreshToken) {
            this.vault.update(serviceId, {
              accessToken: undefined,
              refreshToken: undefined,
              everAuthenticated: true,
            });
          }
          this.refreshErrors.set(serviceId, {
            code: oauthErr,
            status: res.status,
            message: redactSecrets(oauthDesc || `Token refresh failed (${oauthErr}, HTTP ${res.status})`).slice(0, 240),
            at: new Date().toISOString(),
          });
          return undefined;
        }
        const token = await this.jsonWithin(res);
        if (typeof token.access_token !== "string" || !token.access_token) {
          this.refreshErrors.set(serviceId, {
            code: "invalid_token_response",
            status: res.status,
            message: "Token refresh response missing access_token",
            at: new Date().toISOString(),
          });
          return undefined;
        }
        if (this.closed || controller.signal.aborted || this.epochOf(serviceId) !== epoch ||
            this.vault.get(serviceId)?.refreshToken !== entry.refreshToken) return undefined;
        this.vault.update(serviceId, {
          accessToken: token.access_token,
          // A refresh response without a new refresh token keeps the old one.
          ...(typeof token.refresh_token === "string"
            ? { refreshToken: token.refresh_token }
            : {}),
          expiresAt:
            typeof token.expires_in === "number"
              ? Date.now() + token.expires_in * 1000
              : undefined,
          everAuthenticated: true,
        });
        this.refreshErrors.delete(serviceId);
        return token.access_token;
      } catch (err) {
        if (!controller.signal.aborted) {
          const rawMsg = err instanceof Error ? err.message : String(err ?? "Refresh failed");
          const isTimeout = /timed out|abort/i.test(rawMsg);
          this.refreshErrors.set(serviceId, {
            code: isTimeout ? "refresh_timeout" : "refresh_network_error",
            message: redactSecrets(rawMsg).slice(0, 240),
            at: new Date().toISOString(),
          });
        }
        return undefined;
      } finally {
        if (this.refreshControllers.get(serviceId) === controller) {
          this.refreshControllers.delete(serviceId);
          this.inflight.delete(serviceId);
        }
      }
    })();
    this.inflight.set(serviceId, task);
    return task;
  }
  dropPending(serviceId: string): void {
    for (const [state, pending] of this.pending)
      if (pending.serviceId === serviceId) this.pending.delete(state);
  }
  cancelRefresh(serviceId: string) {
    this.refreshControllers.get(serviceId)?.abort();
    this.refreshControllers.delete(serviceId);
    this.inflight.delete(serviceId);
  }
  invalidateAuthorization(serviceId: string): void {
    this.cancelRefresh(serviceId);
    this.refreshErrors.delete(serviceId);
    this.epochs.set(serviceId, this.epochOf(serviceId) + 1);
    this.dropPending(serviceId);
  }
  logout(serviceId: string): void {
    this.invalidateAuthorization(serviceId);
    this.vault.clearOAuth(serviceId);
  }
  close(): void {
    this.closed = true;
    this.pending.clear();
    for (const id of this.refreshControllers.keys()) this.cancelRefresh(id);
  }
}
