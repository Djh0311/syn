import type { FileSaveApi } from "../../shared/contracts/desktopBridge";
import { FILE_CHUNK_BYTES, MAX_RAW_PREVIEW_BYTES, type ExtendedFilePreviewResponse } from "../../shared/fileLinkProtocol";
import type { RemoteKernelClient } from "../../shared/remoteClient";

export type NodeFileScope = "kb" | "user_root";
export interface FileTransferDetail {
  writtenBytes: number;
  totalBytes: number;
  bytesPerSecond: number;
  activeChunks: number;
  retriedChunks: number;
  concurrency: number;
}
export interface FileReadOptions {
  projectId?: string;
  threadId?: string;
  nodeScope?: NodeFileScope;
  nodePath?: string;
  preview: ExtendedFilePreviewResponse;
  signal?: AbortSignal;
  concurrency?: number;
  maxRetries?: number;
  timeoutMs?: number;
  progress?: (writtenBytes: number) => void;
  onProgressDetail?: (detail: FileTransferDetail) => void;
}
export interface FileTransfer extends FileReadOptions {
  sourcePath?: string;
  signal: AbortSignal;
  progress: (writtenBytes: number) => void;
}
type FileReader = Pick<RemoteKernelClient, "getFileChunk" | "getFileRaw"> &
  Partial<Pick<RemoteKernelClient, "getNodeFileChunk" | "getNodeFileRaw">>;
type Chunk = { data: ArrayBuffer; sha256?: string; transferCap?: string };

function retryable(error: unknown) {
  const e = error as { status?: number; statusCode?: number; name?: string; message?: string; code?: string } | undefined;
  const status = e?.status ?? e?.statusCode;
  if (status !== undefined) return [502, 503, 504].includes(status);
  return e?.name === "TypeError" || e?.name === "TimeoutError" ||
    /network|fetch|offline|timeout|timed out|ECONN|ENET|EHOST|EAI_AGAIN|ENOTFOUND|UND_ERR|socket|网络|超时|连接/i.test((e?.message ?? "") + " " + (e?.code ?? ""));
}

async function verifyChunk(chunk: Chunk, expected: number, integrity: boolean) {
  if (chunk.data.byteLength !== expected) throw new Error("文件传输不完整，请重新复制");
  if (!integrity) return;
  if (!chunk.sha256 || !/^[a-f0-9]{64}$/.test(chunk.sha256)) throw new Error("来源机器未提供文件校验值，请重新打开");
  const digest = await crypto.subtle.digest("SHA-256", chunk.data);
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  if (hex !== chunk.sha256) throw new Error("文件校验失败，请重新复制");
}

/** First chunk negotiates capability; all sinks share retries, integrity and version checks. */
async function transferChunks(remote: FileReader, opts: FileReadOptions,
  write: (offset: number, chunk: Chunk) => Promise<void>) {
  const { preview, projectId, threadId, nodeScope, nodePath } = opts;
  const { relPath, sizeBytes, fileVersion } = preview;
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) throw new Error("文件大小无效");
  if (!nodeScope && !projectId) throw new Error("缺少文件所属项目或节点范围");
  if (nodeScope && (!nodePath || !remote.getNodeFileChunk || !remote.getNodeFileRaw)) throw new Error("缺少节点级文件读取接口或原始路径");
  if (!fileVersion && sizeBytes > MAX_RAW_PREVIEW_BYTES) throw new Error("复制超过 32 MiB 的文件需要先升级来源机器");
  const controller = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
  const count = Math.max(1, Math.ceil(sizeBytes / FILE_CHUNK_BYTES));
  const retryLimit = Math.min(5, Math.max(0, Math.floor(opts.maxRetries ?? 2)));
  let concurrency = 1, writtenBytes = 0, activeChunks = 0;
  const retried = new Set<number>();
  const started = performance.now();
  let writeQueue = Promise.resolve();
  async function request<T>(offset: number, read: (attempt: AbortSignal) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const timeout = AbortSignal.timeout(Math.max(1, opts.timeoutMs ?? 30_000));
      const attemptSignal = AbortSignal.any([signal, timeout]);
      try {
        return await read(attemptSignal);
      } catch (error) {
        signal.throwIfAborted();
        if (attempt >= retryLimit || (!timeout.aborted && !retryable(error))) throw error;
        retried.add(offset);
      }
    }
  }
  let legacy: ArrayBuffer | undefined;
  const read = async (offset: number): Promise<Chunk> => {
    signal.throwIfAborted();
    const expected = Math.min(FILE_CHUNK_BYTES, sizeBytes - offset);
    const chunk = legacy ? { data: legacy.slice(offset, offset + expected) } : await request(offset, (attempt) => nodeScope
      ? remote.getNodeFileChunk!(nodeScope, nodePath!, fileVersion!, offset, attempt)
      : remote.getFileChunk(projectId!, relPath, fileVersion!, offset, attempt, threadId));
    signal.throwIfAborted();
    await verifyChunk(chunk, expected, Boolean(fileVersion));
    return chunk;
  };
  const commit = (offset: number, chunk: Chunk) => {
    const pending = writeQueue.then(async () => {
      signal.throwIfAborted();
      await write(offset, chunk);
      writtenBytes += chunk.data.byteLength;
      opts.progress?.(writtenBytes);
      opts.onProgressDetail?.({
        writtenBytes, totalBytes: sizeBytes,
        bytesPerSecond: writtenBytes / Math.max(0.001, (performance.now() - started) / 1000),
        activeChunks, retriedChunks: retried.size, concurrency,
      });
    });
    writeQueue = pending;
    return pending;
  };
  try {
    signal.throwIfAborted();
    if (!fileVersion) {
      legacy = (await request(0, (attempt) => nodeScope
        ? remote.getNodeFileRaw!(nodeScope, nodePath!, attempt)
        : remote.getFileRaw(projectId!, relPath, attempt, threadId))).data;
      if (legacy.byteLength !== sizeBytes) throw new Error("来源文件长度已变化，请重新打开");
    }
    activeChunks = 1;
    const first = await read(0);
    concurrency = fileVersion && first.transferCap === "parallel-v1" && count > 1
      ? Math.min(count, Math.max(1, Math.floor(opts.concurrency ?? 4)), 8) : 1;
    await commit(0, first);
    activeChunks = 0;
    let next = 1;
    let failure: unknown;
    const workers = Array.from({ length: concurrency }, async () => {
      try {
        while (next < count) {
          signal.throwIfAborted();
          const offset = next++ * FILE_CHUNK_BYTES;
          activeChunks++;
          try { await commit(offset, await read(offset)); }
          finally { activeChunks--; }
        }
      } catch (error) {
        if (!controller.signal.aborted) { failure = error; controller.abort(error); }
        throw error;
      }
    });
    const settled = await Promise.allSettled(workers);
    const rejected = settled.find((r) => r.status === "rejected");
    if (rejected?.status === "rejected") throw failure ?? rejected.reason;
    signal.throwIfAborted();
    // Detect changes after the final write, including replacement at the same path.
    if (fileVersion) await read(sizeBytes);
    signal.throwIfAborted();
  } finally {
    controller.abort();
  }
}

export async function readFileBytesParallel(remote: FileReader, opts: FileReadOptions): Promise<Uint8Array> {
  if (!Number.isSafeInteger(opts.preview.sizeBytes) || opts.preview.sizeBytes < 0) throw new Error("文件大小无效");
  const bytes = new Uint8Array(opts.preview.sizeBytes);
  await transferChunks(remote, opts, async (offset, chunk) => { bytes.set(new Uint8Array(chunk.data), offset); });
  return bytes;
}

export async function saveProjectFile(remote: FileReader, save: FileSaveApi, opts: FileTransfer) {
  const { preview, signal } = opts;
  if (!preview.fileVersion && preview.sizeBytes > MAX_RAW_PREVIEW_BYTES) throw new Error("复制超过 32 MiB 的文件需要先升级来源机器");
  signal.throwIfAborted();
  const id = await save.begin(preview.relPath.split(/[\\/]/).at(-1)!, preview.sizeBytes, opts.sourcePath);
  if (!id) return null;
  try {
    await transferChunks(remote, opts, (offset, chunk) => save.write(id, offset, new Uint8Array(chunk.data), chunk.sha256));
    signal.throwIfAborted();
    return await save.finish(id);
  } catch (error) {
    await save.cancel(id).catch((e) => console.warn("取消复制时清理失败", e));
    throw error;
  }
}
