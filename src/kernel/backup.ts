import { CURRENT_DB_SCHEMA_VERSION } from "./db";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { backupStagePath, defaultDataDir, isReadOnlyMachine } from "./config";
import { withBoundedFileLock } from "../infra/gateway/moduleStorage";
import { prefs as gatewayPreferences } from "../infra/gateway/preferences";
import { MachineNodeConfig } from "../shared/protocol";
import { isSensitivePathSegment } from "../shared/sensitivePaths";
import { getAppVersion } from "../shared/serviceUnit";

const dbName = "kernel.sqlite";
const gatewayState = "account-gateway/state.json";
const gatewayStateSchema = gatewayPreferences.partial();
// Never walk account-gateway recursively: its vaults and runtime state are local only.
const gatewayFiles = [gatewayState, "account-gateway/groups.json", "account-gateway/quotas-cache.json",
  "account-gateway/mcp/overrides.json", "account-gateway/accounts/roster.json"];
const topFiles = new Set([dbName, ...gatewayFiles, "settings.json", "nodes.json", "machine.json"]);
const trees = new Set(["threads", "modules", "bots", "kb", "kb-sandbox"]);
const sidecars = ["-wal", "-shm", "-journal"].map(suffix => dbName + suffix);
const legacyMcpSeal = "modules/mcp/mcp-seal.json";
const renewalOwnershipFile = /^(?:renewal-ownership|agy-native-refresh)\.json$/i;
const backupRuntimeExcluded = /^(?:renewal-ownership\.json|agy-native-refresh\.json(?:\.lock)?|auth\.(?:json\.|seal)|mcp-seal(?:\..*)?|kernel\.lock|instance\.lock(?:-.*)?|usage\.jsonl|vault\.json|keystore|logs|versions|bin|backup|db-snapshots)$|\.env$|oauth|secret|credential|token|\.sqlite-(?:wal|shm|journal)$/i;
export function isBackupExcludedSegment(name: string): boolean {
  if (name === dbName) return false;
  return isSensitivePathSegment(name, { projectScoped: false }) || backupRuntimeExcluded.test(name);
}
function safePart(name: string) {
  return name !== "." && name !== ".." && !!name && !/[\\/:\x00-\x1f]/.test(name) &&
    !/[. ]$/.test(name) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) && !isBackupExcludedSegment(name);
}
const excludedTree = /^(?:modules\/conversations\/worktrees|modules\/session-history|claude-mcp-[^/]*)(?:\/|$)/i;
function managed(key: string) {
  const parts = key.split("/");
  return !excludedTree.test(key) && !/^modules\/auth(?:\/|$)/i.test(key) && parts.every(safePart) && (topFiles.has(key) || parts.length > 1 && trees.has(parts[0]));
}
const metadata = z.strictObject({
  size: z.number().int().nonnegative(), mtimeMs: z.number(), sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const manifestSchema = z.strictObject({
  formatVersion: z.literal(1), appVersion: z.string().min(1).default("unknown"), dbSchemaVersion: z.number().int(),
  backedUpAt: z.iso.datetime(), sourceMachineId: z.string().optional(),
  files: z.record(z.string().refine(managed), metadata),
});
type Manifest = z.infer<typeof manifestSchema>;
type Entry = z.infer<typeof metadata>;
type Locations = { dataDir?: string; destDir?: string };
type RestoreOptions = { dataDir?: string; backupDir?: string; maxSupportedDbVersion?: number; allowWhileRunning?: boolean; dryRun?: boolean };
export interface RestoreDiffPreview { added: string[]; updated: string[]; removed: string[]; unchanged: string[]; }

const stat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });
function checkDir(dir: string) {
  const parent = path.dirname(dir);
  if (parent !== dir) checkDir(parent);
  const info = stat(dir);
  if (info && !info.isDirectory()) throw Error("目录路径包含软链接或非目录项");
}
function locations(dataDir = defaultDataDir(), destDir = path.join(dataDir, "backup", "latest")) {
  const data = path.resolve(dataDir), dest = path.resolve(destDir);
  checkDir(data);
  checkDir(dest);
  const inside = (root: string, child: string) => {
    const rel = path.relative(root, child);
    return !rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel);
  };
  if (inside(dest, data) || (inside(data, dest) && !inside(path.join(data, "backup"), dest)))
    throw Error("备份路径与数据目录重叠，请使用 backup 子目录或独立外部目录");
  if (inside(path.join(data, "backup", "pre-restore"), dest)) throw Error("pre-restore 为恢复前现场保留目录");
  return { data, dest };
}
function realGatewayParent(root: string, key: string) {
  let dir = root;
  for (const part of key.split("/").slice(0, -1)) {
    dir = path.join(dir, part);
    if (!stat(dir)?.isDirectory()) return false;
  }
  return true;
}
function inventory(root: string) {
  const files = new Map<string, fs.Stats>();
  const dirs: string[] = [];
  function visit(key: string) {
    if (excludedTree.test(key) || /^modules\/auth$/i.test(key)) return;
    const file = path.join(root, key);
    const info = stat(file);
    if (info?.isFile() && managed(key)) files.set(key, info);
    if (!info?.isDirectory() || !trees.has(key.split("/")[0])) return;
    for (const child of fs.readdirSync(file)) if (safePart(child)) visit(key + "/" + child);
    dirs.push(key);
  }
  for (const key of [...topFiles, ...trees]) {
    if (key.startsWith("account-gateway/") && !realGatewayParent(root, key)) continue;
    visit(key);
  }
  return { files, dirs };
}
function digest(file: string) {
  const hash = createHash("sha256"), buf = Buffer.allocUnsafe(128 * 1024);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    let n;
    while ((n = fs.readSync(fd, buf)) > 0) hash.update(buf.subarray(0, n));
    return hash.digest("hex");
  } finally { fs.closeSync(fd); }
}
function regular(file: string) {
  checkDir(path.dirname(file));
  if (!stat(file)?.isFile()) throw Error("文件缺失、类型错误或为软链接");
}
function readManifest(root: string, onLegacySeal?: () => void): Manifest {
  try {
    const file = path.join(root, "manifest.json");
    regular(file);
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (raw?.files && Object.hasOwn(raw.files, legacyMcpSeal)) {
      delete raw.files[legacyMcpSeal];
      onLegacySeal?.();
    }
    if (raw?.files) {
      for (const key of Object.keys(raw.files)) {
        const parts = key.split("/");
        // Ownership belongs to the destination's vault; never import it from an old mirror.
        if (renewalOwnershipFile.test(parts.at(-1)!) && parts.slice(0, -1).every(safePart)) delete raw.files[key];
        else if (excludedTree.test(key) && parts.every(safePart)) delete raw.files[key];
      }
    }
    if (raw?.dbSchemaVersion === undefined && raw?.files?.[dbName]) {
      const entry = metadata.parse(raw.files[dbName]);
      const database = path.join(root, dbName);
      regular(database);
      if (!matches(database,entry)) throw Error("数据库摘要不匹配");
      const db = new DatabaseSync(pathToFileURL(database).href+"?immutable=1",{readOnly:true});
      try { raw.dbSchemaVersion = schemaVersion(db); } finally { db.close(); }
    }
    return manifestSchema.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw Error("备份 manifest.json 缺失或格式无效：" + detail, { cause: error });
  }
}
function matches(file: string, entry: Entry, checkTime = false) {
  checkDir(path.dirname(file));
  const info = stat(file);
  return info?.isFile() && info.size === entry.size &&
    (!checkTime || Math.abs(info.mtimeMs - entry.mtimeMs) < 1) && digest(file) === entry.sha256;
}
const nodeList = MachineNodeConfig.extend({ token: z.string().default("") }).array()
  .refine(nodes => new Set(nodes.map(node => node.nodeId)).size === nodes.length);

function readNodes(file: string, fromBackup = false) {
  regular(file);
  const json = fs.readFileSync(file, "utf8");
  let value: unknown;
  try {
    value = JSON.parse(json, fromBackup ? checkCredentialKey : undefined);
  } catch { return undefined; }
  return nodeList.safeParse(value).data;
}

function checkCredentialKey(key: string, value: unknown) {
  if (/token|oauth|credential|secret/i.test(key) && value) throw Error("备份节点配置包含凭据");
  return value;
}

function encodeBackupNodes(nodes: z.infer<typeof nodeList>) {
  return Buffer.from(JSON.stringify(nodes, checkCredentialKey));
}

function backupNodes(file: string) {
  const nodes = readNodes(file);
  if (!nodes) throw Error("nodes.json 节点配置无效");
  return encodeBackupNodes(nodes.map(node => ({ ...node, token: "" })));
}

function readBackupNodes(file: string) {
  const nodes = readNodes(file, true);
  if (!nodes) throw Error("备份中的 nodes.json 节点配置无效");
  return nodes;
}

function restoreNodeTokens(staged: string, localFile?: string) {
  const restored = readBackupNodes(staged);
  const current = localFile ? readNodes(localFile) : [];
  if (!current) throw Error("当前 nodes.json 损坏，已中止恢复以保留本机配对信息");
  const paired = new Map(current.filter(node => !node.isLocal && node.token).map(node => [node.nodeId, node]));
  for (const node of restored) {
    const existing = paired.get(node.nodeId);
    if (!node.isLocal && existing && new URL(existing.baseUrl).origin === new URL(node.baseUrl).origin)
      node.token = existing.token;
  }
  fs.writeFileSync(staged, JSON.stringify(restored));
}
function readGatewayState(file: string) {
  regular(file);
  const bytes = fs.readFileSync(file);
  try { gatewayStateSchema.parse(JSON.parse(bytes.toString("utf8"))); }
  catch { throw Error("账号网关设置格式无效，拒绝保存未经校验的字段"); }
  return bytes;
}
function verify(root: string, manifest: Manifest, maxDbVersion = Infinity) {
  const corruptFiles: string[] = [];
  for (const [key, entry] of Object.entries(manifest.files)) {
    if (!matches(path.join(root, key), entry)) corruptFiles.push(key);
  }
  if (corruptFiles.length) {
    throw Object.assign(Error("备份完整性校验失败：" + corruptFiles.join(", ")), { corruptFiles });
  }
  if (manifest.files[gatewayState]) readGatewayState(path.join(root, gatewayState));
  if (manifest.files["nodes.json"]) readBackupNodes(path.join(root, "nodes.json"));
  if (manifest.files[dbName]) checkDatabase(path.join(root, dbName), manifest.dbSchemaVersion, maxDbVersion);
}
function schemaVersion(db: DatabaseSync) {
  return Number(db.prepare("PRAGMA user_version").get()?.user_version);
}
function checkDatabase(file: string, expected: number, limit: number) {
  let db: DatabaseSync | undefined;
  let version: number;
  try {
    db = new DatabaseSync(pathToFileURL(file).href + "?immutable=1", { readOnly: true });
    version = schemaVersion(db);
    const qc = db.prepare("PRAGMA quick_check(1)").get()?.quick_check;
    if (qc !== "ok") throw Error(`quick_check=${String(qc)}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw Object.assign(Error(`备份数据库完整性校验失败 (${path.basename(file)})：${detail}`, { cause: error }), {
      corruptFiles: [path.basename(file)],
    });
  } finally { db?.close(); }
  if (version > limit) throw Error("备份数据库版本超出支持范围");
  if (version !== expected) throw Error("备份数据库版本与清单不符");
}

function isStageOwnerAlive(pid: number, ownerBootedAt?: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const bootedAt = Math.round(Date.now() / 1000 - os.uptime());
  if (typeof ownerBootedAt === "number" && Number.isFinite(ownerBootedAt) && Math.abs(ownerBootedAt - bootedAt) > 120) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

// A managed leaf may still be a file while its replacement children are staged.
function treeStat(file: string) {
  try { return stat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw error;
  }
}

const txSchema = z.object({
  phase: z.enum(["applying", "rolling_back", "committed"]),
  entries: z.array(z.object({ target: z.string(), saved: z.string(), existed: z.boolean() })),
  directories: z.array(z.object({ target: z.string(), mode: z.number().int().nullable() })),
  publish: z.boolean(),
});
type Transaction = z.infer<typeof txSchema>;

function syncPath(file: string, directory = false) {
  if (directory && process.platform === "win32") return;
  const fd = fs.openSync(file, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function persistTx(stage: string, tx: Transaction) {
  const tmp = path.join(stage, randomUUID());
  fs.writeFileSync(tmp, JSON.stringify(tx), { flag: "wx", mode: 0o600, flush: true });
  fs.renameSync(tmp, path.join(stage, "tx.json"));
  syncPath(stage, true);
}

function preserveOriginal(target: string, saved: string) {
  regular(target);
  try { fs.linkSync(target, saved); }
  catch (error) {
    if (!["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EXDEV"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    const old = fs.statSync(target);
    fs.copyFileSync(target, saved, fs.constants.COPYFILE_EXCL);
    fs.utimesSync(saved, old.atime, old.mtime);
    syncPath(saved);
  }
}

// Flush the affected directory entries before a committed journal can outlive them.
function commitStage(stage: string, tx: Transaction) {
  const root = path.dirname(stage);
  const dirs = new Set<string>([root]);
  if (tx.publish) dirs.add(path.join(root, "backup"));
  for (const { target } of [...tx.entries, ...tx.directories]) dirs.add(path.dirname(target));
  for (const dir of dirs) {
    if (treeStat(dir)?.isDirectory()) syncPath(dir, true);
  }
  persistTx(stage, { ...tx, phase: "committed" });
}

// Never consume the journal's only copy. A second interruption can replay the entire rollback.
function rollbackStage(stage: string) {
  const root = path.dirname(stage);
  const file = path.join(stage, "tx.json");
  const originals = path.join(stage, "originals");
  try {
    if (!stat(file)) {
      if ((stat(originals) && fs.readdirSync(originals).length) ||
          fs.readdirSync(stage).some(name => !["lock.json", "originals"].includes(name)))
        throw Error("旧暂存目录含未登记文件，保留原件");
      return;
    }
    regular(file);
    const tx = txSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    if (tx.phase === "committed") return;
    const keyOf = (target: string) => path.relative(root, target).split(path.sep).join("/");
    for (const { target, saved, existed } of tx.entries) {
      const key = keyOf(target);
      if (!(managed(key) || sidecars.includes(key) || key === legacyMcpSeal || key === "manifest.json") ||
          target !== path.join(root, key) || path.dirname(saved) !== stage || !z.uuid().safeParse(path.basename(saved)).success)
        throw Error("回滚文件路径无效");
      if (existed) regular(saved);
    }
    for (const { target } of tx.directories) {
      const key = keyOf(target);
      if (target !== path.join(root, key) || !(managed(key + "/file") || gatewayFiles.some(f => f.startsWith(key + "/"))))
        throw Error("回滚目录路径无效");
    }
    persistTx(stage, { ...tx, phase: "rolling_back" });
    if (tx.publish) {
      const retained = path.join(root, "backup", "pre-restore");
      const previous = path.join(stage, "previous");
      checkDir(retained);
      if (!stat(originals)) fs.renameSync(retained, originals);
      if (stat(previous)) fs.renameSync(previous, retained);
    }
    // A replacement may have changed a file into a parent directory or vice versa.
    for (const { target, existed } of tx.entries) {
      if (existed || !treeStat(target)?.isFile()) continue;
      regular(target);
      fs.unlinkSync(target);
    }
    const dirs = tx.directories.sort((a, b) => a.target.length - b.target.length);
    for (const { target, mode } of [...dirs].reverse()) {
      if (mode !== null || !treeStat(target)?.isDirectory()) continue;
      checkDir(target);
      fs.rmdirSync(target);
    }
    for (const { target, mode } of dirs) {
      if (mode === null) continue;
      checkDir(target);
      if (!stat(target)) fs.mkdirSync(target, { mode });
    }
    for (const { target, saved, existed } of tx.entries) {
      if (!existed) continue;
      checkDir(path.dirname(target));
      const tmp = path.join(stage, randomUUID());
      preserveOriginal(saved, tmp);
      fs.renameSync(tmp, target);
    }
    commitStage(stage, tx);
  } catch (cause) {
    fs.writeFileSync(path.join(stage, "rollback-incomplete"), new Date().toISOString(), { flag: "wx", mode: 0o600, flush: true });
    syncPath(stage, true);
    throw Error("回滚未完成，请保留临时目录：" + stage, { cause });
  }
}

function assertRecoverableStage(stage: string) {
  checkDir(stage);
  if (stat(path.join(stage, "rollback-incomplete")))
    throw Error("上次备份或恢复回滚未完成，拒绝启动或覆写。请先人工修复或从备份完成恢复，保留临时目录：" + stage);
  const lockFile = path.join(stage, "lock.json");
  if (stat(lockFile)) {
    regular(lockFile);
    const owner = z.object({ pid: z.number().int().positive(), bootedAt: z.number().optional() })
      .parse(JSON.parse(fs.readFileSync(lockFile, "utf8")));
    if (isStageOwnerAlive(owner.pid, owner.bootedAt))
      throw Error(`已有备份或恢复操作正在运行（PID ${owner.pid}），请稍候或检查临时目录：${stage}`);
  } else if (!stat(path.join(stage, "tx.json"))) {
    throw Error("已有备份或恢复操作，或上次操作意外中断，请检查临时目录：" + stage);
  }
}

function recoverStageIfPresent(stage: string) {
  if (!stat(stage)) return;
  assertRecoverableStage(stage);
  rollbackStage(stage);
  fs.rmSync(stage, { force: true, recursive: true });
}

export function recoverInterruptedBackupRestoreIfNeeded(
  dataDir: string,
  options: { readOnly?: boolean } = {},
): void {
  const data = path.resolve(dataDir);
  const stage = backupStagePath(data);
  if (!stat(stage)) return;
  assertRecoverableStage(stage);
  const readOnly = options.readOnly ?? isReadOnlyMachine(data);
  if (readOnly)
    throw Error("存在未清理的恢复现场，只读模式不能回滚，请先在可写环境完成恢复：" + stage);
  withRestoreLocks(data, false, lock => {
    withBoundedFileLock(stage + ".lock", () => {
      lock?.assertOwned();
      recoverStageIfPresent(stage);
    });
  });
}

function acquireStageDir(stage: string, kind: "backup" | "restore") {
  recoverStageIfPresent(stage);
  const lockFile = path.join(stage, "lock.json");
  fs.mkdirSync(stage, { mode: 0o700 });
  const owner = { pid: process.pid, bootedAt: Math.round(Date.now() / 1000 - os.uptime()), kind, startedAt: new Date().toISOString() };
  fs.writeFileSync(lockFile, JSON.stringify(owner), { flag: "wx", mode: 0o600, flush: true });
}

// Keep replaced files on the same filesystem until the entire update succeeds.
type PrepareUpdate = (temp: () => string, changes: Map<string, string | null>,
  current: ReturnType<typeof inventory>) => void;

function updateTree(root: string, kind: "backup" | "restore", work: PrepareUpdate) {
  const stage = backupStagePath(root);
  // Serialize stale-owner takeover too, so two retries cannot replay or remove the same stage.
  withBoundedFileLock(stage + ".lock", () => acquireStageDir(stage, kind));
  const temp = () => path.join(stage, randomUUID());
  const originals = path.join(stage, "originals");
  const changes = new Map<string, string | null>();
  const tx: Transaction = { phase: "applying", entries: [], directories: [], publish: kind === "restore" };
  let clean = true;
  try {
    if (tx.publish) fs.mkdirSync(originals, { mode: 0o700 });
    const current = inventory(root);
    work(temp, changes, current);
    const dirs = new Map<string, number | null>();
    const retainedDirs = new Set<string>();
    for (const key of current.dirs) {
      const dir = path.join(root, key);
      dirs.set(dir, fs.statSync(dir).mode);
    }
    for (const [key, incoming] of changes) {
      const target = path.join(root, key);
      if (incoming) {
        syncPath(incoming);
        for (let dir = path.dirname(target); dir !== root && !treeStat(dir)?.isDirectory(); dir = path.dirname(dir))
          dirs.set(dir, null);
      }
      const old = treeStat(target);
      if (old && !old.isFile() && !(incoming && old.isDirectory() && dirs.has(target)))
        throw Error("目标文件类型不安全：" + key);
      const saved = temp();
      tx.entries.push({ target, saved, existed: !!old?.isFile() });
      if (!old?.isFile()) continue;
      if (!tx.publish && key === "nodes.json") readBackupNodes(target);
      preserveOriginal(target, saved);
      if (tx.publish) {
        const retained = path.join(originals, key);
        fs.mkdirSync(path.dirname(retained), { recursive: true, mode: 0o700 });
        for (let dir = path.dirname(retained); dir !== stage; dir = path.dirname(dir)) retainedDirs.add(dir);
        if (key === "nodes.json") fs.writeFileSync(retained, backupNodes(target), { mode: 0o600 });
        else if (key === gatewayState) fs.writeFileSync(retained, readGatewayState(target), { mode: 0o600 });
        else if (old.nlink === 1 && (old.mode & 0o777) === 0o600) preserveOriginal(target, retained);
        else copy(target, retained);
        syncPath(retained);
      }
    }
    for (const dir of retainedDirs) syncPath(dir, true);
    syncPath(root, true);
    tx.directories = [...dirs].map(([target, mode]) => ({ target, mode }));
    persistTx(stage, tx);
    clean = false;
    for (const [key, incoming] of changes) {
      if (incoming) continue;
      const target = path.join(root, key);
      checkDir(path.dirname(target));
      if (stat(target)) fs.unlinkSync(target);
    }
    for (const key of current.dirs) {
      const dir = path.join(root, key);
      if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
    }
    for (const [key, incoming] of changes) {
      if (!incoming) continue;
      const target = path.join(root, key);
      checkDir(path.dirname(target));
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.renameSync(incoming, target);
    }
    if (tx.publish) {
      const retained = path.join(root, "backup", "pre-restore");
      checkDir(retained);
      fs.mkdirSync(path.dirname(retained), { mode: 0o700, recursive: true });
      if (stat(retained)) fs.renameSync(retained, path.join(stage, "previous"));
      fs.renameSync(originals, retained);
    }
    commitStage(stage, tx);
    clean = true;
  } catch (error) {
    if (!clean) rollbackStage(stage);
    clean = true;
    throw error;
  } finally { if (clean) fs.rmSync(stage, { force: true, recursive: true }); }
}
function copy(source: string, dest: string) {
  regular(source);
  fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(dest, 0o600);
}

export function runIncrementalBackup(options: Locations = {}) {
  const { data, dest } = locations(options.dataDir, options.destDir);
  if (!stat(data)?.isDirectory()) throw Error("源数据目录不存在");
  if (stat(backupStagePath(data))) throw Error("本机恢复尚未完成，暂停备份以保留可恢复版本");
  if (stat(dest) && !stat(path.join(dest, "manifest.json")) &&
      fs.readdirSync(dest).some(name => name !== ".syn-backup-stage" && name !== ".syn-backup-stage.lock"))
    throw Error("目标目录非空且不是 Syn 备份");
  const source = inventory(data).files;

  fs.mkdirSync(dest, { mode: 0o700, recursive: true });
  fs.chmodSync(dest, 0o700);
  if (path.relative(data, dest).split(path.sep)[0] === "backup") {
    for (let dir = path.dirname(dest); path.relative(data, dir); dir = path.dirname(dir)) fs.chmodSync(dir, 0o700);
  }
  const manifest: Manifest = { formatVersion: 1, appVersion: getAppVersion(), dbSchemaVersion: 0,
    backedUpAt: new Date().toISOString(), files: {} };
  let unchangedCount = 0, copiedCount = 0, removedCount = 0;
  updateTree(dest, "backup", (temp, changes, mirror) => {
    const previous = stat(path.join(dest, "manifest.json")) ? readManifest(dest, () => {
      // Remove only a seal indexed by a previous backup, inside the rollback transaction.
      changes.set(legacyMcpSeal, null);
      removedCount++;
    }) : undefined;
    if (!source.has(dbName) && (previous?.files[dbName] || mirror.files.has(dbName)))
      throw Error("源数据库缺失，疑似数据丢失；为保护唯一备份已停止，请先用 backup restore 恢复");
    const nodes = source.has("nodes.json") ? backupNodes(path.join(data, "nodes.json")) : undefined;
    const gateway = source.has(gatewayState) ? readGatewayState(path.join(data, gatewayState)) : undefined;
    for (const key of mirror.files.keys()) if (!source.has(key)) {
      changes.set(key, null);
      removedCount++;
    }
    for (const [key, info] of source) {
      const file = path.join(data, key), target = path.join(dest, key);
      const old = previous?.files[key];
      let prepared: string | undefined;
      let entry: Entry;
      if (key === dbName) {
        for (const name of sidecars) if (stat(path.join(data, name))) regular(path.join(data, name));
        prepared = temp();
        fs.closeSync(fs.openSync(prepared, "wx", 0o600));
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          manifest.dbSchemaVersion = schemaVersion(db);
          db.prepare("VACUUM INTO ?").run(prepared);
        } finally { db.close(); }
        checkDatabase(prepared, manifest.dbSchemaVersion, Infinity);
        const snap = fs.statSync(prepared);
        const sha256 = digest(prepared);
        entry = { size: snap.size, mtimeMs: old?.sha256 === sha256 ? old.mtimeMs : snap.mtimeMs, sha256 };
      } else if (key === gatewayState && gateway) {
        entry = { size: gateway.length, mtimeMs: info.mtimeMs, sha256: createHash("sha256").update(gateway).digest("hex") };
      } else if (key === "nodes.json" && nodes) {
        const sha256 = createHash("sha256").update(nodes).digest("hex");
        entry = { size: nodes.length, mtimeMs: old?.sha256 === sha256 ? old.mtimeMs : info.mtimeMs, sha256 };
      } else {
        entry = { size: info.size, mtimeMs: info.mtimeMs, sha256: digest(file) };
      }
      manifest.files[key] = entry;
      if (old && old.size === entry.size && old.mtimeMs === entry.mtimeMs && old.sha256 === entry.sha256 &&
          mirror.files.has(key) && matches(target, entry, true) && stat(target)?.nlink === 1) {
        fs.chmodSync(target, 0o600);
        unchangedCount++;
        continue;
      }
      if (!prepared) {
        prepared = temp();
        if (key === "nodes.json" && nodes) fs.writeFileSync(prepared, nodes, { flag: "wx", mode: 0o600 });
        else if (key === gatewayState && gateway) fs.writeFileSync(prepared, gateway, { flag: "wx", mode: 0o600 });
        else copy(file, prepared);
        if (!matches(prepared, entry)) throw Error("备份期间源文件已变化，请重试");
      }
      fs.utimesSync(prepared, entry.mtimeMs / 1000, entry.mtimeMs / 1000);
      changes.set(key, prepared);
      copiedCount++;
    }
    const stagedManifest = temp();
    fs.writeFileSync(stagedManifest, JSON.stringify(manifest), { mode: 0o600, flag: "wx" });
    changes.set("manifest.json", stagedManifest);
  });
  for (const key of inventory(dest).dirs) fs.chmodSync(path.join(dest, key), 0o700);
  return { backupDir: dest, copiedCount, unchangedCount, removedCount };
}

function checkKernelStopped(data: string) {
  const lock = path.join(data, "kernel.lock");
  if (!stat(lock)) return;
  regular(lock);
  let owner;
  try { owner = JSON.parse(fs.readFileSync(lock, "utf8")); } catch { throw Error("无法解析内核锁"); }
  const pid = typeof owner === "number" ? owner : owner?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) throw Error("内核锁 PID 无效");
  const bootedAt = Math.round(Date.now() / 1000 - os.uptime());
  if (Number.isFinite(owner?.bootedAt) && Math.abs(owner.bootedAt - bootedAt) > 120) return;
  try { process.kill(pid, 0); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return;
    if (code !== "EPERM") throw error;
  }
  const stopHint = process.platform === "darwin" ? "：launchctl bootout gui/$UID/syn.kernel"
    : process.platform === "linux" ? "：systemctl --user stop syn-kernel" : "";
  throw Error("检测到内核正在运行，请先停止内核服务后再执行恢复，以避免损坏数据库" + stopHint);
}

// Match the gateway's table-free SQLite lease, and keep it until restore is
// complete. Checking a PID or releasing after a preflight would leave a race.
function claimGatewayRestoreLock(data: string) {
  const dir = path.join(data, "account-gateway");
  checkDir(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "instance.lock");
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    if (stat(file + suffix)) regular(file + suffix);
  }
  const db = new DatabaseSync(file);
  try { db.exec("BEGIN EXCLUSIVE"); }
  catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5)
      throw Error("检测到账号网关正在运行，请先停止账号网关后再执行恢复");
    throw error;
  }
  return db;
}

function claimRestoreLock(data: string) {
  const file = path.join(data, "kernel.lock");
  if (stat(file)) {
    checkKernelStopped(data);
    fs.unlinkSync(file);
  }
  const owner = JSON.stringify({ pid: process.pid, bootedAt: Math.round(Date.now() / 1000 - os.uptime()) });
  const fd = fs.openSync(file, "wx", 0o600);
  const identity = fs.fstatSync(fd);
  function owned() {
    const lock = stat(file);
    return lock?.dev === identity.dev && lock.ino === identity.ino;
  }
  try { fs.writeFileSync(fd, owner); }
  catch (error) { if (owned()) fs.unlinkSync(file); throw error; }
  finally { fs.closeSync(fd); }
  const isOwner = () => owned() && fs.readFileSync(file, "utf8") === owner;
  return {
    assertOwned() { if (!isOwner()) throw Error("恢复期间内核锁归属变化，已中止恢复"); },
    release() { if (isOwner()) fs.unlinkSync(file); },
  };
}

// Startup recovery and explicit restore must take the leases in the same order.
function withRestoreLocks(data: string, allowWhileRunning: boolean, action: (lock?: ReturnType<typeof claimRestoreLock>) => void) {
  if (!allowWhileRunning) checkKernelStopped(data);
  const gatewayLock = claimGatewayRestoreLock(data);
  let lock: ReturnType<typeof claimRestoreLock> | undefined;
  try {
    if (!allowWhileRunning) lock = claimRestoreLock(data);
    action(lock);
  } finally {
    try { lock?.release(); } finally { gatewayLock.close(); }
  }
}

function computeRestoreDiff(data: string, manifest: Manifest): RestoreDiffPreview {
  const current = inventory(data);
  const added: string[] = [];
  const updated: string[] = [];
  const unchanged: string[] = [];
  const removed: string[] = [];
  const hasAuthSeal = Boolean(stat(path.join(data, "auth.seal")));
  for (const key of [...current.files.keys()].sort()) {
    if (key === "nodes.json" || key === "machine.json") continue;
    if (!Object.hasOwn(manifest.files, key)) removed.push(key);
  }
  for (const [key, entry] of Object.entries(manifest.files).sort(([a], [b]) => a.localeCompare(b))) {
    if (key === "machine.json" && current.files.has(key) && hasAuthSeal) {
      unchanged.push(key);
      continue;
    }
    const existing = current.files.get(key);
    if (!existing) {
      added.push(key);
      continue;
    }
    const targetFile = path.join(data, key);
    if (key === "nodes.json") {
      try {
        const localNodes = backupNodes(targetFile);
        const localSha = createHash("sha256").update(localNodes).digest("hex");
        if (localNodes.length === entry.size && localSha === entry.sha256) unchanged.push(key);
        else updated.push(key);
      } catch {
        updated.push(key);
      }
      continue;
    }
    if (existing.size === entry.size && digest(targetFile) === entry.sha256) unchanged.push(key);
    else updated.push(key);
  }
  return { added, updated, removed, unchanged };
}

export function previewRestoreBackup(options: Omit<RestoreOptions, "dryRun"> = {}) {
  const { data, dest } = locations(options.dataDir, options.backupDir);
  const manifest = readManifest(dest);
  verify(dest, manifest, options.maxSupportedDbVersion ?? CURRENT_DB_SCHEMA_VERSION);
  if (!manifest.files[dbName]) throw Error("备份不含核心数据库，拒绝恢复");
  const diff = computeRestoreDiff(data, manifest);
  return {
    dryRun: true as const,
    backupDir: dest,
    preRestoreDir: path.join(data, "backup", "pre-restore"),
    restoredCount: Object.keys(manifest.files).length,
    diff,
  };
}

export function restoreBackup(options: RestoreOptions & { dryRun: true }): ReturnType<typeof previewRestoreBackup>;
export function restoreBackup(options?: RestoreOptions & { dryRun?: false }): { backupDir: string; preRestoreDir: string; restoredCount: number };
export function restoreBackup(options?: RestoreOptions):
  | { backupDir: string; preRestoreDir: string; restoredCount: number }
  | ReturnType<typeof previewRestoreBackup>;
export function restoreBackup(options: RestoreOptions = {}) {
  if (options.dryRun) {
    return previewRestoreBackup(options);
  }
  const { data, dest } = locations(options.dataDir, options.backupDir);
  let restoredCount = 0;
  withRestoreLocks(data, options.allowWhileRunning === true, lock => {
    updateTree(data, "restore", (temp, changes, current) => {
      // Even a missing or corrupt retry source must not strand the previous transaction.
      const manifest = readManifest(dest);
      verify(dest, manifest, options.maxSupportedDbVersion ?? CURRENT_DB_SCHEMA_VERSION);
      if (!manifest.files[dbName]) throw Error("备份不含核心数据库，拒绝恢复");
      restoredCount = Object.keys(manifest.files).length;
      for (const key of [...sidecars, ...current.files.keys()]) {
        if (key === "nodes.json" || key === "machine.json") continue;
        if (!Object.hasOwn(manifest.files, key)) changes.set(key, null);
      }
      for (const [key, entry] of Object.entries(manifest.files)) {
        // Existing local envelopes are bound to the destination machine identity.
        if (key === "machine.json" && current.files.has(key) && stat(path.join(data, "auth.seal"))) continue;
        const staged = temp();
        copy(path.join(dest, key), staged);
        if (!matches(staged, entry)) throw Error("恢复期间备份已变化，请重试");
        if (key === "nodes.json") restoreNodeTokens(staged, current.files.has(key) ? path.join(data, key) : undefined);
        fs.utimesSync(staged, entry.mtimeMs / 1000, entry.mtimeMs / 1000);
        changes.set(key, staged);
      }
      lock?.assertOwned();
    });
  });
  return { backupDir: dest, preRestoreDir: path.join(data, "backup", "pre-restore"), restoredCount };
}

export function getBackupStatus(options: Locations & { backupDir?: string; verify?: boolean } = {}) {
  const { dest } = locations(options.dataDir, options.backupDir ?? options.destDir);
  const exists = !!stat(path.join(dest, "manifest.json"));
  const status: {
    exists: boolean; backupDir: string; backedUpAt: string | null; dbSchemaVersion: number | null; appVersion: string | null;
    fileCount: number; totalBytes: number; integrityOk: boolean | null; integrityError?: string; corruptFiles?: string[];
  } = { exists, backupDir: dest, backedUpAt: null, dbSchemaVersion: null, appVersion: null, fileCount: 0, totalBytes: 0, integrityOk: null };
  if (!exists) return status;
  try {
    const manifest = readManifest(dest);
    const entries = Object.values(manifest.files);
    Object.assign(status, { backedUpAt: manifest.backedUpAt, dbSchemaVersion: manifest.dbSchemaVersion,
      appVersion: manifest.appVersion, fileCount: entries.length, totalBytes: entries.reduce((sum, e) => sum + e.size, 0) });
    if (options.verify) { verify(dest, manifest); status.integrityOk = true; }
  } catch (error) {
    status.integrityOk = false;
    status.integrityError = error instanceof Error ? error.message : String(error);
    const corrupt = (error as { corruptFiles?: unknown })?.corruptFiles;
    if (Array.isArray(corrupt) && corrupt.every((k): k is string => typeof k === "string")) {
      status.corruptFiles = corrupt;
    }
  }
  return status;
}
