import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { redactSecrets } from "../shared/blackbox";
import { isSensitiveLexicalPath } from "../shared/sensitivePaths";
import { redactGovernanceJson } from "./governanceRedaction";
import { defaultDataDir, isReadOnlyMachine, loadRuntimeSettings, resolveKbWriteMode } from "./config";
import { isCenterVaultOrigin } from "./memory/kbGitSync";
import { MORNING_COMPANION_JSON_RE } from "./memory/markdownStorePaths";
import { createModuleStorage } from "../infra/gateway/moduleStorage";

const primaryKbRoots = new Set<string>();
export function registerPrimaryKbRoot(kbDir: string, active = true): void {
  let key: string;
  try {
    key = fs.realpathSync(kbDir);
  } catch {
    key = path.resolve(kbDir);
  }
  if (active) primaryKbRoots.add(key);
  else primaryKbRoots.delete(key);
}
function isPrimaryKbRoot(kbDir: string): boolean {
  try {
    return primaryKbRoots.has(fs.realpathSync(kbDir));
  } catch {
    return primaryKbRoots.has(path.resolve(kbDir));
  }
}

const preimage = z.discriminatedUnion("existed", [
  z.object({relPath: z.string(), existed: z.literal(false)}),
  z.object({relPath: z.string(), existed: z.literal(true), content: z.string(), mode: z.int(), redacted: z.literal(true).optional(), gitBlob: z.string().optional()}),
]);
const schema = z.object({
  snapshotId: z.uuid(), kind: z.enum(["kb","config"]), root: z.string(), createdAt: z.iso.datetime(), reason: z.string(),
  files: preimage.array(), gitRepoRoot: z.string().optional(), gitBranch: z.string().optional(), gitHead: z.string().optional(),
});
export type Snapshot = z.infer<typeof schema>;
type Kind = Snapshot["kind"];
const configFiles = new Set(["settings.json","nodes.json","desktop-nodes.json","claude-mode.json","gateway/claude-mode.json"]);
const storage = (dir: string) => createModuleStorage(dir, "governance");
const filename = (id: string) => "snapshots/" + z.uuid().parse(id) + ".json";

function targetPath(root: string, rel: string, kind: Kind) {
  if (!path.isAbsolute(root) || fs.realpathSync(root) !== root) throw Error("快照根目录已变更");
  const parts = rel.split("/");
  if (
    parts.some((p) => !p || p === "." || p === ".." || /[\\:\0]|[. ]$/.test(p) || /^(?:\.git|\.syn-memory)$/i.test(p) || /oauth/i.test(p)) ||
    isSensitiveLexicalPath(rel, { projectScoped: false, includeCredentialDirNames: true }) ||
    redactSecrets(rel) !== rel
  )
    throw Error("禁止访问凭据或不安全的快照路径");
  const isAllowedKbFile = /\.md$/i.test(rel) || MORNING_COMPANION_JSON_RE.test(rel);
  if (kind === "config" ? !configFiles.has(rel) : !isAllowedKbFile) throw Error("不支持的快照文件");
  let file = root;
  for (const [i, part] of parts.entries()) {
    file = path.join(file, part);
    const stat = fs.lstatSync(file, {throwIfNoEntry:false});
    if (stat && (i === parts.length-1 ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()))
      throw Error("快照路径包含链接或特殊文件");
  }
  return file;
}
function git(kbDir: string, args: string[], input?: string) {
  return execFileSync("git", ["--no-optional-locks","-C",kbDir,...args], {
    input, encoding:"utf8", stdio:["pipe","pipe","ignore"], timeout:4000,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  }).trimEnd();
}
function queryGit(dir: string, args: string[]) {
  try { return git(dir, args) || undefined; } catch { return undefined; }
}
function capture(dataDir: string, kind: Kind, rootDir: string, paths: string[], reason: string): Snapshot {
  const root = path.resolve(rootDir);
  if (!paths.length || redactSecrets(root) !== root) throw Error("快照路径无效");
  const relPaths = [...new Set(paths.map(p => path.isAbsolute(p) ? path.relative(root,p).split(path.sep).join("/") : p))];
  const targets = relPaths.map(p => targetPath(root,p,kind));
  const gitRepoRoot = kind === "kb" ? queryGit(root, ["rev-parse","--show-toplevel"]) : undefined;
  const files = relPaths.map((relPath,i): z.infer<typeof preimage> => {
    const file = targets[i];
    if (!fs.lstatSync(file,{throwIfNoEntry:false})) return {relPath, existed:false};
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd), current = fs.statSync(targetPath(root,relPath,kind));
      if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== current.ino || stat.dev !== current.dev) throw Error("快照文件已变更");
      const bytes = fs.readFileSync(fd), original = bytes.toString("utf8");
      let content = original;
      if (!bytes.equals(Buffer.from(content))) throw Error("快照文件必须为 UTF-8 文本");
      if (kind === "config") {
        let parsed: unknown;
        try { parsed = JSON.parse(content.replace(/^\uFEFF/,"")); } catch { throw Error("配置文件不是有效 JSON"); }
        if (JSON.stringify(parsed) !== JSON.stringify(redactGovernanceJson(parsed))) throw Error("不能为含凭据的配置创建快照");
        // JSON.parse drops shadowed keys. Reject duplicates before retaining original bytes.
        const countKeys = (v: unknown): number => {
          if (!v || typeof v !== "object") return 0;
          return (Array.isArray(v) ? 0 : Object.keys(v).length) + Object.values(v).reduce<number>((n, x) => n + countKeys(x), 0);
        };
        const keys = Array.from(content.matchAll(/"(?:[^"\\]|\\.)*"\s*(:)?/g)).filter(m => m[1]);
        if (keys.length !== countKeys(parsed)) throw Error("配置文件包含重复字段");
      } else {
        // Governance snapshots are stored locally with mode 0600. Keep KB preimage lossless so restoreSnapshot succeeds.
        content = original;
      }
      return {relPath, existed:true, content, mode:stat.mode & 0o777,
        gitBlob:gitRepoRoot ? git(root, ["hash-object","--stdin","--no-filters"],content) : undefined};
    } finally { fs.closeSync(fd); }
  });
  const snapshot: Snapshot = {snapshotId:randomUUID(), kind, root, files, reason:redactSecrets(reason),
    createdAt:new Date().toISOString(), gitRepoRoot,
    gitBranch:gitRepoRoot && queryGit(root, ["symbolic-ref","--short","HEAD"]),
    gitHead:gitRepoRoot && queryGit(root, ["rev-parse","--verify","HEAD"])};
  if (snapshot.gitBranch) snapshot.gitBranch = redactSecrets(snapshot.gitBranch);
  storage(dataDir).writeJson(filename(snapshot.snapshotId), snapshot);
  fs.chmodSync(storage(dataDir).resolve(filename(snapshot.snapshotId)), 0o600);
  return snapshot;
}
export function captureKbPreWriteSnapshot({dataDir, kbDir, files, reason}: {dataDir:string; kbDir:string; files:string[]; reason:string}) {
  return capture(dataDir,"kb",kbDir,files,reason);
}
export function captureConfigPreWriteSnapshot({dataDir, filePaths, reason}: {dataDir:string; filePaths:string[]; reason:string}) {
  if (!fs.existsSync(dataDir)) storage(dataDir).ensure();
  return capture(dataDir,"config",dataDir,filePaths,reason);
}
export function getSnapshot(snapshotId: string, dataDir = defaultDataDir()) {
  const snap = storage(dataDir).readJson(filename(snapshotId), schema);
  if (snap && snap.snapshotId !== snapshotId) throw Error("快照 ID 不匹配");
  return snap;
}
export function listSnapshots({dataDir = defaultDataDir(), kind, limit = Infinity}: {dataDir?:string; kind?:Kind; limit?:number} = {}) {
  const dir = storage(dataDir).resolve("snapshots");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith(".json") && z.uuid().safeParse(f.slice(0,-5)).success)
    .map(f => getSnapshot(f.slice(0,-5),dataDir)).filter((s): s is Snapshot => !!s && (!kind || s.kind === kind))
    .sort((a,b) => b.createdAt.localeCompare(a.createdAt)).slice(0,Math.max(0,limit));
}
export function restoreSnapshot(snapshotId: string, dataDir = defaultDataDir(), expectedAfterHashes?: Record<string, string>) {
  const snap = getSnapshot(snapshotId,dataDir);
  if (!snap || (snap.kind === "config" && snap.root !== path.resolve(dataDir))) throw Error("快照无效");
  if (snap.kind === "kb") {
    const settings = loadRuntimeSettings(dataDir);
    const hasPrimary = Boolean(settings.kbPrimary && settings.kbPrimary.enabled !== false) || isPrimaryKbRoot(snap.root);
    const readOnly = isReadOnlyMachine(dataDir) || resolveKbWriteMode(dataDir) === "read-only" || isCenterVaultOrigin(snap.root, dataDir);
    if (hasPrimary || readOnly) {
      throw Object.assign(Error("主本或只读镜像模式下禁止通过本地快照覆盖知识库，请通过变更历史撤销"), { status: 409 });
    }
    if (snap.files.some(f => f.existed && f.redacted))
      throw Object.assign(Error("知识库快照已脱敏，请通过变更历史撤销"), {status:409});
  }
  // Preflight the entire batch before touching the first path. Each replacement is atomic and retryable.
  for (const f of snap.files) {
    const target = targetPath(snap.root,f.relPath,snap.kind);
    if (snap.kind === "config" && expectedAfterHashes !== undefined) {
      const expected = expectedAfterHashes[f.relPath];
      const current = fs.existsSync(target) ? createHash("sha256").update(fs.readFileSync(target)).digest("hex") : undefined;
      if (!current || current !== expected?.toLowerCase())
        throw Object.assign(Error("该设置之后又被改过"), {status:409});
    }
  }
  for (const f of snap.files) {
    const target = targetPath(snap.root,f.relPath,snap.kind);
    if (!f.existed) { fs.rmSync(target,{force:true}); continue; }
    const dir = path.dirname(target);
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const temp = path.join(dir,".syn-restore-" + randomUUID());
    try {
      fs.writeFileSync(temp,f.content,{flag:"wx",mode:0o600});
      fs.chmodSync(temp,f.mode & 0o777);
      fs.renameSync(temp,targetPath(snap.root,f.relPath,snap.kind));
    } finally { fs.rmSync(temp,{force:true}); }
  }
  return snap;
}
