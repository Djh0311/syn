import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from "react";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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

/** Reads a small UI state value from `localStorage` without ever throwing. */
export function readUiPersisted<T>(key: string, fallback: T, validate?: (v: unknown) => v is T): T {
  let raw: string | null = null;
  try {
    raw = safeStorage()?.getItem(key) ?? null;
  } catch {
    return fallback;
  }
  if (raw === null) return fallback;
  const accepts = (value: unknown): value is T => {
    try {
      return validate ? validate(value) : matchesFallbackShape(value, fallback);
    } catch {
      return false;
    }
  };
  for (const candidate of decodeCandidates(raw, fallback)) {
    if (accepts(candidate)) return candidate;
  }
  return fallback;
}

/** Writes a small UI state value to `localStorage`, silently ignoring storage failures. */
export function writeUiPersisted<T>(key: string, value: T): void {
  try {
    const storage = safeStorage();
    if (!storage) return;
    if (value === undefined) storage.removeItem(key);
    else storage.setItem(key, typeof value === "string" ? value : JSON.stringify(value) ?? "");
  } catch {
    /* Storage may be unavailable in private windows or tests. */
  }
}

/**
 * Zero-business-dependency React state persisted in `localStorage`.
 * String values stay raw; structured values are JSON-serialized with shape/validator guard.
 */
export function useUiPersistedState<T>(
  key: string,
  fallback: T,
  validate?: (v: unknown) => v is T,
): [T, Dispatch<SetStateAction<T>>] {
  const fallbackRef = useRef(fallback);
  const validateRef = useRef(validate);
  fallbackRef.current = fallback;
  validateRef.current = validate;

  const read = useCallback(() => readUiPersisted(key, fallbackRef.current, validateRef.current), [key]);
  const [value, setValue] = useState<T>(read);
  const valueRef = useRef(value);
  valueRef.current = value;

  useEffect(() => {
    const next = read();
    valueRef.current = next;
    setValue(next);
  }, [read]);

  const setPersisted = useCallback<Dispatch<SetStateAction<T>>>(
    (next) => {
      const resolved = typeof next === "function" ? (next as (prev: T) => T)(valueRef.current) : next;
      valueRef.current = resolved;
      setValue(resolved);
      writeUiPersisted(key, resolved);
    },
    [key],
  );

  return [value, setPersisted];
}
