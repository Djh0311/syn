import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createVerifyFingerprintNonBusinessMatcher } from "./harnessPathClassifier";

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const GIT_TIMEOUT_MS = 15_000;

export interface ProjectBusinessFingerprint {
  available: boolean;
  gitHead: string | null;
  worktreeFingerprint: string | null;
}

function runGitBuffer(cwd: string, args: readonly string[]): Buffer {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    maxBuffer: GIT_MAX_BUFFER,
    timeout: GIT_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runGitText(cwd: string, args: readonly string[]): string {
  return runGitBuffer(cwd, args).toString("utf8");
}

function computeGitBlobSha1(content: Buffer): string {
  const hash = createHash("sha1");
  hash.update(`blob ${content.length}\0`);
  hash.update(content);
  return hash.digest("hex");
}

function toProjectRelPath(repoRelPath: string, showPrefix: string): string | null {
  const normalized = repoRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!showPrefix) return normalized || null;
  if (!normalized.startsWith(showPrefix)) return null;
  const stripped = normalized.slice(showPrefix.length);
  return stripped || null;
}

function isInsideOrEqual(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Compute a business-code-only fingerprint for `cwd` respecting `--show-prefix` subdirectory scope
 * and excluding `docs/**` and `.syn/attachments/**` (via `isNonBusinessForVerifyFingerprint`).
 *
 * Uses Git blob SHA-1 (`"blob <len>\0" + content`) for dirty/untracked files so uncommitted and
 * committed versions of identical business code produce the exact same fingerprint, and pure
 * docs commits or attachment uploads never invalidate verification results.
 */
export function computeProjectBusinessFingerprint(
  cwd: string,
  dataDir?: string,
  projectId?: string,
): ProjectBusinessFingerprint {
  if (!cwd) return { available: false, gitHead: null, worktreeFingerprint: null };
  let realCwd: string;
  try {
    const st = fs.lstatSync(path.resolve(cwd));
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { available: false, gitHead: null, worktreeFingerprint: null };
    }
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch (err) {
    console.warn("[businessFingerprint] project cwd unavailable:", cwd, err);
    return { available: false, gitHead: null, worktreeFingerprint: null };
  }

  let insideWorkTree = "";
  let realToplevel = "";
  let showPrefix = "";
  try {
    insideWorkTree = runGitText(realCwd, ["rev-parse", "--is-inside-work-tree"]).trim();
    if (insideWorkTree !== "true") {
      return { available: false, gitHead: null, worktreeFingerprint: null };
    }
    realToplevel = fs.realpathSync(runGitText(realCwd, ["rev-parse", "--show-toplevel"]).trim());
    showPrefix = runGitText(realCwd, ["rev-parse", "--show-prefix"])
      .replace(/\r?\n$/, "")
      .replace(/\\/g, "/");
    if (showPrefix && !showPrefix.endsWith("/")) showPrefix += "/";
  } catch (err) {
    // Not a git repository or git unavailable
    void err;
    return { available: false, gitHead: null, worktreeFingerprint: null };
  }

  let gitHead: string | null = null;
  try {
    const head = runGitText(realCwd, ["rev-parse", "--verify", "HEAD"]).trim();
    if (/^[0-9a-f]{40,64}$/i.test(head)) gitHead = head;
  } catch {
    // Unborn repository (no commits yet); still fingerprint working tree business files.
    gitHead = null;
  }

  const entries = new Map<string, { mode: string; sha1: string }>();
  const isNonBusiness = createVerifyFingerprintNonBusinessMatcher(realCwd, dataDir, projectId);

  // 1. Committed business files from HEAD within current --show-prefix scope (no 2000-entry truncation)
  if (gitHead) {
    try {
      const lsRaw = runGitBuffer(realCwd, ["ls-tree", "-r", "-z", "--full-name", "HEAD", "--", "."]);
      const rawRecords = lsRaw.toString("utf8").split("\0");
      for (const rec of rawRecords) {
        if (!rec) continue;
        const tabIdx = rec.indexOf("\t");
        if (tabIdx <= 0) continue;
        const meta = rec.slice(0, tabIdx).split(/\s+/);
        const mode = meta[0];
        const sha1 = meta[2];
        const repoRel = rec.slice(tabIdx + 1);
        if (!mode || !sha1 || !repoRel) continue;
        const projRel = toProjectRelPath(repoRel, showPrefix);
        if (!projRel || isNonBusiness(projRel)) continue;
        entries.set(projRel, { mode, sha1 });
      }
    } catch (err) {
      console.warn("[businessFingerprint] git ls-tree failed:", realCwd, err);
      return { available: false, gitHead: null, worktreeFingerprint: null };
    }
  }

  // 2. Overlay dirty / untracked / deleted business files using standard Git blob SHA-1
  try {
    const statusRaw = runGitBuffer(realCwd, ["status", "--porcelain=v1", "-z", "-uall", "--", "."]);
    const tokens = statusRaw.toString("utf8").split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (!token || token.length < 4) continue;
      const x = token[0]!;
      const y = token[1]!;
      const repoRel = token.slice(3);
      let origRepoRel: string | null = null;
      if (x === "R" || x === "C" || y === "R" || y === "C") {
        origRepoRel = tokens[i + 1] ?? null;
        i += 1;
      }

      if (origRepoRel && (x === "R" || y === "R")) {
        const origProjRel = toProjectRelPath(origRepoRel, showPrefix);
        if (origProjRel && !isNonBusiness(origProjRel)) {
          entries.delete(origProjRel);
        }
      }

      const projRel = toProjectRelPath(repoRel, showPrefix);
      if (!projRel || isNonBusiness(projRel)) continue;

      const absPath = path.resolve(realToplevel, repoRel);
      if (!isInsideOrEqual(realToplevel, absPath)) continue;

      const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
      if (!stat || y === "D" || (x === "D" && y === " ")) {
        entries.delete(projRel);
        continue;
      }

      if (stat.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(absPath);
        entries.set(projRel, {
          mode: "120000",
          sha1: computeGitBlobSha1(Buffer.from(linkTarget, "utf8")),
        });
      } else if (stat.isFile()) {
        const content = fs.readFileSync(absPath);
        const existingMode = entries.get(projRel)?.mode;
        const mode =
          process.platform === "win32"
            ? (existingMode ?? "100644")
            : (stat.mode & 0o111) !== 0
              ? "100755"
              : "100644";
        entries.set(projRel, { mode, sha1: computeGitBlobSha1(content) });
      } else if (stat.isDirectory()) {
        // Submodule / nested git directory: try reading nested HEAD so submodule bumps invalidate verify
        let subSha = entries.get(projRel)?.sha1 ?? "0000000000000000000000000000000000000000";
        try {
          const subHead = runGitText(absPath, ["rev-parse", "--verify", "HEAD"]).trim();
          if (/^[0-9a-f]{40,64}$/i.test(subHead)) subSha = subHead;
        } catch (subErr) {
          console.warn("[businessFingerprint] submodule HEAD fallback:", projRel, subErr instanceof Error ? subErr.message : String(subErr));
        }
        entries.set(projRel, { mode: "160000", sha1: subSha });
      }
    }
  } catch (err) {
    console.warn("[businessFingerprint] git status overlay failed:", realCwd, err);
    return { available: false, gitHead: null, worktreeFingerprint: null };
  }

  const hash = createHash("sha256");
  hash.update("syn-business-fp-v1\n");
  const sortedPaths = Array.from(entries.keys()).sort(compareAscii);
  for (const rel of sortedPaths) {
    const entry = entries.get(rel)!;
    hash.update(`${entry.mode} ${entry.sha1}\t${rel}\n`);
  }

  return {
    available: true,
    gitHead,
    worktreeFingerprint: hash.digest("hex"),
  };
}
