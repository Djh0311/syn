import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";

export const DEFAULT_PERSISTED_RECORD_MAX_KEYS = 200;

/** Type guard for JSON-safe plain objects (excludes null, arrays, and special built-in instances). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Type guard for string-to-boolean map records (e.g. collapsed/expanded maps). */
export function isBooleanRecord(value: unknown): value is Record<string, boolean> {
  return isPlainObject(value) && Object.values(value).every((v) => typeof v === "boolean");
}

/** Type guard for string arrays (e.g. ordered ID lists). */
export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/** Caps a record map to at most `maxKeys` most-recent entries so persisted maps never grow unbounded. */
export function pruneRecordKeys<T>(
  record: Record<string, T>,
  maxKeys = DEFAULT_PERSISTED_RECORD_MAX_KEYS,
): Record<string, T> {
  if (!isPlainObject(record)) return {};
  if (!Number.isFinite(maxKeys) || maxKeys <= 0) return {};
  const limit = Math.floor(maxKeys);
  const entries = Object.entries(record);
  if (entries.length <= limit) return record;
  return Object.fromEntries(entries.slice(-limit));
}

function matchesFallbackShape<T>(value: unknown, fallback: T): value is T {
  if (fallback === undefined) return true;
  if (fallback === null) return value === null;
  if (Array.isArray(fallback)) return Array.isArray(value);
  if (typeof fallback === "object") return isPlainObject(value);
  if (typeof fallback === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === typeof fallback;
}

function safeStorage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

function decodeCandidates(raw: string, fallback: unknown): unknown[] {
  try {
    const parsed = JSON.parse(raw);
    return typeof fallback === "string" ? [raw, parsed] : [parsed, raw];
  } catch {
    return [raw];
  }
}

/** Reads one small UI preference without ever throwing when storage is blocked or absent. */
export function readPersisted<T>(key: string, fallback: T, validate?: (v: unknown) => v is T): T {
  let raw: string | null = null;
  try {
    raw = safeStorage()?.getItem(key) ?? null;
  } catch {
    return fallback;
  }
  if (raw === null) return fallback;
  const accepts = (value: unknown): value is T => {
    try {
      if (validate) return validate(value);
      return matchesFallbackShape(value, fallback);
    } catch {
      return false;
    }
  };
  for (const candidate of decodeCandidates(raw, fallback)) {
    if (accepts(candidate)) return candidate;
  }
  return fallback;
}

/** Writes one small UI preference, silently keeping the in-memory value if storage is unavailable. */
export function writePersisted<T>(key: string, value: T): void {
  try {
    const storage = safeStorage();
    if (!storage) return;
    if (value === undefined) storage.removeItem(key);
    else storage.setItem(key, typeof value === "string" ? value : JSON.stringify(value) ?? "");
  } catch {
    // Storage can be blocked in tests, private windows, or SSR-like preload contexts.
  }
}

/** useState backed by localStorage. String values stay raw; other values are JSON-encoded. */
export function usePersistedState<T>(
  key: string,
  fallback: T,
  validate?: (v: unknown) => v is T,
): [T, Dispatch<SetStateAction<T>>] {
  const fallbackRef = useRef(fallback);
  const validateRef = useRef(validate);
  fallbackRef.current = fallback;
  validateRef.current = validate;
  const read = useCallback(
    () => readPersisted(key, fallbackRef.current, validateRef.current),
    [key],
  );
  const [value, setValue] = useState<T>(read);
  const valueRef = useRef(value);

  useEffect(() => {
    const next = read();
    valueRef.current = next;
    setValue(next);
  }, [read]);

  const setPersistedValue = useCallback<Dispatch<SetStateAction<T>>>((next) => {
    const resolved = typeof next === "function" ? (next as (previous: T) => T)(valueRef.current) : next;
    valueRef.current = resolved;
    setValue(resolved);
    writePersisted(key, resolved);
  }, [key]);

  return [value, setPersistedValue];
}
