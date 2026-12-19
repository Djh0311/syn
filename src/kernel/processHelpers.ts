import fs from "node:fs";
import path from "node:path";

export function findExecutable(candidates: string[]) {
  return candidates.find((p) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

export function pathCandidates(name: string) {
  return (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((p) => path.join(p, name));
}
