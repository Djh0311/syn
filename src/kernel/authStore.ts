import fs from "node:fs";
import path from "node:path";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { sealGcm, unsealGcm } from "../infra/secretBox";

const callerSchema = z.enum(["desktop", "cli", "mcp", "bot", "remote", "feishu", "legacy"]);
export type CallerKind = z.infer<typeof callerSchema>;
const localCallers = ["desktop", "cli", "mcp"] as const;
type LocalCaller = typeof localCallers[number];
const recordSchema = z.strictObject({
  id: z.string(), caller: callerSchema, label: z.string(), prefix: z.string(),
  salt: z.string().regex(/^[a-f0-9]{32}$/), hash: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string(), revokedAt: z.string().optional(), lastUsedAt: z.string().optional(),
});
type StoredRecord = z.infer<typeof recordSchema>;
export type PublicTokenRecord = Omit<StoredRecord, "hash" | "salt">;
const envelope = z.strictObject({
  alg: z.literal("aes-256-gcm"), iv: z.string(), tag: z.string(), ciphertext: z.string(),
});
const storeSchema = z.strictObject({
  version: z.literal(2), tokens: z.array(recordSchema),
  localSealed: z.partialRecord(z.enum(localCallers), envelope),
});
type Store = z.infer<typeof storeSchema>;
const diskSchema = storeSchema.extend({tokens:z.array(z.unknown())});
function decodeStore(data:unknown) {
  const disk = diskSchema.parse(data);
  const state:Store = {...disk,tokens:[]};
  const restricted:unknown[] = [];
  for (const row of disk.tokens) {
    const parsed = recordSchema.safeParse(row);
    if (parsed.success) state.tokens.push(parsed.data);
    else restricted.push(row);
  }
  return {state,restricted};
}
function restrictedMatch(rows:unknown[], raw:string) {
  return rows.some(row => {
    if (!row || typeof row !== "object") return false;
    const salt = Reflect.get(row,"salt"), hash = Reflect.get(row,"hash");
    return typeof salt === "string" && /^[0-9a-f]{32}$/.test(salt) &&
      typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) &&
      timingSafeEqual(digest(raw,salt),Buffer.from(hash,"hex"));
  });
}
const legacySchema = z.object({ activeTokens: z.array(z.string()), revokedTokens: z.array(z.string()).default([]) });

function publicRecord({ hash, salt, ...record }: StoredRecord): PublicTokenRecord { return record; }
function digest(raw: string, salt: string) {
  return createHmac("sha256", Buffer.from(salt, "hex")).update(raw).digest();
}
function matches(record: StoredRecord, raw: string) {
  return timingSafeEqual(digest(raw, record.salt), Buffer.from(record.hash, "hex"));
}
function makeRecord(caller: CallerKind, label: string, raw: string, generated: boolean): StoredRecord {
  const salt = randomBytes(16).toString("hex");
  return { id: randomUUID(), caller, label, prefix: generated ? ("syn_" + caller + "_").slice(0, 8) : "",
    salt, hash: digest(raw, salt).toString("hex"), createdAt: new Date().toISOString() };
}
function generate(caller: CallerKind) { return 'syn_' + caller + '_' + randomBytes(32).toString("base64url"); }
function sealKey(dir: string, machineId: string) {
  const bytes = fs.readFileSync(path.join(dir, "auth.seal"));
  if (bytes.length !== 32) throw Error("Invalid local sealing key");
  return createHmac("sha256", bytes).update(machineId).digest();
}
function seal(key: Buffer, caller: LocalCaller, raw: string): z.infer<typeof envelope> {
  const { nonceB64, tagB64, dataB64 } = sealGcm(key, raw, caller);
  return { alg: "aes-256-gcm", iv: nonceB64, tag: tagB64, ciphertext: dataB64 };
}
function unseal(key: Buffer, caller: LocalCaller, box: z.infer<typeof envelope>) {
  return unsealGcm(key, box, caller).toString("utf8");
}

export function readLocalCallerToken(dataDir: string, caller: LocalCaller): string | null {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dataDir, "auth.json"), "utf8"));
    if (data.version === undefined || data.version === 1) {
      const old = legacySchema.parse(data);
      return old.activeTokens.find(raw => !old.revokedTokens.includes(raw)) ?? null;
    }
    const {state,restricted} = decodeStore(data);
    const box = state.localSealed[caller];
    if (!box) return null;
    const { machineId } = JSON.parse(fs.readFileSync(path.join(dataDir, "machine.json"), "utf8"));
    const raw = unseal(sealKey(dataDir,machineId),caller,box);
    return !restrictedMatch(restricted,raw) && state.tokens.some(r=>!r.revokedAt && matches(r,raw)) ? raw : null;
  } catch { return null; }
}

type CachedReadOnlyAuth =
  | { stamp: string; kind: "legacy"; old: z.infer<typeof legacySchema> }
  | { stamp: string; kind: "v2"; state: Store; restricted: unknown[] };

const readOnlyAuthCache = new Map<string, CachedReadOnlyAuth>();

function loadReadOnlyAuthCached(authFile: string): CachedReadOnlyAuth {
  const st = fs.statSync(authFile);
  const stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
  const hit = readOnlyAuthCache.get(authFile);
  if (hit && hit.stamp === stamp) return hit;
  const stored = JSON.parse(fs.readFileSync(authFile, "utf8"));
  let entry: CachedReadOnlyAuth;
  if (stored.version === undefined || stored.version === 1) {
    entry = { stamp, kind: "legacy", old: legacySchema.parse(stored) };
  } else {
    const { state, restricted } = decodeStore(stored);
    entry = { stamp, kind: "v2", state, restricted };
  }
  if (readOnlyAuthCache.size >= 64 && !readOnlyAuthCache.has(authFile)) {
    const oldest = readOnlyAuthCache.keys().next().value;
    if (oldest !== undefined) readOnlyAuthCache.delete(oldest);
  }
  readOnlyAuthCache.set(authFile, entry);
  return entry;
}

// Stat-cache parsed auth.json by ino:size:mtimeMs so observer reads stay O(1) while reflecting external changes.
export function acceptsReadOnlyToken(dir: string, raw: string, initialToken?: string): boolean {
  if (!raw) return false;
  const configured = raw === initialToken || raw === process.env.SYN_V2_AUTH_TOKEN;
  const authFile = path.resolve(dir, "auth.json");
  try {
    const entry = loadReadOnlyAuthCached(authFile);
    if (entry.kind === "legacy") {
      return !entry.old.revokedTokens.includes(raw) && (configured || entry.old.activeTokens.includes(raw));
    }
    if (restrictedMatch(entry.restricted, raw)) return false;
    const record = entry.state.tokens.find((r) => matches(r, raw));
    return record ? !record.revokedAt : configured && !entry.restricted.length;
  } catch (error) {
    readOnlyAuthCache.delete(authFile);
    return (error as NodeJS.ErrnoException).code === "ENOENT" && configured;
  }
}

export const verifyReadOnlyToken = acceptsReadOnlyToken;

// The kernel holds its existing exclusive data-directory lock for this writer's lifetime.
export class AuthStore {
  readonly authFile: string;
  private key: Buffer;
  private state: Store;
  private lastSaved = 0;
  private dirty = false;
  private restricted:unknown[] = [];

  constructor(dir: string, machineId: string, initialToken?: string) {
    this.authFile = path.join(dir, "auth.json");
    const data = fs.existsSync(this.authFile) ? JSON.parse(fs.readFileSync(this.authFile, "utf8")) : undefined;
    const migrate = data === undefined || data.version === undefined || data.version === 1;
    const decoded = migrate ? undefined : decodeStore(data);
    this.state = decoded?.state ?? {version:2,tokens:[],localSealed:{}};
    this.restricted = decoded?.restricted ?? [];
    const sealFile = path.join(dir, "auth.seal");
    if (migrate && !fs.existsSync(sealFile)) fs.writeFileSync(sealFile, randomBytes(32), { flag: "wx", mode: 0o600 });
    fs.chmodSync(sealFile, 0o600);
    this.key = sealKey(dir, machineId);
    if (migrate && data !== undefined) {
      const old = legacySchema.parse(data);
      const revoked = new Set(old.revokedTokens);
      for (const raw of new Set([...old.activeTokens, ...revoked])) {
        const record = makeRecord("legacy", "Legacy pairing", raw, false);
        if (revoked.has(raw)) record.revokedAt = record.createdAt;
        this.state.tokens.push(record);
      }
    }
    let changed = migrate;
    for (const caller of localCallers) {
      if (!this.state.localSealed[caller]) {
        this.addLocal(this.state, caller);
        changed = true;
      }
    }
    for (const raw of [initialToken, process.env.SYN_V2_AUTH_TOKEN]) {
      if (raw && !this.restricted.length && !this.state.tokens.some(record => matches(record, raw))) {
        this.state.tokens.push(makeRecord("legacy", "Configured token", raw, false));
        changed = true;
      }
    }
    if (changed) this.save(this.state);
    else fs.chmodSync(this.authFile, 0o600);
  }

  private save(next: Store) {
    const temp = this.authFile + "." + randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify({...next,tokens:[...next.tokens,...this.restricted]}), { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, this.authFile);
    } finally { fs.rmSync(temp, { force: true }); }
    this.state = next;
    this.lastSaved = Date.now();
    this.dirty = false;
    readOnlyAuthCache.delete(path.resolve(this.authFile));
  }
  dispose(): void {
    if (!this.dirty) return;
    if (!fs.existsSync(path.dirname(this.authFile))) return;
    this.save(this.state);
  }
  authenticate(rawToken: string) {
    if (!rawToken || restrictedMatch(this.restricted,rawToken)) return null;
    const record = this.state.tokens.find(r => !r.revokedAt && matches(r, rawToken));
    if (!record) return null;
    record.lastUsedAt = new Date().toISOString();
    this.dirty = true;
    if (Date.now() - this.lastSaved >= 60000) this.save(this.state);
    return { tokenId: record.id, caller: record.caller, label: record.label };
  }
  accepts(rawToken: string) { return this.authenticate(rawToken) !== null; }
  listTokens() { return this.state.tokens.map(publicRecord); }
  issueToken({ caller, label }: { caller: CallerKind; label: string }) {
    callerSchema.parse(caller);
    const token = generate(caller);
    const record = makeRecord(caller, label, token, true);
    this.save({ ...this.state, tokens: [...this.state.tokens, record] });
    return { token, record: publicRecord(record) };
  }
  revokeToken(idOrRawToken: string): { revoked: boolean; tokenId?: string; caller?: CallerKind; rotated?: true } {
    const next = structuredClone(this.state);
    const record = next.tokens.find(r => r.id === idOrRawToken) ?? next.tokens.find(r => matches(r, idOrRawToken));
    if (!record || record.revokedAt) return { revoked: false };
    record.revokedAt = new Date().toISOString();
    let rotated = false;
    for (const caller of localCallers) {
      const box = next.localSealed[caller];
      if (box && caller === record.caller && matches(record, unseal(this.key, caller, box))) {
        this.addLocal(next, caller);
        rotated = true;
      }
    }
    this.save(next);
    return { revoked: true, tokenId: record.id, caller: record.caller, ...(rotated && { rotated: true }) };
  }
  private addLocal(next: Store, caller: LocalCaller) {
    const token = generate(caller);
    const record = makeRecord(caller, caller, token, true);
    next.tokens.push(record);
    next.localSealed[caller] = seal(this.key, caller, token);
    return { token, record: publicRecord(record) };
  }
  rotateLocalCallerToken(caller: LocalCaller) {
    z.enum(localCallers).parse(caller);
    const next = structuredClone(this.state);
    const box = next.localSealed[caller];
    if (box) {
      const raw = unseal(this.key, caller, box);
      const previous = next.tokens.find(r => matches(r, raw));
      if (previous) previous.revokedAt = new Date().toISOString();
    }
    const result = this.addLocal(next, caller);
    this.save(next);
    return result;
  }
}
