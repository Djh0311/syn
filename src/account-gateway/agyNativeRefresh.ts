import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fail, isRow } from "../infra/gateway/storage";
import { protectedDirectory, readProtectedFile } from "../infra/secretStore";
import { AGY_OAUTH_SCOPES } from "../shared/providerProfiles";
import { atomicWriteSync, registerAccountSecrets, withSyncLock } from "./mcpVault";
import {
  LEGACY_AGY_ACP_SUBDIR,
  LEGACY_AGY_CLI_SUBDIR,
  LEGACY_AGY_HOME_DOT_DIR,
  resolveLegacyAgyHomeTokenPaths,
} from "../adapters/legacy-magpie/paths";
import {
  AGY_NATIVE_REFRESH_NOTE,
  AGY_NEEDS_REAUTH_NOTE,
  AgyNativeRefreshAccountSchema,
  AgyNativeRefreshFileSchema,
  agyNativeRefreshPath,
  collectAllowedAgyHomeRoots,
  computeAgyGrantFingerprint,
  getAgyNativeRefreshAccount,
  hasReclaimedAgyInvalidGrant,
  isAgyNativeRefreshActive,
  isAgyNativeRefreshEnabled,
  readAgyNativeRefreshState,
  safeAgyHomeSegment,
  type AgyNativeRefreshAccount,
  type AgyNativeRefreshFile,
  type AllowedAgyHomeOptions,
} from "../adapters/legacy-magpie/agyNativeRefreshState";

export {
  AGY_NATIVE_REFRESH_NOTE,
  AGY_NEEDS_REAUTH_NOTE,
  AgyNativeRefreshAccountSchema,
  AgyNativeRefreshFileSchema,
  agyNativeRefreshPath,
  collectAllowedAgyHomeRoots,
  computeAgyGrantFingerprint,
  getAgyNativeRefreshAccount,
  hasReclaimedAgyInvalidGrant,
  isAgyNativeRefreshActive,
  isAgyNativeRefreshEnabled,
  readAgyNativeRefreshState,
  safeAgyHomeSegment,
  type AgyNativeRefreshAccount,
  type AgyNativeRefreshFile,
  type AllowedAgyHomeOptions,
};

function ensureStateParent(dataDir: string): string {
  const root = path.resolve(dataDir);
  const modulesDir = path.join(root, "modules");
  const gatewayDir = path.join(modulesDir, "account-gateway");
  protectedDirectory(modulesDir);
  protectedDirectory(gatewayDir);
  return path.join(gatewayDir, "agy-native-refresh.json");
}

function emptyState(now = new Date().toISOString()): AgyNativeRefreshFile {
  return {
    version: 1,
    enabled: true,
    updatedAt: now,
    accounts: [],
  };
}

function writeStateUnlocked(file: string, state: AgyNativeRefreshFile): AgyNativeRefreshFile {
  const validated = AgyNativeRefreshFileSchema.parse(state);
  atomicWriteSync(file, JSON.stringify(validated, null, 2) + "\n");
  return validated;
}

export function withAgyNativeRefreshLock<T>(dataDir: string, fn: (file: string) => T): T {
  const file = ensureStateParent(dataDir);
  return withSyncLock(file + ".lock", () => fn(file));
}

export function setAgyNativeRefreshGlobalEnabled(dataDir: string, enabled: boolean): AgyNativeRefreshFile {
  return withAgyNativeRefreshLock(dataDir, (file) => {
    const current = readAgyNativeRefreshState(dataDir).state;
    const now = new Date().toISOString();
    return writeStateUnlocked(file, {
      ...current,
      enabled,
      updatedAt: now,
    });
  });
}

function assertCleanPathInput(raw: string, label: string): string {
  if (!raw || typeof raw !== "string" || raw.includes("\0") || !path.isAbsolute(raw)) {
    fail(`Invalid ${label}: expected an absolute path`, 400);
  }
  const segments = raw.split(/[\\/]+/);
  if (segments.includes("..")) {
    fail(`Invalid ${label}: directory traversal refused`, 403);
  }
  return path.resolve(raw);
}

function assertNoSymlinkFromExistingBase(targetDir: string, stopAt?: string): void {
  const resolvedStop = stopAt ? path.resolve(stopAt) : undefined;
  const chain: string[] = [];
  let cur = path.resolve(targetDir);
  for (;;) {
    chain.unshift(cur);
    if (resolvedStop && cur === resolvedStop) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const step of chain) {
    const st = fs.lstatSync(step, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      fail("Refusing symlinked or non-directory ancestor in managed AGY home path", 403);
    }
  }
}

function findMatchingAllowedRoot(parentDir: string, allowedRoots: readonly string[]): string | undefined {
  const resolvedParent = path.resolve(parentDir);
  for (const root of allowedRoots) {
    const resolvedRoot = path.resolve(root);
    if (resolvedParent === resolvedRoot) return resolvedRoot;
    try {
      if (fs.existsSync(resolvedParent) && fs.existsSync(resolvedRoot)) {
        if (fs.realpathSync(resolvedParent) === fs.realpathSync(resolvedRoot)) return resolvedRoot;
      }
    } catch {
      /* ignore unreadable candidate */
    }
  }
  return undefined;
}

export function resolveAndValidateManagedAgyHome(input: {
  accountId: string;
  homeDir?: string;
  runHomeDir?: string;
  allowedRoots: readonly string[];
}): string {
  const expectedSegment = safeAgyHomeSegment(input.accountId);
  if (!expectedSegment || expectedSegment.includes("..") || /[\\/]/.test(expectedSegment)) {
    fail("Invalid AGY account directory segment", 400);
  }
  if (!input.allowedRoots.length) {
    fail("No allowed AGY managed home roots configured", 409);
  }

  let candidateHome = input.homeDir ? assertCleanPathInput(input.homeDir, "homeDir") : undefined;

  if (input.runHomeDir !== undefined) {
    const runHome = assertCleanPathInput(input.runHomeDir, "runHomeDir");
    if (path.basename(runHome).toLowerCase() !== expectedSegment.toLowerCase()) {
      fail("AGY runHomeDir does not match account identity", 403);
    }
    const runParent = path.dirname(runHome);
    const parentSt = fs.lstatSync(runParent, { throwIfNoEntry: false });
    if (!parentSt || parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
      fail("AGY runHomeDir parent must be a plain directory", 403);
    }
    const runSt = fs.lstatSync(runHome, { throwIfNoEntry: false });
    if (!runSt || runSt.isSymbolicLink() || !runSt.isDirectory()) {
      fail("AGY runHomeDir must be an existing plain directory", 403);
    }
    const dotGemini = path.join(runHome, LEGACY_AGY_HOME_DOT_DIR);
    const geminiSt = fs.lstatSync(dotGemini, { throwIfNoEntry: false });
    if (!geminiSt || !geminiSt.isSymbolicLink()) {
      fail("AGY runHomeDir/.gemini must be a symlink to the account managed home", 403);
    }
    const rawTarget = fs.readlinkSync(dotGemini);
    if (!rawTarget || rawTarget.includes("\0") || rawTarget.split(/[\\/]+/).includes("..")) {
      fail("AGY runHomeDir/.gemini symlink target is unsafe", 403);
    }
    const resolvedLinkTarget = path.resolve(runHome, rawTarget);
    if (candidateHome && resolvedLinkTarget !== candidateHome) {
      fail("AGY runHomeDir/.gemini symlink does not match homeDir", 403);
    }
    candidateHome = resolvedLinkTarget;
  }

  if (!candidateHome) {
    candidateHome = path.join(path.resolve(input.allowedRoots[0]), expectedSegment);
  }

  if (path.basename(candidateHome).toLowerCase() !== expectedSegment.toLowerCase()) {
    fail("AGY managed homeDir does not match account identity", 403);
  }

  const parentDir = path.dirname(candidateHome);
  const matchedRoot = findMatchingAllowedRoot(parentDir, input.allowedRoots);
  if (!matchedRoot) {
    fail("AGY managed homeDir is outside allowed managed roots", 403);
  }

  // Find highest existing directory on the path to matchedRoot and ensure zero symlinks below it.
  let existingAnchor = matchedRoot;
  while (!fs.existsSync(existingAnchor)) {
    const next = path.dirname(existingAnchor);
    if (next === existingAnchor) break;
    existingAnchor = next;
  }
  const anchorStat = fs.lstatSync(existingAnchor, { throwIfNoEntry: false });
  if (anchorStat?.isSymbolicLink()) {
    fail("Refusing symlinked AGY managed root", 403);
  }
  assertNoSymlinkFromExistingBase(candidateHome, existingAnchor);

  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  assertNoSymlinkFromExistingBase(parentDir, existingAnchor);

  const homeStat = fs.lstatSync(candidateHome, { throwIfNoEntry: false });
  if (homeStat && (homeStat.isSymbolicLink() || !homeStat.isDirectory())) {
    fail("AGY managed homeDir must not be a symlink or regular file", 403);
  }
  fs.mkdirSync(candidateHome, { recursive: true, mode: 0o700 });
  chmodDirectoryNoFollow(candidateHome, "AGY managed homeDir");

  const realRoot = fs.realpathSync(parentDir);
  const realHome = fs.realpathSync(candidateHome);
  if (path.dirname(realHome) !== realRoot || path.basename(realHome).toLowerCase() !== expectedSegment.toLowerCase()) {
    fail("AGY managed homeDir escaped its allowed root", 403);
  }

  for (const sub of [LEGACY_AGY_CLI_SUBDIR, LEGACY_AGY_ACP_SUBDIR]) {
    const subDir = path.join(candidateHome, sub);
    const subSt = fs.lstatSync(subDir, { throwIfNoEntry: false });
    if (subSt && (subSt.isSymbolicLink() || !subSt.isDirectory())) {
      fail(`Refusing symlinked or non-directory ${sub} in managed AGY home`, 403);
    }
    fs.mkdirSync(subDir, { recursive: true, mode: 0o700 });
    chmodDirectoryNoFollow(subDir, `Managed AGY ${sub} directory`);
  }

  const candidateTokens = resolveLegacyAgyHomeTokenPaths(candidateHome);
  for (const tokenFile of [candidateTokens.cliTokenFile, candidateTokens.acpTokenFile]) {
    const st = fs.lstatSync(tokenFile, { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1)) {
      fail("Refusing symlinked, non-regular, or hardlinked token file in managed AGY home", 403);
    }
  }

  // Permission tightening is itself a side effect and happens only after the
  // run home, .gemini link, managed target, allowed root, and token shape have
  // all been validated.
  if (input.runHomeDir) chmodDirectoryNoFollow(path.resolve(input.runHomeDir), "AGY runHomeDir");
  return candidateHome;
}

function registerTokenBlobSecrets(blob: Record<string, unknown>): void {
  const tokenField = blob.token;
  if (typeof tokenField === "string" && tokenField) {
    registerAccountSecrets({ access: tokenField });
  } else if (isRow(tokenField)) {
    registerAccountSecrets({
      access: typeof tokenField.access_token === "string" ? tokenField.access_token : undefined,
      refresh: typeof tokenField.refresh_token === "string" ? tokenField.refresh_token : undefined,
      idToken: typeof tokenField.id_token === "string" ? tokenField.id_token : undefined,
    });
  }
  registerAccountSecrets({
    refresh: typeof blob.refresh_token === "string" ? blob.refresh_token : undefined,
    idToken: typeof blob.id_token === "string" ? blob.id_token : undefined,
    clientSecret: typeof blob.client_secret === "string" ? blob.client_secret : undefined,
  });
}

export type ManagedDirHandle = {
  fd: number;
  dirPath: string;
  dev: number | bigint;
  ino: number | bigint;
};

function closeManagedDirHandle(handle: ManagedDirHandle): void {
  try {
    fs.closeSync(handle.fd);
  } catch {
    /* best effort */
  }
}

function assertDirHandleUnchanged(handle: ManagedDirHandle, label: string): void {
  const opened = fs.fstatSync(handle.fd);
  if (!opened.isDirectory() || opened.dev !== handle.dev || opened.ino !== handle.ino) {
    fail(`${label} changed identity while open`, 409);
  }
  if (process.platform === "linux") return;
  const current = fs.lstatSync(handle.dirPath, { throwIfNoEntry: false });
  if (!current || current.isSymbolicLink() || !current.isDirectory() || current.dev !== handle.dev || current.ino !== handle.ino) {
    fail(`${label} changed identity or is no longer a plain directory`, 409);
  }
}

function anchoredFdPath(handle: ManagedDirHandle, ...parts: string[]): string {
  assertDirHandleUnchanged(handle, "Managed AGY directory");
  // Linux can anchor final-component operations in the validating directory
  // descriptor through /proc/self/fd. macOS and other non-Linux platforms do
  // not reliably support /dev/fd/<fd>/<child> for directories, so they use the
  // plain path only after the dev/ino re-check above. That fallback retains a
  // small residual TOCTOU window (as in filePreview.ts); the descriptor stays
  // open and every sensitive operation re-validates identity and uses O_NOFOLLOW.
  if (process.platform === "linux") return path.join(`/proc/self/fd/${handle.fd}`, ...parts);
  return path.join(handle.dirPath, ...parts);
}

function openDirectoryNoFollow(dir: string, label: string): ManagedDirHandle {
  const before = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!before || before.isSymbolicLink() || !before.isDirectory()) {
    fail(`${label} must be an existing non-symlink directory`, 403);
  }
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
  const after = fs.fstatSync(fd);
  if (!after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino) {
    fs.closeSync(fd);
    fail(`${label} changed identity while being opened`, 409);
  }
  return { fd, dirPath: path.resolve(dir), dev: after.dev, ino: after.ino };
}
function chmodDirectoryNoFollow(dir: string, label: string): void {
  const handle = openDirectoryNoFollow(dir, label);
  try {
    fs.fchmodSync(handle.fd, 0o700);
  } finally {
    closeManagedDirHandle(handle);
  }
}

function openManagedTokenDirs(homeDir: string): { home: ManagedDirHandle; cli: ManagedDirHandle; acp: ManagedDirHandle; close: () => void } {
  const home = openDirectoryNoFollow(homeDir, "Managed AGY home");
  let cli: ManagedDirHandle | undefined;
  let acp: ManagedDirHandle | undefined;
  try {
    cli = openDirectoryNoFollow(anchoredFdPath(home, LEGACY_AGY_CLI_SUBDIR), "Managed AGY CLI token directory");
    acp = openDirectoryNoFollow(anchoredFdPath(home, LEGACY_AGY_ACP_SUBDIR), "Managed AGY ACP token directory");
  } catch (error) {
    for (const handle of [cli, acp]) if (handle) closeManagedDirHandle(handle);
    closeManagedDirHandle(home);
    throw error;
  }
  return {
    home,
    cli,
    acp,
    close: () => {
      for (const handle of [cli, acp, home]) if (handle) closeManagedDirHandle(handle);
    },
  };
}

function readTokenJsonNoFollow(file: string, dirHandle?: ManagedDirHandle): Record<string, unknown> | undefined {
  const openPath = dirHandle === undefined ? file : anchoredFdPath(dirHandle, path.basename(file));
  const st = fs.lstatSync(openPath, { throwIfNoEntry: false });
  if (!st) return undefined;
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size > 256 * 1024) return undefined;
  const fd = fs.openSync(openPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino) return undefined;
    const parsed: unknown = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (isRow(parsed)) {
      registerTokenBlobSecrets(parsed);
      return parsed;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

function atomicWritePrivateTokenJson(target: string, payload: Record<string, unknown>, dirHandle?: ManagedDirHandle): void {
  const parent = dirHandle === undefined ? path.dirname(target) : anchoredFdPath(dirHandle);
  if (dirHandle === undefined) {
    const parentSt = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (!parentSt || parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
      fail("Managed AGY token parent directory is invalid", 403);
    }
    chmodDirectoryNoFollow(parent, "Managed AGY token parent directory");
  } else {
    assertDirHandleUnchanged(dirHandle, "Managed AGY token parent directory");
    fs.fchmodSync(dirHandle.fd, 0o700);
  }
  const finalPath = dirHandle === undefined ? target : anchoredFdPath(dirHandle, path.basename(target));
  const before = fs.lstatSync(finalPath, { throwIfNoEntry: false });
  if (before && (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1)) {
    fail("Refusing to overwrite unsafe token path in managed AGY home", 403);
  }
  // Commit directly to the approved final name. This deliberately avoids the
  // old random-name temp+rename pattern: interruption can never orphan a
  // plaintext long-term credential under an unmanaged temporary name. A crash
  // can at worst leave a partial file at one of the two approved token paths,
  // which strict JSON/provenance readers reject and the next prepare rewrites.
  const fd = fs.openSync(
    finalPath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || (before && (opened.dev !== before.dev || opened.ino !== before.ino))) {
      fail("Managed AGY token path changed identity during commit", 409);
    }
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + "\n", "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (dirHandle) assertDirHandleUnchanged(dirHandle, "Managed AGY token parent directory");
}

function chmodExistingPrivateTokenFileNoFollow(dirHandle: ManagedDirHandle, fileName: string): void {
  const target = anchoredFdPath(dirHandle, fileName);
  const before = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!before || before.isSymbolicLink() || !before.isFile() || before.nlink !== 1) {
    fail("Refusing to chmod unsafe token path in managed AGY home", 403);
  }
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      fail("Managed AGY token path changed identity during chmod", 409);
    }
    fs.fchmodSync(fd, 0o600);
  } finally {
    fs.closeSync(fd);
  }
}

function cleanupLegacyTemporaryTokenFiles(dirHandle: ManagedDirHandle): number {
  let removed = 0;
  // Linux uses the /proc/self/fd anchor. Non-Linux platforms revalidate the
  // handle in anchoredFdPath and then enumerate the plain directory path;
  // /dev/fd/<fd>/<child> is deliberately never used for directory traversal.
  for (const name of fs.readdirSync(anchoredFdPath(dirHandle))) {
    if (!/^\.syn-agy-tok-[0-9a-f-]{36}\.tmp$/i.test(name)) continue;
    const file = anchoredFdPath(dirHandle, name);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isDirectory()) fail("Refusing to remove unsafe temporary token path in managed AGY home", 403);
    try {
      fs.unlinkSync(file);
      removed++;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return removed;
}

function parseIsoExpiryMs(value: unknown): number | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

const DEFAULT_AGY_SCOPES = AGY_OAUTH_SCOPES;

export function readDiskAgyNativeAccess(input: {
  dataDir: string;
  accountId: string;
  currentAuthEpoch: number;
  expectedRefresh: string;
  allowedRoots: readonly string[];
}): { access: string; expiresMs: number; authEpoch: number; grantFingerprint: string } | undefined {
  const entry = getAgyNativeRefreshAccount(input.dataDir, input.accountId);
  if (!entry || !entry.nativeRefresh || entry.needsReauth || !entry.managedHome) return undefined;
  const fp = computeAgyGrantFingerprint(input.accountId, input.expectedRefresh);
  if (entry.authEpoch !== input.currentAuthEpoch || entry.grantFingerprint !== fp) return undefined;

  const home = path.resolve(entry.managedHome);
  if (!findMatchingAllowedRoot(path.dirname(home), input.allowedRoots)) return undefined;
  const homeSt = fs.lstatSync(home, { throwIfNoEntry: false });
  if (!homeSt || homeSt.isSymbolicLink() || !homeSt.isDirectory()) return undefined;
  let dirs: ReturnType<typeof openManagedTokenDirs> | undefined;
  try {
    dirs = openManagedTokenDirs(home);
  } catch {
    return undefined;
  }

  let bestAccess: string | undefined;
  let bestExpiresMs = 0;

  const tokenPaths = resolveLegacyAgyHomeTokenPaths(home);
  try {
  const cliBlob = readTokenJsonNoFollow(tokenPaths.cliTokenFile, dirs.cli);
  if (
    cliBlob &&
    cliBlob.auth_method === "consumer" &&
    typeof cliBlob.id_token_email === "string" &&
    cliBlob.id_token_email.trim().toLowerCase() === input.accountId.trim().toLowerCase() &&
    isRow(cliBlob.token)
  ) {
    const tok = cliBlob.token;
    const rt = typeof tok.refresh_token === "string" ? tok.refresh_token : undefined;
    const at = typeof tok.access_token === "string" && tok.access_token ? tok.access_token : undefined;
    const expMs = parseIsoExpiryMs(tok.expiry);
    if (rt === input.expectedRefresh && at && expMs && expMs > bestExpiresMs) {
      bestAccess = at;
      bestExpiresMs = expMs;
    }
  }

  const acpBlob = readTokenJsonNoFollow(tokenPaths.acpTokenFile, dirs.acp);
  if (acpBlob) {
    const rt = typeof acpBlob.refresh_token === "string" ? acpBlob.refresh_token : undefined;
    const at = typeof acpBlob.token === "string" && acpBlob.token ? acpBlob.token : undefined;
    const expMs = parseIsoExpiryMs(acpBlob.expiry);
    if (rt === input.expectedRefresh && at && expMs && expMs > bestExpiresMs) {
      bestAccess = at;
      bestExpiresMs = expMs;
    }
  }

  if (!bestAccess || bestExpiresMs <= 0) return undefined;
  registerAccountSecrets({ access: bestAccess });
  return { access: bestAccess, expiresMs: bestExpiresMs, authEpoch: entry.authEpoch, grantFingerprint: fp };
  } finally {
    dirs.close();
  }
}

export function prepareManagedAgyHome(input: {
  dataDir: string;
  accountId: string;
  homeDir?: string;
  runHomeDir?: string;
  allowedRoots: readonly string[];
  oauthClient?: { clientId: string; clientSecret: string };
  tokenUri?: string;
  verifyLiveAccount: () => {
    accountId: string;
    authEpoch: number;
    access?: string;
    refresh: string;
    idToken?: string;
    expiresMs?: number;
    project: string;
  };
}): {
  accountId: string;
  homeDir: string;
  authEpoch: number;
  grantFingerprint: string;
  expiryTimestamp: number;
  project: string;
  syncedDiskAccess?: { access: string; expiresMs: number };
} {
  return withAgyNativeRefreshLock(input.dataDir, (stateFile) => {
    const { state } = readAgyNativeRefreshState(input.dataDir);
    if (!state.enabled) {
      fail("Antigravity native refresh is disabled", 409);
    }
    const live = input.verifyLiveAccount();
    const existingEntry = state.accounts.find((a) => a.accountId.toLowerCase() === live.accountId.toLowerCase());
    if (existingEntry?.needsReauth && existingEntry.invalidGrantReclaimedEpoch === live.authEpoch) {
      fail("Antigravity account requires manual re-login (invalid_grant)", 409);
    }

    const homeDir = resolveAndValidateManagedAgyHome({
      accountId: live.accountId,
      homeDir: input.homeDir,
      runHomeDir: input.runHomeDir,
      allowedRoots: input.allowedRoots,
    });
    const managedDirs = openManagedTokenDirs(homeDir);
    try {
    cleanupLegacyTemporaryTokenFiles(managedDirs.cli);
    cleanupLegacyTemporaryTokenFiles(managedDirs.acp);

    const grantFingerprint = computeAgyGrantFingerprint(live.accountId, live.refresh);
    const { cliTokenFile: cliFile, acpTokenFile: acpFile } = resolveLegacyAgyHomeTokenPaths(homeDir);

    let freshestAccess = live.access ?? "";
    let freshestExpiresMs = typeof live.expiresMs === "number" && Number.isFinite(live.expiresMs) && live.expiresMs > 0 ? live.expiresMs : 0;
    let syncedDiskAccess: { access: string; expiresMs: number } | undefined;

    const cliDisk = readTokenJsonNoFollow(cliFile, managedDirs.cli);
    const cliDiskMatch =
      cliDisk &&
      cliDisk.auth_method === "consumer" &&
      typeof cliDisk.id_token_email === "string" &&
      cliDisk.id_token_email.trim().toLowerCase() === live.accountId.trim().toLowerCase() &&
      isRow(cliDisk.token) &&
      cliDisk.token.refresh_token === live.refresh;

    if (cliDiskMatch && isRow(cliDisk.token)) {
      const diskExp = parseIsoExpiryMs(cliDisk.token.expiry) ?? 0;
      const diskAccess = typeof cliDisk.token.access_token === "string" ? cliDisk.token.access_token : "";
      if (diskAccess && diskExp > freshestExpiresMs) {
        freshestAccess = diskAccess;
        freshestExpiresMs = diskExp;
        syncedDiskAccess = { access: diskAccess, expiresMs: diskExp };
      }
    }

    const acpDisk = readTokenJsonNoFollow(acpFile, managedDirs.acp);
    const acpDiskMatch = acpDisk && acpDisk.refresh_token === live.refresh;
    if (acpDiskMatch) {
      const diskExp = parseIsoExpiryMs(acpDisk.expiry) ?? 0;
      const diskAccess = typeof acpDisk.token === "string" ? acpDisk.token : "";
      if (diskAccess && diskExp > freshestExpiresMs) {
        freshestAccess = diskAccess;
        freshestExpiresMs = diskExp;
        syncedDiskAccess = { access: diskAccess, expiresMs: diskExp };
      }
    }

    const expiryTimestamp = freshestExpiresMs > 0 ? Math.floor(freshestExpiresMs / 1000) : 0;
    const expiryIsoUtc = new Date(expiryTimestamp * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresIn = expiryTimestamp > nowSec ? expiryTimestamp - nowSec : 0;

    const nowIso = new Date().toISOString();
    // A newer vault generation does not rehabilitate the exact refresh grant
    // that upstream already invalidated. The prepared home may be rewritten for
    // inspection/recovery, but the native-refresh state must keep the tombstone
    // until a genuinely different grant arrives.
    const sameReclaimedGrant =
      existingEntry?.needsReauth === true &&
      existingEntry.grantFingerprint === grantFingerprint;
    const record: AgyNativeRefreshAccount = {
      accountId: live.accountId,
      nativeRefresh: !sameReclaimedGrant,
      authEpoch: live.authEpoch,
      grantFingerprint,
      managedHome: homeDir,
      invalidGrantReclaimedEpoch: sameReclaimedGrant ? existingEntry.invalidGrantReclaimedEpoch : null,
      needsReauth: sameReclaimedGrant,
      updatedAt: nowIso,
      statusNote: sameReclaimedGrant ? AGY_NEEDS_REAUTH_NOTE : AGY_NATIVE_REFRESH_NOTE,
    };

    const others = state.accounts.filter((a) => a.accountId.toLowerCase() !== live.accountId.toLowerCase());
    writeStateUnlocked(stateFile, {
      version: 1,
      enabled: state.enabled,
      updatedAt: nowIso,
      accounts: [...others, record],
    });

    const cliDiskExp = cliDiskMatch && isRow(cliDisk?.token) ? Math.floor((parseIsoExpiryMs(cliDisk.token.expiry) ?? 0) / 1000) : -1;
    if (!cliDiskMatch || cliDiskExp < expiryTimestamp) {
      atomicWritePrivateTokenJson(cliFile, {

        token: {
          access_token: freshestAccess,
          token_type: "Bearer",
          refresh_token: live.refresh,
          expiry: new Date(expiryTimestamp * 1000).toISOString(),
          expires_in: expiresIn,
        },
        auth_method: "consumer",
        id_token_email: live.accountId,
      }, managedDirs.cli);
    } else {
      chmodExistingPrivateTokenFileNoFollow(managedDirs.cli, path.basename(cliFile));
    }

    const acpDiskExp = acpDiskMatch ? Math.floor((parseIsoExpiryMs(acpDisk?.expiry) ?? 0) / 1000) : -1;
    const acpNeedsProjectSync = acpDisk?.project_id !== live.project;
    const acpNeedsClientSync = input.oauthClient
      ? acpDisk?.client_id !== input.oauthClient.clientId || acpDisk?.client_secret !== input.oauthClient.clientSecret
      : false;
    if (!acpDiskMatch || acpDiskExp < expiryTimestamp || acpNeedsProjectSync || acpNeedsClientSync) {
      atomicWritePrivateTokenJson(acpFile, {
        token: freshestAccess,
        expiry: expiryIsoUtc,
        ...(input.oauthClient
          ? {
              client_id: input.oauthClient.clientId,
              client_secret: input.oauthClient.clientSecret,
            }
          : {}),
        refresh_token: live.refresh,
        token_uri: input.tokenUri ?? "https://oauth2.googleapis.com/token",
        scopes: DEFAULT_AGY_SCOPES,
        project_id: live.project,
      }, managedDirs.acp);
    } else {
      chmodExistingPrivateTokenFileNoFollow(managedDirs.acp, path.basename(acpFile));
    }

    return {
      accountId: live.accountId,
      homeDir,
      authEpoch: live.authEpoch,
      grantFingerprint,
      expiryTimestamp,
      project: live.project,
      syncedDiskAccess,
    };
    } finally {
      managedDirs.close();
    }
  });
}

function unlinkManagedTokensIdempotent(homeDir: string): number {
  let removedCount = 0;
  const st = fs.lstatSync(homeDir, { throwIfNoEntry: false });
  if (!st) return 0;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    fail("Managed AGY home must be an existing non-symlink directory", 403);
  }
  const home = openDirectoryNoFollow(homeDir, "Managed AGY home");
  try {
    for (const [subdir, file] of [
      ["antigravity-cli", "antigravity-oauth-token"],
      ["antigravity-acp", "acp_token.json"],
    ] as const) {
      // The two token directories are independent: a missing CLI directory must
      // never hide still-present ACP credentials, and vice versa. Only ENOENT
      // skips that child; symlink blocks, permission failures, and unlink
      // failures remain explicit instead of being silently treated as success.
      const childPath = anchoredFdPath(home, subdir);
      if (!fs.lstatSync(childPath, { throwIfNoEntry: false })) continue;
      const dirHandle = openDirectoryNoFollow(childPath, `Managed AGY ${subdir} token directory`);
      try {
        cleanupLegacyTemporaryTokenFiles(dirHandle);
        const target = anchoredFdPath(dirHandle, file);
        const fileSt = fs.lstatSync(target, { throwIfNoEntry: false });
        if (!fileSt) continue;
        if (fileSt.isSymbolicLink() || !fileSt.isFile()) {
          fail(`Refusing to remove unsafe token path in managed AGY ${subdir} directory`, 403);
        }
        try {
          fs.unlinkSync(target);
          removedCount++;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
      } finally {
        closeManagedDirHandle(dirHandle);
      }
    }
    return removedCount;
  } finally {
    closeManagedDirHandle(home);
  }
}

function candidateAccountHomes(
  accountId: string,
  recordedHome: string | null | undefined,
  allowedRoots: readonly string[],
  allAccounts: readonly AgyNativeRefreshAccount[] = [],
): string[] {
  // Destructive cleanup is allowed only for a home that this gateway statefully
  // bound to this exact account during native prepare. Never infer additional
  // same-named homes from every allowed root: those may be legacy user homes or
  // belong to a colliding account-id encoding.
  if (!recordedHome) return [];
  const key = accountId.trim().toLowerCase();
  const seg = safeAgyHomeSegment(accountId);
  if (!seg || seg.includes("..") || /[\\/]/.test(seg)) return [];
  const collisions = allAccounts.filter(
    (a) => a.accountId.trim().toLowerCase() !== key && safeAgyHomeSegment(a.accountId).toLowerCase() === seg.toLowerCase(),
  );
  if (collisions.length) {
    return [];
  }
  const resolved = path.resolve(recordedHome);
  if (path.basename(resolved).toLowerCase() !== seg.toLowerCase()) return [];
  if (allowedRoots.length && !findMatchingAllowedRoot(path.dirname(resolved), allowedRoots)) return [];
  const st = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
  try {
    assertNoSymlinkFromExistingBase(resolved, path.dirname(resolved));
  } catch {
    return [];
  }
  return [resolved];
}

export function deactivateAgyNativeRefreshAccount(input: {
  dataDir: string;
  accountId: string;
  newAuthEpoch: number;
  reason: string;
  allowedRoots?: readonly string[];
  deleted?: boolean;
}): { removedFiles: number } {
  return withAgyNativeRefreshLock(input.dataDir, (stateFile) => {
    const { exists, state } = readAgyNativeRefreshState(input.dataDir);
    const key = input.accountId.trim().toLowerCase();
    const existing = state.accounts.find((a) => a.accountId.toLowerCase() === key);
    const homes = candidateAccountHomes(input.accountId, existing?.managedHome, input.allowedRoots ?? [], state.accounts);
    let removedFiles = 0;
    for (const home of homes) {
      removedFiles += unlinkManagedTokensIdempotent(home);
    }
    if (exists || existing || removedFiles > 0 || input.deleted) {
      const nowIso = new Date().toISOString();
      const others = state.accounts.filter((a) => a.accountId.toLowerCase() !== key);
      const nextAccounts = [
        ...others,
        {
          accountId: existing?.accountId ?? input.accountId,
          nativeRefresh: false,
          authEpoch: Math.max(input.newAuthEpoch, existing?.authEpoch ?? 1),
          grantFingerprint: input.deleted ? null : (existing?.grantFingerprint ?? null),
          managedHome: existing?.managedHome ?? null,
          invalidGrantReclaimedEpoch: existing?.invalidGrantReclaimedEpoch ?? null,
          needsReauth: existing?.needsReauth ?? false,
          updatedAt: nowIso,
          statusNote: input.reason,
        },
      ];
      writeStateUnlocked(stateFile, {
        version: 1,
        enabled: state.enabled,
        updatedAt: nowIso,
        accounts: nextAccounts,
      });
    }
    return { removedFiles };
  });
}

export function reclaimAgyInvalidGrantOnce(input: {
  dataDir: string;
  accountId: string;
  authEpoch: number;
  grantFingerprint?: string | null;
  allowedRoots?: readonly string[];
}): { reclaimed: boolean; alreadyReclaimed: boolean; removedFiles: number } {
  return withAgyNativeRefreshLock(input.dataDir, (stateFile) => {
    const { state } = readAgyNativeRefreshState(input.dataDir);
    const key = input.accountId.trim().toLowerCase();
    const existing = state.accounts.find((a) => a.accountId.toLowerCase() === key);
    if (existing && existing.invalidGrantReclaimedEpoch === input.authEpoch) {
      return { reclaimed: false, alreadyReclaimed: true, removedFiles: 0 };
    }
    // A late invalid_grant belongs to the exact generation that made the OAuth
    // call. After re-login/disable+enable the state carries a newer epoch or a
    // different grant fingerprint; treating that stale failure as current
    // would delete the newer home. Return a deliberate no-op instead.
    if (
      existing &&
      (existing.authEpoch !== input.authEpoch ||
        (input.grantFingerprint && existing.grantFingerprint && existing.grantFingerprint !== input.grantFingerprint))
    ) {
      return { reclaimed: false, alreadyReclaimed: false, removedFiles: 0 };
    }
    const homes = candidateAccountHomes(input.accountId, existing?.managedHome, input.allowedRoots ?? [], state.accounts);
    let removedFiles = 0;
    for (const home of homes) {
      removedFiles += unlinkManagedTokensIdempotent(home);
    }
    const nowIso = new Date().toISOString();
    const others = state.accounts.filter((a) => a.accountId.toLowerCase() !== key);
    writeStateUnlocked(stateFile, {
      version: 1,
      enabled: state.enabled,
      updatedAt: nowIso,
      accounts: [
        ...others,
        {
          accountId: existing?.accountId ?? input.accountId,
          nativeRefresh: false,
          authEpoch: input.authEpoch,
          grantFingerprint: input.grantFingerprint ?? existing?.grantFingerprint ?? null,
          managedHome: existing?.managedHome ?? null,
          invalidGrantReclaimedEpoch: input.authEpoch,
          needsReauth: true,
          updatedAt: nowIso,
          statusNote: AGY_NEEDS_REAUTH_NOTE,
        },
      ],
    });
    return { reclaimed: true, alreadyReclaimed: false, removedFiles };
  });
}

export function onAgyVaultUpsert(input: {
  dataDir: string;
  accountId: string;
  newAuthEpoch: number;
  refresh?: string;
  on?: boolean;
  held?: boolean;
  allowedRoots?: readonly string[];
}): void {
  const { exists, state } = readAgyNativeRefreshState(input.dataDir);
  const key = input.accountId.trim().toLowerCase();
  const existing = exists ? state.accounts.find((a) => a.accountId.toLowerCase() === key) : undefined;
  if (!existing) return;
  withAgyNativeRefreshLock(input.dataDir, (stateFile) => {
    const latest = readAgyNativeRefreshState(input.dataDir).state;
    const cur = latest.accounts.find((a) => a.accountId.toLowerCase() === key);
    if (!cur) return;
    const nextFp = input.refresh ? computeAgyGrantFingerprint(input.accountId, input.refresh) : null;
    const grantChanged = cur.grantFingerprint !== nextFp;
    const disabled = input.on === false || input.held === true;
    if (grantChanged || disabled) {
      for (const home of candidateAccountHomes(input.accountId, cur.managedHome, input.allowedRoots ?? [], latest.accounts)) {
        unlinkManagedTokensIdempotent(home);
      }
    }
    const nowIso = new Date().toISOString();
    const others = latest.accounts.filter((a) => a.accountId.toLowerCase() !== key);
    writeStateUnlocked(stateFile, {
      version: 1,
      enabled: latest.enabled,
      updatedAt: nowIso,
      accounts: [
        ...others,
        {
          accountId: cur.accountId,
          nativeRefresh: disabled || grantChanged ? false : cur.nativeRefresh,
          authEpoch: input.newAuthEpoch,
          grantFingerprint: nextFp,
          managedHome: cur.managedHome,
          invalidGrantReclaimedEpoch: null,
          needsReauth: false,
          updatedAt: nowIso,
          statusNote: disabled ? "账号已停用或暂挂" : AGY_NATIVE_REFRESH_NOTE,
        },
      ],
    });
  });
}
