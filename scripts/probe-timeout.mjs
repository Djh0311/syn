// Mirrored constants of src/shared/probeTimeout.ts (scripts/ cannot import src/ per verify-arch.mjs).
export const MIN_PROBE_TIMEOUT_MS = 1_000;
export const MAX_PROBE_TIMEOUT_MS = 600_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 30_000;

export function normalizeProbeTimeoutMs(value) {
  let parsed;
  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string" && /^\d+$/.test(value)) {
    parsed = Number(value);
  } else {
    throw new Error(`探测超时必须是 ${MIN_PROBE_TIMEOUT_MS}..${MAX_PROBE_TIMEOUT_MS} 毫秒范围内的纯整数`);
  }
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < MIN_PROBE_TIMEOUT_MS || parsed > MAX_PROBE_TIMEOUT_MS) {
    throw new Error(`探测超时必须是 ${MIN_PROBE_TIMEOUT_MS}..${MAX_PROBE_TIMEOUT_MS} 毫秒范围内的纯整数`);
  }
  return parsed;
}
