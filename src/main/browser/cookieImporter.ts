import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  BROWSER_COOKIE_AUDIT_MAX_BYTES,
  BROWSER_COOKIE_AUDIT_MAX_ENTRIES,
  BrowserCookieImportRequestSchema,
  buildBrowserSpacePartition,
  type BrowserCookieImportRequest,
  type BrowserCookieImportResult,
  type BrowserCookieItem,
  type BrowserSpace,
} from "../../shared/contracts/browser";
import {
  checkBrowserCookieDomainPolicy,
  checkBrowserUrlPolicy,
  isCookieDomainMatchForHost,
} from "../../shared/browserBlacklist";

export interface CookieSetDetails {
  url: string;
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "unspecified" | "no_restriction" | "lax" | "strict";
  expirationDate?: number;
}

export interface CookieSessionAdapter {
  set(details: CookieSetDetails): Promise<void>;
}

export interface CookieAuditEntry {
  at: string;
  spaceId: string;
  domain: string;
  imported: number;
  skipped: number;
  source: "extension" | "paste";
  ok: boolean;
  blockedReason?: string;
}

export interface CookieBridgeServerHandle {
  port: number;
  url: string;
  token: string;
  stop: () => Promise<void>;
}

const DEFAULT_DATA_DIR = join(homedir(), ".syn-v2");
const MAX_BRIDGE_BODY_BYTES = 1024 * 1024;

function normalizeSameSite(
  raw: unknown,
): "unspecified" | "no_restriction" | "lax" | "strict" | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "none" || v === "no_restriction") return "no_restriction";
  if (v === "lax") return "lax";
  if (v === "strict") return "strict";
  if (v === "unspecified") return "unspecified";
  return undefined;
}

export function parsePastedCookies(rawInput: string, targetUrl: string): BrowserCookieItem[] {
  const trimmed = rawInput.trim();
  if (!trimmed) return [];

  const parsedTarget = new URL(targetUrl);
  const defaultDomain = parsedTarget.hostname.toLowerCase();
  const defaultSecure = parsedTarget.protocol === "https:";

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const json = JSON.parse(trimmed) as unknown;
    const rawList = Array.isArray(json)
      ? json
      : json && typeof json === "object" && Array.isArray((json as { cookies?: unknown }).cookies)
        ? (json as { cookies: unknown[] }).cookies
        : [];

    const out: BrowserCookieItem[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === "string" ? rec.name.trim() : "";
      if (!name) continue;
      const value = typeof rec.value === "string" ? rec.value : String(rec.value ?? "");
      const domain =
        typeof rec.domain === "string" && rec.domain.trim()
          ? rec.domain.trim()
          : defaultDomain;
      const sameSite = normalizeSameSite(rec.sameSite);
      out.push({
        name,
        value,
        domain,
        path: typeof rec.path === "string" && rec.path ? rec.path : "/",
        secure: typeof rec.secure === "boolean" ? rec.secure : defaultSecure,
        httpOnly: typeof rec.httpOnly === "boolean" ? rec.httpOnly : undefined,
        ...(sameSite ? { sameSite } : {}),
        ...(typeof rec.expirationDate === "number" && Number.isFinite(rec.expirationDate)
          ? { expirationDate: rec.expirationDate }
          : {}),
      });
    }
    return out;
  }

  const headerBody = trimmed.replace(/^cookie\s*:\s*/i, "");
  const out: BrowserCookieItem[] = [];
  for (const part of headerBody.split(";")) {
    const segment = part.trim();
    if (!segment) continue;
    const eqIdx = segment.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = segment.slice(0, eqIdx).trim();
    const value = segment.slice(eqIdx + 1).trim();
    if (!name) continue;
    out.push({
      name,
      value,
      domain: defaultDomain,
      path: "/",
      secure: defaultSecure,
    });
  }
  return out;
}

export function cookieAuditPath(dataDir = DEFAULT_DATA_DIR): string {
  return join(dataDir, "browser", "cookie-audit.json");
}

export async function readCookieAuditLog(dataDir = DEFAULT_DATA_DIR): Promise<CookieAuditEntry[]> {
  const filePath = cookieAuditPath(dataDir);
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as CookieAuditEntry[]) : [];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    return [];
  }
}

export async function appendCookieAuditEntry(
  dataDir: string,
  entry: CookieAuditEntry,
): Promise<void> {
  const filePath = cookieAuditPath(dataDir);
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const existing = await readCookieAuditLog(dataDir);
  const next = [...existing, entry];

  while (next.length > BROWSER_COOKIE_AUDIT_MAX_ENTRIES) {
    next.shift();
  }

  let serialized = JSON.stringify(next, null, 2);
  while (
    Buffer.byteLength(serialized, "utf8") > BROWSER_COOKIE_AUDIT_MAX_BYTES &&
    next.length > 1
  ) {
    next.shift();
    serialized = JSON.stringify(next, null, 2);
  }

  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, serialized, { mode: 0o600, flag: "wx" });
    await rename(tmp, filePath);
  } finally {
    await unlink(tmp).catch((err) => {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.warn("[browser-cookie] failed to remove temp audit file:", err);
      }
    });
  }
}

export async function resolveElectronCookieSession(spaceId: string): Promise<CookieSessionAdapter> {
  const electron = await import("electron");
  const partition = buildBrowserSpacePartition(spaceId);
  const ses = electron.session.fromPartition(partition);
  return {
    set: (details) => ses.cookies.set(details),
  };
}

export async function importCookiesForSpace(
  rawRequest: BrowserCookieImportRequest,
  opts: {
    dataDir?: string;
    getSessionCookies?: (spaceId: string) => Promise<CookieSessionAdapter>;
  } = {},
): Promise<BrowserCookieImportResult> {
  const parsedReq = BrowserCookieImportRequestSchema.safeParse(rawRequest);
  if (!parsedReq.success) {
    return {
      ok: false,
      spaceId: typeof rawRequest?.spaceId === "string" ? rawRequest.spaceId : "",
      domain: "",
      imported: 0,
      skipped: Array.isArray(rawRequest?.cookies) ? rawRequest.cookies.length : 0,
      error: "Cookie 导入请求格式无效",
    };
  }

  const req = parsedReq.data;
  const source = req.source ?? "paste";
  const dataDir = opts.dataDir ?? DEFAULT_DATA_DIR;
  const urlPolicy = checkBrowserUrlPolicy(req.url);

  let targetUrl: URL;
  try {
    targetUrl = new URL(req.url);
  } catch {
    return {
      ok: false,
      spaceId: req.spaceId,
      domain: "",
      imported: 0,
      skipped: req.cookies.length,
      blockedReason: "forbidden_protocol",
      error: "目标站点 URL 无效",
    };
  }

  const targetHost = targetUrl.hostname.toLowerCase();
  if (!urlPolicy.allowed || !["http:", "https:"].includes(targetUrl.protocol)) {
    const blockedReason = urlPolicy.reason ?? "forbidden_protocol";
    await appendCookieAuditEntry(dataDir, {
      at: new Date().toISOString(),
      spaceId: req.spaceId,
      domain: targetHost,
      imported: 0,
      skipped: req.cookies.length,
      source,
      ok: false,
      blockedReason,
    });
    return {
      ok: false,
      spaceId: req.spaceId,
      domain: targetHost,
      imported: 0,
      skipped: req.cookies.length,
      blockedReason,
      error: urlPolicy.detail ?? "目标站点被安全策略拦截",
    };
  }

  const getSessionCookies = opts.getSessionCookies ?? resolveElectronCookieSession;
  const cookieApi = await getSessionCookies(req.spaceId);

  let imported = 0;
  let skipped = 0;
  let firstBlockedReason: string | undefined;

  for (const item of req.cookies) {
    const domainCheck = checkBrowserCookieDomainPolicy(item.domain, targetUrl.href);
    if (!domainCheck.allowed) {
      skipped += 1;
      firstBlockedReason ??= domainCheck.reason;
      continue;
    }

    if (!isCookieDomainMatchForHost(item.domain, targetHost)) {
      skipped += 1;
      continue;
    }

    const isHostOnlyPrefix = item.name.startsWith("__Host-");
    const isSecurePrefix = isHostOnlyPrefix || item.name.startsWith("__Secure-");
    const cookiePath = isHostOnlyPrefix ? "/" : item.path || "/";
    const secure = isSecurePrefix ? true : item.secure ?? targetUrl.protocol === "https:";
    const cleanHost = item.domain.trim().replace(/^\.+/, "");
    const cookieUrl = `${secure ? "https:" : targetUrl.protocol}//${targetHost}${cookiePath}`;

    const details: CookieSetDetails = {
      url: cookieUrl,
      name: item.name,
      value: item.value,
      path: cookiePath,
      secure,
      ...(item.httpOnly !== undefined ? { httpOnly: item.httpOnly } : {}),
      ...(item.sameSite ? { sameSite: item.sameSite } : {}),
      ...(item.expirationDate !== undefined ? { expirationDate: item.expirationDate } : {}),
      ...(!isHostOnlyPrefix && (item.domain.startsWith(".") || cleanHost !== targetHost)
        ? { domain: item.domain }
        : {}),
    };

    try {
      await cookieApi.set(details);
      imported += 1;
    } catch {
      skipped += 1;
    }
  }

  const ok = imported > 0 || (req.cookies.length === 0 && !firstBlockedReason);
  const blockedReason = imported === 0 && firstBlockedReason ? firstBlockedReason : undefined;

  await appendCookieAuditEntry(dataDir, {
    at: new Date().toISOString(),
    spaceId: req.spaceId,
    domain: targetHost,
    imported,
    skipped,
    source,
    ok,
    ...(blockedReason ? { blockedReason } : {}),
  });

  return {
    ok,
    spaceId: req.spaceId,
    domain: targetHost,
    imported,
    skipped,
    ...(blockedReason ? { blockedReason } : {}),
    ...(!ok && blockedReason
      ? { error: `Cookie 被安全策略拒绝（${blockedReason}）` }
      : !ok
        ? { error: "未匹配到可导入的同站 Cookie" }
        : {}),
  };
}

function isAllowedBridgeOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  return (
    /^chrome-extension:\/\/[a-z0-9]{16,64}$/i.test(origin) ||
    /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i.test(origin)
  );
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  origin?: string,
): void {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };
  if (isAllowedBridgeOrigin(origin) && origin) {
    headers["access-control-allow-origin"] = origin;
    headers["access-control-allow-headers"] = "authorization, content-type";
    headers["access-control-allow-methods"] = "GET, POST, OPTIONS";
    headers["vary"] = "Origin";
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function verifyBearer(req: IncomingMessage, expectedToken: string): boolean {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) return false;
  const actual = Buffer.from(authHeader.slice(7).trim(), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BRIDGE_BODY_BYTES) throw new Error("Payload too large");
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function startCookieBridgeServer(opts: {
  getSpaces: () => BrowserSpace[];
  importCookies: (req: BrowserCookieImportRequest) => Promise<BrowserCookieImportResult>;
  token?: string;
}): Promise<CookieBridgeServerHandle> {
  const token = opts.token || randomBytes(24).toString("hex");
  const server: Server = createServer(async (req, res) => {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (req.method === "OPTIONS") {
      if (origin && !isAllowedBridgeOrigin(origin)) {
        res.writeHead(403);
        res.end();
        return;
      }
      sendJson(res, 204, {}, origin);
      return;
    }

    if (origin && !isAllowedBridgeOrigin(origin)) {
      sendJson(res, 403, { ok: false, error: "Forbidden origin" });
      return;
    }

    if (!verifyBearer(req, token)) {
      sendJson(res, 401, { ok: false, error: "Unauthorized" }, origin);
      return;
    }

    const reqPath = (req.url || "/").split("?")[0];
    if (req.method === "GET" && (reqPath === "/health" || reqPath === "/spaces")) {
      sendJson(
        res,
        200,
        {
          ok: true,
          spaces: opts.getSpaces().map((s) => ({ spaceId: s.spaceId, name: s.name })),
        },
        origin,
      );
      return;
    }

    if (req.method === "POST" && (reqPath === "/import" || reqPath === "/import-cookies")) {
      try {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const spaceId = typeof body.spaceId === "string" ? body.spaceId.trim() : "";
        if (!spaceId) {
          sendJson(
            res,
            400,
            { ok: false, error: "MISSING_SPACE_ID: 缺少有效的 spaceId，禁止静默回退默认工作区" },
            origin,
          );
          return;
        }
        if (!opts.getSpaces().some((s) => s.spaceId === spaceId)) {
          sendJson(
            res,
            400,
            { ok: false, spaceId, error: `UNKNOWN_SPACE: 工作区不存在 (${spaceId})` },
            origin,
          );
          return;
        }
        const result = await opts.importCookies({
          spaceId,
          url: typeof body.url === "string" ? body.url : "",
          cookies: Array.isArray(body.cookies) ? (body.cookies as BrowserCookieItem[]) : [],
          source: "extension",
        });
        const status = result.ok ? 200 : result.blockedReason ? 403 : 400;
        sendJson(res, status, result, origin);
      } catch (err) {
        sendJson(
          res,
          400,
          { ok: false, error: err instanceof Error ? err.message : "Invalid request" },
          origin,
        );
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: "Not found" }, origin);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    token,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
