import { spawnSync } from "node:child_process";
import { createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { sealGcm, unsealGcm } from "./secretBox";

export type SecretBackend = {
  backend: "macos-keychain" | "macos-protected-file" | "wsl-protected-file" | "linux-protected-file";
  keyPath?: string;
  keychainService?: string;
};
export interface ProtectedKeyOptions {
  dataDir: string;
  purpose: string;
  scope: string;
  legacyPaths?: string[];
  /** Existing primary legacy slot; keep it byte-for-byte for 0.1.7 rollback. */
  legacyPointerPath?: string;
  /** Never generate a replacement when ciphertext already exists. */
  existingCiphertext?: boolean;
}
const unavailable = () => Error("Protected key store unavailable");
const absent = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
const fileBackend = (): SecretBackend["backend"] => process.platform === "darwin" ? "macos-protected-file"
  : /microsoft|wsl/i.test(release()) ? "wsl-protected-file" : "linux-protected-file";
const useKeychain = () => process.platform === "darwin" && process.env.SYN_SECRET_STORE !== "file";

export function protectedDirectory(path: string) {
  fs.mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(path);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) throw unavailable();
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isDirectory() || actual.ino !== stat.ino || actual.dev !== stat.dev) throw unavailable();
    if ((actual.mode & 0o777) !== 0o700) fs.fchmodSync(fd, 0o700);
  } finally { fs.closeSync(fd); }
}

// The descriptor, not a pre-open stat, is the authority for file checks.
export function readProtectedFile(path: string, privateMode = true): Buffer | undefined {
  let fd: number;
  try {
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    if (absent(e)) return undefined;
    throw unavailable();
  }
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || (process.getuid && s.uid !== process.getuid()) ||
        (privateMode && (s.mode & 0o777) !== 0o600) || s.size > 64 * 1024 * 1024) throw unavailable();
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

function writeFile(path: string, data: string | Buffer) {
  const tmp = path + "." + randomBytes(12).toString("hex");
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(tmp, path);
    const dir = fs.openSync(dirname(path), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally { fs.rmSync(tmp, { force: true }); }
}
const sleep = new Int32Array(new SharedArrayBuffer(4));
const sameFile = (a: fs.Stats, b: fs.Stats | undefined) => !!b && a.dev === b.dev && a.ino === b.ino;
function removeStaleLock(path: string) {
  const info = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!info) return false;
  let owner: { pid?: number; createdAt?: number } | null = null;
  try { owner = JSON.parse(readProtectedFile(path)?.toString("utf8") ?? "null"); }
  catch { /* Old empty locks and interrupted writes can still expire by mtime. */ }
  const createdAt = typeof owner?.createdAt === "number" && Number.isFinite(owner.createdAt) ? owner.createdAt : info.mtimeMs;
  const ageMs = Date.now() - createdAt;
  let stale = false;
  if (typeof owner?.pid === "number" && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
    let alive = true;
    try { process.kill(owner.pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false;
    }
    // Never steal a lock held by another live process; only same-PID orphaned sync locks >30s or dead PIDs expire.
    stale = !alive || (owner.pid === process.pid && ageMs > 30_000);
  } else {
    stale = ageMs > 30_000;
  }
  if (!stale || !info.isFile() || !sameFile(info, fs.lstatSync(path, { throwIfNoEntry: false }))) return false;
  try { fs.unlinkSync(path); return true; }
  catch (error) { if (absent(error)) return false; throw error; }
}
function locked<T>(path: string, f: () => T): T {
  const end = Date.now() + 250;
  let recovered = false;
  let fd: number;
  for (;;) {
    try { fd = fs.openSync(path, "wx", 0o600); break; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() >= end) throw unavailable();
      if (!recovered && removeStaleLock(path)) { recovered = true; continue; }
      Atomics.wait(sleep, 0, 0, 5);
    }
  }
  const identity = fs.fstatSync(fd);
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    return f();
  } finally {
    try { if (sameFile(identity, fs.lstatSync(path, { throwIfNoEntry: false }))) fs.unlinkSync(path); }
    finally { fs.closeSync(fd); }
  }
}

// No secret ever enters spawn argv, a shell, or inherited stdio. A locked or
// noninteractive keychain must not block the daemon waiting for a GUI prompt.
function security(command: string) {
  return spawnSync("/usr/bin/security", ["-i"], {
    input: command + "\n", encoding: "utf8", timeout: 1500, killSignal: "SIGKILL", maxBuffer: 16384,
    stdio: ["pipe", "pipe", "pipe"],
  });
}
const quote = (s: string) => '"' + s.replace(/["\\]/g, "\\$&") + '"';
function lookup(args: string): Buffer | "missing" | undefined {
  const r = security("find-generic-password " + args + " -w");
  if (r.error) return undefined;
  const match = r.stdout?.split(/\r?\n/).map(line => line.replace(/^security>\s*/, "").trim()).find(line => /^[a-zA-Z0-9_-]{43}$/.test(line));
  if (r.status === 0 && match) return Buffer.from(match, "base64url");
  if (r.status === 44 || /could not be found in the keychain/i.test(r.stderr ?? "")) return "missing";
  return undefined;
}
function machineId(dir: string, create: boolean) {
  for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const id = fs.readFileSync(file, "utf8").trim();
      if (/^[a-f0-9]{32}$/i.test(id)) return id;
    } catch { /* fallback on platforms without machine-id */ }
  }
  const path = join(dir, "machine-salt");
  let salt = readProtectedFile(path);
  if (!salt && create) { salt = randomBytes(32); writeFile(path, salt); }
  if (salt?.length !== 32) throw unavailable();
  return salt;
}
function legacyKey(raw: Buffer, file: string) {
  if (!file.endsWith(".json") && raw.length === 32) return raw;
  try {
    const encoded: unknown = JSON.parse(raw.toString("utf8"));
    if (typeof encoded === "string" && /^[a-zA-Z0-9+/]{43}=$/.test(encoded)) return Buffer.from(encoded, "base64");
  } catch { /* generic failure below */ }
  throw unavailable();
}

const keyCache = new Map<string, { key: Buffer; description: SecretBackend }>();
export function clearProtectedKeyCacheForTests() { keyCache.clear(); }

export class ProtectedKeyStore {
  private dir: string;
  constructor(private options: ProtectedKeyOptions) {
    if (!/^[a-z0-9][a-z0-9.-]{0,80}$/.test(options.purpose) || !options.scope || /[\x00-\x1f\x7f]/.test(options.scope)) throw unavailable();
    this.dir = join(resolve(options.dataDir), "keystore");
  }
  describeSecretBackend(): SecretBackend {
    return { ...this.load().description };
  }
  loadOrCreateProtectedKey(): Buffer { return Buffer.from(this.load().key); }
  private load() {
    const cacheId = JSON.stringify([this.dir, this.options.purpose, this.options.scope, process.platform, process.env.SYN_SECRET_STORE]);
    const cached = keyCache.get(cacheId);
    if (cached) return cached;
    try {
      protectedDirectory(this.dir);
      const loaded = locked(join(this.dir, ".keys.lock"), () => this.loadLocked());
      keyCache.set(cacheId, loaded);
      return loaded;
    } catch { throw unavailable(); }
  }
  private loadLocked() {
    const { purpose, scope, existingCiphertext, legacyPaths = [], legacyPointerPath } = this.options;
    const slot = JSON.stringify([purpose, scope]);
    const id = createHash("sha256").update(slot).digest("hex");
    const path = join(this.dir, id + ".json");
    const keyPath = join(this.dir, "root.key");
    const service = "syn-v2." + purpose;
    const args = "-s " + quote(service) + " -a " + quote(scope);
    const raw = readProtectedFile(path);
    const record = raw && JSON.parse(raw.toString("utf8"));
    if (raw && (!record || !["keychain", "derived", "wrapped"].includes(record.kind))) throw unavailable();
    const marker = JSON.stringify({ version: 1, storage: "protected-keystore", slot: id });
    const pointer = legacyPointerPath ? readProtectedFile(legacyPointerPath, false) : undefined;
    const old = [...new Set([...legacyPaths, ...(legacyPointerPath ? [legacyPointerPath] : [])])]
      .map(file => [file, file === legacyPointerPath ? pointer : readProtectedFile(file, false)] as const)
      .filter(([file, value]) => value !== undefined && !(file === legacyPointerPath && value.toString() === marker));
    const legacy = old.length ? legacyKey(old[0][1]!, old[0][0]) : undefined;
    if (legacy && old.some(([file, value]) => !timingSafeEqual(legacy, legacyKey(value!, file)))) throw unavailable();
    // Do not replace or delete any old key slots: 0.1.7 still reads them.
    const derive = (create: boolean) => {
      let root = readProtectedFile(keyPath);
      if (!root && create) { root = randomBytes(32); writeFile(keyPath, root); }
      if (!root || root.length !== 32) throw unavailable();
      return Buffer.from(hkdfSync("sha256", root, machineId(this.dir, create), "syn-v2:" + slot, 32));
    };
    const fallback = () => {
      if (!record || record.kind === "keychain") return legacy;
      const derived = derive(false);
      if (record.kind === "derived") return derived;
      const result = unsealGcm(derived, record, slot);
      if (result.length !== 32) throw unavailable();
      return result;
    };
    // Retain an independent machine-bound fallback for noninteractive starts.
    const persistFile = (key?: Buffer, rewrap = false) => {
      if (legacy && (!key || !timingSafeEqual(legacy, key))) throw unavailable();
      if (rewrap || !record || record.kind === "keychain") {
        const derived = derive(true);
        if (!key || timingSafeEqual(derived, key)) {
          key = derived;
          writeFile(path, JSON.stringify({ kind: "derived" }));
        } else {
          const sealed = sealGcm(derived, key, slot);
          writeFile(path, JSON.stringify({ kind: "wrapped", nonce: sealed.nonceB64, tag: sealed.tagB64, data: sealed.dataB64 }));
        }
      }
      return { key: key!, description: { backend: fileBackend(), keyPath } };
    };
    const chain = useKeychain() ? lookup(args) : undefined;
    let local: Buffer | undefined;
    try { local = fallback(); }
    catch (e) { if (!Buffer.isBuffer(chain)) throw e; }
    if (Buffer.isBuffer(chain)) {
      if (legacy && !timingSafeEqual(legacy, chain)) throw unavailable();
      // Keychain survives changes to local derivation (e.g. an older hostname
      // salt). Repair a missing, unreadable or nonmatching fallback from it.
      if (!local || !timingSafeEqual(local, chain) || !record || record.kind === "keychain") persistFile(chain, true);
      return { key: chain, description: { backend: "macos-keychain", keychainService: service } as const };
    }
    if ((record?.kind === "keychain" || existingCiphertext) && !local) throw unavailable();
    const file = persistFile(local);
    if (chain === "missing") {
      security("add-generic-password " + args + " -w " + file.key.toString("base64url"));
      const verified = lookup(args);
      if (Buffer.isBuffer(verified) && timingSafeEqual(file.key, verified))
        return { key: verified, description: { backend: "macos-keychain", keychainService: service } as const };
    }
    return file;
  }
}

export function loadOrCreateProtectedKey(options: ProtectedKeyOptions) {
  const store = new ProtectedKeyStore(options);
  const key = store.loadOrCreateProtectedKey();
  return { key, ...store.describeSecretBackend() };
}
export function describeSecretBackend(options: ProtectedKeyOptions): SecretBackend {
  return new ProtectedKeyStore(options).describeSecretBackend();
}
