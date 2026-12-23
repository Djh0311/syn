import { z } from "zod";

export const TRACE_HEADER_NAMES = {
  runId: "x-syn-run-id",
  turnId: "x-syn-turn-id",
  callId: "x-syn-call-id",
  requestId: "x-syn-request-id",
  threadId: "x-syn-thread-id",
  sessionId: "x-syn-session-id",
} as const;

const SAFE_TRACE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function sanitizeTraceId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return SAFE_TRACE_ID_RE.test(trimmed) ? trimmed : undefined;
}

export const TraceContextSchema = z.object({
  runId: z.string().regex(SAFE_TRACE_ID_RE).optional(),
  turnId: z.string().regex(SAFE_TRACE_ID_RE).optional(),
  callId: z.string().regex(SAFE_TRACE_ID_RE).optional(),
  threadId: z.string().regex(SAFE_TRACE_ID_RE).optional(),
  sessionId: z.string().regex(SAFE_TRACE_ID_RE).optional(),
});
export type TraceContext = z.infer<typeof TraceContextSchema>;

export function buildTraceHeaders(ctx?: Partial<TraceContext> | null): Record<string, string> {
  if (!ctx) return {};
  const headers: Record<string, string> = {};
  const runId = sanitizeTraceId(ctx.runId);
  const turnId = sanitizeTraceId(ctx.turnId);
  const callId = sanitizeTraceId(ctx.callId);
  const threadId = sanitizeTraceId(ctx.threadId);
  const sessionId = sanitizeTraceId(ctx.sessionId);
  if (runId) headers[TRACE_HEADER_NAMES.runId] = runId;
  if (turnId) headers[TRACE_HEADER_NAMES.turnId] = turnId;
  if (callId) headers[TRACE_HEADER_NAMES.callId] = callId;
  if (threadId) headers[TRACE_HEADER_NAMES.threadId] = threadId;
  if (sessionId) headers[TRACE_HEADER_NAMES.sessionId] = sessionId;
  return headers;
}

function readHeaderValue(
  headers: Headers | Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) ?? undefined;
  }
  const rec = headers as Record<string, string | string[] | undefined>;
  const direct = rec[name] ?? rec[name.toLowerCase()];
  if (Array.isArray(direct)) return direct[0];
  return direct;
}

export function extractTraceHeaders(
  headers: Headers | Record<string, string | string[] | undefined> | null | undefined,
): TraceContext {
  if (!headers) return {};
  const ctx: TraceContext = {};
  const runId = sanitizeTraceId(readHeaderValue(headers, TRACE_HEADER_NAMES.runId));
  const turnId = sanitizeTraceId(readHeaderValue(headers, TRACE_HEADER_NAMES.turnId));
  const callId = sanitizeTraceId(readHeaderValue(headers, TRACE_HEADER_NAMES.callId));
  const threadId = sanitizeTraceId(readHeaderValue(headers, TRACE_HEADER_NAMES.threadId));
  const sessionId = sanitizeTraceId(readHeaderValue(headers, TRACE_HEADER_NAMES.sessionId));
  if (runId) ctx.runId = runId;
  if (turnId) ctx.turnId = turnId;
  if (callId) ctx.callId = callId;
  if (threadId) ctx.threadId = threadId;
  if (sessionId) ctx.sessionId = sessionId;
  return ctx;
}
