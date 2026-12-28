import { ABSOLUTE_SENSITIVE_DIR_NAMES } from "../shared/sensitivePaths";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unsealGcm } from "../infra/secretBox";
import { resolveExternalCliDiscoverySpec } from "../adapters/legacy-magpie/paths";
import type { GatewayCliDiscoveryItem, GatewayCliDiscoveryResponse } from "../shared/protocol";
import { isNonRotatingExternalClient } from "../shared/providerProfiles";
import { fail, isRow, type Row } from "../infra/gateway/storage";
import { assertNotClaudeTeamSource, guardAccount } from "../infra/gateway/redlineGate";
import { canonicalAgent } from "../infra/gateway/selector";
import { isDeprecatedLennySource, SYN_RENEWABLE_PROVIDERS } from "../shared/gatewayVaultProtocol";
import { readRenewalOwnershipStatus, resolveAccountRenewalOwner, setAccountRenewalOwner } from "../shared/renewalOwnership";
import {
  AccountVault,
  accountKey,
  authExpiry,
  authString,
  isNativeProvider,
  normalizeNativeAuth,
  publicAccountText,
} from "./accountVault";

const MAX_IMPORT_BYTES = 1024 * 1024;
const ALLOWED_IMPORT_PROVIDERS = new Set<string>(SYN_RENEWABLE_PROVIDERS);
const ROTATING_CLI_PROVIDERS = new Set<string>(["codex", "factory"]);

function normalizeExpiresMs(raw: unknown): unknown {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? Math.floor(raw * 1000) : Math.floor(raw);
  }
  if (typeof raw === "string" && /^\d+(\.\d+)?$/.test(raw.trim())) {
    const n = Number(raw.trim());
    if (Number.isFinite(n) && n > 0) return n < 1e11 ? Math.floor(n * 1000) : Math.floor(n);
  }
  return raw;
}

function fallbackCliAccountId(prefix: string, seed: string): string {
  const digest = createHash("sha256").update(seed).digest("hex").slice(0, 8);
  return `${prefix}-${digest}`;
}

function assertSafeImportFilePath(
  filePath: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  strictCliDirsOnly?: boolean,
) {
  const resolved = path.resolve(filePath);
  const resolvedHome = path.resolve(homeDir);
  const rel = path.relative(resolvedHome, resolved);
  const parts = resolved.split(path.sep).map((s) => s.toLowerCase());
  if (parts.some((seg) => ABSOLUTE_SENSITIVE_DIR_NAMES.has(seg))) {
    fail("拒绝读取系统敏感凭据目录中的文件", 403);
  }
  const st = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) {
    fail("拒绝导入符号链接凭据文件", 400);
  }
  if (strictCliDirsOnly) {
    const { allowedRoots, allowedExactFiles } = resolveExternalCliDiscoverySpec(resolvedHome, env);
    const insideAllowed =
      allowedExactFiles.has(resolved) ||
      allowedRoots.some((root) => {
        const r = path.relative(root, resolved);
        return r !== "" && !r.startsWith("..") && !path.isAbsolute(r);
      });
    if (!insideAllowed) {
      fail("仅允许从受信任的本机 CLI 凭据目录导入文件", 403);
    }
  } else if (rel.startsWith("..") || path.isAbsolute(rel)) {
    // Allow explicit caller-provided paths only outside strict HTTP route checks unless forbidden.
  }
}

function decodeJwtPayload(token: string | undefined): Row | undefined {
  if (!token || typeof token !== "string") return undefined;
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const raw = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return isRow(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

function emailFromJwt(token: string | undefined): string | undefined {
  const payload = decodeJwtPayload(token);
  if (!payload) return undefined;
  const profile = isRow(payload["https://api.openai.com/profile"])
    ? payload["https://api.openai.com/profile"]
    : undefined;
  return publicAccountText(payload.email ?? profile?.email ?? payload.preferred_username ?? payload.upn);
}

function chatgptAccountIdFromJwt(token: string | undefined): string | undefined {
  const payload = decodeJwtPayload(token);
  if (!payload) return undefined;
  const auth = isRow(payload["https://api.openai.com/auth"])
    ? payload["https://api.openai.com/auth"]
    : undefined;
  return publicAccountText(auth?.chatgpt_account_id ?? payload.chatgpt_account_id);
}

function readBoundedFile(filePath: string): { text: string; buf: Buffer } {
  const resolved = path.resolve(filePath);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(resolved);
  } catch {
    fail("找不到凭据文件：" + path.basename(resolved), 400);
  }
  if (!st.isFile()) fail("目标路径不是普通文件：" + path.basename(resolved), 400);
  if (st.size <= 0) fail("凭据文件为空：" + path.basename(resolved), 400);
  if (st.size > MAX_IMPORT_BYTES) fail("凭据文件过大（超过 1 MiB）：" + path.basename(resolved), 400);
  const buf = fs.readFileSync(resolved);
  return { text: buf.toString("utf8"), buf };
}

function parseSimpleToml(text: string): Row {
  const out: Row = {};
  let section: Row = out;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec) {
      const name = sec[1].trim();
      if (!isRow(out[name])) out[name] = {};
      section = out[name] as Row;
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^["']|["']$/g, "");
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    } else {
      const hash = val.indexOf(" #");
      if (hash >= 0) val = val.slice(0, hash).trim();
    }
    section[key] = val;
  }
  return out;
}

function tryDecryptFactoryV2(filePath: string, buf: Buffer): Row | undefined {
  try {
    const plain = JSON.parse(buf.toString("utf8"));
    if (isRow(plain)) return plain;
  } catch {
    // May be encrypted with sibling auth.v2.key
  }
  const keyPath = path.join(path.dirname(filePath), "auth.v2.key");
  if (!fs.existsSync(keyPath)) return undefined;
  try {
    const keyRaw = readBoundedFile(keyPath).text.trim();
    const key = Buffer.from(keyRaw, "base64");
    if (key.length !== 32) return undefined;
    // Try base64 JSON envelope or iv(12)+tag(16)+ct / iv(12)+ct+tag layouts
    const text = buf.toString("utf8").trim();
    const parts = text.split(":");
    if (parts.length === 3 && parts.every((part) => /^[A-Za-z0-9+/]+={0,2}$/.test(part))) {
      const [nonce, tag, data] = parts;
      if (Buffer.from(nonce, "base64").length !== 16 || Buffer.from(tag, "base64").length !== 16) return undefined;
      const parsed = JSON.parse(unsealGcm(key, { nonce, tag, data }, undefined, 16).toString("utf8"));
      return isRow(parsed) ? parsed : undefined;
    }
    const raw = /^[A-Za-z0-9+/=_-]+$/.test(text) ? Buffer.from(text, "base64") : buf;
    if (raw.length < 29) return undefined;
    const iv = raw.subarray(0, 12);
    for (const [ct, tag] of [
      [raw.subarray(12, raw.length - 16), raw.subarray(raw.length - 16)],
      [raw.subarray(28), raw.subarray(12, 28)],
    ] as const) {
      try {
        const dec = unsealGcm(key, {
          nonce: iv.toString("base64"),
          tag: tag.toString("base64"),
          data: ct.toString("base64"),
        }).toString("utf8");
        const parsed = JSON.parse(dec);
        if (isRow(parsed)) return parsed;
      } catch {
        // try next layout
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function detectFormatProvider(raw: Row, filePath: string): string | undefined {
  const explicit = authString(raw.provider, raw.agent, raw.source);
  if (explicit) return canonicalAgent(explicit.toLowerCase());
  const base = path.basename(filePath).toLowerCase();
  if (isRow(raw.tokens) && (raw.tokens.access_token || raw.tokens.id_token || raw.tokens.refresh_token)) {
    return "codex";
  }
  if (raw.auth_mode === "chatgpt" || raw.chatgptAccountId || raw.chatgpt_account_id) return "codex";
  if (raw.windsurf_api_key || raw.api_key_type === "windsurf" || base === "credentials.toml") return "devin";
  if (
    raw.client_id?.toString().includes("googleusercontent.com") ||
    (typeof raw.refresh_token === "string" && raw.refresh_token.startsWith("1//")) ||
    (typeof raw.refresh === "string" && raw.refresh.startsWith("1//")) ||
    base.includes("antigravity") ||
    base.includes("jetski") ||
    base === "acp_token.json"
  ) {
    return "antigravity";
  }
  if (raw.cursorAccessToken || raw.cursorRefreshToken || base.includes("cursor")) return "cursor";
  if (raw.workos || base.includes("factory") || base.startsWith("auth.v2")) return "factory";
  if (raw.firebase || base.includes("warp")) return "warp";
  return undefined;
}

function expandHomePath(filePath: string, homeDir: string): string {
  const trimmed = filePath.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function isOfficialCliFile(provider: string, filePath: string, homeDir: string): boolean {
  const resolved = path.resolve(expandHomePath(filePath, homeDir));
  const spec = resolveExternalCliDiscoverySpec(homeDir);
  const candidates =
    provider === "codex"
      ? [spec.codexAuthFile]
      : provider === "factory"
        ? spec.factoryAuthFiles
        : [];
  return candidates.includes(resolved);
}

function isRotatingCliCredential(provider: string, raw: Row, filePath: string, homeDir: string): boolean {
  if (provider === "factory") return true;
  if (provider === "codex") {
    return (
      raw.auth_mode === "chatgpt" ||
      isRow(raw.tokens) ||
      isOfficialCliFile("codex", filePath, homeDir)
    );
  }
  return false;
}

interface CandidateSpec {
  provider: string;
  source: string;
  filePath: string;
  rotatingRefresh: boolean;
  recommendedAccessOnly: boolean;
  note: string;
}

export function discoverLocalCliCredentials(options: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  vault?: Pick<AccountVault, "list">;
}): GatewayCliDiscoveryResponse {
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const specs = resolveExternalCliDiscoverySpec(homeDir, env).candidates;

  const vaultList = options.vault?.list() ?? [];
  const vaultKeys = new Set(vaultList.map((a) => accountKey(a.provider, a.accountId)));
  const items: GatewayCliDiscoveryItem[] = [];
  const warnings: string[] = [];

  for (const spec of specs) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(spec.filePath);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size <= 0 || st.size > MAX_IMPORT_BYTES) continue;

    let accountHint: string | null = null;
    try {
      const parsed = parseCredentialPayload(spec.provider, spec.filePath, { hintOnly: true });
      accountHint = parsed.accountId ?? null;
    } catch (error) {
      // Encrypted or unreadable hint is still surfaced safely without leaking bytes.
      if (spec.provider === "factory" && spec.filePath.endsWith("auth.v2.file")) {
        warnings.push("检测到 Factory 加密凭据文件 auth.v2.file；如导入提示无法解密，请直接使用「新增账号」原生设备码登录。");
      } else {
        const reason = error instanceof Error ? error.message : "解析失败";
        warnings.push(`检测到 ${spec.provider} 本机凭据文件损坏或格式异常（${path.basename(spec.filePath)}）：${reason}`);
      }
    }

    const alreadyInVault = accountHint
      ? vaultKeys.has(accountKey(spec.provider, accountHint))
      : false;
    items.push({
      provider: spec.provider,
      source: spec.source,
      filePath: spec.filePath,
      accountHint,
      rotatingRefresh: spec.rotatingRefresh,
      recommendedAccessOnly: spec.recommendedAccessOnly,
      alreadyInVault,
      note: spec.note,
    });
  }

  return { items, ...(warnings.length ? { warnings } : {}) };
}

interface ParsedCredential {
  provider: string;
  accountId: string;
  auth: Row;
  plan?: string;
}

function extractRawCredentialObject(provider: string, filePath: string): Row {
  const { text, buf } = readBoundedFile(filePath);
  if (filePath.endsWith(".toml")) {
    const parsed = parseSimpleToml(text);
    if (!Object.keys(parsed).length) fail("TOML 凭据文件格式无效：" + path.basename(filePath), 400);
    return parsed;
  }
  if (provider === "factory" && filePath.endsWith("auth.v2.file")) {
    const decrypted = tryDecryptFactoryV2(filePath, buf);
    if (!decrypted) {
      fail("无法解密 Factory auth.v2.file，请改用「新增账号」原生 WorkOS 设备码登录", 400);
    }
    return decrypted;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail("凭据文件不是合法 JSON（可能已截断或损坏）：" + path.basename(filePath), 400);
  }
  if (!isRow(parsed)) fail("凭据文件根节点必须是 JSON 对象：" + path.basename(filePath), 400);
  return parsed;
}

function parseCredentialPayload(
  requestedProvider: string,
  filePath: string,
  opts?: { hintOnly?: boolean; accessOnly?: boolean },
): ParsedCredential {
  const provider = canonicalAgent(requestedProvider.toLowerCase());
  assertNotClaudeTeamSource({ provider });
  if (isDeprecatedLennySource(provider) || !ALLOWED_IMPORT_PROVIDERS.has(provider)) {
    fail("不支持导入此来源的凭据：" + provider, 400);
  }

  const raw = extractRawCredentialObject(provider, filePath);
  assertNotClaudeTeamSource(raw);

  // Check explicit / structural provider mismatch
  const detected = detectFormatProvider(raw, filePath);
  if (detected && detected !== provider) {
    // Allow generic JSON that only triggered filename heuristics if explicit provider wasn't set
    const explicit = authString(raw.provider, raw.agent, raw.source);
    const strongMismatch =
      Boolean(explicit) ||
      (detected === "codex" && isRow(raw.tokens)) ||
      (detected === "devin" && Boolean(raw.windsurf_api_key)) ||
      (detected === "antigravity" &&
        (raw.client_id?.toString().includes("googleusercontent.com") ||
          (typeof raw.refresh_token === "string" && raw.refresh_token.startsWith("1//")) ||
          (typeof raw.refresh === "string" && raw.refresh.startsWith("1//"))));
    if (strongMismatch) {
      fail(`凭据文件与目标来源不匹配（文件属于 ${detected}，当前选择为 ${provider}）`, 400);
    }
  }

  const inner: Row = isRow(raw.auth) ? raw.auth : raw;
  const meta: Row = isRow(raw.metadata) ? raw.metadata : isRow(inner.metadata) ? inner.metadata : {};

  if (provider === "antigravity") {
    const access = authString(inner.access, inner.access_token, inner.accessToken);
    const refresh = authString(inner.refresh, inner.refresh_token, inner.refreshToken);
    const idToken = authString(inner.idToken, inner.id_token);
    if (!access && !refresh) fail("Antigravity 凭据缺少 access_token 或 refresh_token", 400);
    const accountId =
      publicAccountText(
        raw.accountId ?? raw.email ?? raw.user ?? inner.accountId ?? inner.email ?? meta.email,
      ) ?? emailFromJwt(idToken) ?? emailFromJwt(access);
    if (!accountId) fail("Antigravity 凭据缺少可识别账号邮箱（accountId/email）", 400);
    const normalized = normalizeNativeAuth("antigravity", {
      ...inner,
      ...(opts?.accessOnly ? { refresh: undefined, refresh_token: undefined, refreshToken: undefined } : {}),
    });
    if (opts?.accessOnly) delete normalized.refresh;
    return { provider, accountId, auth: normalized, plan: publicAccountText(raw.plan ?? meta.plan) };
  }

  if (provider === "codex") {
    const tokens = isRow(inner.tokens) ? inner.tokens : inner;
    const access = authString(tokens.access_token, tokens.access, tokens.accessToken);
    const refresh = authString(tokens.refresh_token, tokens.refresh, tokens.refreshToken);
    const idToken = authString(tokens.id_token, tokens.idToken);
    if (!access && !refresh) fail("Codex 凭据缺少 access_token 或 refresh_token", 400);
    if (opts?.accessOnly && !access) fail("仅访问模式导入 Codex 凭据需要有效 access_token", 400);
    const accountId =
      publicAccountText(raw.accountId ?? raw.email ?? raw.user ?? inner.email ?? meta.email) ??
      emailFromJwt(idToken) ??
      emailFromJwt(access) ??
      publicAccountText(tokens.account_id ?? inner.account_id ?? chatgptAccountIdFromJwt(idToken));
    if (!accountId) fail("Codex 凭据缺少可识别账号邮箱或 account_id", 400);
    const normalized = normalizeNativeAuth("codex", {
      access,
      ...(opts?.accessOnly ? {} : { refresh }),
      idToken,
      chatgptAccountId:
        publicAccountText(tokens.account_id ?? inner.chatgptAccountId ?? inner.account_id) ??
        chatgptAccountIdFromJwt(idToken) ??
        chatgptAccountIdFromJwt(access),
      expires: inner.expires ?? inner.expires_at ?? tokens.expires_at,
      lastRefresh: inner.last_refresh ?? inner.lastRefresh,
      routingId: publicAccountText(inner.routingId ?? raw.routingId),
    });
    if (opts?.accessOnly) delete normalized.refresh;
    return { provider, accountId, auth: normalized, plan: publicAccountText(raw.plan ?? meta.plan) };
  }

  if (provider === "devin") {
    const key = authString(
      inner.key,
      inner.windsurf_api_key,
      inner.apiKey,
      inner.api_key,
      isRow(raw.auth) ? raw.auth.windsurf_api_key : undefined,
      isRow(raw.windsurf) ? raw.windsurf.api_key : undefined,
    );
    const access = authString(inner.access, inner.access_token);
    if (!key && !access) fail("Devin 凭据缺少 windsurf_api_key 或访问令牌", 400);
    const accountId =
      publicAccountText(
        raw.accountId ??
          raw.email ??
          (typeof raw.user === "string" ? raw.user : isRow(raw.user) ? raw.user.email : undefined) ??
          inner.email ??
          meta.email,
      ) ??
      emailFromJwt(access) ??
      fallbackCliAccountId("devin-cli", access || key || filePath);
    const cleanMeta: Row = { ...meta, email: accountId };
    // Never keep metadata.cli = "true" in Vault snapshot so Vault doesn't silently follow CLI org switches.
    delete cleanMeta.cli;
    const apiServerUrl = publicAccountText(inner.api_server_url ?? raw.api_server_url ?? meta.api_server_url);
    const webappHost = publicAccountText(inner.devin_webapp_host ?? raw.devin_webapp_host);
    const devinApiUrl = publicAccountText(inner.devin_api_url ?? raw.devin_api_url);
    const auth: Row = key
      ? {
          type: "api",
          key,
          ...(authString(inner.windsurf_api_key) ? { windsurf_api_key: authString(inner.windsurf_api_key) } : {}),
          ...(apiServerUrl ? { api_server_url: apiServerUrl } : {}),
          ...(webappHost ? { devin_webapp_host: webappHost } : {}),
          ...(devinApiUrl ? { devin_api_url: devinApiUrl } : {}),
          accountId,
          metadata: cleanMeta,
        }
      : {
          type: "oauth",
          access,
          ...(apiServerUrl ? { api_server_url: apiServerUrl } : {}),
          ...(webappHost ? { devin_webapp_host: webappHost } : {}),
          ...(devinApiUrl ? { devin_api_url: devinApiUrl } : {}),
          accountId,
          metadata: cleanMeta,
        };
    return { provider, accountId, auth, plan: publicAccountText(raw.plan ?? meta.plan) };
  }

  if (provider === "cursor") {
    const access = authString(inner.access, inner.access_token, inner.accessToken, inner.cursorAccessToken);
    const rawRefresh = authString(inner.refresh, inner.refresh_token, inner.refreshToken, inner.cursorRefreshToken);
    const apiKey = authString(inner.key, inner.apiKey, inner.api_key);
    if (rawRefresh === "cursor-agent" && !access && !apiKey) {
      fail("Cursor 凭据仅含 CLI sentinel，缺少真实令牌，请使用原生 OAuth 登录或提供真实令牌", 400);
    }
    const refresh = rawRefresh === "cursor-agent" ? undefined : rawRefresh;
    if (!access && !refresh && !apiKey) fail("Cursor 凭据缺少有效访问令牌", 400);
    const accountId =
      publicAccountText(raw.accountId ?? raw.email ?? raw.user ?? inner.email ?? meta.email) ??
      emailFromJwt(access) ??
      fallbackCliAccountId("cursor", access || apiKey || refresh || filePath);
    const rawExpires = normalizeExpiresMs(inner.expires ?? inner.expires_at ?? inner.expiresAt);
    const derivedExpires = authExpiry({ ...(rawExpires !== undefined ? { expires: rawExpires } : {}), access }, "cursor");
    const expires = Number.isFinite(derivedExpires) && derivedExpires > 0 ? derivedExpires : undefined;
    const auth: Row = apiKey && !access
      ? { type: "api", key: apiKey, accountId, metadata: { ...meta, email: accountId } }
      : {
          type: "oauth",
          ...(apiKey ? { key: apiKey } : {}),
          ...(access ? { access } : {}),
          ...(refresh && !opts?.accessOnly ? { refresh } : {}),
          ...(expires !== undefined ? { expires } : {}),
          accountId,
          metadata: { ...meta, email: accountId },
        };
    return { provider, accountId, auth, plan: publicAccountText(raw.plan ?? meta.plan) };
  }

  // factory / warp
  const access = authString(inner.access, inner.access_token, inner.accessToken, inner.id_token);
  const refresh = authString(inner.refresh, inner.refresh_token, inner.refreshToken);
  if (!access && !refresh) fail(`${provider} 凭据缺少 access_token 或 refresh_token`, 400);
  if (opts?.accessOnly && !access) fail(`仅访问模式导入 ${provider} 凭据需要有效 access_token`, 400);
  const accountId =
    publicAccountText(raw.accountId ?? raw.email ?? raw.user ?? inner.email ?? meta.email) ??
    emailFromJwt(access) ??
    emailFromJwt(authString(inner.id_token, inner.idToken));
  if (!accountId) fail(`${provider} 凭据缺少可识别账号邮箱（email/accountId）`, 400);
  const rawExpires = normalizeExpiresMs(inner.expires ?? inner.expires_at ?? inner.expiresAt);
  const derivedExpires = authExpiry({ ...(rawExpires !== undefined ? { expires: rawExpires } : {}), access }, provider);
  const normalizedExpires = Number.isFinite(derivedExpires) && derivedExpires > 0 ? derivedExpires : undefined;
  const orgId = provider === "factory" ? publicAccountText(inner.orgId ?? raw.orgId) : undefined;
  const activeOrganizationId =
    provider === "factory"
      ? publicAccountText(inner.activeOrganizationId ?? inner.active_organization_id ?? inner.organization_id ?? raw.active_organization_id ?? raw.activeOrganizationId ?? raw.organization_id)
      : undefined;
  const region = provider === "factory" ? publicAccountText(inner.region ?? raw.region) : undefined;
  const auth: Row = {
    type: "oauth",
    ...(access ? { access } : {}),
    ...(refresh && !opts?.accessOnly ? { refresh } : {}),
    ...(normalizedExpires !== undefined ? { expires: normalizedExpires } : {}),
    ...(provider === "factory" ? { rotating: true } : {}),
    ...(orgId ? { orgId } : {}),
    ...(activeOrganizationId ? { activeOrganizationId } : {}),
    ...(region ? { region } : {}),
    accountId,
    metadata: { ...meta, email: accountId },
  };
  return { provider, accountId, auth, plan: publicAccountText(raw.plan ?? meta.plan) };
}

export function importCredentialFiles(options: {
  provider: string;
  files: string[];
  accessOnly?: boolean;
  strictCliDirsOnly?: boolean;
  env?: NodeJS.ProcessEnv;
  vault: AccountVault;
  dataDir: string;
  homeDir?: string;
}): { ok: true; imported: Array<{ provider: string; accountId: string; owner: string }>; warning?: string } {
  const provider = canonicalAgent(options.provider.toLowerCase());
  assertNotClaudeTeamSource({ provider });
  if (!ALLOWED_IMPORT_PROVIDERS.has(provider)) {
    fail("不支持导入此来源的凭据：" + provider, 400);
  }
  if (!Array.isArray(options.files) || options.files.length === 0) {
    fail("请至少提供一个凭据文件路径", 400);
  }
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const warnings: string[] = [];
  const policy = readRenewalOwnershipStatus(options.dataDir).policy;

  // Phase 1: Validate ALL files completely before touching the vault (guarantees 0 partial accounts on error).
  const validated: Array<{ parsed: ParsedCredential; effectiveAccessOnly: boolean }> = [];
  for (const rawFilePath of options.files) {
    const filePath = path.resolve(expandHomePath(rawFilePath, homeDir));
    assertSafeImportFilePath(filePath, homeDir, env, options.strictCliDirsOnly);
    const rawPreview = extractRawCredentialObject(provider, filePath);
    assertNotClaudeTeamSource(rawPreview);
    const rotatingOrigin = isRotatingCliCredential(provider, rawPreview, filePath, homeDir);
    const externalClientOnly = isNonRotatingExternalClient(provider);
    // Rotating CLI files (Codex ChatGPT/tokens{} or Factory WorkOS) and non-rotating external clients
    // (Cursor/Warp official desktop clients) must not hand refresh ownership to Syn on CLI import.
    const effectiveAccessOnly = options.accessOnly === true || rotatingOrigin;
    if (rotatingOrigin) {
      warnings.push(
        `${provider} CLI 凭据使用单次轮换刷新令牌，已强制按仅访问模式导入（external 续期，不夺取官方刷新令牌）；如需 Syn 独立托管续期，请走「新增账号」原生 OAuth 登录。`,
      );
    } else if (externalClientOnly) {
      warnings.push(
        `${provider} 本机凭据将保留 external 续期归属，避免与官方客户端同机双刷新者互踢。`,
      );
    }
    const parsed = parseCredentialPayload(provider, filePath, { accessOnly: effectiveAccessOnly });
    guardAccount(parsed.provider, parsed.accountId, parsed.auth);
    const existingOwner = policy ? resolveAccountRenewalOwner(policy, parsed.provider, parsed.accountId).owner : null;
    const existingAuth = options.vault.getAuth(parsed.provider, parsed.accountId);
    const existingHasRefresh = Boolean(authString(existingAuth?.refresh, existingAuth?.refresh_token, existingAuth?.key));
    if (effectiveAccessOnly && existingOwner === "syn-gateway" && existingHasRefresh) {
      fail(`账号 ${parsed.provider}:${parsed.accountId} 已由 Syn 网关持有刷新令牌并独立托管续期，拒绝通过仅访问导入降级覆盖`, 409);
    }
    validated.push({ parsed, effectiveAccessOnly });
  }

  // Phase 2: Commit validated credentials into AccountVault and set renewal ownership.
  const imported: Array<{ provider: string; accountId: string; owner: string }> = [];
  for (const { parsed, effectiveAccessOnly } of validated) {
    const hasCursorApiKey = parsed.provider === "cursor" && Boolean(authString(parsed.auth.key));
    const hasRefresh = Boolean(
      authString(parsed.auth.refresh, parsed.auth.refresh_token, parsed.auth.key),
    );
    const owner = hasCursorApiKey
      ? "syn-gateway"
      : effectiveAccessOnly || !hasRefresh || isNonRotatingExternalClient(parsed.provider)
        ? "external"
        : "syn-gateway";
    const priorMeta = options.vault.list().find(
      (a) => a.provider === parsed.provider && a.accountId.toLowerCase() === parsed.accountId.toLowerCase(),
    );
    const priorAuth = options.vault.getAccountAuthWithEpoch(parsed.provider, parsed.accountId);
    options.vault.upsert(
      {
        provider: parsed.provider,
        accountId: parsed.accountId,
        on: true,
        ...(parsed.plan ? { plan: parsed.plan } : {}),
      },
      parsed.auth,
    );
    try {
      setAccountRenewalOwner(options.dataDir, {
        provider: parsed.provider,
        accountId: parsed.accountId,
        owner,
      });
    } catch (error) {
      try {
        if (!priorMeta || !priorAuth) options.vault.delete(parsed.provider, parsed.accountId, false);
        else options.vault.upsert(priorMeta, priorAuth.auth);
      } catch {
        // best-effort rollback
      }
      throw error;
    }
    imported.push({ provider: parsed.provider, accountId: parsed.accountId, owner });
  }

  return {
    ok: true,
    imported,
    ...(warnings.length ? { warning: [...new Set(warnings)].join(" ") } : {}),
  };
}
