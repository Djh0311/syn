/**
 * Pure L0 SSOT for sensitive paths, credential filenames, and kernel data-dir boundaries.
 *
 * Security boundary contract:
 * 1. Global absolute forbidden zones (ALWAYS blocked, even when `projectScoped: true`):
 *    - Directories/segments: `.ssh`, `.gnupg`, `.aws`, `.kube`, `.syn-v2`, `keybox`, `key-box`,
 *      `.codex-jarvis`, `password-store`
 *    - Credential / key filenames: `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `*.pem`, `*.key`,
 *      `*.p12`, `*.pfx`, `*.kdbx`, `auth.json`, `.npmrc`, `.netrc`, `.git-credentials`,
 *      `node-tokens.json`, `logins.json`, `plugin-auth.json`, `credentials.json`, `credential.json`,
 *      `kernel.sqlite*`
 *    - OS credential files: `/etc/shadow`, `/etc/passwd`
 *    - Kernel data-dir internals: `secrets`, `keystore`, `account-gateway`, `node-tokens.json`, `kernel.sqlite*`
 * 2. Project-scoped allowance ONLY:
 *    - `.env` / `.env.*` are allowed ONLY when `projectScoped === true`.
 * 3. Controlled data-dir root exemptions:
 *    - `<dataDir>/kb` and `<dataDir>/modules/conversations/worktrees` (plus explicit `kbRoots`/`allowedRoots`
 *      residing under `<dataDir>`) are exempt from the blanket `<dataDir>` block, while STILL enforcing
 *      kernel-internal and inner sensitive segment checks.
 */

export const ABSOLUTE_SENSITIVE_DIR_NAMES: ReadonlySet<string> = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".syn-v2",
  "keybox",
  "key-box",
  ".codex-jarvis",
  "password-store",
]);

export const ABSOLUTE_SENSITIVE_FILE_NAMES: ReadonlySet<string> = new Set([
  "auth.json",
  ".npmrc",
  ".netrc",
  ".git-credentials",
  "node-tokens.json",
  "logins.json",
  "plugin-auth.json",
  "credentials.json",
  "credential.json",
]);

export const ABSOLUTE_SENSITIVE_KEY_FILE_RE =
  /^(?:id_(?:rsa|ed25519|ecdsa)(?:\..*)?|.*\.(?:pem|key|p12|pfx|kdbx)|kernel\.sqlite(?:-[a-z0-9_]+)?)$/i;

export const PROJECT_SCOPED_ENV_FILE_RE = /^\.env(?:\..*)?$/i;

export const CREDENTIAL_SEGMENT_NAME_RE = /^(?:credentials?|secrets?)(?:\..*)?$/i;

export const KERNEL_DATA_SENSITIVE_SEGMENTS: ReadonlySet<string> = new Set([
  "secrets",
  "keystore",
  "account-gateway",
  "node-tokens.json",
]);

export const KERNEL_DATA_EXEMPT_PREFIXES = [
  "kb",
  "modules/conversations/worktrees",
] as const;

export const SYSTEM_SENSITIVE_PATH_RE = /(?:^|\/)etc\/(?:shadow|passwd)$/i;

const PURE_LABOR_EXTRA_EXCLUDED_NAMES: ReadonlySet<string> = new Set([
  ".git",
  ".codex",
  ".syn",
  ".pi",
  ".obsidian",
  ".cursor",
  ".claude",
  ".agents",
  ".lenny",
  "node_modules",
  ".mcp.json",
]);

const WORKFLOW_SENSITIVE_TEXT_PATH_RE = new RegExp(
  [
    // Personal home / root absolute paths
    String.raw`(?:^|[\s"'` + "`" + String.raw`(\[,;=:])(?:/(?:home|Users|root)/|[a-zA-Z]:[\\/]+Users[\\/])`,
    // Absolute forbidden dotdirs & secret stores
    String.raw`(?:^|[\s"'` + "`" + String.raw`(\[,;=:/\\])(?:\.ssh|\.gnupg|\.aws|\.kube|\.codex|\.syn-v2|keybox|key-box|\.codex-jarvis|password-store)(?:$|[\s"'` + "`" + String.raw`)\],;=:/\\])`,
    // Keys, certificates, auth/credential dotfiles and json files
    String.raw`(?:^|[\s"'` + "`" + String.raw`(\[,;=:/\\])(?:id_(?:rsa|ed25519|ecdsa)(?:\.[a-z0-9_-]+)?|auth\.json|\.npmrc|\.netrc|\.git-credentials|node-tokens\.json|credentials?\.json|logins\.json|plugin-auth\.json|kernel\.sqlite(?:-[a-z0-9_]+)?)(?:$|[\s"'` + "`" + String.raw`)\],;=:])`,
    // .pem / .key / .p12 / .pfx / .kdbx / .env / .env.*
    String.raw`(?:^|[\s"'` + "`" + String.raw`(\[,;=:/\\])(?:[^\s"'` + "`" + String.raw`()\[\],;=:/\\]+\.(?:pem|key|p12|pfx|kdbx)|\.env(?:\.[a-zA-Z0-9._-]+)?)(?:$|[\s"'` + "`" + String.raw`)\],;=:])`,
    // /etc/shadow, /etc/passwd, personal identity doc
    String.raw`(?:^|[\s"'` + "`" + String.raw`(\[,;=:])/etc/(?:shadow|passwd)(?:$|[\s"'` + "`" + String.raw`)\],;=:])`,
    String.raw`我是谁\.md`,
  ].join("|"),
  "i",
);

export interface SensitivePathOptions {
  /** Only allows `.env` / `.env.*` inside project/worktree scopes. Never allows private keys or credential files. */
  projectScoped?: boolean;
  /** Also treat generic `credentials*` / `secret(s)*` filenames/dirs as sensitive (used by workspace/cloud/snapshot guards). */
  includeCredentialDirNames?: boolean;
}

export interface SensitiveLexicalPathOptions extends SensitivePathOptions {
  /** Resolved kernel data directory path(s) (lexical and/or realpath). */
  dataRoots?: readonly string[];
  /** Explicit whitelisted root path(s) (e.g. a project/test root that may reside under dataDir). */
  allowedRoots?: readonly string[];
  /** Configured KB root path(s) (e.g. `<dataDir>/kb` or custom kbDir). */
  kbRoots?: readonly string[];
}

export function normalizeSlashPath(raw: string): string {
  const unified = raw.trim().replaceAll("\\", "/").replace(/\/+/g, "/");
  if (unified === "/") return "/";
  if (/^[a-zA-Z]:\/$/.test(unified)) return unified;
  return unified.replace(/\/+$/, "");
}

function compareForm(slashPath: string): string {
  const norm = normalizeSlashPath(slashPath);
  if (/^[a-zA-Z]:(?:\/|$)/.test(norm) || norm.toLowerCase().startsWith("/mnt/")) {
    return norm.toLowerCase();
  }
  return norm;
}

export function isPathInsideRoot(root: string, target: string): boolean {
  const r = compareForm(root);
  const t = compareForm(target);
  if (!r || !t) return false;
  if (r === "/") return t.startsWith("/");
  if (t === r) return true;
  const prefix = r.endsWith("/") ? r : `${r}/`;
  return t.startsWith(prefix);
}

function relativeSlashPath(root: string, target: string): string {
  const r = compareForm(root);
  const t = compareForm(target);
  if (t === r) return "";
  const prefix = r.endsWith("/") ? r : `${r}/`;
  if (!t.startsWith(prefix)) return "";
  return t.slice(prefix.length);
}

export function isKernelDataSensitiveSegment(segment: string): boolean {
  const lower = segment.trim().toLowerCase();
  if (!lower) return false;
  return KERNEL_DATA_SENSITIVE_SEGMENTS.has(lower) || lower.startsWith("kernel.sqlite");
}

export function isSensitivePathSegment(segment: string, opts?: SensitivePathOptions): boolean {
  const lower = segment.trim().toLowerCase();
  if (!lower) return false;
  if (ABSOLUTE_SENSITIVE_DIR_NAMES.has(lower)) return true;
  if (ABSOLUTE_SENSITIVE_FILE_NAMES.has(lower)) return true;
  if (ABSOLUTE_SENSITIVE_KEY_FILE_RE.test(lower)) return true;
  if (!opts?.projectScoped && PROJECT_SCOPED_ENV_FILE_RE.test(lower)) return true;
  if (opts?.includeCredentialDirNames && CREDENTIAL_SEGMENT_NAME_RE.test(lower)) return true;
  return false;
}

export function hasSensitivePathSegments(
  parts: readonly string[],
  fullSlashLower: string,
  opts?: SensitivePathOptions,
): boolean {
  if (SYSTEM_SENSITIVE_PATH_RE.test(fullSlashLower)) return true;
  return parts.some((part) => isSensitivePathSegment(part, opts));
}

/**
 * Pure lexical sensitivity check (no filesystem I/O).
 * Callers with filesystem access should pass both lexical and realpath candidates.
 */
export function isSensitiveLexicalPath(
  candidatePath: string,
  opts: SensitiveLexicalPathOptions = {},
): boolean {
  if (!candidatePath || /[\x00-\x1f]/.test(candidatePath)) return true;
  const clean = normalizeSlashPath(candidatePath);
  if (!clean) return true;
  const cleanLower = clean.toLowerCase();
  const dataRoots = (opts.dataRoots ?? []).map(normalizeSlashPath).filter(Boolean);
  const allowedRoots = (opts.allowedRoots ?? []).map(normalizeSlashPath).filter(Boolean);
  const kbRoots = (opts.kbRoots ?? []).map(normalizeSlashPath).filter(Boolean);

  for (const dataRoot of dataRoots) {
    if (!isPathInsideRoot(dataRoot, clean)) continue;
    const relLower = relativeSlashPath(dataRoot, clean).toLowerCase();
    if (!relLower) return true;
    const relParts = relLower.split("/").filter(Boolean);
    if (relParts.some(isKernelDataSensitiveSegment)) return true;

    // Controlled exemption 1: git worktrees under `<dataDir>/modules/conversations/worktrees/...`
    if (
      relLower === "modules/conversations/worktrees" ||
      relLower.startsWith("modules/conversations/worktrees/")
    ) {
      const innerRel = relLower.slice("modules/conversations/worktrees".length).replace(/^\/+/, "");
      const innerParts = innerRel.split("/").filter(Boolean);
      return hasSensitivePathSegments(innerParts, cleanLower, opts);
    }

    // Controlled exemption 2: default KB `<dataDir>/kb/...`
    if (relLower === "kb" || relLower.startsWith("kb/")) {
      const innerRel = relLower.slice("kb".length).replace(/^\/+/, "");
      const innerParts = innerRel.split("/").filter(Boolean);
      return hasSensitivePathSegments(innerParts, cleanLower, { ...opts, projectScoped: false });
    }

    // Controlled exemption 3: configured KB root residing inside `<dataDir>`
    for (const kbRoot of kbRoots) {
      if (isPathInsideRoot(dataRoot, kbRoot) && isPathInsideRoot(kbRoot, clean)) {
        const innerRel = relativeSlashPath(kbRoot, clean).toLowerCase();
        const innerParts = innerRel.split("/").filter(Boolean);
        return hasSensitivePathSegments(innerParts, cleanLower, { ...opts, projectScoped: false });
      }
    }

    // Controlled exemption 4: explicit allowedRoot residing inside `<dataDir>` (e.g. test temp root)
    for (const allowedRoot of allowedRoots) {
      if (isPathInsideRoot(dataRoot, allowedRoot) && isPathInsideRoot(allowedRoot, clean)) {
        const innerRel = relativeSlashPath(allowedRoot, clean).toLowerCase();
        const innerParts = innerRel.split("/").filter(Boolean);
        return hasSensitivePathSegments(innerParts, cleanLower, opts);
      }
    }

    // All other kernel data-dir paths are strictly forbidden.
    return true;
  }

  return hasSensitivePathSegments(cleanLower.split("/").filter(Boolean), cleanLower, opts);
}

/**
 * Checks whether arbitrary prompt/workflow text references personal home directories,
 * sensitive dotdirs/key files, `.env*`, `/etc/shadow`, `/etc/passwd`, or `我是谁.md`.
 */
export function containsSensitivePathReference(text: string): boolean {
  if (!text) return false;
  return WORKFLOW_SENSITIVE_TEXT_PATH_RE.test(text);
}

/**
 * Checks whether a single directory/file segment should be excluded from Pure-Labor isolated workspaces.
 * Built directly on top of the global sensitive-segment SSOT + Pure-Labor metadata directory exclusions.
 */
export function isPureLaborExcludedSegment(segment: string): boolean {
  const lower = segment.trim().toLowerCase();
  if (!lower) return true;
  if (PURE_LABOR_EXTRA_EXCLUDED_NAMES.has(lower)) return true;
  return isSensitivePathSegment(lower, { projectScoped: false, includeCredentialDirNames: true });
}
