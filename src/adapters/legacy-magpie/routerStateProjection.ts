import fs from "node:fs";
import path from "node:path";
import { FileProjectionCache } from "../../infra/fileProjectionCache";
import { resolveMagpiePaths, type ResolveMagpiePathsOptions } from "./paths";

export type MetadataShape = true | { [key: string]: MetadataShape };

export interface RouterMetadataProjection {
  readonly session_accounts?: Readonly<Record<string, string>>;
  readonly pool_current?: Readonly<Record<string, string>>;
  readonly last_selected_email?: string | null;
}

const metadataProjectionCache = new FileProjectionCache<unknown>({
  maxEntries: 32,
  freeze: false,
  rejectSymlink: true,
});

const routerStateCache = new FileProjectionCache<RouterMetadataProjection>({
  maxEntries: 32,
  freeze: false,
  rejectSymlink: true,
});

const MAX_FREEZE_DICT_KEYS = 256;

function freezeProjectionBounded<T>(value: T, depth = 0, seen = new WeakSet<object>()): T {
  if (!value || typeof value !== "object") return value;
  const obj = value as object;
  if (seen.has(obj)) return value;
  seen.add(obj);
  if (Array.isArray(value)) {
    if (value.length <= MAX_FREEZE_DICT_KEYS) {
      for (let i = 0; i < value.length; i++) freezeProjectionBounded(value[i], depth + 1, seen);
      Object.freeze(value);
    }
    return value;
  }
  const keys = Object.getOwnPropertyNames(value);
  // Always freeze the top-level projection shell; skip recursively freezing giant
  // dictionaries (e.g. 25,600+ key session_accounts) that stall the V8 event loop.
  if (depth > 0 && keys.length > MAX_FREEZE_DICT_KEYS) {
    return value;
  }
  if (keys.length <= MAX_FREEZE_DICT_KEYS) {
    for (let i = 0; i < keys.length; i++) {
      freezeProjectionBounded((value as Record<string, unknown>)[keys[i]!], depth + 1, seen);
    }
  }
  return Object.freeze(value);
}

const LARGE_JSON_SLICE_THRESHOLD_BYTES = 256 * 1024;

function extractTopLevelJsonSlices(
  bytes: Buffer,
  wantedKeys: ReadonlySet<string>,
): Record<string, unknown> | null {
  const len = bytes.length;
  let i = 0;
  const skipWs = () => {
    while (i < len) {
      const c = bytes[i];
      if (c === 32 || c === 9 || c === 10 || c === 13) i++;
      else break;
    }
  };
  const skipStr = () => {
    i++; // opening '"'
    while (i < len) {
      const c = bytes[i++];
      if (c === 34) return;
      if (c === 92) {
        if (i >= len) throw new SyntaxError("Unterminated JSON string");
        i++;
      }
    }
    throw new SyntaxError("Unterminated JSON string");
  };
  const skipVal = () => {
    skipWs();
    if (i >= len) throw new SyntaxError("Unexpected end of JSON");
    const c = bytes[i];
    if (c === 34) {
      skipStr();
      return;
    }
    if (c === 123 || c === 91) {
      let depth = 1;
      i++;
      while (i < len && depth > 0) {
        const ch = bytes[i];
        if (ch === 34) {
          skipStr();
          continue;
        }
        if (ch === 123 || ch === 91) depth++;
        else if (ch === 125 || ch === 93) depth--;
        i++;
      }
      if (depth !== 0) throw new SyntaxError("Unterminated JSON container");
      return;
    }
    const start = i;
    while (i < len) {
      const ch = bytes[i];
      if (ch === 44 || ch === 125 || ch === 93 || ch === 32 || ch === 9 || ch === 10 || ch === 13) break;
      i++;
    }
    if (i === start) throw new SyntaxError("Unexpected JSON token");
  };

  skipWs();
  if (i >= len || bytes[i] !== 123) return null;
  i++;
  const out: Record<string, unknown> = Object.create(null);
  skipWs();
  if (i < len && bytes[i] === 125) {
    i++;
    skipWs();
    if (i !== len) throw new SyntaxError("Trailing JSON tokens");
    return out;
  }
  while (i < len) {
    skipWs();
    if (bytes[i] !== 34) throw new SyntaxError("Expected JSON object key");
    const ks = i;
    skipStr();
    const rawKeyBuf = bytes.subarray(ks + 1, i - 1);
    const key = rawKeyBuf.includes(92)
      ? (JSON.parse(bytes.subarray(ks, i).toString("utf8")) as string)
      : rawKeyBuf.toString("utf8");
    skipWs();
    if (bytes[i++] !== 58) throw new SyntaxError("Expected ':' after JSON key");
    skipWs();
    const vs = i;
    skipVal();
    if (wantedKeys.has(key)) {
      out[key] = JSON.parse(bytes.subarray(vs, i).toString("utf8"));
    }
    skipWs();
    if (bytes[i] === 125) {
      i++;
      skipWs();
      if (i !== len) throw new SyntaxError("Trailing JSON tokens");
      return out;
    }
    if (bytes[i++] !== 44) throw new SyntaxError("Expected ',' or '}' in JSON object");
  }
  throw new SyntaxError("Unterminated JSON object");
}

const ROUTER_WANTED_KEYS = new Set(["session_accounts", "pool_current", "last_selected_email"]);

function projectMetadataBytes(bytes: Buffer, shape: MetadataShape): unknown {
  if (
    bytes.length >= LARGE_JSON_SLICE_THRESHOLD_BYTES &&
    shape !== true &&
    !Object.hasOwn(shape, "*")
  ) {
    const wanted = new Set(Object.keys(shape));
    try {
      const sliced = extractTopLevelJsonSlices(bytes, wanted);
      if (sliced !== null) {
        return freezeProjectionBounded(projectParsedValue(sliced, shape, 0));
      }
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
    }
  }
  return freezeProjectionBounded(projectMetadataJson(bytes.toString("utf8"), shape));
}

function projectRouterMetadataParsed(parsed: Record<string, unknown>): RouterMetadataProjection {
  const out: Record<string, unknown> = Object.create(null);
  if ("session_accounts" in parsed && parsed.session_accounts !== undefined) {
    // Reuse the freshly JSON.parse'd session_accounts object directly (O(1), zero-copy).
    out.session_accounts = parsed.session_accounts;
  }
  if ("pool_current" in parsed && parsed.pool_current !== undefined) {
    out.pool_current = freezeProjectionBounded(parsed.pool_current, 1);
  }
  if ("last_selected_email" in parsed && parsed.last_selected_email !== undefined) {
    out.last_selected_email = parsed.last_selected_email;
  }
  return Object.freeze(out) as RouterMetadataProjection;
}

const ROUTER_METADATA_SHAPE: MetadataShape = {
  session_accounts: { "*": true },
  pool_current: { "*": true },
  last_selected_email: true,
};

function projectParsedValue(val: unknown, shape?: MetadataShape, depth = 0): unknown {
  if (depth > 96) throw Error("Metadata nesting");
  if (val === undefined) return undefined;
  if (val === null || typeof val !== "object") {
    return shape === true || (shape && shape.$scalar) ? val : undefined;
  }
  if (Array.isArray(val)) {
    if (!shape) return undefined;
    const out: unknown[] = [];
    for (let idx = 0; idx < val.length; idx++) {
      const v = projectParsedValue(val[idx], shape, depth + 1);
      if (v !== undefined) out.push(v);
    }
    return out;
  }
  if (!shape) return undefined;
  if (shape === true) {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(val)) {
      out[k] = projectParsedValue(v, true, depth + 1);
    }
    return out;
  }
  const obj = val as Record<string, unknown>;
  const out: Record<string, unknown> = Object.create(null);
  const shapeKeys = Object.keys(shape);
  if (shapeKeys.length === 1 && shapeKeys[0] === "*" && shape["*"] === true) {
    for (const key in obj) {
      if (!Object.hasOwn(obj, key)) continue;
      const item = obj[key];
      if (item === undefined) continue;
      out[key] = item !== null && typeof item === "object"
        ? projectParsedValue(item, true, depth + 1)
        : item;
    }
    return out;
  }
  for (const key of Object.keys(obj)) {
    const child = Object.hasOwn(shape, key) ? shape[key] : shape["*"];
    if (!child) continue;
    const v = projectParsedValue(obj[key], child, depth + 1);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

function projectMetadataByDelimiters(raw: string, shape: MetadataShape): unknown {
  let i = 0;
  function space() {
    while (i < raw.length && /\s/.test(raw[i])) i++;
  }
  function stringEnd() {
    i++;
    while (i < raw.length) {
      const ch = raw[i++];
      if (ch === '"') return;
      if (ch === "\\") i++;
    }
    throw Error("Invalid metadata string");
  }
  function value(s?: MetadataShape, depth = 0): unknown {
    if (depth > 96) throw Error("Metadata nesting");
    space();
    const start = i;
    const ch = raw[i];
    if (ch === "{" || ch === "[") {
      const array = ch === "[";
      const end = array ? "]" : "}";
      const outObj: Record<string, unknown> = Object.create(null);
      const outArr: unknown[] = [];
      i++;
      space();
      if (raw[i] !== end) {
        for (;;) {
          let key = "";
          if (!array) {
            if (raw[i] !== '"') throw Error("Invalid metadata key");
            const k = i;
            stringEnd();
            if (s && s !== true) key = JSON.parse(raw.slice(k, i));
            space();
            if (raw[i++] !== ":") throw Error("Invalid metadata object");
          }
          const child = array
            ? s
            : s && s !== true && (Object.hasOwn(s, key) ? s[key] : s["*"]);
          const v = value(child || undefined, depth + 1);
          if (v !== undefined) {
            if (array) outArr.push(v);
            else outObj[key] = v;
          }
          space();
          if (raw[i] === end) break;
          if (raw[i++] !== ",") throw Error("Invalid metadata list");
          space();
        }
      }
      i++;
      return s && (array || s !== true) ? (array ? outArr : outObj) : undefined;
    }
    if (ch === '"') stringEnd();
    else while (i < raw.length && !/[\s,}\]]/.test(raw[i])) i++;
    if (i === start) throw Error("Invalid metadata value");
    return s === true || (s && s.$scalar)
      ? JSON.parse(raw.slice(start, i))
      : undefined;
  }
  const result = value(shape);
  space();
  if (i !== raw.length) throw Error("Invalid metadata");
  return result;
}

export function projectMetadataJson(raw: string, shape: MetadataShape): unknown {
  try {
    const parsed: unknown = JSON.parse(raw);
    return projectParsedValue(parsed, shape, 0);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    return projectMetadataByDelimiters(raw, shape);
  }
}

function stableShapeKey(shape: MetadataShape): string {
  if (shape === true) return "true";
  const keys = Object.keys(shape).sort();
  return "{" + keys.map((k) => `${JSON.stringify(k)}:${stableShapeKey(shape[k])}`).join(",") + "}";
}

export function readCachedMetadata(
  root: string,
  relative: string,
  shape: MetadataShape,
): unknown {
  const file = path.join(root, relative);
  if (!fs.existsSync(file)) {
    metadataProjectionCache.invalidate(file);
    return undefined;
  }
  const shapeKey = stableShapeKey(shape);
  return metadataProjectionCache.getOrProject(
    file,
    (bytes) => {
      if (fs.realpathSync(file) !== path.join(fs.realpathSync(root), relative)) {
        console.warn("跳过软链接元数据", relative);
        throw new SymlinkMetadataError(relative);
      }
      return projectMetadataBytes(bytes, shape);
    },
    { subKey: shapeKey },
  );
}

class SymlinkMetadataError extends Error {
  constructor(relative: string) {
    super(`Symlink metadata rejected: ${relative}`);
  }
}

class RouterStructuralDriftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RouterStructuralDriftError";
  }
}

export type RouterMetadataErrorCode =
  | "ROUTER_STATE_MISSING"
  | "ROUTER_STATE_SYMLINK"
  | "ROUTER_STATE_CORRUPT_JSON"
  | "ROUTER_STATE_STRUCTURAL_DRIFT"
  | "ROUTER_STATE_READ_ERROR";

export interface RouterMetadataReadResult {
  readonly ok: boolean;
  readonly degraded: boolean;
  readonly code?: RouterMetadataErrorCode;
  readonly error?: string;
  readonly observedAt?: number;
  readonly metadata?: RouterMetadataProjection;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readCachedMetadataSafe(
  root: string,
  relative: string,
  shape: MetadataShape,
): unknown {
  const file = path.join(root, relative);
  if (!fs.existsSync(file)) {
    metadataProjectionCache.invalidate(file);
    return undefined;
  }
  try {
    return metadataProjectionCache.getOrProject(
      file,
      (bytes) => {
        if (fs.realpathSync(file) !== path.join(fs.realpathSync(root), relative)) {
          console.warn("跳过软链接元数据", relative);
          throw new SymlinkMetadataError(relative);
        }
        return projectMetadataBytes(bytes, shape);
      },
      { subKey: stableShapeKey(shape) },
    );
  } catch (err) {
    if (err instanceof SymlinkMetadataError) return undefined;
    throw err;
  }
}

const stringTargetCache = new Map<
  string,
  { expiresAt: number; target: { root: string; relative: string; file: string } }
>();
const STRING_TARGET_CACHE_TTL_MS = 250;

function routerTargetFromPaths(paths: { configHome: string; routerStateFile: string }): {
  root: string;
  relative: string;
  file: string;
} {
  const rel = path.relative(paths.configHome, paths.routerStateFile);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return { root: paths.configHome, relative: rel.split(path.sep).join("/"), file: paths.routerStateFile };
  }
  return { root: path.dirname(paths.routerStateFile), relative: path.basename(paths.routerStateFile), file: paths.routerStateFile };
}

function resolveRouterTarget(
  configHomeOrOptions?: string | (ResolveMagpiePathsOptions & { configHome?: string; routerStateFile?: string }),
): { root: string; relative: string; file: string } {
  if (typeof configHomeOrOptions === "string") {
    const trimmed = configHomeOrOptions.trim();
    if (trimmed.endsWith(".json")) {
      const file = path.resolve(trimmed);
      return { root: path.dirname(file), relative: path.basename(file), file };
    }
    const now = Date.now();
    const cached = stringTargetCache.get(trimmed);
    if (cached && cached.expiresAt > now) {
      return cached.target;
    }
    const target = routerTargetFromPaths(resolveMagpiePaths({ magpieConfigDir: trimmed }));
    stringTargetCache.set(trimmed, { expiresAt: now + STRING_TARGET_CACHE_TTL_MS, target });
    if (stringTargetCache.size > 32) {
      const oldest = stringTargetCache.keys().next();
      if (!oldest.done) stringTargetCache.delete(oldest.value);
    }
    return target;
  }
  if (configHomeOrOptions?.routerStateFile) {
    const abs = path.resolve(configHomeOrOptions.routerStateFile);
    return { root: path.dirname(abs), relative: path.basename(abs), file: abs };
  }
  const paths = resolveMagpiePaths({ ...configHomeOrOptions, magpieConfigDir: configHomeOrOptions?.magpieConfigDir ?? configHomeOrOptions?.configHome });
  return routerTargetFromPaths(paths);
}

function assertRouterShape(obj: unknown, label: string): void {
  if (!isPlainRecord(obj)) throw new RouterStructuralDriftError(`router_state.json ${label}root must be an object`);
  if ("session_accounts" in obj && obj.session_accounts !== undefined && !isPlainRecord(obj.session_accounts)) {
    throw new RouterStructuralDriftError(`router_state.json session_accounts ${label}must be an object`);
  }
  if ("pool_current" in obj && obj.pool_current !== undefined && !isPlainRecord(obj.pool_current)) {
    throw new RouterStructuralDriftError(`router_state.json pool_current ${label}must be an object`);
  }
  if (
    "last_selected_email" in obj &&
    obj.last_selected_email !== undefined &&
    obj.last_selected_email !== null &&
    typeof obj.last_selected_email !== "string"
  ) {
    throw new RouterStructuralDriftError(`router_state.json last_selected_email ${label}must be a string or null`);
  }
}

export function readRouterMetadataWithStatus(
  configHomeOrOptions?: string | (ResolveMagpiePathsOptions & { configHome?: string; routerStateFile?: string }),
): RouterMetadataReadResult {
  const { root, relative, file } = resolveRouterTarget(configHomeOrOptions);
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) {
    routerStateCache.invalidate(file);
    return { ok: true, degraded: false, code: "ROUTER_STATE_MISSING", metadata: undefined };
  }
  const failRead = (code: RouterMetadataErrorCode, error: string): RouterMetadataReadResult => ({
    ok: false, degraded: true, code, error, observedAt: st.mtimeMs,
  });
  if (st.isSymbolicLink()) {
    routerStateCache.invalidate(file);
    return failRead("ROUTER_STATE_SYMLINK", `Symlink metadata rejected: ${relative}`);
  }
  if (!st.isFile()) {
    routerStateCache.invalidate(file);
    return failRead("ROUTER_STATE_STRUCTURAL_DRIFT", `router_state.json is not a regular file: ${relative}`);
  }

  try {
    const entry = routerStateCache.getOrProjectWithMeta(file, (bytes) => {
      if (fs.realpathSync(file) !== path.join(fs.realpathSync(root), relative)) {
        console.warn("跳过软链接元数据", relative);
        throw new SymlinkMetadataError(relative);
      }
      if (bytes.length >= LARGE_JSON_SLICE_THRESHOLD_BYTES) {
        try {
          const sliced = extractTopLevelJsonSlices(bytes, ROUTER_WANTED_KEYS);
          if (sliced !== null) {
            assertRouterShape(sliced, "");
            return projectRouterMetadataParsed(sliced);
          }
        } catch (err) {
          if (!(err instanceof SyntaxError)) throw err;
        }
      }
      const rawText = bytes.toString("utf8");
      let parsed: unknown;
      let parsedOk = false;
      try {
        parsed = JSON.parse(rawText);
        parsedOk = true;
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
      }
      if (parsedOk) {
        assertRouterShape(parsed, "");
        return projectRouterMetadataParsed(parsed as Record<string, unknown>);
      }
      const projected = projectMetadataByDelimiters(rawText, ROUTER_METADATA_SHAPE);
      assertRouterShape(projected, "structural drift: ");
      return freezeProjectionBounded(projected as RouterMetadataProjection);
    });
    if (!entry) return { ok: true, degraded: false, code: "ROUTER_STATE_MISSING", metadata: undefined };
    return { ok: true, degraded: false, observedAt: entry.observedAt, metadata: entry.value };
  } catch (err) {
    if (err instanceof SymlinkMetadataError) return failRead("ROUTER_STATE_SYMLINK", err.message);
    if (err instanceof RouterStructuralDriftError) return failRead("ROUTER_STATE_STRUCTURAL_DRIFT", err.message);
    const msg = err instanceof Error ? err.message : String(err);
    const isCorruptJson = err instanceof SyntaxError || /^Invalid metadata|^Metadata nesting/.test(msg);
    return failRead(isCorruptJson ? "ROUTER_STATE_CORRUPT_JSON" : "ROUTER_STATE_READ_ERROR", msg);
  }
}

export function readRouterMetadata(
  configHomeOrOptions?: string | (ResolveMagpiePathsOptions & { configHome?: string; routerStateFile?: string }),
): RouterMetadataProjection | undefined {
  const res = readRouterMetadataWithStatus(configHomeOrOptions);
  return res.ok ? res.metadata : undefined;
}

/**
 * STRICT session-to-account lookup in `router_state.json`'s `session_accounts`.
 * NEVER falls back to `pool_current` or `last_selected_email`.
 */
export function resolveExactSessionAccount(
  acpSessionId: string | null | undefined,
  configHomeOrOptions?: string | (ResolveMagpiePathsOptions & { configHome?: string; routerStateFile?: string }),
): string | null {
  if (typeof acpSessionId !== "string") return null;
  const sessionKey = acpSessionId.trim();
  if (!sessionKey) return null;

  const meta = readRouterMetadata(configHomeOrOptions);
  const accounts = meta?.session_accounts;
  if (!accounts || typeof accounts !== "object" || !Object.hasOwn(accounts, sessionKey)) {
    return null;
  }
  const bound = accounts[sessionKey];
  if (typeof bound !== "string") return null;
  const trimmed = bound.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function clearRouterProjectionCaches(): void {
  metadataProjectionCache.clear();
  routerStateCache.clear();
  stringTargetCache.clear();
}

export function warmRouterMetadata(
  configHomeOrOptions?: string | (ResolveMagpiePathsOptions & { configHome?: string; routerStateFile?: string }),
): RouterMetadataProjection | undefined {
  return readRouterMetadata(configHomeOrOptions);
}

function cloneMutable<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(cloneMutable) as unknown as T;
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.getOwnPropertyNames(value)) {
    out[key] = cloneMutable((value as Record<string, unknown>)[key]);
  }
  return out as T;
}

export function metadata(root: string, relative: string, shape: MetadataShape): any {
  const projected = readCachedMetadataSafe(root, relative, shape);
  if (projected === undefined) return undefined;
  // Large router_state.json projections are read-only and must stay O(1) zero-copy.
  if (relative.endsWith("router_state.json")) return projected;
  return cloneMutable(projected);
}
