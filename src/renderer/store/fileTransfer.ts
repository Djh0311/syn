import type { FileSaveApi } from "../../shared/contracts/desktopBridge";
import { FILE_CHUNK_BYTES, MAX_RAW_PREVIEW_BYTES, type ExtendedFilePreviewResponse } from "../../shared/fileLinkProtocol";
import type { RemoteKernelClient } from "../../shared/remoteClient";

export interface FileTransfer {
  projectId: string;
  threadId?: string;
  sourcePath?: string;
  preview: ExtendedFilePreviewResponse;
  signal: AbortSignal;
  progress: (written: number) => void;
}

export async function saveProjectFile(
  remote: Pick<RemoteKernelClient, "getFileChunk" | "getFileRaw">, save: FileSaveApi,
  { projectId, threadId, sourcePath, preview, signal, progress }: FileTransfer,
) {
  const { relPath, sizeBytes, fileVersion } = preview;
  if (!fileVersion && sizeBytes > MAX_RAW_PREVIEW_BYTES) throw new Error("复制超过 32 MiB 的文件需要先升级来源机器");
  signal.throwIfAborted();
  const id = await save.begin(relPath.split(/[\\/]/).at(-1)!, sizeBytes, sourcePath);
  if (!id) return null;
  try {
    signal.throwIfAborted();
    const legacy = fileVersion ? undefined : (await remote.getFileRaw(projectId, relPath, signal, threadId)).data;
    if (legacy && legacy.byteLength !== sizeBytes) throw new Error("来源文件长度已变化，请重新打开");
    let offset = 0;
    do {
      signal.throwIfAborted();
      const expected = Math.min(FILE_CHUNK_BYTES, sizeBytes - offset);
      const { data, sha256 } = legacy
        ? { data: legacy.slice(offset, offset + expected), sha256: undefined }
        : await remote.getFileChunk(projectId, relPath, fileVersion!, offset, signal, threadId);
      signal.throwIfAborted();
      if (data.byteLength !== expected) throw new Error("文件传输不完整，请重新复制");
      await save.write(id, offset, new Uint8Array(data), sha256);
      offset += data.byteLength;
      progress(offset);
    } while (offset < sizeBytes);
    // Revalidate after the last write too, including a replacement at the original path.
    signal.throwIfAborted();
    if (fileVersion) await remote.getFileChunk(projectId, relPath, fileVersion, sizeBytes, signal, threadId);
    signal.throwIfAborted();
    return await save.finish(id);
  } catch (error) {
    await save.cancel(id).catch((e) => console.warn("取消复制时清理失败", e));
    throw error;
  }
}
