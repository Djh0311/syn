import fs from "node:fs";
import { createHash } from "node:crypto";
import { FILE_CHUNK_BYTES } from "../shared/fileLinkProtocol";
import { httpError } from "./db";
import { fileVersion, openProjectFile } from "./filePreview";
// Node chunks use the same verified descriptor reader, including the raw-byte SHA-256.
export { readNodeFileChunk } from "./nodeFileLocator";

export function readFileChunk(root: string, rel: string, offset: number, version: string | null) {
  if (!version || !Number.isSafeInteger(offset) || offset < 0) throw httpError(400, "无效的复制位置");
  const { fd, st, absPath } = openProjectFile(root, rel);
  const changed = () => httpError(409, "来源文件已变化，请重新打开后复制");
  try {
    if (fileVersion(st) !== version || offset > st.size) throw changed();
    const bytes = Buffer.alloc(Math.min(FILE_CHUNK_BYTES, st.size - offset));
    for (let n = 0; n < bytes.length;) {
      const read = fs.readSync(fd, bytes, n, bytes.length - n, offset + n);
      if (!read) throw changed();
      n += read;
    }
    if (fileVersion(fs.fstatSync(fd)) !== version || fileVersion(fs.statSync(absPath)) !== version) throw changed();
    return { bytes, sha256: createHash("sha256").update(bytes).digest("hex"), transferCap: version };
  } finally { fs.closeSync(fd); }
}
