import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  atomicWriteJsonFile,
  computeSourceTreeSha256,
  currentGitHead,
  walkFilesSorted,
  writeBuildStamp,
} from "./build-stamp.mjs";

const repo = fs.realpathSync(".");
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const rendererDir = path.join(repo, "dist/renderer");
const files = {};
for (const rel of walkFilesSorted(rendererDir)) {
  if (rel === "build-manifest.json") continue;
  files[rel] = sha256(fs.readFileSync(path.join(rendererDir, rel)));
}
const manifest = {
  schemaVersion: 1,
  gitHead: currentGitHead(repo),
  sourceSha256: computeSourceTreeSha256(repo),
  rendererFiles: files,
  builtAt: new Date().toISOString(),
};
atomicWriteJsonFile(path.join(rendererDir, "build-manifest.json"), manifest);
writeBuildStamp(repo);
