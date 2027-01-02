import { createHash } from "node:crypto";
import path from "node:path";
import type { IncomingHttpHeaders } from "node:http";
import { sanitizeTraceId } from "../shared/contracts/trace";
import { isRow } from "../infra/gateway/storage";

const TTL_MS = 2 * 60 * 60_000;
const MAX_SESSIONS = 256;
const MAX_FINGERPRINTS = 512;
const sessions = new Map<string, Map<string, number>>();
const fingerprint = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

function readFirstHeader(headers: IncomingHttpHeaders, name: string): string | undefined {
  const raw = headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

/** Strictly requires a non-empty controlled sessionId. Never falls back to threadId, turnId, or runId. */
export function reasoningSessionKey(
  dataDir: string,
  headers: IncomingHttpHeaders,
  explicitSessionId?: string,
): string | undefined {
  let session = sanitizeTraceId(explicitSessionId);
  if (!session) {
    const synRaw = readFirstHeader(headers, "x-syn-session-id");
    if (typeof synRaw === "string" && synRaw.trim()) {
      session = sanitizeTraceId(synRaw);
    } else {
      session = sanitizeTraceId(readFirstHeader(headers, "x-lenny-session"));
    }
  }
  if (!session) return undefined;
  return `${fingerprint(path.resolve(dataDir))}:${fingerprint(session)}`;
}

export function clearSession(sessionId: string, dataDir?: string): void {
  const trimmed = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!trimmed) return;
  if (sessions.delete(trimmed)) return;
  const sessionHash = fingerprint(trimmed);
  if (dataDir) {
    sessions.delete(`${fingerprint(path.resolve(dataDir))}:${sessionHash}`);
    return;
  }
  const suffix = `:${sessionHash}`;
  for (const key of sessions.keys()) {
    if (key.endsWith(suffix)) sessions.delete(key);
  }
}

function prune(nowMs: number) {
  for (const [key, entries] of sessions) {
    for (const [digest, until] of entries) if (until <= nowMs) entries.delete(digest);
    if (!entries.size) sessions.delete(key);
  }
}

export function hasReasoningFingerprint(sessionKey: string | undefined, value: string, nowMs = Date.now()): boolean {
  prune(nowMs);
  if (!sessionKey) return false;
  const entries = sessions.get(sessionKey);
  if (!entries) return false;
  const digest = fingerprint(value);
  const until = entries.get(digest) ?? 0;
  if (until <= nowMs) return false;
  entries.set(digest, nowMs + TTL_MS);
  return true;
}

/** Call only for complete JSON/SSE payloads read from the actual upstream Responses connection. */
export function rememberUpstreamReasoning(sessionKey: string | undefined, payload: unknown, nowMs = Date.now()): void {
  if (!sessionKey || !isRow(payload)) return;
  prune(nowMs);
  const remember = (item: unknown) => {
    if (!isRow(item) || item.type !== "reasoning" || typeof item.encrypted_content !== "string" || !item.encrypted_content) return;
    let entries = sessions.get(sessionKey);
    if (!entries) {
      while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
      sessions.set(sessionKey, entries = new Map());
    }
    const digest = fingerprint(item.encrypted_content);
    entries.delete(digest);
    while (entries.size >= MAX_FINGERPRINTS) entries.delete(entries.keys().next().value!);
    entries.set(digest, nowMs + TTL_MS);
  };
  if (/^response\.output_item\.(?:added|done)$/.test(String(payload.type))) remember(payload.item);
  const response = isRow(payload.response) ? payload.response : payload;
  if (Array.isArray(response.output)) response.output.forEach(remember);
}

export function clearReasoningFingerprintCacheForTests(): void { sessions.clear(); }
