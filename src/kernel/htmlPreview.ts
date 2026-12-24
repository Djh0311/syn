import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { FILE_ERROR_CODES, MAX_RAW_PREVIEW_BYTES, parseFileReference } from "../shared/fileLinkProtocol";
import { httpError } from "./db";
import { inside, streamOpenMedia } from "./filePreview";
import { filesRoot } from "./projectFilesRoot";
import type { KernelContext } from "./modules/context";
import {
  collectNodeAllowedRoots,
  isIgnoredNodeFilePath,
  isSensitivePath,
  resolveNodeKbRoot as resolveKbRoot,
} from "./nodeFileLocator";

export const HTML_PREVIEW_TOKEN_TTL_MS = 15 * 60 * 1000;
export const MAX_HTML_PREVIEW_TOKENS = 500;

const MAX_MINT_BODY_BYTES = 64 * 1024;
const HTML_EXT_RE = /\.html?$/i;
const PREVIEW_PATH = /^\/api\/preview-html\/([0-9a-f]{48})(?:\/(.*))?$/;

const STATIC_ASSET_MIME_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "application/javascript; charset=utf-8",
  mjs: "application/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  txt: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  map: "application/json; charset=utf-8",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
};

const MintHtmlPreviewRequest = z.object({
  projectId: z.string().min(1).max(200).optional(),
  relPath: z.string().min(1).max(2048).optional(),
  kbRelPath: z.string().min(1).max(2048).optional(),
  absPath: z.string().min(1).max(4096).optional(),
  threadId: z.string().min(1).max(200).optional(),
});

interface HtmlPreviewGrant {
  rootReal: string;
  htmlDirReal: string;
  relPath: string;
  fileName: string;
  expiresAt: number;
}

export interface HtmlPreviewHandlerOptions {
  ttlMs?: number;
  maxTokens?: number;
  now?: () => number;
}

function assertSafeRelativePath(rel: string) {
  if (
    !rel ||
    rel.includes("\0") ||
    path.isAbsolute(rel) ||
    path.win32.isAbsolute(rel) ||
    rel.split(/[\\/]/).includes("..")
  ) {
    throw httpError(403, "Outside allowed directory");
  }
}

function hasIgnoredKbSegment(relPath: string): boolean {
  const parts = relPath.replace(/\\/g, "/").split("/");
  return parts.some(
    (seg) => !seg || seg === "." || seg === ".." || isIgnoredNodeFilePath(seg),
  );
}

function assertNoEscapingSymlinkAncestor(rootReal: string, candidatePath: string) {
  let ancestor = candidatePath;
  for (;;) {
    try {
      const resolved = fs.realpathSync(ancestor);
      if (!inside(rootReal, resolved)) {
        throw httpError(403, "Outside allowed directory");
      }
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        !inside(rootReal, ancestor) ||
        ancestor === rootReal ||
        (code !== "ENOENT" && code !== "ENOTDIR")
      ) {
        if ((error as { status?: number }).status === 403) throw error;
        throw httpError(403, "Outside allowed directory");
      }
      if (fs.lstatSync(ancestor, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw httpError(403, "Outside allowed directory");
      }
      ancestor = path.dirname(ancestor);
    }
  }
}

function openVerifiedFile(
  rootReal: string,
  relPath: string,
  opts: { requireHtml: boolean; extraRootReal?: string; dataDir: string; kbDir?: string | null },
) {
  assertSafeRelativePath(relPath);
  const candidate = path.join(rootReal, relPath);
  const sensitiveCtx = { dir: opts.dataDir, ...(opts.kbDir !== undefined ? { memory: { kbDir: opts.kbDir } } : {}) };
  const guard = (file: string) => {
    if (isSensitivePath(sensitiveCtx, file, rootReal) || isIgnoredNodeFilePath(path.relative(rootReal, file))) {
      throw Object.assign(httpError(403, "不能访问密钥、凭据或受保护资源"), { code: FILE_ERROR_CODES.SENSITIVE_PATH });
    }
  };
  guard(candidate);
  assertNoEscapingSymlinkAncestor(rootReal, candidate);

  let parentReal: string;
  try {
    parentReal = fs.realpathSync(path.dirname(candidate));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw httpError(404, "HTML file not found");
    }
    throw httpError(403, "Outside allowed directory");
  }
  if (!inside(rootReal, parentReal)) {
    throw httpError(403, "Outside allowed directory");
  }

  let targetReal: string;
  try {
    targetReal = fs.realpathSync(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw httpError(404, "HTML file not found");
    }
    throw httpError(403, "Outside allowed directory");
  }
  if (!inside(rootReal, targetReal)) {
    throw httpError(403, "Outside allowed directory");
  }
  guard(targetReal);
  if (opts.extraRootReal && !inside(opts.extraRootReal, targetReal)) {
    throw httpError(403, "Outside allowed directory");
  }

  if (opts.requireHtml) {
    if (!HTML_EXT_RE.test(relPath) || !HTML_EXT_RE.test(targetReal)) {
      throw httpError(403, "Only .html and .htm files are allowed");
    }
  } else {
    const segs = relPath.replace(/\\/g, "/").split("/");
    if (segs.some((seg) => seg === ".git" || seg === ".env" || seg.startsWith(".env."))) {
      throw httpError(403, "Forbidden resource path");
    }
  }

  const ext = path.extname(targetReal).slice(1).toLowerCase();
  const mimeType = opts.requireHtml ? "text/html; charset=utf-8" : STATIC_ASSET_MIME_TYPES[ext];
  if (!mimeType) {
    throw httpError(403, "Unsupported preview resource type");
  }

  const fd = fs.openSync(
    targetReal,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
  );
  let streaming = false;
  try {
    const st = fs.fstatSync(fd);
    const checked = fs.realpathSync(candidate);
    guard(checked);
    if (!inside(rootReal, checked) || (opts.extraRootReal && !inside(opts.extraRootReal, checked))) {
      throw httpError(403, "Outside allowed directory");
    }
    const same = fs.statSync(checked);
    if (same.ino !== st.ino || same.dev !== st.dev) {
      throw httpError(403, "File changed");
    }
    if (!st.isFile()) {
      throw httpError(400, "Expected regular file");
    }
    if (!opts.requireHtml && (mimeType.startsWith("video/") || mimeType.startsWith("audio/"))) {
      streaming = true;
      return { targetReal: checked, media: { fd, st, absPath: checked } };
    }
    if (st.size > MAX_RAW_PREVIEW_BYTES) {
      throw httpError(413, "File exceeds 32 MiB");
    }
    const buf = Buffer.alloc(st.size);
    let read = 0;
    while (read < st.size) {
      const n = fs.readSync(fd, buf, read, st.size - read, read);
      if (!n) break;
      read += n;
    }
    return { bytes: buf.subarray(0, read), targetReal: checked, mimeType };
  } finally {
    if (!streaming) fs.closeSync(fd);
  }
}

function buildHtmlPreviewCsp(req: http.IncomingMessage, token: string): string {
  const rawHost = req.headers.host;
  const host = typeof rawHost === "string" && /^[\w.\-[\]:]+$/.test(rawHost) ? rawHost : undefined;
  const tokenOrigins = host
    ? `http://${host}/api/preview-html/${token}/ https://${host}/api/preview-html/${token}/`
    : "";
  const allowedSrc = tokenOrigins ? `data: blob: ${tokenOrigins}` : "data: blob:";
  // Deliberately omit `allow-same-origin` so previewed HTML runs in an opaque origin,
  // blocking access to Kernel Origin storage/APIs while still loading same-token local assets.
  return [
    "sandbox allow-scripts allow-forms allow-popups",
    `default-src ${allowedSrc}`,
    `style-src 'unsafe-inline' ${allowedSrc}`,
    `script-src 'unsafe-inline' ${allowedSrc}`,
    `img-src ${allowedSrc}`,
    `media-src ${allowedSrc}`,
    `font-src ${allowedSrc}`,
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function collectWhitelistedRoots(ctx: KernelContext): string[] {
  return collectNodeAllowedRoots(ctx, true, false);
}

function isAbsPathInsideRoot(rootReal: string, absCandidate: string): { inTree: boolean; relPath?: string } {
  let ancestor = absCandidate;
  let resolvedAncestor: string;
  for (;;) {
    try {
      resolvedAncestor = fs.realpathSync(ancestor);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (ancestor === path.dirname(ancestor) || (code !== "ENOENT" && code !== "ENOTDIR")) {
        return { inTree: false };
      }
      if (fs.lstatSync(ancestor, { throwIfNoEntry: false })?.isSymbolicLink()) {
        return { inTree: false };
      }
      ancestor = path.dirname(ancestor);
    }
  }
  if (!inside(rootReal, resolvedAncestor)) {
    return { inTree: false };
  }
  if (ancestor === absCandidate) {
    const relPath = path.relative(rootReal, resolvedAncestor);
    return relPath ? { inTree: true, relPath } : { inTree: true };
  }
  return { inTree: true };
}

function resolveMintTarget(ctx: KernelContext, input: z.infer<typeof MintHtmlPreviewRequest>) {
  if (input.kbRelPath) {
    const kbRoot = resolveKbRoot(ctx);
    if (!kbRoot) {
      throw httpError(404, "Knowledge base directory not found");
    }
    if (hasIgnoredKbSegment(input.kbRelPath)) {
      throw httpError(403, "Outside allowed directory");
    }
    const { targetReal } = openVerifiedFile(kbRoot, input.kbRelPath, {
      requireHtml: true,
      dataDir: ctx.dir,
      kbDir: ctx.memory?.kbDir,
    });
    return {
      rootReal: kbRoot,
      htmlDirReal: fs.realpathSync(path.dirname(targetReal)),
      relPath: path.relative(kbRoot, targetReal).split(path.sep).join("/"),
      fileName: path.basename(targetReal),
    };
  }

  if (input.relPath) {
    if (!input.projectId) {
      throw httpError(400, "projectId is required");
    }
    const rootReal = filesRoot(ctx, input.projectId, input.threadId ?? null, input.relPath);
    const { targetReal } = openVerifiedFile(rootReal, input.relPath, {
      requireHtml: true,
      dataDir: ctx.dir,
      kbDir: ctx.memory?.kbDir,
    });
    return {
      rootReal,
      htmlDirReal: fs.realpathSync(path.dirname(targetReal)),
      relPath: path.relative(rootReal, targetReal).split(path.sep).join("/"),
      fileName: path.basename(targetReal),
    };
  }

  if (input.absPath) {
    const parsedRef = parseFileReference(input.absPath);
    const raw = (parsedRef?.file ?? input.absPath).trim();
    if (!raw || raw.includes("\0") || raw.split(/[\\/]/).includes("..")) {
      throw httpError(403, "Outside allowed directory");
    }
    const expanded = raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
    if (isSensitivePath(ctx, expanded)) throw Object.assign(httpError(403, "不能访问密钥、凭据或内核数据目录"), { code: FILE_ERROR_CODES.SENSITIVE_PATH });
    if ((path.win32.isAbsolute(expanded) && !path.isAbsolute(expanded)) || !path.isAbsolute(expanded)) {
      throw httpError(403, "Outside allowed directory");
    }

    const candidateRoots: string[] = [];
    if (input.projectId) {
      try {
        candidateRoots.push(filesRoot(ctx, input.projectId, input.threadId ?? null));
      } catch {
        /* Fallback to registered node roots. */
      }
    }
    for (const root of collectWhitelistedRoots(ctx)) {
      if (!candidateRoots.includes(root)) candidateRoots.push(root);
    }

    let missingInAllowedTree = false;
    for (const rootReal of candidateRoots) {
      const check = isAbsPathInsideRoot(rootReal, expanded);
      if (!check.inTree) continue;
      if (!check.relPath) {
        missingInAllowedTree = true;
        continue;
      }
      const { targetReal } = openVerifiedFile(rootReal, check.relPath, {
        requireHtml: true,
        dataDir: ctx.dir,
        kbDir: ctx.memory?.kbDir,
      });
      return {
        rootReal,
        htmlDirReal: fs.realpathSync(path.dirname(targetReal)),
        relPath: path.relative(rootReal, targetReal).split(path.sep).join("/"),
        fileName: path.basename(targetReal),
      };
    }

    if (missingInAllowedTree && HTML_EXT_RE.test(expanded)) {
      throw httpError(404, "HTML file not found");
    }
    throw httpError(403, "Outside allowed directory");
  }

  throw httpError(400, "Missing HTML file path");
}

async function readMintJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_MINT_BODY_BYTES) throw httpError(413, "Request too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw httpError(400, "Invalid JSON");
  }
}

function decodeSubresourceRelPath(rawSubpath: string): string {
  const segments = rawSubpath.split("/");
  const decoded: string[] = [];
  for (const seg of segments) {
    let part: string;
    try {
      part = decodeURIComponent(seg);
    } catch {
      throw httpError(400, "Invalid path");
    }
    if (
      !part ||
      part === "." ||
      part === ".." ||
      part.includes("\0") ||
      part.includes("/") ||
      part.includes("\\") ||
      part.includes(":")
    ) {
      throw httpError(403, "Outside preview directory");
    }
    decoded.push(part);
  }
  if (!decoded.length) {
    throw httpError(403, "Outside preview directory");
  }
  return decoded.join("/");
}

export function createHtmlPreviewHandler(ctx: KernelContext, options: HtmlPreviewHandlerOptions = {}) {
  const ttlMs = options.ttlMs ?? HTML_PREVIEW_TOKEN_TTL_MS;
  const maxTokens = options.maxTokens ?? MAX_HTML_PREVIEW_TOKENS;
  const now = options.now ?? (() => Date.now());
  const tokens = new Map<string, HtmlPreviewGrant>();

  function pruneExpired(currentNow: number) {
    for (const [token, grant] of tokens) {
      if (grant.expiresAt <= currentNow) {
        tokens.delete(token);
      }
    }
  }

  function storeGrant(grant: HtmlPreviewGrant): string {
    const currentNow = now();
    pruneExpired(currentNow);
    while (tokens.size >= maxTokens) {
      const oldest = tokens.keys().next().value;
      if (oldest === undefined) break;
      tokens.delete(oldest);
    }
    const token = randomBytes(24).toString("hex");
    tokens.set(token, grant);
    return token;
  }

  async function handleMint(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.method !== "POST") {
      throw httpError(405, "Method not allowed");
    }
    const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
    const initialAuth = ctx.config.authStore.authenticate(bearer);
    if (!initialAuth) throw httpError(401, "Unauthorized");

    const rawBody = await readMintJsonBody(req);
    const auth = ctx.config.authStore.authenticate(bearer);
    if (!auth) throw httpError(401, "Revoked");
    if (ctx.closing) throw httpError(503, "Kernel shutting down");

    const parsed = MintHtmlPreviewRequest.parse(rawBody);
    const resolved = resolveMintTarget(ctx, parsed);
    const expiresAt = now() + ttlMs;
    const token = storeGrant({ ...resolved, expiresAt });

    res.setHeader("Cache-Control", "no-store");
    return {
      token,
      path: `/api/preview-html/${token}/`,
      expiresAt,
      fileName: resolved.fileName,
    };
  }

  function readGrant(pathname: string) {
    const match = PREVIEW_PATH.exec(pathname);
    const token = match?.[1] ?? "";
    const grant = tokens.get(token);
    if (!grant || grant.expiresAt <= now()) {
      tokens.delete(token);
      throw httpError(403, "Invalid or expired preview token");
    }
    return { token, subpath: match?.[2], grant };
  }

  // Only recognize the browser transport here. handleServe checks the grant and
  // reports expiry itself. A system browser never needs the desktop bearer.
  function isBrowserPreview(req: http.IncomingMessage) {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    const { host, origin, "sec-fetch-site": site } = req.headers;
    if (!host || (origin !== undefined && origin !== "http://" + host && origin !== "https://" + host)) return false;
    if (site !== undefined && site !== "none" && site !== "same-origin") return false;
    return PREVIEW_PATH.test(req.url?.split("?")[0] ?? "");
  }

  async function handleServe(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawPathname: string,
    rawQuery: string,
  ) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      throw httpError(405, "Method not allowed");
    }
    if (ctx.closing) throw httpError(503, "Kernel shutting down");

    const { token, subpath, grant } = readGrant(rawPathname);

    if (rawPathname === `/api/preview-html/${token}`) {
      res.writeHead(302, {
        location: `/api/preview-html/${token}/${rawQuery}`,
        "cache-control": "no-store",
      });
      res.end();
      return undefined;
    }

    let served: ReturnType<typeof openVerifiedFile>;
    if (!subpath) {
      served = openVerifiedFile(grant.rootReal, grant.relPath, {
        requireHtml: true,
        dataDir: ctx.dir,
        kbDir: ctx.memory?.kbDir,
      });
    } else {
      const relSubpath = decodeSubresourceRelPath(subpath);
      const htmlDirCurrent = fs.realpathSync(grant.htmlDirReal);
      if (!inside(grant.rootReal, htmlDirCurrent)) {
        throw httpError(403, "Outside allowed directory");
      }
      served = openVerifiedFile(htmlDirCurrent, relSubpath, {
        requireHtml: false,
        dataDir: ctx.dir,
        kbDir: ctx.memory?.kbDir,
        extraRootReal: grant.rootReal,
      });
    }

    if (served.media) return streamOpenMedia(served.media, req.headers.range, res);
    const isHtmlResponse = served.mimeType.startsWith("text/html");
    const isSvgResponse = served.mimeType === "image/svg+xml";
    const csp = isHtmlResponse
      ? buildHtmlPreviewCsp(req, token)
      : isSvgResponse
        ? "sandbox; default-src 'none'"
        : undefined;
    res.writeHead(200, {
      "content-type": served.mimeType,
      "content-length": served.bytes.length,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      ...(csp ? { "content-security-policy": csp } : {}),
    });
    res.end(req.method === "HEAD" ? undefined : served.bytes);
    return undefined;
  }

  function tryHandle(req: http.IncomingMessage, res: http.ServerResponse): Promise<unknown> | null {
    const rawUrl = req.url ?? "/";
    const qIdx = rawUrl.indexOf("?");
    const rawPathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    const rawQuery = qIdx >= 0 ? rawUrl.slice(qIdx) : "";
    if (rawPathname === "/api/preview-html/mint") {
      return handleMint(req, res);
    }
    if (rawPathname === "/api/preview-html" || rawPathname.startsWith("/api/preview-html/")) {
      return handleServe(req, res, rawPathname, rawQuery);
    }
    return null;
  }

  function dispose() {
    tokens.clear();
  }

  return {
    tryHandle,
    isBrowserPreview,
    dispose,
    tokenCount: () => tokens.size,
  };
}
