import fs from "node:fs";
import { join } from "node:path";
import { resolveLegacyMcpSigninsFile } from "../adapters/legacy-magpie/paths";
import { GatewayMcpImportRequest, type GatewayMcpImportResponse } from "../shared/protocol";
import { containsSyncCredential } from "../shared/redaction";
import { safeMcpUrl } from "./mcpOAuth";
import { McpVault, type McpOAuthCredentials } from "./mcpVault";

const limit = 1024 * 1024;
function readSignins(configHome: string): unknown {
  let fd: number | undefined;
  const filePath = resolveLegacyMcpSigninsFile(configHome);
  try {
    const before = fs.lstatSync(filePath);
    if (!before.isFile()) throw Object.assign(Error("MCP 授权文件不是普通文件"), { code: "INVALID_TYPE" });
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev) {
      throw Object.assign(Error("MCP 授权文件状态无效"), { code: "INVALID_STATE" });
    }
    if (stat.size > limit) {
      throw Object.assign(Error("MCP 授权文件超过 1 MiB 上限"), { code: "FILE_TOO_LARGE" });
    }
    if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0)) {
      throw Object.assign(Error("MCP 授权文件无法安全读取，请 chmod 600"), { code: "UNSAFE_MODE" });
    }
    const buf = Buffer.alloc(stat.size + 1);
    let end = 0;
    while (end < buf.length) {
      const n = fs.readSync(fd, buf, end, buf.length - end, null);
      if (!n) break;
      end += n;
    }
    if (end !== stat.size) throw Object.assign(Error("MCP 授权文件读取不完整"), { code: "SHORT_READ" });
    try {
      return JSON.parse(buf.toString("utf8", 0, end));
    } catch {
      throw Object.assign(Error("MCP 授权文件 JSON 格式无效"), { code: "INVALID_JSON" });
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw Object.assign(Error("未找到 MCP 授权文件 mcp-signins.json"), { code: "ENOENT" });
    }
    if (code === "EACCES" || code === "EPERM") {
      throw Object.assign(Error("MCP 授权文件无读取权限，请 chmod 600"), { code });
    }
    if (err instanceof Error && ["INVALID_TYPE", "INVALID_STATE", "FILE_TOO_LARGE", "UNSAFE_MODE", "SHORT_READ", "INVALID_JSON"].includes(String(code))) {
      throw err;
    }
    throw Error("MCP 授权文件无法安全读取，请 chmod 600");
  }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
type Row = Record<string, unknown>;
function object(v: unknown): Row {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Row : {};
}
function normalized(value: unknown, includeQuery = false) {
  try {
    if (typeof value !== "string") return undefined;
    const candidate = new URL(value);
    candidate.hash = "";
    if (!includeQuery) candidate.search = "";
    const url = safeMcpUrl(candidate.href);
    return url.origin + url.pathname.replace(/\/+$/, "") + url.search;
  } catch { return undefined; }
}
function validEndpoint(url: string) {
  try { safeMcpUrl(url); return true; } catch { return false; }
}
function credentials(row: Row): McpOAuthCredentials {
  const oauth = object(row.oauth);
  const fields = { ...row, ...oauth, ...object(row.client), ...object(oauth.client), ...object(row.tokens), ...object(oauth.tokens) };
  const string = (...keys: string[]) => keys.map(key => fields[key])
    .find((value): value is string => typeof value === "string" && !!value.trim());
  const expires = fields.expiresAt ?? fields.expires_at ?? fields.expires;
  const numeric = typeof expires === "number" || (typeof expires === "string" && expires.trim()) ? Number(expires) : NaN;
  const time = Number.isFinite(numeric) ? numeric * (numeric < 1e11 ? 1000 : 1) :
    typeof expires === "string" ? Date.parse(expires) : NaN;
  return {
    accessToken: string("accessToken", "access_token", "access"), refreshToken: string("refreshToken", "refresh_token", "refresh"),
    clientId: string("clientId", "client_id", "clientID"), clientSecret: string("clientSecret", "client_secret"),
    tokenEndpoint: string("tokenEndpoint", "token_endpoint", "tokenURL"), tokenType: string("tokenType", "token_type"),
    tokenEndpointAuthMethod: string("tokenEndpointAuthMethod", "token_endpoint_auth_method", "authMethod"),
    expiresAt: Number.isFinite(time) ? time : undefined, scope: string("scope"),
  };
}
function alreadyAuthorized(vault: McpVault, id: string) {
  const entry = vault.get(id);
  return !!(entry?.accessToken || entry?.refreshToken || Object.values(entry?.headers ?? {}).some(Boolean));
}
function collectSecrets(row: Row, secrets: Set<string>) {
  const pending: unknown[] = [row];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") {
      if (value) secrets.add(value);
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) pending.push(item);
      continue;
    }
    const record = object(value);
    for (const key of ["access", "accessToken", "access_token", "refresh", "refreshToken", "refresh_token", "clientSecret", "client_secret", "spare"]) {
      const secret = record[key];
      if (typeof secret === "string" && secret) secrets.add(secret);
    }
    for (const nested of [record.oauth, record.tokens, record.client, record.spare]) {
      if (nested && typeof nested === "object") pending.push(nested);
    }
  }
}
type Target = { id: string; url: string };
type Item = GatewayMcpImportResponse["items"][number];
type Source = { auth: McpOAuthCredentials; reason?: Item["status"] };
type Group = { target?: Target; sources: Source[]; reason?: Item["status"] };

function sourceReason(row: Row, auth: McpOAuthCredentials, now: number): Item["status"] | undefined {
  if (row.dead === true) return "dead";
  if (row.spare === true) return "spare";
  if (!auth.accessToken && !auth.refreshToken) return "missing_tokens";
  if (auth.refreshToken && !auth.tokenEndpoint) return "missing_client_config";
  if (auth.tokenEndpoint && !validEndpoint(auth.tokenEndpoint)) return "missing_client_config";
  if (!auth.refreshToken && auth.expiresAt !== undefined && auth.expiresAt <= now) return "expired";
}

export function importMcpAuth(configHome: string, services: Target[], vault: McpVault, input: GatewayMcpImportRequest,
  checkTargets?: (serviceIds: string[]) => void): GatewayMcpImportResponse {
  const req = GatewayMcpImportRequest.parse(input);
  const raw = readSignins(configHome);
  const root = object(raw);
  // A service name in a native map can itself be "entries" or "services".
  const wrapper = [root.signins, root.services, root.entries].find(value =>
    value && typeof value === "object" && typeof object(value).url !== "string");
  const rows = wrapper ?? (typeof root.url === "string" ? [root] : raw);
  const entries = Array.isArray(rows) ? rows.map(value => ["", value] as const) : Object.entries(object(rows));
  const result: GatewayMcpImportResponse = { importedCount: 0, skippedCount: 0, unmatchedCount: 0, skippedReasons: {}, items: [] };
  const secrets = new Set<string>();
  const now = Date.now();
  const groups: Group[] = [];
  const byId = new Map<string, Group>();
  for (const [key, value] of entries) {
    const row = object(value);
    const auth = credentials(row);
    collectSecrets(row, secrets);
    const url = normalized(row.url ?? row.serverUrl ?? row.server_url ?? object(row.oauth).url ?? key);
    const candidates = url ? services.filter(s => normalized(s.url) === url) : [];
    const resource = Object.hasOwn(row, "resource") ? row.resource : object(row.oauth).resource;
    const source = { auth, reason: sourceReason(row, auth, now) };
    const target = candidates[0];
    // The resource is a binding check on a unique URL match, never a tie-breaker.
    const reason = !target ? "unmatched_url" : candidates.length > 1 ? "ambiguous_target" :
      resource !== undefined && normalized(target.url, true) !== normalized(resource, true) ? "resource_mismatch" : undefined;
    if (reason) {
      groups.push({ sources: [source], reason: source.reason === "dead" || source.reason === "spare" ? source.reason : reason });
      continue;
    }
    const existing = byId.get(target.id);
    if (existing) existing.sources.push(source);
    else {
      const group = { target, sources: [source] };
      byId.set(target.id, group);
      groups.push(group);
    }
  }

  const selected = (id: string) => !req.serviceIds || req.serviceIds.includes(id);
  if (!req.dryRun) checkTargets?.([...byId.keys()].filter(selected));
  const countReason = (status: Item["status"]) => {
    result.skippedReasons[status] = (result.skippedReasons[status] ?? 0) + 1;
  };
  for (const { target, sources, reason } of groups) {
    const valid = sources.filter(s => !s.reason);
    const auth = valid.length === 1 ? valid[0].auth : sources.length === 1 ? sources[0].auth : {};
    const serviceId = target && !containsSyncCredential(target.id) &&
      ![...secrets].some(secret => target.id === secret || (secret.length >= 6 && target.id.includes(secret))) ? target.id : null;
    let status: Item["status"];
    if (reason) status = reason;
    else if (!target || !serviceId || !selected(serviceId)) status = "skipped";
    else if (valid.length > 1) status = "ambiguous_source";
    else if (!valid.length) {
      // A group with no eligible row has a deterministic diagnosis regardless of file order.
      const reasons = new Set(sources.map(s => s.reason));
      const priority = ["missing_client_config", "missing_tokens", "expired", "dead", "spare"] as const;
      status = priority.find(s => reasons.has(s)) ?? "skipped";
    } else {
      try {
        if (!req.overwrite && alreadyAuthorized(vault, serviceId)) status = "already_authorized";
        else if (req.dryRun) status = "would_import";
        else status = vault.importOAuth(serviceId, { ...auth, resource: target.url }, !!req.overwrite)
          ? "imported" : "already_authorized";
      } catch {
        if (req.dryRun) throw Error("MCP 授权库无法读取");
        status = "write_failed";
      }
    }
    // Count service outcomes once. Retain dead/spare source diagnostics even when a live row wins.
    for (const source of sources) {
      if (source.reason === "dead" || source.reason === "spare") countReason(source.reason);
    }
    if (status === "imported") result.importedCount++;
    else if (status !== "would_import") {
      result.skippedCount++;
      if (status !== "dead" && status !== "spare") countReason(status);
      if (status === "unmatched_url" || status === "resource_mismatch") result.unmatchedCount++;
    }
    const ttl = (auth.expiresAt ?? NaN) - now;
    result.items.push({ serviceId, matched: !!target, status, hasRefresh: !!auth.refreshToken,
      hasClientConfig: !!(auth.clientId && auth.tokenEndpoint),
      expiresBucket: Number.isNaN(ttl) ? "unknown" : ttl <= 0 ? "expired" : ttl < 3600000 ? "<1h" : ttl < 86400000 ? "<1d" : ">1d" });
  }
  return result;
}
