import fs from "node:fs";
import { spawn } from "node:child_process";
import { createHash, createHmac, timingSafeEqual, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { guardAccount, RedlineBlockedError } from "../infra/gateway/redlineGate";
import { fail, isRow, type Row } from "../infra/gateway/storage";
import {
  LEGACY_MAGPIE_ACCOUNT_FILES,
  LEGACY_MAGPIE_COLD_FILES,
  LEGACY_MAGPIE_LOCK_FILES,
  resolveMagpiePaths,
} from "../adapters/legacy-magpie/paths";
import { GatewayCutoverPhase, GatewayMigrationRequest, GatewayMigrationRollbackRequest, isCoreNativeProvider } from "../shared/gatewayVaultProtocol";
import { redactSecrets } from "../shared/redaction";
import { assertSynRenewalProvider, loadRenewalOwnershipPolicy, resolveAccountRenewalOwner, setAccountRenewalOwner, validateRefreshIdentity, type RenewalOwner } from "../shared/renewalOwnership";
import { sealGcm, unsealGcm } from "../infra/secretBox";
import { ProtectedKeyStore, protectedDirectory, readProtectedFile } from "../infra/secretStore";
import { AccountVault, authExpiry, isNativeProvider, normalizeNativeAuth, registerAccountSecrets, rosterRow, type AccountMetadata, type VaultPaths } from "./accountVault";
import { atomicWriteSync, maskAccountSecrets, withSyncLock } from "./mcpVault";

const files = LEGACY_MAGPIE_ACCOUNT_FILES;
type SourceFile = typeof files[number];
type Options = VaultPaths & { configHome: string; provider: string; accountId: string; slot?: string };
export const magpieMigrationInput = GatewayMigrationRequest.extend({
  slot: z.string().regex(/^slot-[a-f0-9]{16}$/i).optional(),
});
export const magpieRollbackInput = GatewayMigrationRollbackRequest;
type MigrationOptions = VaultPaths & { configHome: string; onLog?: (level: "info", message: string) => void } & z.infer<typeof magpieMigrationInput>;
const safeCutoverReason = (error: unknown): string => {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  return redactSecrets(maskAccountSecrets(raw)).split(/\r?\n/, 1)[0]?.trim().slice(0, 240) ?? "";
};
const stopMessage = "请先停 Magpie 再迁移";
export function assertMagpieStopped(input: { dryRun?: unknown; magpieStopped?: unknown }) {
  if (input.dryRun !== true && input.magpieStopped !== true) fail(stopMessage, 409);
}
const unavailable = () => fail("Magpie account storage unavailable or unsupported", 409);
const canonical = (p: string) => p.toLowerCase().replace(/^plugin:/, "").replace(/^agy$/, "antigravity");
function ensureConfig(configHome: string) {
  const stat = fs.lstatSync(configHome, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || (process.getuid && stat.uid !== process.getuid())) unavailable();
}
function read(file: string) {
  try {
    const raw = readProtectedFile(file, false);
    return raw ? JSON.parse(raw.toString()) : undefined;
  } catch { return unavailable(); }
}
// A separate interpreter owns the flocks while Node performs synchronous I/O.
// Its stdin is a lifetime pipe, not a channel for source account data.
const flockProgram = `
import contextlib, fcntl, os, stat, sys
with contextlib.ExitStack() as locks:
    for path in sys.argv[1:]:
        fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        locks.callback(os.close, fd)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid():
            raise ValueError("invalid lock file")
        fcntl.flock(fd, fcntl.LOCK_EX)
    print("locked", flush=True)
    sys.stdin.buffer.read()
`;
async function withMagpieLocks<T>(configHome: string, run: () => T): Promise<T> {
  ensureConfig(configHome);
  const names = LEGACY_MAGPIE_LOCK_FILES;
  const child = spawn("python3", ["-I", "-c", flockProgram, ...names.map(name => resolve(configHome, name))], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  child.stdin.on("error", () => {});
  let timer: NodeJS.Timeout | undefined;
  try {
    const locked = await new Promise<boolean>(resolve => {
      let output = "";
      child.once("error", () => resolve(false));
      child.once("exit", () => resolve(false));
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
        if (output.includes("\n") || output.length > 32) resolve(output === "locked\n");
      });
      timer = setTimeout(() => resolve(false), 5000);
    });
    if (!locked) {
      child.kill("SIGKILL");
      fail("无法取得 Magpie 文件锁；请确认 python3 可用且 Magpie 已停止", 409);
    }
    return run();
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    await closed;
  }
}
export class MigrationSlotConflict extends Error {
  readonly statusCode = 409;
  readonly code = "MIGRATION_SLOT_CONFLICT";
  constructor(readonly slots: string[]) {
    super(`Ambiguous Magpie account: multiple slots (${slots.join(", ")}) match; specify explicit slot or remove duplicate entries`);
  }
}

function locate(options: Options, rollback = false) {
  ensureConfig(options.configHome);
  const target = options.accountId.toLowerCase();
  const provider = canonical(options.provider);
  const journal = location(options).journal;
  const saved = fs.existsSync(journal) ? readJournal(journal).rows : [];
  const candidates = files.flatMap(file => {
    const path = join(options.configHome, file), doc = read(path);
    const matches: { row: Row; slot: string; logical: string }[] = [];
    const visit = (value: unknown, p?: string, fallback?: string, trail: (string | number)[] = []) => {
      if (trail.length > 8) return unavailable();
      if (Array.isArray(value)) {
        value.forEach((child, i) => visit(child, p, undefined, [...trail, i]));
        return;
      }
      if (!isRow(value)) return;
      const source = value.provider ?? value.agent ?? value.source ?? p;
      const id = value.accountId ?? value.user ?? value.email ?? value.metadata?.email ??
        value.auth?.metadata?.email ?? value.credentials?.metadata?.email ?? value.id ?? fallback;
      const objectPath = trail.filter(key => typeof key === "string");
      const identity = objectPath.length === trail.length ? [provider, file, trail] :
        [provider, file, objectPath, typeof id === "string" ? id.toLowerCase() : id, value.id];
      const slot = "slot-" + createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
      if (typeof source === "string" && canonical(source) === provider &&
          [id, fallback, ...(provider === "devin" ? [value.metadata?.server, value.auth?.metadata?.server].flatMap(server=>typeof server === "string" && typeof id === "string" ? [id+" · "+server] : []) : [])].some(candidate => typeof candidate === "string" && candidate.toLowerCase() === target)) {
        guardAccount(provider, options.accountId, value);
        matches.push({ row: value, slot, logical: String(fallback ?? value.id ?? slot).toLowerCase() });
        return;
      }
      for (const [key, child] of Object.entries(value)) {
        if (!isRow(child) && !Array.isArray(child)) continue;
        const next = [...trail, key], [prefix, ...suffix] = key.split("#");
        if (["accounts", "logins", "providers", "plugins", "entries", "slots"].includes(key)) visit(child, source, undefined, next);
        else if (canonical(prefix) === provider) visit(child, provider, suffix.join("#") || undefined, next);
        else if (key.toLowerCase() === provider + "/" + target) visit(child, provider, target, next);
        else if (typeof source === "string" && canonical(source) === provider &&
            !["auth", "credentials", "metadata", "token", "tokens"].includes(key)) visit(child, source, key, next);
      }
    };
    visit(doc);
    return matches.map(m => ({ ...m, file, path, doc }));
  });
  const requestedSlot = !saved.length && options.slot ? options.slot.toLowerCase() : undefined;
  if (requestedSlot && !candidates.some(r => r.slot.toLowerCase() === requestedSlot)) {
    fail(`Requested Magpie slot not found: ${options.slot}`, 404);
  }
  const slots = candidates.map(r => r.slot);
  if (!requestedSlot && new Set(slots).size !== slots.length) throw new MigrationSlotConflict([...new Set(slots)]);
  const ambiguous = !requestedSlot && files.some(file => candidates.filter(r => r.file === file).length > 1);
  let chosen: typeof candidates[number] | undefined;
  if (!saved.length && ambiguous) {
    const live = candidates.filter(({ row }) => {
      const auth = { ...row, ...authSlot(row) };
      const credential = Object.keys(auth).some(k => /^(access(_?token)?|refresh(_?token)?|id_?token|tokens?|api_?key|key|cookies?)$/i.test(k) && auth[k]);
      return credential && authExpiry({ ...auth, expires: auth.authExpiry ?? auth.expires }) > Date.now();
    });
    if (!live.length || new Set(live.map(r => r.logical)).size !== 1) throw new MigrationSlotConflict(slots);
    chosen = live.find(r => r.file === "plugin-auth.json") ?? live[0];
  }
  return files.flatMap(file => {
    const matches = candidates.filter(r => r.file === file);
    const siblings = matches.map(r => r.slot).sort();
    let selected = matches;
    if (saved.length) {
      const pin = saved.find(r => r.file === file);
      if (!pin && !matches.length) return [];
      if (!pin || !matches.length || (rollback && !pin.slot) || (!rollback && pin.peers && stable(pin.peers) !== stable(siblings)) ||
          (!pin.slot && matches.length > 1)) fail("Magpie source changed since cutover", 409);
      selected = pin.slot ? matches.filter(r => r.slot === pin.slot) : matches;
      if (selected.length !== 1) fail("Magpie source changed since cutover", 409);
    } else if (requestedSlot) {
      selected = matches.filter(r => r.slot.toLowerCase() === requestedSlot);
    } else if (chosen && matches.length) {
      const related = matches.filter(r => r.logical === chosen.logical);
      // A single plain roster row can represent the whole account.
      selected = related.length ? related : matches.filter(r => matches.length === 1 && r.logical === r.slot);
      if (selected.length !== 1) throw new MigrationSlotConflict(slots);
    }
    return selected.map(r => ({ ...r, peers: siblings, selectedSlot: requestedSlot ? selected[0]?.slot : chosen?.slot }));
  });
}
const authKeys = ["type", "access", "access_token", "accessToken", "refresh", "refresh_token", "refreshToken", "cookie", "cookies", "expires", "expiresAt", "expires_at", "rotating", "project", "apiKey", "api_key", "token", "id_token", "idToken", "key", "windsurf_api_key", "api_server_url", "devin_webapp_host", "devin_api_url", "orgId", "activeOrganizationId", "organization_id", "region"];
function authSlot(row: Row) {
  for (const field of ["auth", "credentials"]) if (isRow(row[field])) return row[field] as Row;
  return row;
}
function newerCodexHome(login: Row, slot: Row, options: Options): Row | undefined {
  if (typeof login.home !== "string" || !login.home) return;
  const config = fs.realpathSync(options.configHome);
  const root = resolveMagpiePaths({ magpieConfigDir: config }).codexDir;
  let home: string;
  try { home = fs.realpathSync(resolve(config, login.home)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    return fail("Codex Home unavailable", 409);
  }
  const rel = relative(root, home);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return;
  let document: unknown;
  try {
    const raw = readProtectedFile(join(home, "auth.json"), false);
    if (!raw) return;
    document = JSON.parse(raw.toString("utf8"));
  } catch { return fail("Codex Home credentials unavailable", 409); }
  if (!isRow(document) || !isRow(document.tokens)) fail("Codex Home credentials unavailable", 409);
  guardAccount(options.provider, options.accountId, document);
  const homeId = document.tokens.account_id, loginId = slot.tokens?.account_id;
  if (typeof homeId !== "string" || !homeId || homeId !== loginId) fail("Codex Home account_id mismatch", 409);
  const last = (v: unknown) => typeof v === "string" ? Date.parse(v) : NaN;
  const logAt = last(slot.last_refresh ?? slot.lastRefresh ?? login.last_refresh);
  if (!(last(document.last_refresh) > (Number.isFinite(logAt) ? logAt : -Infinity))) return;
  const auth = normalizeNativeAuth("codex", document);
  if (!auth.refresh || !auth.chatgptAccountId) fail("Newer Codex Home credentials are incomplete", 409);
  return auth;
}
function extract(row: Row, options: Options, file: SourceFile): Row | undefined {
  const slot = authSlot(row);
  guardAccount(options.provider, options.accountId, slot);
  if (isCoreNativeProvider(options.provider)) {
    const homeAuth = options.provider === "codex" && file === "logins.json" ? newerCodexHome(row, slot, options) : undefined;
    const auth = homeAuth ?? normalizeNativeAuth(options.provider, slot === row ? row : { ...row, auth: undefined, credentials: undefined, ...slot }, false);
    return auth.access || auth.refresh ? { ...auth, accountId: options.accountId } : undefined;
  }
  const auth = Object.fromEntries(authKeys.filter(k => Object.hasOwn(slot, k)).map(k => [k, slot[k]]));
  registerAccountSecrets(slot === row ? auth : slot);
  if (!Object.keys(auth).some(k => /access|refresh|cookie|token|key/i.test(k) && !!auth[k])) return undefined;
  const server = row.metadata?.server ?? slot.metadata?.server;
  const material = { ...(slot === row ? auth : slot) };
  if (options.provider === "factory") {
    for (const field of ["orgId", "activeOrganizationId", "organization_id", "region"] as const) {
      if (material[field] === undefined && typeof row[field] === "string" && row[field]) {
        material[field] = row[field];
      }
    }
    if (material.activeOrganizationId === undefined && typeof material.organization_id === "string") {
      material.activeOrganizationId = material.organization_id;
    }
  }
  delete material.metadata;
  if (typeof server === "string") material.metadata = { server };
  return { ...material, accountId: options.accountId };
}
const rowSchema = z.strictObject({ file: z.enum(files), on: z.boolean().optional(), hasAuth: z.boolean(),
  peers: z.array(z.string().regex(/^slot-[a-f0-9]{16}$/)).optional(),
  slot: z.string().regex(/^slot-[a-f0-9]{16}$/).optional(), rowSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(), restoredSha256: z.string().regex(/^[a-f0-9]{64}$/).optional() });
const journalSchema = z.strictObject({ owner: z.enum(["magpie", "external", "claude-cli"]),
  rows: z.array(rowSchema).min(1), phase: GatewayCutoverPhase.optional() });
const location = (o: Options) => {
  if (/^slot-[a-f0-9]{16}$/i.test(o.accountId)) {
    fail("accountId cannot be a raw slot ID; provide accountId and optional slot field", 409);
  }
  guardAccount(o.provider, o.accountId);
  validateRefreshIdentity(o.provider, { accountId: o.accountId });
  const dir = join(o.stateDir, "accounts", "cutover");
  const id = createHash("sha256").update(JSON.stringify([resolve(o.configHome), o.provider, o.accountId.toLowerCase()])).digest("hex");
  return { dir, journal: join(dir, id + ".json"), id };
};
const stable = (v: unknown): string => JSON.stringify(v, (_key, item) => isRow(item) ?
  Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
const hash = (row: Row) => createHash("sha256").update(stable(row)).digest("hex");
const ownerOf = (o: Options) => resolveAccountRenewalOwner(loadRenewalOwnershipPolicy(o.dataDir), o.provider, o.accountId).owner;
function putOwner(o: Options, owner: RenewalOwner) {
  return setAccountRenewalOwner(o.dataDir, { provider: o.provider, accountId: o.accountId, owner });
}
function sameSource(path: string, expected: Row) {
  if (stable(read(path)) !== stable(expected)) fail("Magpie account store changed during cutover", 409);
}
function readJournal(file: string) {
  const parsed = journalSchema.safeParse(read(file));
  if (!parsed.success) return fail("No rollback journal for this account", 404);
  return parsed.data;
}
export function accountCutoverPhase(options: Options): z.infer<typeof GatewayCutoverPhase> | undefined {
  try {
    const { dir, journal } = location(options);
    if (!fs.lstatSync(join(options.stateDir, "accounts"), { throwIfNoEntry: false })?.isDirectory() ||
        !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    const raw = readProtectedFile(journal);
    if (!raw) return;
    const parsed = journalSchema.safeParse(JSON.parse(raw.toString("utf8")));
    return parsed.success ? parsed.data.phase : undefined;
  } catch { return undefined; }
}
function disabledMatches(rows: ReturnType<typeof locate>, saved: z.infer<typeof rowSchema>[]) {
  return rows.length === saved.length && saved.every(entry => rows.some(r => r.file === entry.file && r.row.on === false && hash(r.row) === entry.rowSha256));
}
// Allow the existing PUT to repair ownership only for an already-cut-over
// account whose source rows still match the disabled journal preimage.
export function canResumeMigrationOwnership(options: Options): boolean {
  try {
    if (accountCutoverPhase(options) !== "migrated") return false;
    return disabledMatches(locate(options), readJournal(location(options).journal).rows);
  } catch { return false; }
}
const MAX_SEALED_CUTOVER_BACKUPS = 20;
function pruneSealedCutoverBackups(dir: string, keep = MAX_SEALED_CUTOVER_BACKUPS) {
  const sealed = fs.readdirSync(dir).filter(name => name.endsWith(".sealed")).sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  for (const obsolete of sealed.slice(keep)) {
    try { fs.unlinkSync(join(dir, obsolete)); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw Error(`Failed to prune obsolete cutover backup ${obsolete}: ${safeCutoverReason(err)}`);
      }
    }
  }
}
export async function migrateAccountFromMagpie(options: MigrationOptions, existingVault?: AccountVault) {
  const { dir, journal, id } = location(options);
  assertMagpieStopped(options);
  assertSynRenewalProvider(options.provider);
  const vault = existingVault ?? new AccountVault(options);
  const { accountId, provider } = options;
  const run = () => {
    const before = ownerOf(options);
    if (before === "syn-gateway" || fs.existsSync(journal) || vault.getAuth(provider, accountId)) fail("Account already migrated, staged or imported", 409);
    const rows = locate(options);
    const material = rows.map(r => extract(r.row, options, r.file));
    const handles = material.filter(a => a !== undefined);
    if (!handles.length) fail("No credentials for the specified Magpie account", 404);
    let auth = handles[0];
    if (provider === "codex") {
      const login = rows.find(r => r.file === "logins.json")?.row;
      // The legacy login id is not necessarily the user/lease identity.
      auth = { ...auth, ...(typeof login?.id === "string" && { routingId: login.id }),
        ...(typeof login?.home === "string" && { routingHome: login.home }) };
    }
    if (isCoreNativeProvider(provider)) {
      // AGY may have both a built-in and a plugin copy. Require matching
      // credentials on overlap, but tolerate missing optional metadata.
      for (const next of handles.slice(1)) {
        for (const key of ["access", "refresh", "project", "chatgptAccountId", "idToken"]) {
          if (auth[key] !== undefined && next[key] !== undefined && auth[key] !== next[key])
            fail("Conflicting Magpie credentials for the specified account", 409);
        }
        auth = { ...next, ...auth, expires: Math.max(authExpiry(auth) || 0, authExpiry(next) || 0) || undefined };
      }
      if (!auth.refresh || (provider === "codex" && !auth.chatgptAccountId))
        fail("Native Magpie account is missing required renewal or account fields", 409);
    } else if (handles.some(a => stable(a) !== stable(auth))) fail("Conflicting Magpie credentials for the specified account", 409);
    const enabled = rows.some(({ file, row }) => (file === "logins.json" || Object.hasOwn(row, "on")) && row.on !== false);
    const selectedSlot = rows.find(r => r.selectedSlot)?.selectedSlot;
    if (selectedSlot) options.onLog?.("info", selectedSlot);
    const summary = { provider, accountId, ...(selectedSlot && { selectedSlot }), renewalOwner: "syn-gateway" as const, magpieDisabled: !enabled || options.disableInMagpie === true };
    if (options.dryRun) return { ...summary, dryRun: true };
    if (enabled && !options.disableInMagpie) fail("Disable the Magpie account before assigning renewal to Syn", 409);
    const meta: AccountMetadata = { provider, accountId, on: enabled };
    for (const { row } of rows) {
      for (const key of ["alias", "plan", "subscriptionType"] as const) if (typeof row[key] === "string") meta[key] = row[key];
      if (typeof row.first === "boolean") meta.preferred = row.first;
      else if (typeof row.preferred === "boolean") meta.preferred = row.preferred;
      if (typeof row.held === "boolean") meta.held = row.held;
    }
    rosterRow.parse(meta);
    const stamp = new Date().toISOString().replaceAll(":", "-") + "-" + randomUUID();
    for (const { row, file } of rows) atomicWriteSync(join(dir, stamp + "-" + id + "-" + file + ".sealed"), vault.sealCutoverBackup(provider, accountId, row));
    pruneSealedCutoverBackups(dir);
    const saved = rows.map((r, i) => ({ file: r.file, slot: r.slot, peers: r.peers, on: typeof r.row.on === "boolean" ? r.row.on : undefined,
      hasAuth: !!material[i], rowSha256: hash({ ...r.row, on: false }) }));
    const writeJournal = (phase: "staged" | "migrated") => atomicWriteSync(journal, JSON.stringify({ owner: before, rows: saved, phase }));
    writeJournal("staged");
    const changed = new Set<SourceFile>();
    try {
      for (const { file, row, path, doc } of rows) if (row.on !== false) {
        sameSource(path, doc);
        row.on = false;
        atomicWriteSync(path, JSON.stringify(doc));
        changed.add(file);
      }
      if (!disabledMatches(locate(options), saved)) fail("Magpie source changed during cutover", 409);
      vault.upsert(meta, auth);
      // The journal is durable before granting Syn renewal. A crash before
      // putOwner leaves Magpie disabled and the cutover recoverable.
      writeJournal("migrated");
      if (ownerOf(options) !== before) fail("Renewal owner changed during cutover", 409);
      putOwner(options, "syn-gateway");
      return { ...summary, dryRun: false };
    } catch (error) {
      // Undo only the on flags we wrote; never replace a concurrent writer's
      // credential or unrelated account data. Leave the journal if recovery fails.
      let rollbackError: string | undefined;
      try {
        if (ownerOf(options) === before) {
          const current = locate(options);
          for (const entry of saved) {
            if (!changed.has(entry.file)) continue;
            const row = current.find(r => r.file === entry.file);
            if (!row) fail("Magpie source changed during cutover", 409);
            if (row.row.on === false) {
              sameSource(row.path, row.doc);
              if (entry.on === undefined) delete row.row.on;
              else row.row.on = entry.on;
              atomicWriteSync(row.path, JSON.stringify(row.doc));
            }
          }
          if (vault.getAuth(provider, accountId)) vault.delete(provider, accountId);
          fs.unlinkSync(journal);
        }
      } catch (cleanupErr) {
        rollbackError = safeCutoverReason(cleanupErr);
        options.onLog?.("info", `cutover rollback warning: ${rollbackError}`);
      }
      if ((error as { statusCode?: number }).statusCode) throw error;
      const reason = safeCutoverReason(error);
      const detail = [reason, rollbackError ? `rollback failed: ${rollbackError}` : ""].filter(Boolean).join("; ");
      return fail(detail ? `Magpie cutover failed: ${detail}` : "Magpie cutover failed; check the migration journal", 409);
    }
  };
  if (options.dryRun) return run();
  return withMagpieLocks(options.configHome, () => {
    protectedDirectory(join(options.stateDir, "accounts"));
    protectedDirectory(dir);
    return withSyncLock(join(dir, "migration.lock"), run);
  });
}

export class MigrationVerifyError extends Error {
  readonly statusCode = 409;
  constructor(readonly reason: "migrated-not-owned" | "vault-missing" | "vault-incomplete") { super(reason); }
}
export function verifyAccountMigration(options: Options, existingVault?: AccountVault) {
  const { dir, journal } = location(options);
  assertSynRenewalProvider(options.provider);
  if (!fs.lstatSync(join(options.stateDir, "accounts"), { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return fail("No migration journal for this account", 404);
  const saved = readJournal(journal);
  if (saved.phase !== "migrated" || !disabledMatches(locate(options), saved.rows))
    return fail("Magpie source changed or is no longer disabled", 409);
  const { provider, accountId } = options;
  if (ownerOf(options) !== "syn-gateway") throw new MigrationVerifyError("migrated-not-owned");
  let auth: Row | undefined;
  try { auth = (existingVault ?? new AccountVault(options)).getAuth(provider, accountId); }
  catch (error) {
    if (error instanceof RedlineBlockedError) throw error;
    throw new MigrationVerifyError("vault-incomplete");
  }
  if (!auth) throw new MigrationVerifyError("vault-missing");
  if (isNativeProvider(provider)) {
    const missing =
      provider === "codex"
        ? !auth.refresh || !auth.chatgptAccountId
        : provider === "antigravity"
          ? !auth.refresh
          : provider === "devin"
            ? !auth.key && !auth.windsurf_api_key && !auth.access
            : !auth.access && !auth.refresh && !auth.key;
    if (missing) throw new MigrationVerifyError("vault-incomplete");
  }
  return { provider, accountId, ok: true as const };
}

function restorePluginAuth(row: Row, auth: Row) {
  const slot = authSlot(row);
  for (const [key, value] of Object.entries(auth)) {
    if (!["provider", "accountId", "source", "metadata"].includes(key) && (slot !== row || authKeys.includes(key)))
      slot[key] = value;
  }
}
function restoreNativeAuth(file: SourceFile, row: Row, provider: string, auth: Row) {
  const slot = authSlot(row);
  if (provider === "codex") {
    slot.tokens = { ...slot.tokens, access_token: auth.access, id_token: auth.idToken, refresh_token: auth.refresh,
      account_id: auth.chatgptAccountId };
    if (auth.lastRefresh) slot.last_refresh = auth.lastRefresh;
    // If the legacy row also has expiry aliases, don't leave stale values.
    for (const key of ["expires", "expiresAt", "expires_at"]) if (Object.hasOwn(slot, key)) slot[key] = auth.expires;
  } else if (file === "plugin-auth.json" || (Object.hasOwn(slot, "refresh") && !Object.hasOwn(slot, "refresh_token"))) {
    const packed = auth.refresh + "|" + auth.project;
    Object.assign(slot, { access: auth.access, refresh: packed, expires: auth.expires });
    if (Object.hasOwn(slot, "project")) slot.project = auth.project;
  } else {
    Object.assign(slot, { access_token: auth.access, refresh_token: auth.refresh, expiry_date: auth.expires, project: auth.project });
  }
}
export async function rollbackAccountMigration(options: Options & { magpieStopped?: boolean }, existingVault?: AccountVault) {
  const { dir, journal } = location(options);
  const { provider, accountId } = options;
  const native = isCoreNativeProvider(provider);
  assertSynRenewalProvider(provider);
  if (native && options.magpieStopped !== true) fail("原生账号回滚前须先停 Magpie", 409);
  const vault = existingVault ?? new AccountVault(options);
  // Check before waiting on the flock, and again inside it before any write.
  const assertIdle = () => { if (vault.hasAccountAuthOp(provider, accountId)) fail("Account renewal still in progress", 409); };
  assertIdle();
  return withMagpieLocks(options.configHome, () => {
    protectedDirectory(join(options.stateDir, "accounts"));
    protectedDirectory(dir);
    return withSyncLock(join(dir, "migration.lock"), () => {
      const saved = readJournal(journal);
      assertIdle();
      const owner = ownerOf(options);
      if (owner !== "syn-gateway" && saved.phase !== "auth-restored") fail("请先把续期归属改回 syn-gateway 再回滚", 409);
      if (owner !== "syn-gateway" && owner !== saved.owner) fail("Renewal owner changed since cutover", 409);
      const sources = () => {
        const rows = locate(options,true);
        if (rows.length !== saved.rows.length || saved.rows.some(s => !rows.some(r => r.file === s.file)))
          fail("Magpie account changed since cutover", 409);
        return rows;
      };
      if (owner === "syn-gateway") {
        const auth = vault.getAuth(provider, accountId);
        if (!auth) fail("Vault account unavailable for rollback", 409);
        // Choose the fallback once so the journal preimage and the actual row
        // have the same digest when a legacy Codex grant has no last_refresh.
        if (provider === "codex" && !auth.lastRefresh) auth.lastRefresh = new Date().toISOString();
        // Repeat this pass while Syn still owns renewal. A rotation may have
        // completed after a failed attempt to hand ownership back.
        // First pass: every copy gets the current credential while still disabled.
        const rows = sources();
        // Store the expected post-write digest before touching a file, so a
        // partial write can be retried without overwriting unrelated edits.
        for (const { file, row } of rows) {
          const entry = saved.rows.find(s => s.file === file)!;
          const digest = hash(row);
          if (row.on !== false || (digest !== entry.rowSha256 && digest !== entry.restoredSha256))
            fail("Magpie account changed since cutover", 409);
          entry.rowSha256 = digest;
          const next = structuredClone(row);
          if (entry.hasAuth) {
            if (native) restoreNativeAuth(file, next, provider, auth);
            else restorePluginAuth(next, auth);
          }
          entry.restoredSha256 = hash(next);
        }
        atomicWriteSync(journal, JSON.stringify(saved));
        for (const { file, row, path, doc } of rows) {
          sameSource(path, doc);
          const entry = saved.rows.find(s => s.file === file)!;
          if (entry.hasAuth) {
            if (native) restoreNativeAuth(file, row, provider, auth);
            else restorePluginAuth(row, auth);
          }
          atomicWriteSync(path, JSON.stringify(doc));
        }
        if (!sources().every(({ file, row }) => row.on === false && hash(row) === saved.rows.find(s => s.file === file)!.restoredSha256))
          fail("Magpie account changed during rollback", 409);
        saved.phase = "auth-restored";
        atomicWriteSync(journal, JSON.stringify(saved));
        putOwner(options, saved.owner);
      }
      // Second pass (also resume point): if old ownership has already been
      // restored, never copy Syn's credentials over a fresh Magpie rotation.
      for (const { file, row, path, doc } of sources()) {
        sameSource(path, doc);
        const savedOn = saved.rows.find(s => s.file === file)!.on;
        if (savedOn === undefined) delete row.on;
        else row.on = savedOn;
        atomicWriteSync(path, JSON.stringify(doc));
      }
      if (!sources().every(({ file, row }) => row.on === saved.rows.find(s => s.file === file)!.on))
        fail("Magpie account state was not restored", 409);
      if (vault.getAuth(provider, accountId)) vault.delete(provider, accountId);
      fs.unlinkSync(journal);
      return { provider, accountId, renewalOwner: saved.owner, ok: true as const };
    });
  });
}

const coldFiles = LEGACY_MAGPIE_COLD_FILES;
const sealedFiles = coldFiles.map(file => file + ".sealed");
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const shaSchema = z.string().regex(/^[a-f0-9]{64}$/);
const manifestBody = z.strictObject({ createdAt: z.iso.datetime(), retentionDays: z.int().min(1).max(3650), expiresAfter: z.iso.datetime(),
  files: z.array(z.strictObject({ file: z.enum(sealedFiles), size: z.int().positive(), sha256: shaSchema, mode: z.literal(0o400) })).min(1).max(coldFiles.length),
});
const manifestSchema = manifestBody.extend({ manifestHmac: shaSchema });
function backupKey(backupRoot: string, existingCiphertext: boolean) {
  return new ProtectedKeyStore({ dataDir: backupRoot, purpose: "magpie-cold-backup", scope: resolve(backupRoot), existingCiphertext }).loadOrCreateProtectedKey();
}
const manifestDigest = (key: Buffer, value: z.infer<typeof manifestBody>) =>
  createHmac("sha256", key).update("syn-magpie-cold-backup-manifest-v1\0").update(stable(value)).digest("hex");
export function createMagpieColdBackup({ configHome, backupRoot, retentionDays = 30 }: { configHome: string; backupRoot: string; retentionDays?: number }) {
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) fail("Invalid backup retention");
  ensureConfig(configHome);
  protectedDirectory(backupRoot);
  const now = Date.now(), createdAt = new Date(now).toISOString();
  const path = fs.mkdtempSync(join(backupRoot, createdAt.slice(0, 10) + "-"));
  try {
    const items: z.infer<typeof manifestBody>["files"] = [];
    const key = backupKey(backupRoot, false);
    for (const file of coldFiles) {
      const raw = readProtectedFile(join(configHome, file), false);
      if (!raw) continue;
      // Legacy provider metadata can also contain credentials. Seal every file.
      const boxed = sealGcm(key, raw, Buffer.from("syn-magpie-cold-backup-v1:" + file));
      const sealed = JSON.stringify({ v: 1, nonce: boxed.nonceB64, tag: boxed.tagB64, data: boxed.dataB64 });
      const name = file + ".sealed";
      atomicWriteSync(join(path, name), sealed, 0o400);
      items.push({ file: name, size: Buffer.byteLength(sealed), sha256: sha256(sealed), mode: 0o400 });
    }
    const manifest = manifestBody.parse({ createdAt, retentionDays, expiresAfter: new Date(now + retentionDays * 86400000).toISOString(), files: items });
    atomicWriteSync(join(path, "manifest.json"), JSON.stringify({ ...manifest, manifestHmac: manifestDigest(key, manifest) }), 0o400);
    fs.chmodSync(path, 0o500);
    return { path, ...manifest };
  } catch (error) {
    try { fs.rmSync(path, { force: true, recursive: true }); } catch { /* cleanup best-effort */ }
    const reason = safeCutoverReason(error);
    throw Error(reason ? `Magpie cold backup failed: ${reason}` : "Magpie cold backup failed");
  }
}

type VerifiedBackup = { ok: boolean; fileCount: number; verifiedCount: number; readOnly: boolean;
  retentionDays: number | null; expiresAfter: string | null; errors: string[] };
function exactMode(stat: fs.Stats, mode: number) {
  if ((stat.mode & 0o022) !== 0 || (process.getuid && stat.uid !== process.getuid())) return false;
  if ((stat.mode & 0o7777) !== mode) console.warn("冷备权限已变化");
  return true;
}
function readBackupFile(path: string, mode: number, limit: number) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !exactMode(stat, mode)) fail("Unsafe backup file permissions");
    if (stat.size > limit) fail("Invalid backup file size");
    const bytes = fs.readFileSync(fd);
    if (bytes.length !== stat.size) fail("Backup file changed during read");
    return bytes;
  } finally { fs.closeSync(fd); }
}
function verifyBackup(backupDir: string, stage?: (name: string, plain: Buffer) => void): VerifiedBackup {
  const result: VerifiedBackup = { ok: false, fileCount: 0, verifiedCount: 0, readOnly: true, retentionDays: null, expiresAfter: null, errors: [] };
  const manifestPath = join(backupDir, "manifest.json");
  let manifest: z.infer<typeof manifestSchema>;
  try {
    const dir = fs.lstatSync(backupDir);
    if (!dir.isDirectory() || !exactMode(dir, 0o500)) fail("Unsafe backup file permissions");
    manifest = manifestSchema.parse(JSON.parse(readBackupFile(manifestPath, 0o400, 32 * 1024).toString("utf8")));
    const { manifestHmac, ...body } = manifest;
    if (Date.parse(body.expiresAfter) - Date.parse(body.createdAt) !== body.retentionDays * 86400000 ||
        new Set(body.files.map(f => f.file)).size !== body.files.length) fail("Invalid backup manifest");
    const key = backupKey(dirname(backupDir), true);
    if (!timingSafeEqual(Buffer.from(manifestHmac, "hex"), Buffer.from(manifestDigest(key, body), "hex")))
      fail("Backup manifest failed authentication");
    Object.assign(result, { fileCount: body.files.length, retentionDays: body.retentionDays, expiresAfter: body.expiresAfter });
    const expected = new Set(["manifest.json", ...body.files.map(f => f.file)]);
    if (fs.readdirSync(backupDir).some(name => !expected.has(name))) result.errors.push("Unexpected files in backup directory");
    for (const item of body.files) {
      let plaintext: Buffer;
      const file = item.file.slice(0, -".sealed".length);
      try {
        const bytes = readBackupFile(join(backupDir, item.file), item.mode, Math.ceil(64 * 1024 * 1024 * 4 / 3) + 1024);
        if (item.size !== bytes.length || item.sha256 !== sha256(bytes)) throw Error();
        const box = JSON.parse(bytes.toString("utf8"));
        if (!box || box.v !== 1) throw Error();
        plaintext = unsealGcm(key, box, Buffer.from("syn-magpie-cold-backup-v1:" + file));
      } catch (error) {
        if ((error as Error).message === "Unsafe backup file permissions" || (error as NodeJS.ErrnoException).code === "ELOOP") result.readOnly = false;
        const reason = safeCutoverReason(error);
        result.errors.push("Backup file failed verification: " + item.file + (reason ? ` (${reason})` : ""));
        continue;
      }
      try { stage?.(file, plaintext); }
      finally { plaintext.fill(0); }
      result.verifiedCount++;
    }
    result.ok = result.readOnly && result.errors.length === 0;
  } catch (error) {
    if ((error as Error).message === "Unsafe backup file permissions" || (error as NodeJS.ErrnoException).code === "ELOOP") result.readOnly = false;
    const reason = safeCutoverReason(error);
    result.errors.push("Backup directory or manifest failed validation" + (reason ? `: ${reason}` : ""));
  }
  return result;
}
export function verifyMagpieColdBackup({ backupDir }: { backupDir: string }) {
  return verifyBackup(resolve(backupDir));
}
export function restoreMagpieColdBackup({ backupDir, destDir }: { backupDir: string; destDir: string }) {
  const backup = verifyMagpieColdBackup({ backupDir });
  if (!backup.ok) return backup;
  const dest = resolve(destDir);
  let staged: string | undefined;
  try {
    const checkDest = () => {
      const info = fs.lstatSync(dest, { throwIfNoEntry: false });
      return !info || (info.isDirectory() && (!process.getuid || info.uid === process.getuid()) && !fs.readdirSync(dest).length);
    };
    if (!checkDest()) return { ...backup, ok: false, errors: ["Restore destination must be new or empty"] };
    staged = fs.mkdtempSync(join(dirname(dest), ".magpie-restore-"));
    const dir = staged;
    fs.chmodSync(dir, 0o700);
    // Recheck and authenticate each file again while decrypting into a private
    // staging directory. Publish only a complete byte-verified restore.
    const restored = verifyBackup(resolve(backupDir), (file, plain) => {
      const output = join(dir, file);
      const fd = fs.openSync(output, "wx", 0o600);
      try { fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, plain); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      const bytes = readBackupFile(output, 0o600, 64 * 1024 * 1024);
      try { if (sha256(bytes) !== sha256(plain)) throw Error(); }
      finally { bytes.fill(0); }
    });
    if (!restored.ok) return restored;
    if (!checkDest()) return { ...restored, ok: false, errors: ["Restore destination must be new or empty"] };
    // rename will also refuse to replace a nonempty directory (including one
    // populated by a competing writer after the last check).
    fs.renameSync(dir, dest);
    staged = undefined;
    return restored;
  } catch (error) {
    const reason = safeCutoverReason(error);
    return { ...backup, ok: false, errors: [reason ? `Cold backup restore failed: ${reason}` : "Cold backup restore failed"] };
  }
  finally {
    try { if (staged) fs.rmSync(staged, { force: true, recursive: true }); }
    catch { /* staging remains private; do not expose filesystem diagnostics */ }
  }
}
