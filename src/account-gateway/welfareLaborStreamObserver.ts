import { isRow } from "../infra/gateway/storage";
import type { LennyProtocolKind } from "../shared/contracts/lenny";
import { hasDeliverablePayload, isRetryableStreamError } from "./welfareLaborStreamState";

export interface ApiKeyStreamObservedUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  totalTokens: number | null;
}

export function extractUsageFromPayload(data: unknown): ApiKeyStreamObservedUsage | null {
  if (!isRow(data)) return null;
  const u = isRow(data.usage)
    ? data.usage
    : isRow(data.response) && isRow(data.response.usage)
      ? data.response.usage
      : null;
  if (!u) return null;
  const intOrNull = (...vals: unknown[]) =>
    vals.find((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0) ?? null;
  const inputTokens = intOrNull(u.prompt_tokens, u.input_tokens);
  const outputTokens = intOrNull(u.completion_tokens, u.output_tokens);
  const cachedTokens = intOrNull(
    isRow(u.prompt_tokens_details) ? u.prompt_tokens_details.cached_tokens : undefined,
    isRow(u.input_tokens_details) ? u.input_tokens_details.cached_tokens : undefined,
  );
  const totalTokens =
    intOrNull(u.total_tokens) ??
    (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
  if (inputTokens === null && outputTokens === null && totalTokens === null) return null;
  return { inputTokens, outputTokens, cachedTokens, totalTokens };
}

export interface ApiKeyStreamError {
  code: string;
  type?: string;
  status?: number;
  message: string;
  retryAfterMs?: number;
}

export interface ApiKeyStreamState {
  hasSubstantiveOutput: boolean;
  terminalOk: boolean;
  retryableError: ApiKeyStreamError | null;
  fatalError: ApiKeyStreamError | null;
  sawTerminal: boolean;
  streamError: ApiKeyStreamError | null;
  usage: ApiKeyStreamObservedUsage | null;
  receiptId?: string;
}

function parseHttpErrorStatus(...vals: unknown[]): number | undefined {
  for (const v of vals) {
    if (typeof v === "number" && Number.isInteger(v) && v >= 400 && v <= 599) return v;
    if (typeof v === "string" && /^\d{3}$/.test(v.trim())) {
      const n = Number(v.trim());
      if (n >= 400 && n <= 599) return n;
    }
  }
  return undefined;
}

function parseErrorRetryAfterMs(errObj: Record<string, unknown>, rootObj: Record<string, unknown>): number | undefined {
  for (const obj of [errObj, rootObj]) {
    const directMs = obj.retry_after_ms ?? obj.retryAfterMs;
    if (typeof directMs === "number" && Number.isFinite(directMs) && directMs >= 0) return Math.round(directMs);
    const sec = obj.retry_after ?? obj.retryAfter;
    if (typeof sec === "number" && Number.isFinite(sec) && sec >= 0) return Math.round(sec * 1000);
    if (typeof sec === "string" && /^\d+(?:\.\d+)?$/.test(sec.trim())) return Math.round(Number(sec.trim()) * 1000);
  }
  return undefined;
}

export function createApiKeyStreamObserver(
  isSse: boolean,
  protocol: LennyProtocolKind,
  opts?: {
    maxBufferBytes?: number;
    onPayload?: (payload: unknown, event: string) => void;
    onEvent?: (state: ApiKeyStreamState) => void;
  },
) {
  const MAX_BUFFER = opts?.maxBufferBytes ?? 2 * 1024 * 1024;
  const decoder = new TextDecoder();
  let pending = "";
  let eventName = "";
  let dataBuf = "";
  let skipNonSse = false;
  let oversizeEvent = false;
  let oversizeLine = false;
  let oversizeDataLine = false;
  let oversizeTail = "";
  let oversizePendingTerminal = false;
  let oversizeSawNewline = false;
  let oversizeSeenNonWs = false;
  let oversizeStartedWithBrace = false;
  let oversizeBraceDepth = 0;
  let oversizeInString = false;
  let oversizeEscaped = false;
  let hasSubstantiveOutput = false;
  let sawTerminal = false;
  let sawExplicitTerminal = false;
  let receiptId: string | undefined;

  const resetOversizeState = () => {
    oversizeEvent = false;
    oversizeTail = "";
    oversizePendingTerminal = false;
    oversizeSawNewline = false;
    oversizeSeenNonWs = false;
    oversizeStartedWithBrace = false;
    oversizeBraceDepth = 0;
    oversizeInString = false;
    oversizeEscaped = false;
  };

  const scanOversizeJsonBraces = (piece: string) => {
    for (let i = 0; i < piece.length; i += 1) {
      const ch = piece.charCodeAt(i);
      if (!oversizeSeenNonWs) {
        if (ch === 32 || ch === 9 || ch === 10 || ch === 13) continue;
        oversizeSeenNonWs = true;
        oversizeStartedWithBrace = ch === 123; // '{'
      }
      if (!oversizeStartedWithBrace) return;
      if (oversizeInString) {
        if (oversizeEscaped) {
          oversizeEscaped = false;
        } else if (ch === 92) {
          oversizeEscaped = true;
        } else if (ch === 34) {
          oversizeInString = false;
        }
      } else if (ch === 34) {
        oversizeInString = true;
      } else if (ch === 123) {
        oversizeBraceDepth += 1;
      } else if (ch === 125) {
        oversizeBraceDepth -= 1;
      }
    }
  };
  let streamError: ApiKeyStreamError | null = null;
  let usage: ApiKeyStreamObservedUsage | null = null;

  const snapshot = (): ApiKeyStreamState => ({
    hasSubstantiveOutput, terminalOk: (sawExplicitTerminal || (sawTerminal && hasSubstantiveOutput)) && !streamError,
    retryableError: streamError && isRetryableStreamError(streamError, protocol) ? streamError : null,
    fatalError: streamError && !isRetryableStreamError(streamError, protocol) ? streamError : null,
    sawTerminal, streamError, usage, receiptId,
  });

  const mergeUsage = (nextUsage: ApiKeyStreamObservedUsage | null) => {
    if (!nextUsage) return;
    usage = {
      inputTokens: nextUsage.inputTokens ?? usage?.inputTokens ?? null,
      outputTokens: nextUsage.outputTokens ?? usage?.outputTokens ?? null,
      cachedTokens: nextUsage.cachedTokens ?? usage?.cachedTokens ?? null,
      totalTokens: nextUsage.totalTokens ?? usage?.totalTokens ?? null,
    };
  };

  const scanOversizeWindow = (piece: string) => {
    if (!piece) return;
    scanOversizeJsonBraces(piece);
    const win = oversizeTail + piece;
    oversizeTail = win.slice(-512);
    if (
      /"type"\s*:\s*"(?:error|response\.failed)"/.test(win) ||
      /"status"\s*:\s*"failed"/.test(win) ||
      /"finish_reason"\s*:\s*"error"/.test(win)
    ) {
      if (!streamError) {
        streamError = { code: eventName || "stream_error", message: "Upstream stream error" };
      }
    }
    if (/"type"\s*:\s*"response\.incomplete"/.test(win) || eventName === "response.incomplete") {
      if (/"reason"\s*:\s*"(?:max_output_tokens|max_tokens)"/i.test(win)) {
        oversizePendingTerminal = true;
      } else if (
        /"reason"\s*:\s*"(?!(?:max_output_tokens|max_tokens)")[^"]+"/i.test(win) &&
        !streamError
      ) {
        streamError = { code: "response.incomplete", message: "Upstream incomplete response" };
      }
    }
    if (
      /"type"\s*:\s*"(?:response\.completed|response\.done|message_stop)"/.test(win) ||
      /"finish_reason"\s*:\s*"(?!error\b)[a-zA-Z0-9_-]+"/.test(win) ||
      /^\s*\[DONE\]\s*$/.test(win)
    ) {
      oversizePendingTerminal = true;
    }
    if (
      /"(?:output_text|refusal|function_call|tool_calls|reasoning_text|partial_json)"\s*:\s*["{[]|"(?:delta|text|content)"\s*:\s*"[^"]+"/.test(
        win,
      )
    ) {
      hasSubstantiveOutput = true;
    }
    const usageMatch = /"usage"\s*:\s*(\{[^{}]{1,600}\})/.exec(win);
    if (usageMatch) {
      let parsedUsage: unknown = null;
      try {
        parsedUsage = JSON.parse(usageMatch[1]);
      } catch {
        parsedUsage = null;
      }
      if (parsedUsage) mergeUsage(extractUsageFromPayload({ usage: parsedUsage }));
    }
  };

  const inspectJson = (parsed: unknown, ev: string) => {
    if (!isRow(parsed)) return;
    opts?.onPayload?.(parsed, ev);
    if (hasDeliverablePayload(parsed, ev, protocol)) hasSubstantiveOutput = true;
    const id = (isRow(parsed.response) ? parsed.response.id : undefined) ?? parsed.id;
    if (typeof id === "string" && /^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(id)) receiptId ??= id;
    mergeUsage(extractUsageFromPayload(parsed));
    const type = typeof parsed.type === "string" ? parsed.type : "";
    const incReason =
      (isRow(parsed.response) && isRow(parsed.response.incomplete_details)
        ? parsed.response.incomplete_details.reason
        : undefined) ??
      (isRow(parsed.incomplete_details) ? parsed.incomplete_details.reason : undefined);
    if (ev === "response.incomplete" || type === "response.incomplete" || parsed.status === "incomplete") {
      if (typeof incReason === "string" && /^(?:max_output_tokens|max_tokens)$/i.test(incReason.trim())) {
        sawTerminal = true;
        sawExplicitTerminal = true;
      } else if (!streamError) {
        streamError = {
          code: String(incReason ?? (type || ev || "response.incomplete")),
          message: String(incReason ?? "Upstream response incomplete"),
        };
      }
      return;
    }
    if (
      ev === "error" ||
      ev === "response.failed" ||
      type === "error" ||
      type === "response.failed" ||
      parsed.status === "failed" ||
      isRow(parsed.error)
    ) {
      const errObj = isRow(parsed.error)
        ? parsed.error
        : isRow(parsed.response) && isRow(parsed.response.error)
          ? parsed.response.error
          : parsed;
      if (!streamError) {
        const errStatus = parseHttpErrorStatus(
          errObj.status,
          errObj.status_code,
          errObj.http_status,
          parsed.status_code,
          parsed.http_status,
          parsed.status,
        );
        const errType = typeof errObj.type === "string" && errObj.type.trim() ? errObj.type.trim() : undefined;
        const errCode =
          typeof errObj.code === "string" || typeof errObj.code === "number"
            ? String(errObj.code).trim()
            : (errType ?? (type || ev || "stream_error"));
        const errMsg =
          typeof errObj.message === "string" && errObj.message.trim()
            ? errObj.message.trim()
            : (type || ev || "Upstream stream error");
        const retryAfterMs = parseErrorRetryAfterMs(errObj, parsed);
        streamError = {
          code: errCode || "stream_error",
          ...(errType ? { type: errType } : {}),
          ...(errStatus !== undefined ? { status: errStatus } : {}),
          message: errMsg,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        };
      }
      return;
    }
    if (Array.isArray(parsed.choices)) {
      if (parsed.choices.some((c) => isRow(c) && c.finish_reason === "error")) {
        if (!streamError) streamError = { code: "stream_error", message: "Upstream choice finish_reason=error" };
        return;
      }
      if (
        parsed.choices.some(
          (c) =>
            isRow(c) &&
            typeof c.finish_reason === "string" &&
            c.finish_reason.trim().length > 0 &&
            c.finish_reason !== "error",
        )
      ) {
        sawTerminal = true;
        sawExplicitTerminal = true;
      }
    }
    if (!isSse) {
      sawTerminal = true;
      sawExplicitTerminal = true;
      return;
    }
    if (
      ev === "response.completed" ||
      type === "response.completed" ||
      ev === "response.done" ||
      type === "response.done" ||
      ev === "message_stop" ||
      type === "message_stop" ||
      ((ev === "message_delta" || type === "message_delta") &&
        isRow(parsed.delta) &&
        typeof parsed.delta.stop_reason === "string" &&
        parsed.delta.stop_reason.length > 0)
    ) {
      sawTerminal = true;
      sawExplicitTerminal = true;
    }
    void protocol;
  };

  const flushEvent = () => {
    const raw = dataBuf.trim();
    const ev = eventName;
    dataBuf = "";
    eventName = "";
    if (oversizeEvent) {
      const balancedComplete =
        oversizeSawNewline &&
        (!oversizeStartedWithBrace || (!oversizeInString && oversizeBraceDepth === 0));
      if (ev && hasDeliverablePayload({}, ev, protocol)) hasSubstantiveOutput = true;
      if (ev === "error" || ev === "response.failed") {
        if (!streamError) streamError = { code: ev, message: ev };
      } else if ((oversizePendingTerminal || ev === "response.completed" || ev === "message_stop") && balancedComplete) {
        sawTerminal = true;
        sawExplicitTerminal = true;
      }
      resetOversizeState();
      return;
    }
    if (!raw) {
      if (ev && hasDeliverablePayload({}, ev, protocol)) hasSubstantiveOutput = true;
      if (ev === "error" || ev === "response.failed") {
        if (!streamError) streamError = { code: ev, message: ev };
      } else if (ev === "response.completed" || ev === "message_stop") {
        sawTerminal = true;
        sawExplicitTerminal = true;
      }
      return;
    }
    if (raw === "[DONE]") {
      sawTerminal = true;
      return;
    }
    try {
      inspectJson(JSON.parse(raw), ev);
    } catch (err) {
      void err;
      if ((ev === "error" || ev === "response.failed") && !streamError) {
        streamError = { code: ev, message: raw };
      }
    }
  };

  const completeEvent = () => { flushEvent(); opts?.onEvent?.(snapshot()); };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line) {
      completeEvent();
      return;
    }
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      const part = line.slice(5).replace(/^ /, "");
      if (oversizeEvent) {
        scanOversizeWindow(part);
        oversizeSawNewline = true;
      } else if (dataBuf.length + part.length > MAX_BUFFER) {
        resetOversizeState();
        oversizeEvent = true;
        if (dataBuf) {
          scanOversizeWindow(dataBuf);
          dataBuf = "";
        }
        scanOversizeWindow(part);
        oversizeSawNewline = true;
      } else {
        dataBuf += (dataBuf ? "\n" : "") + part;
      }
    }
  };

  const appendOversizePending = (rem: string) => {
    if (!oversizeLine) {
      oversizeLine = true;
      const combinedHead = pending.length < 32 ? pending + rem.slice(0, 32) : pending;
      oversizeDataLine = combinedHead.startsWith("data:");
      if (oversizeDataLine) {
        if (!oversizeEvent) {
          resetOversizeState();
          oversizeEvent = true;
          if (dataBuf) {
            scanOversizeWindow(dataBuf);
            dataBuf = "";
          }
        }
        if (pending.length >= 5) {
          scanOversizeWindow(pending.slice(5).replace(/^ /, ""));
          pending = "";
          scanOversizeWindow(rem);
        } else {
          const merged = pending + rem;
          pending = "";
          scanOversizeWindow(merged.slice(5).replace(/^ /, ""));
        }
      } else {
        pending = "";
      }
      return;
    }
    if (oversizeDataLine) {
      scanOversizeWindow(rem);
    }
  };

  return {
    snapshot,
    push(chunk: Uint8Array) {
      const text = decoder.decode(chunk, { stream: true });
      if (!isSse) {
        if (!skipNonSse) {
          if (pending.length + text.length > MAX_BUFFER) {
            skipNonSse = true;
            pending = "";
          } else {
            pending += text;
          }
        }
        return;
      }
      let start = 0;
      for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", start)) {
        const seg = text.slice(start, nl);
        if (oversizeLine) {
          if (oversizeDataLine) {
            if (seg) {
              scanOversizeWindow(seg.endsWith("\r") ? seg.slice(0, -1) : seg);
            }
            oversizeSawNewline = true;
          }
          oversizeLine = false;
          oversizeDataLine = false;
          pending = "";
        } else {
          processLine(pending + seg);
          pending = "";
        }
        start = nl + 1;
      }
      const rem = text.slice(start);
      if (!rem) return;
      if (oversizeLine || pending.length + rem.length > MAX_BUFFER) {
        appendOversizePending(rem);
      } else {
        pending += rem;
      }
    },
    finish() {
      const tail = decoder.decode();
      if (isSse) {
        if (oversizeLine) {
          if (oversizeDataLine && tail) {
            scanOversizeWindow(tail.endsWith("\r") ? tail.slice(0, -1) : tail);
          }
          oversizeLine = false;
          oversizeDataLine = false;
          pending = "";
        } else {
          if (tail) pending += tail;
          if (pending) {
            if (pending.length > MAX_BUFFER && pending.startsWith("data:")) {
              appendOversizePending("");
            } else {
              processLine(pending);
              pending = "";
            }
          }
        }
        completeEvent();
      } else if (!skipNonSse) {
        pending += tail;
        const trimmed = pending.trim();
        if (trimmed) {
          try {
            inspectJson(JSON.parse(trimmed), "");
          } catch (err) {
            void err;
            sawTerminal = true;
          }
        } else {
          sawTerminal = true;
        }
      } else {
        sawTerminal = true;
      }
      return snapshot();
    },
  };
}
