import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { resolveLegacyPluginAuthFile } from "../adapters/legacy-magpie/paths";
import { LENNY_SOURCES } from "../infra/gateway/quotas";
import { guardAccount, RedlineBlockedError } from "../infra/gateway/redlineGate";
import { fail, isRow, type Row } from "../infra/gateway/storage";
import { readProtectedFile } from "../infra/secretStore";
import { redactSecrets } from "../shared/blackbox";
import { RenewalPolicyError } from "../shared/renewalOwnership";
import { authExpiry, maskAccountSecrets, StaleAuthWriteError } from "./accountVault";
import {
  networkErrorCode,
  type Operation,
  type Plugin,
  type WireError,
} from "./pluginWorker";

export type Source = (typeof LENNY_SOURCES)[number];
export type { Plugin };

export interface PluginWorkerStatus {
  source: Source;
  pid: number | null;
  state: "idle" | "running" | "degraded" | "stopped";
  lastOkAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
  timeoutCount: number;
  crashCount: number;
  cooldownUntil: number | null;
  lastDurationMs: number | null;
}

export interface PluginUsageResult {
  source: Source;
  ok: boolean;
  data?: Row;
  error?: string;
  errorCode?: string;
  statusCode?: number;
  timedOut?: boolean;
  authExpired?: boolean;
  durationMs: number;
  accountId?: string;
}

export type AuthContext = {
  opId: string;
  signal: AbortSignal;
  accountId?: string;
  resolvedAccountId?: string;
  kind: Operation["method"];
  // Vault-backed operations may have already rotated a provider credential.
  // Closing the response must not close their persistence channel.
  usageIdentity?: string;
  keepAuthUntil?: number;
  onAuthFinished?: () => void;
};

export interface HostOptions {
  accountRemoved?(source: Source, id: string): boolean;
  listAccounts?(source: Source): string[];
  plugins?: Partial<Record<Source, Plugin>>;
  getAuth?(source: Source, context?: AuthContext): Promise<Row>;
  setAuth?(source: Source, value: Row, context?: AuthContext): Promise<void>;
  fetch?: typeof fetch;
  isolate?: boolean;
  workerEntry?: string;
  usageTimeoutMs?: number;
  usageRetryDelayMs?: number;
  modelsTimeoutMs?: number;
  requestTimeoutMs?: number;
  streamIdleMs?: number;
  cooldownMs?: number;
  onLog?(level: "warn" | "error", message: string): void;
}

export class PluginTimeoutError extends Error {
  readonly status = 504;
  readonly statusCode = 504;
  constructor(message = "Plugin worker deadline exceeded") {
    super(message);
    this.name = "PluginTimeoutError";
  }
}

export class WorkerTerminatedError extends Error {
  readonly status = 503;
  readonly statusCode = 503;
}

export const MAX_FRAME = 32 * 1024 * 1024;
export const CHILD_ENV_KEYS = [
  "HOME",
  "PATH",
  "Path",
  "LANG",
  "LC_ALL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SystemRoot",
  "SYSTEMROOT",
  "WINDIR",
];
export const FRAMING_HEADERS = new Set([
  "connection",
  "content-length",
  "keep-alive",
  "transfer-encoding",
]);

export type Child = ChildProcessByStdio<Writable, Readable, Readable>;

export interface Pending {
  id: number;
  source: Source;
  kind: Operation["method"];
  trackUsage?: boolean;
  suppressTimeoutMetric?: boolean;
  rec?: WorkerRec;
  startedAt: number;
  auth: AuthContext;
  authAbort: AbortController;
  timer: NodeJS.Timeout;
  runInContext: <T>(fn: () => T) => T;
  promise: Promise<unknown>;
  resolve(value: unknown): void;
  reject(reason: unknown): void;
  settled: boolean;
  done: boolean;
  interrupted: boolean;
  draining: boolean;
  timeoutInitiator: boolean;
  outcomeRecorded: boolean;
  stream?: ReadableStream<Uint8Array>;
  controller?: ReadableStreamDefaultController<Uint8Array>;
  streamOpen: boolean;
  ac?: AbortController;
  composite?: AbortSignal;
  signal?: AbortSignal;
  onSignalAbort?(): void;
}

export interface WorkerRec {
  source: Source;
  child?: Child;
  pending: Map<number, Pending>;
  partial: string;
  retired: boolean;
}

export function stripFraming(headers: Headers) {
  const out = new Headers();
  headers.forEach((value, key) => {
    if (!FRAMING_HEADERS.has(key.toLowerCase())) out.append(key, value);
  });
  return out;
}

export function createInitialStatuses(): Map<Source, PluginWorkerStatus> {
  return new Map<Source, PluginWorkerStatus>(
    LENNY_SOURCES.map((source) => [
      source,
      {
        source,
        pid: null,
        state: "idle" as const,
        lastOkAt: null,
        lastErrorAt: null,
        lastError: null,
        timeoutCount: 0,
        crashCount: 0,
        cooldownUntil: null,
        lastDurationMs: null,
      },
    ]),
  );
}

export function sanitizePluginError(error: unknown): Error {
  if (error instanceof RedlineBlockedError)
    return new RedlineBlockedError(error.ruleId);
  if (error instanceof StaleAuthWriteError) return new StaleAuthWriteError();
  if (error instanceof RenewalPolicyError)
    return new RenewalPolicyError(redactSecrets(maskAccountSecrets(error.message)));
  if (
    error instanceof PluginTimeoutError ||
    error instanceof WorkerTerminatedError
  )
    return error;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Plugin call failed";
  const out = new Error(redactSecrets(maskAccountSecrets(message)) || "Plugin call failed");
  const rawCode =
    networkErrorCode(error) ??
    (isRow(error) && typeof error.code === "string" && error.code.trim()
      ? error.code.trim()
      : isRow(error) && isRow(error.error) && typeof error.error.code === "string" && error.error.code.trim()
        ? error.error.code.trim()
        : undefined);
  const code = rawCode ? redactSecrets(maskAccountSecrets(rawCode)) : undefined;
  if (code) Object.assign(out, { code });
  const raw = isRow(error)
    ? (error.status ?? error.statusCode ?? (isRow(error.error) ? (error.error.status ?? error.error.statusCode) : undefined))
    : undefined;
  if (Number.isSafeInteger(raw))
    Object.assign(out, { status: raw, statusCode: raw });
  return out;
}

export function toWireError(error: unknown): WireError {
  const safe = sanitizePluginError(error);
  const status = (safe as Row).status;
  const rawCode = (safe as Row).code;
  return {
    message: safe.message,
    ...(typeof rawCode === "string" && rawCode ? { code: rawCode } : {}),
    ...(Number.isSafeInteger(status) ? { status: status as number } : {}),
  };
}

export function fromWireError(error: WireError | undefined): Error {
  const out = new Error(
    redactSecrets(maskAccountSecrets(
      typeof error?.message === "string" && error.message
        ? error.message
        : "Plugin call failed",
    )),
  );
  const rawCode = typeof error?.code === "string" && error.code.trim() ? error.code.trim() : networkErrorCode(error);
  const code = rawCode ? redactSecrets(maskAccountSecrets(rawCode)) : undefined;
  if (code) Object.assign(out, { code });
  if (Number.isSafeInteger(error?.status))
    Object.assign(out, { status: error!.status, statusCode: error!.status });
  return out;
}

export interface SourceSlot {
  accountId: string;
  identity?: string;
  suffix?: string;
  value: Row;
}

export function readSourceSlots(configHome: string, source: Source): SourceSlot[] {
  const raw = readProtectedFile(resolveLegacyPluginAuthFile(configHome), false);
  const doc = raw ? JSON.parse(raw.toString("utf8")) : {};
  const slots = Object.entries(doc).flatMap(([key, value]) => {
    const split = key.indexOf("#");
    const provider = split < 0 ? key : key.slice(0, split), suffix = split < 0 ? undefined : key.slice(split + 1);
    if (provider.toLowerCase() !== source || !isRow(value)) return [];
    const identity = value.accountId ?? value.user ?? value.email ?? value.metadata?.email ?? value.id;
    const id = typeof identity === "string" && identity ? identity : undefined;
    // The registry suffix is the stable execution account key. Public
    // migration logs may use a proof-of-key hash, but usage/routing must
    // preserve the distinct configured slot identity (especially when two
    // credentials share one email).
    return [{ accountId: suffix ?? id ?? provider, identity: id, suffix, value }];
  });
  // A shared email alone cannot address two distinct external credentials.
  const seen = new Set<string>(), duplicates = new Set<string>();
  for (const slot of slots) {
    const key = slot.accountId.toLowerCase();
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  return slots;
}

export function isEligibleSlot(
  options: HostOptions,
  source: Source,
  slot: { value: Row; accountId: string; identity?: string },
) {
  return slot.value.on !== false && slot.value.enabled !== false && !slot.value.held &&
    !options.accountRemoved?.(source, slot.accountId) &&
    (!slot.identity || slot.identity === slot.accountId || !options.accountRemoved?.(source, slot.identity));
}

export function readSlotAuth(
  configHome: string,
  options: HostOptions,
  source: Source,
  context: AuthContext,
): Row | undefined {
  const id = context.accountId;
  if (!id || context.kind === "refresh") return;
  const slot = readSourceSlots(configHome, source).find(s => s.accountId.toLowerCase() === id.toLowerCase());
  if (!slot || !isEligibleSlot(options, source, slot)) return;
  guardAccount(source, slot.identity, slot.value);
  guardAccount(source, id, slot.value);
  const auth = slot.value.auth ?? slot.value.credentials ?? slot.value;
  if (authExpiry(auth) <= Date.now()) fail("Plugin slot expired", 401);
  context.usageIdentity = slot.identity;
  // The external owner retains renewal rights. Allow only read-side fields.
  const server = slot.value.metadata?.server ?? auth.metadata?.server;
  return {
    accountId: id,
    key: auth.key,
    ...(typeof server === "string" && { metadata: { server } }),
    email: slot.value.metadata?.email ?? slot.value.email,
    type: auth.type,
    access: auth.access ?? auth.access_token ?? auth.accessToken,
    cookie: auth.cookie,
    cookies: auth.cookies,
    apiKey: auth.apiKey ?? auth.api_key,
    token: typeof auth.token === "string" ? auth.token : undefined,
    project: auth.project,
  };
}
