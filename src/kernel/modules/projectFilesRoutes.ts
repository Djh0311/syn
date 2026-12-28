import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ServerResponse } from "node:http";
import { ProjectFileMutateRequest } from "../../shared/contracts/projectFiles";
import { FILE_ERROR_CODES, ResolveFilesRequest, isMediaStreamPath, type FileAccessScope } from "../../shared/fileLinkProtocol";
import type * as P from "../../shared/protocol";
import { httpError } from "../db";
import { resolveThreadFiles } from "../fileLinkCrossResolve";
import {
  listProjectFiles,
  readProjectFile,
  readProjectFileDiff,
  signMediaToken,
  streamOpenMedia,
  streamProjectMediaFile,
  verifyMediaToken,
} from "../filePreview";
import { readFileChunk, readNodeFileChunk } from "../fileTransfer";
import { compressFileResponse } from "../fileCompression";
import { isSensitivePath, collectNodeAllowedRoots, openNodeFile, readNodeFilePreview, readNodeFileRaw, resolveNodeFileCandidates, warmWslRootsForPaths } from "../nodeFileLocator";
import { mutateProjectFile } from "../projectFileOps";
import { searchProjectFilesAsync } from "../projectFileSearch";
import { filesRoot } from "../projectFilesRoot";
import type { DomainRequest, KernelContext } from "./context";

export function tagFileRouteError(err: unknown): never {
  if (err && typeof err === "object") {
    const rec = err as { status?: number; statusCode?: number; code?: string; message?: string };
    const mapped: Record<string, number> = {
      [FILE_ERROR_CODES.SENSITIVE_PATH]: 403, [FILE_ERROR_CODES.OUTSIDE_SCOPE]: 403,
      [FILE_ERROR_CODES.NOT_FOUND]: 404, [FILE_ERROR_CODES.WORKTREE_UNAVAILABLE]: 409,
      [FILE_ERROR_CODES.CROSS_NODE_MISMATCH]: 409,
    };
    if (rec.code && mapped[rec.code]) rec.status = rec.statusCode = mapped[rec.code];
    const status = rec.status ?? rec.statusCode;
    if (!rec.code) {
      if (status === 403) rec.code = FILE_ERROR_CODES.OUTSIDE_SCOPE;
      else if (status === 404) rec.code = FILE_ERROR_CODES.NOT_FOUND;
      else if (status === 409) rec.code = FILE_ERROR_CODES.WORKTREE_UNAVAILABLE;
    } else if (["ENOENT", "ENOTDIR"].includes(rec.code) && !status) {
      throw Object.assign(httpError(404, "未找到原文件"), { code: FILE_ERROR_CODES.NOT_FOUND });
    } else if (["EACCES", "EPERM", "ELOOP"].includes(rec.code) && !status) {
      throw Object.assign(httpError(403, "文件权限受限或路径包含无效符号链接"), { code: FILE_ERROR_CODES.SENSITIVE_PATH });
    }
  }
  throw err;
}

function safeFilesRoot(ctx: KernelContext, projectId: string, threadId: string | null, relPath?: string | null) {
  try {
    const root = filesRoot(ctx, projectId, threadId, relPath);
    guardFilePath(ctx, root, relPath ?? "");
    return root;
  } catch (err) {
    tagFileRouteError(err);
  }
}

function guardFilePath(ctx: KernelContext, root: string, file: string) {
  if (isSensitivePath(ctx, path.resolve(root, file), root, { projectScoped: true })) {
    throw Object.assign(httpError(403, "不能访问密钥、凭据或内核数据目录"), { code: FILE_ERROR_CODES.SENSITIVE_PATH });
  }
}

export function isNodeFilesMediaPath(pathname: string) {
  return pathname === "/api/fs/files/media";
}

export function isReadOnlyFileResolvePath(pathname: string) {
  return pathname === "/api/fs/files/resolve" || /^\/api\/projects\/[^/]+\/files\/resolve$/.test(pathname);
}

const mediaSecrets = new WeakMap<KernelContext, string>();
const inFlightSearches = new WeakMap<KernelContext, Map<string, AbortController>>();

function getSearchControllers(ctx: KernelContext): Map<string, AbortController> {
  let map = inFlightSearches.get(ctx);
  if (!map) {
    map = new Map();
    inFlightSearches.set(ctx, map);
  }
  return map;
}

function mediaSecret(ctx: KernelContext) {
  let secret = mediaSecrets.get(ctx);
  if (!secret) {
    secret = randomBytes(32).toString("hex");
    mediaSecrets.set(ctx, secret);
  }
  return secret;
}

export function verifiedProjectMedia(ctx: KernelContext, projectId: string, url: URL) {
  const relPath = url.searchParams.get("path") ?? "";
  const threadId = url.searchParams.get("threadId") ?? undefined;
  const token = url.searchParams.get("t") ?? "";
  if (
    threadId === "" ||
    ["path", "threadId", "t"].some((key) => url.searchParams.getAll(key).length > 1) ||
    !isMediaStreamPath(relPath) ||
    !token
  ) {
    throw Object.assign(httpError(403, "Invalid media token"), { code: FILE_ERROR_CODES.OUTSIDE_SCOPE });
  }
  let root: string;
  try {
    root = filesRoot(ctx, projectId, threadId ?? null, relPath);
  } catch (err) {
    void err;
    throw Object.assign(httpError(403, "Invalid media token"), { code: FILE_ERROR_CODES.OUTSIDE_SCOPE });
  }
  if (!verifyMediaToken(mediaSecret(ctx), token, { projectId, relPath, threadId, root })) {
    throw Object.assign(httpError(403, "Invalid media token"), { code: FILE_ERROR_CODES.OUTSIDE_SCOPE });
  }
  guardFilePath(ctx, root, relPath);
  return { root, relPath };
}

export function verifiedNodeMedia(ctx: KernelContext, url: URL) {
  const { scope, nodePath } = nodeFileQuery(url), token = url.searchParams.get("t") ?? "";
  if (isSensitivePath(ctx, nodePath)) throw Object.assign(httpError(403, "不能访问密钥、凭据或内核数据目录"), { code: FILE_ERROR_CODES.SENSITIVE_PATH });
  if (!token || !isMediaStreamPath(nodePath)) throw Object.assign(httpError(403, "媒体访问凭证无效"), { code: FILE_ERROR_CODES.OUTSIDE_SCOPE });
  const opened = openNodeFile(ctx, { scope, path: nodePath });
  if (!verifyMediaToken(mediaSecret(ctx), token, { projectId: ctx.machine.machineId, relPath: opened.absPath, root: opened.root, scope })) {
    fs.closeSync(opened.fd);
    throw Object.assign(httpError(403, "媒体访问凭证无效或已过期"), { code: FILE_ERROR_CODES.OUTSIDE_SCOPE });
  }
  return opened;
}

export async function serveProjectMedia(
  ctx: KernelContext,
  projectId: string,
  url: URL,
  range: string | undefined,
  res: ServerResponse,
) {
  const { root, relPath } = verifiedProjectMedia(ctx, projectId, url);
  await streamProjectMediaFile(root, relPath, range, res, ctx.dir);
}

export async function handleProjectFilesRoute(
  ctx: KernelContext,
  req: DomainRequest,
  project: P.ProjectRecord,
): Promise<any> {
  const { id, sub, url, method, data, res } = req;
  if (method === "POST" && sub === "resolve") {
    const parsed = ResolveFilesRequest.parse(data);
    try {
      return await resolveThreadFiles(ctx, project.projectId, parsed);
    } catch (err) {
      tagFileRouteError(err);
    }
  }
  if (method === "POST" && sub === "mutate") {
    const parsed = ProjectFileMutateRequest.parse(data);
    const root = safeFilesRoot(ctx, project.projectId, parsed.threadId ?? null);
    if (parsed.op === "paste") {
      await warmWslRootsForPaths(parsed.sourceAbsPaths);
    }
    return mutateProjectFile(root, parsed, {
      dataDir: ctx.dir,
      kbDir: ctx.memory?.kbDir,
      allowedSourceRoots: collectNodeAllowedRoots(
        ctx,
        true,
        true,
        parsed.op === "paste" ? parsed.sourceAbsPaths : undefined,
      ),
    });
  }
  if (method === "GET" && sub === "list") {
    try {
      return listProjectFiles(
        safeFilesRoot(ctx, project.projectId, url.searchParams.get("threadId"), url.searchParams.get("dir")),
        url.searchParams.get("dir") ?? "",
        ctx.dir,
      );
    } catch (err) {
      tagFileRouteError(err);
    }
  }
  if (method === "GET" && sub === "search") {
    const rawLimit = url.searchParams.get("limit");
    let limit: number | undefined;
    if (rawLimit !== null && rawLimit.trim() !== "") {
      limit = Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1) throw httpError(400, "Invalid limit");
    }
    const threadId = url.searchParams.get("threadId");
    const root = safeFilesRoot(ctx, project.projectId, threadId);
    const headerSearchId = req.headers["x-syn-search-id"];
    const clientSearchId = (url.searchParams.get("clientSearchId") ?? (typeof headerSearchId === "string" ? headerSearchId : "")).trim();
    const q = url.searchParams.get("q") ?? "";
    if (!clientSearchId) {
      return await searchProjectFilesAsync(root, q, limit, ctx.dir, { signal: req.signal });
    }
    const searchKey = `${project.projectId}:${threadId ?? ""}:${clientSearchId}`;
    const controllers = getSearchControllers(ctx);
    controllers.get(searchKey)?.abort(Object.assign(new Error("Superseded by newer search"), { name: "AbortError", code: "ABORT_ERR" }));
    const controller = new AbortController();
    controllers.set(searchKey, controller);
    const combinedSignal = req.signal ? AbortSignal.any([req.signal, controller.signal]) : controller.signal;
    try {
      return await searchProjectFilesAsync(root, q, limit, ctx.dir, { signal: combinedSignal });
    } finally {
      if (controllers.get(searchKey) === controller) {
        controllers.delete(searchKey);
      }
    }
  }
  if (method === "GET" && sub === "diff") {
    try {
      return readProjectFileDiff(
        safeFilesRoot(ctx, project.projectId, url.searchParams.get("threadId"), url.searchParams.get("path")),
        url.searchParams.get("path") ?? "",
        ctx.dir,
      );
    } catch (err) {
      tagFileRouteError(err);
    }
  }
  if (method === "GET" && (sub === "preview" || sub === "raw")) {
    const root = safeFilesRoot(ctx, project.projectId, url.searchParams.get("threadId"), url.searchParams.get("path"));
    if (sub === "raw" && url.searchParams.has("offset")) {
      const { bytes } = readFileChunk(
        root,
        url.searchParams.get("path") ?? "",
        Number(url.searchParams.get("offset")?.trim() || NaN),
        url.searchParams.get("version"),
        ctx.dir,
      );
      const transfer = await compressFileResponse(bytes, url.searchParams.get("path") ?? "", "application/octet-stream", req.headers["accept-encoding"]);
      res!
        .writeHead(200, {
          ...transfer.headers,
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        })
        .end(transfer.body);
      return;
    }
    let bytes: Buffer;
    let preview: ReturnType<typeof readProjectFile>["preview"];
    try {
      ({ bytes, preview } = readProjectFile(
        root,
        id,
        url.searchParams.get("path") ?? "",
        sub === "raw",
        url.searchParams.get("threadId") ?? undefined,
        ctx.dir,
      ));
    } catch (err) {
      tagFileRouteError(err);
    }
    if (sub === "preview") {
      const relPath = preview.relPath;
      if (isMediaStreamPath(relPath) && isMediaStreamPath(preview.absPath)) {
        const threadId = url.searchParams.get("threadId") || undefined;
        const token = signMediaToken(mediaSecret(ctx), { projectId: id, relPath, threadId, root });
        preview.mediaStreamUrl =
          "/api/projects/" +
          encodeURIComponent(id) +
          "/files/media?t=" +
          encodeURIComponent(token) +
          (threadId ? "&threadId=" + encodeURIComponent(threadId) : "") +
          "&path=" +
          encodeURIComponent(relPath);
      }
      return preview;
    }
    const transfer = await compressFileResponse(bytes, preview.relPath, preview.mimeType, req.headers["accept-encoding"]);
    res!
      .writeHead(200, {
        ...transfer.headers,
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox; default-src 'none'",
      })
      .end(transfer.body);
    return;
  }
  throw httpError(404, "Not found");
}

function nodeFileQuery(url: URL) {
  if (["scope", "path", "t", "offset", "version"].some((key) => url.searchParams.getAll(key).length > 1)) throw httpError(400, "文件参数重复");
  const scope = url.searchParams.get("scope"), nodePath = url.searchParams.get("path") ?? "";
  if ((scope !== "kb" && scope !== "user_root") || !nodePath) throw httpError(400, "需要 kb 或 user_root 范围及文件路径");
  return { scope, nodePath } as { scope: Extract<FileAccessScope, "kb" | "user_root">; nodePath: string };
}

export async function serveNodeMedia(ctx: KernelContext, url: URL, range: string | undefined, res: ServerResponse) {
  try {
    const { scope, nodePath } = nodeFileQuery(url);
    if (scope === "user_root") await warmWslRootsForPaths([nodePath]);
    const opened = verifiedNodeMedia(ctx, url);
    return await streamOpenMedia(opened, range, res);
  } catch (error) { tagFileRouteError(error); }
}

export async function handleNodeFilesRoute(ctx: KernelContext, req: DomainRequest): Promise<unknown> {
  const { action, sub, method, url, res } = req;
  if (sub || req.rest.length) throw httpError(404, "Not found");
  try {
    if (method === "POST" && action === "resolve") {
      const parsed = ResolveFilesRequest.parse(req.data);
      const projectId = parsed.threadId ? ctx.db.thread(parsed.threadId).projectId : undefined;
      if (projectId) return await resolveThreadFiles(ctx, projectId, parsed);
      return await resolveNodeFileCandidates(ctx, "", parsed, { threadId: parsed.threadId });
    }
    if ((method !== "GET" && !(method === "HEAD" && action === "media")) || !["preview", "raw", "media"].includes(action)) throw httpError(404, "Not found");
    if (action === "media") return await serveNodeMedia(ctx, url, req.headers.range, res!);
    const { scope, nodePath } = nodeFileQuery(url);
    if (scope === "user_root") await warmWslRootsForPaths([nodePath]);
    if (action === "preview") {
      const { preview, root, absPath } = readNodeFilePreview(ctx, scope, nodePath);
      if (isMediaStreamPath(absPath)) {
        const token = signMediaToken(mediaSecret(ctx), { projectId: ctx.machine.machineId, relPath: absPath, root, scope });
        preview.mediaStreamUrl = "/api/fs/files/media?" + new URLSearchParams({ scope, path: absPath, t: token });
      }
      return preview;
    }
    const headers: Record<string, string | number> = {
      "cache-control": "private, no-store", "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
    };
    let bytes: Buffer;
    if (url.searchParams.has("offset")) {
      const chunk = readNodeFileChunk(ctx, scope, nodePath, Number(url.searchParams.get("offset")?.trim() || NaN), url.searchParams.get("version"));
      bytes = chunk.bytes;
      Object.assign(headers, { "content-type": "application/octet-stream", "x-syn-transfer-cap": chunk.transferCap });
    } else {
      const raw = readNodeFileRaw(ctx, scope, nodePath);
      bytes = raw.bytes;
      Object.assign(headers, { "content-type": raw.mimeType, "x-syn-file-version": raw.fileVersion });
    }
    const transfer = await compressFileResponse(bytes, nodePath, String(headers["content-type"]), req.headers["accept-encoding"]);
    res!.writeHead(200, { ...headers, ...transfer.headers }).end(transfer.body);
  } catch (error) { tagFileRouteError(error); }
}
