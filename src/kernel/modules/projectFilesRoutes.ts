import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { ProjectFileMutateRequest } from "../../shared/contracts/projectFiles";
import { FILE_ERROR_CODES, ResolveFilesRequest, isMediaStreamPath } from "../../shared/fileLinkProtocol";
import type * as P from "../../shared/protocol";
import { httpError } from "../db";
import { resolveThreadFiles } from "../fileLinkCrossResolve";
import {
  listProjectFiles,
  readProjectFile,
  readProjectFileDiff,
  signMediaToken,
  streamProjectMediaFile,
  verifyMediaToken,
} from "../filePreview";
import { readFileChunk } from "../fileTransfer";
import { mutateProjectFile } from "../projectFileOps";
import { searchProjectFiles } from "../projectFileSearch";
import { filesRoot } from "../projectFilesRoot";
import type { DomainRequest, KernelContext } from "./context";

function tagFileRouteError(err: unknown): never {
  if (err && typeof err === "object") {
    const rec = err as { status?: number; statusCode?: number; code?: string; message?: string };
    const status = rec.status ?? rec.statusCode;
    if (!rec.code) {
      if (status === 403) rec.code = FILE_ERROR_CODES.OUTSIDE_SCOPE;
      else if (status === 404) rec.code = FILE_ERROR_CODES.NOT_FOUND;
      else if (status === 409) rec.code = FILE_ERROR_CODES.WORKTREE_UNAVAILABLE;
    } else if (rec.code === "ENOENT" && !status) {
      throw Object.assign(httpError(404, "File not found"), { code: FILE_ERROR_CODES.NOT_FOUND });
    }
  }
  throw err;
}

function safeFilesRoot(ctx: KernelContext, projectId: string, threadId: string | null, relPath?: string | null) {
  try {
    return filesRoot(ctx, projectId, threadId, relPath);
  } catch (err) {
    tagFileRouteError(err);
  }
}

const mediaSecrets = new WeakMap<KernelContext, string>();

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
  return { root, relPath };
}

export async function serveProjectMedia(
  ctx: KernelContext,
  projectId: string,
  url: URL,
  range: string | undefined,
  res: ServerResponse,
) {
  const { root, relPath } = verifiedProjectMedia(ctx, projectId, url);
  await streamProjectMediaFile(root, relPath, range, res);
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
      return resolveThreadFiles(ctx, project.projectId, parsed);
    } catch (err) {
      tagFileRouteError(err);
    }
  }
  if (method === "POST" && sub === "mutate") {
    const parsed = ProjectFileMutateRequest.parse(data);
    const root = safeFilesRoot(ctx, project.projectId, parsed.threadId ?? null);
    return mutateProjectFile(root, parsed);
  }
  if (method === "GET" && sub === "list") {
    try {
      return listProjectFiles(
        safeFilesRoot(ctx, project.projectId, url.searchParams.get("threadId"), url.searchParams.get("dir")),
        url.searchParams.get("dir") ?? "",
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
    return searchProjectFiles(
      safeFilesRoot(ctx, project.projectId, url.searchParams.get("threadId")),
      url.searchParams.get("q") ?? "",
      limit,
    );
  }
  if (method === "GET" && sub === "diff") {
    try {
      return readProjectFileDiff(
        safeFilesRoot(ctx, project.projectId, url.searchParams.get("threadId")),
        url.searchParams.get("path") ?? "",
      );
    } catch (err) {
      tagFileRouteError(err);
    }
  }
  if (method === "GET" && (sub === "preview" || sub === "raw")) {
    const root = safeFilesRoot(ctx, project.projectId, url.searchParams.get("threadId"), url.searchParams.get("path"));
    if (sub === "raw" && url.searchParams.has("offset")) {
      const { bytes, sha256 } = readFileChunk(
        root,
        url.searchParams.get("path") ?? "",
        Number(url.searchParams.get("offset")?.trim() || NaN),
        url.searchParams.get("version"),
      );
      res!
        .writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": bytes.length,
          "x-syn-sha256": sha256,
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        })
        .end(bytes);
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
    res!
      .writeHead(200, {
        "content-type": preview.mimeType,
        "content-length": bytes.length,
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox; default-src 'none'",
      })
      .end(bytes);
    return;
  }
  throw httpError(404, "Not found");
}
