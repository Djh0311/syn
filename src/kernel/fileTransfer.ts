import fs from "node:fs";
import { httpError } from "./db";
import { openProjectFile } from "./filePreview";
import { readOpenedFileChunk } from "./nodeFileLocator";
// Node chunks use the same verified descriptor reader. Raw-byte SHA-256 is computed once in compressFileResponse.
export { readNodeFileChunk } from "./nodeFileLocator";

export function readFileChunk(root: string, rel: string, offset: number, version: string | null, dataDir?: string) {
  if (!version || !Number.isSafeInteger(offset) || offset < 0) throw httpError(400, "无效的复制位置");
  const opened = openProjectFile(root, rel, dataDir);
  try {
    return readOpenedFileChunk(opened, offset, version);
  } finally { fs.closeSync(opened.fd); }
}
