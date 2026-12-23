import { createHash, randomUUID } from "node:crypto";
import { lstat, open, link, rename, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { FILE_CHUNK_BYTES } from "../shared/fileLinkProtocol";

export function saveFileName(raw: string) {
  const base = String(raw).split(/[\\/]/).at(-1)?.replace(/[\x00-\x1f<>:"|?*]/g, "_").trim().replace(/[. ]+$/, "");
  return base || "文件";
}

async function identity(path: string) {
  try {
    const st = await lstat(path, { bigint: true });
    if (!st.isFile()) throw new Error("请选择普通文件");
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
}

// Only the native save dialog supplies the final path. IPC callers get an opaque handle.
interface PartialFile {
  owner: number;
  file: FileHandle;
  part: string;
  target: string;
  original?: string;
  size: number;
  written: number;
  ranges: Array<{ start: number; end: number }>;
  busy: boolean;
  cancelled: boolean;
}

async function discardPart(part: string) {
  try { await unlink(part); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.warn("无法清理保存临时文件", e);
  }
}

export class FileSaves {
  private readonly active = new Map<string, PartialFile>();

  async start(owner: number, target: string, size: number) {
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("文件大小无效");
    const id = randomUUID();
    const part = join(dirname(target), ".syn-" + id + ".part");
    const original = await identity(target);
    const file = await open(part, "wx", 0o600);
    this.active.set(id, { owner, file, part, target, original, size, written: 0, ranges: [], busy: false, cancelled: false });
    return id;
  }

  private get(owner: number, id: string) {
    const state = this.active.get(id);
    if (!state || state.owner !== owner || state.busy || state.cancelled) throw new Error("复制已中止");
    state.busy = true;
    return state;
  }

  async write(owner: number, id: string, offset: number, chunk: Uint8Array, sha256?: string) {
    const s = this.get(owner, id);
    try {
      if (!(chunk instanceof Uint8Array) || chunk.byteLength > FILE_CHUNK_BYTES ||
          !Number.isSafeInteger(offset) || offset < 0 || offset + chunk.byteLength > s.size ||
          (!chunk.byteLength && s.size !== 0) ||
          s.ranges.some((range) => offset < range.end && offset + chunk.byteLength > range.start)) throw new Error("文件长度不一致或分片重复覆盖");
      if (sha256 !== undefined && createHash("sha256").update(chunk).digest("hex") !== sha256)
        throw new Error("文件校验失败，请重新复制");
      const { bytesWritten } = await s.file.write(chunk, 0, chunk.byteLength, offset);
      if (bytesWritten !== chunk.byteLength) throw new Error("文件写入不完整，请检查磁盘空间");
      s.written += bytesWritten;
      if (bytesWritten) s.ranges.push({ start: offset, end: offset + bytesWritten });
    } catch (error) {
      s.cancelled = true;
      throw error;
    } finally {
      s.busy = false;
      if (s.cancelled) await this.cancel(owner, id);
    }
  }

  async finish(owner: number, id: string) {
    const s = this.get(owner, id);
    try {
      let covered = 0;
      for (const range of s.ranges.sort((a, b) => a.start - b.start)) {
        if (range.start !== covered) throw new Error("文件未传完整，存在分片空洞");
        covered = range.end;
      }
      if (covered !== s.size || s.written !== s.size || (await s.file.stat()).size !== s.size) throw new Error("文件未传完整");
      await s.file.sync();
      await s.file.close();
      if (await identity(s.target) !== s.original) throw new Error("目标文件已变化，请重新选择位置");
      if (s.cancelled) throw new Error("已取消复制");
      if (s.original) await rename(s.part, s.target);
      else {
        // An intervening file creation must never be overwritten by a new save.
        try {
          await link(s.part, s.target);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? "";
          if (!["EOPNOTSUPP", "ENOTSUP", "EXDEV", "EPERM", "ENOSYS"].includes(code)) throw error;
          // exFAT and some network drives lack hard links. Check the name once more before the rename.
          if (await identity(s.target)) throw new Error("目标文件已变化，请重新选择位置");
          await rename(s.part, s.target);
        }
        await discardPart(s.part);
      }
      this.active.delete(id);
      return s.target;
    } catch (error) {
      s.busy = false;
      await this.cancel(owner, id);
      throw error;
    }
  }

  async cancel(owner: number, id: string) {
    const s = this.active.get(id);
    if (!s || s.owner !== owner) return;
    s.cancelled = true;
    if (s.busy) return;
    this.active.delete(id);
    try { await s.file.close(); }
    finally { await discardPart(s.part); }
  }

  async cancelOwner(owner: number) {
    await Promise.all([...this.active.keys()].map((id) => this.cancel(owner, id)));
  }
}
