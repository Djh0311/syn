import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { isRow, type Row } from "../infra/gateway/storage";
import type { LennyProtocolKind } from "../shared/contracts/lenny";
import { createApiKeyStreamRedactionGate } from "./apiKeyStreamRedactionGate";
import { createApiKeyStreamObserver, type ApiKeyStreamState } from "./welfareLaborStreamObserver";

const OPENING_LIMIT_BYTES = 256 * 1024;
const OPENING_LIMIT_CHUNKS = 256;
const EMPTY_SUCCESS_MSG = "Upstream completed without any substantive output";
const encoder = new TextEncoder();
const frameDecoder = new TextDecoder("utf-8");

function sseBytes(ev: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
}

function buildEmptySuccessSseError(protocol: LennyProtocolKind): Uint8Array {
  if (protocol === "openai-responses") {
    return sseBytes("response.failed", {
      type: "response.failed",
      response: {
        status: "failed",
        error: { code: "empty_upstream_response", type: "server_error", message: EMPTY_SUCCESS_MSG },
      },
    });
  }
  if (protocol === "anthropic-messages") {
    return sseBytes("error", {
      type: "error",
      error: { type: "api_error", message: EMPTY_SUCCESS_MSG },
    });
  }
  return sseBytes("error", {
    error: { code: "empty_upstream_response", type: "server_error", message: EMPTY_SUCCESS_MSG },
  });
}

function parseSseJsonFrame(bytes: Uint8Array): { ev: string; payload: Row } | null {
  const text = frameDecoder.decode(bytes);
  let ev = "";
  const dataLines: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine.startsWith("event:")) ev = rawLine.slice(6).trim();
    else if (rawLine.startsWith("data:")) dataLines.push(rawLine.slice(5).replace(/^ /, ""));
  }
  const raw = dataLines.join("\n").trim();
  if (!raw || raw === "[DONE]" || raw[0] !== "{") return null;
  try {
    const parsed = JSON.parse(raw);
    return isRow(parsed) ? { ev, payload: parsed } : null;
  } catch {
    return null;
  }
}

interface TextPartExtract {
  contentIndex: number;
  kind: "output_text" | "refusal";
  text: string;
  rawPart: Row;
}

function extractMessageTextParts(item: Row): TextPartExtract[] {
  if (item.type !== "message" || !Array.isArray(item.content)) return [];
  const out: TextPartExtract[] = [];
  for (let i = 0; i < item.content.length; i++) {
    const part = item.content[i];
    if (!isRow(part)) continue;
    if (part.type === "output_text" && typeof part.text === "string" && part.text.trim().length > 0) {
      out.push({ contentIndex: i, kind: "output_text", text: part.text, rawPart: part });
    } else if (part.type === "refusal" && typeof part.refusal === "string" && part.refusal.trim().length > 0) {
      out.push({ contentIndex: i, kind: "refusal", text: part.refusal, rawPart: part });
    }
  }
  return out;
}

function computeMissingDelta(delivered: string, targetText: string): string {
  if (targetText.trim().length === 0) return "";
  if (delivered.trim().length === 0) {
    return delivered.length > 0 && targetText.startsWith(delivered)
      ? targetText.slice(delivered.length)
      : targetText;
  }
  if (delivered === targetText) return "";
  if (targetText.startsWith(delivered)) return targetText.slice(delivered.length);
  return "";
}

/**
 * Synthesizes standard OpenAI Responses text delta events before terminal-only frames
 * (`response.output_item.done` / `response.completed` / `response.done`) when upstream
 * omitted or only partially emitted `response.output_text.delta` so streaming-only clients
 * (e.g. lenny-pi-acp) and final-item clients (e.g. codex-cli) deliver every content segment once.
 */
function createResponsesTerminalTextNormalizer(protocol: LennyProtocolKind) {
  const addedOutputs = new Set<number>();
  const addedParts = new Set<string>();
  const sentBySlot = new Map<string, string>();
  const sentByItemSlot = new Map<string, string>();

  const getDeliveredText = (outIdx: number, contentIdx: number, itemId: string): string => {
    if (itemId) {
      const byItem = sentByItemSlot.get(`${itemId}:${contentIdx}`);
      if (byItem !== undefined && byItem.length > 0) return byItem;
    }
    return sentBySlot.get(`${outIdx}:${contentIdx}`) ?? "";
  };

  const recordDeliveredText = (outIdx: number, contentIdx: number, itemId: string, chunk: string) => {
    if (!chunk) return;
    const sKey = `${outIdx}:${contentIdx}`;
    sentBySlot.set(sKey, (sentBySlot.get(sKey) ?? "") + chunk);
    if (itemId) {
      const iKey = `${itemId}:${contentIdx}`;
      sentByItemSlot.set(iKey, (sentByItemSlot.get(iKey) ?? "") + chunk);
    }
  };

  const emitMissingPartsForMessage = (
    out: Uint8Array[],
    outIdx: number,
    item: Row,
    includeOutputItemDone: boolean,
  ) => {
    const parts = extractMessageTextParts(item);
    if (!parts.length) return;
    const rawItemId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : "";
    const itemId = rawItemId || `msg_syn_${outIdx}`;
    const missing = parts
      .map((part) => ({
        part,
        delta: computeMissingDelta(getDeliveredText(outIdx, part.contentIndex, rawItemId), part.text),
      }))
      .filter((entry) => entry.delta.length > 0);
    if (!missing.length) return;

    if (!addedOutputs.has(outIdx)) {
      addedOutputs.add(outIdx);
      out.push(sseBytes("response.output_item.added", {
        type: "response.output_item.added",
        output_index: outIdx,
        item: {
          id: itemId,
          type: "message",
          status: "in_progress",
          role: typeof item.role === "string" ? item.role : "assistant",
          content: [],
        },
      }));
    }
    for (const { part, delta } of missing) {
      const pKey = `${outIdx}:${part.contentIndex}`;
      if (!addedParts.has(pKey)) {
        addedParts.add(pKey);
        out.push(sseBytes("response.content_part.added", {
          type: "response.content_part.added",
          item_id: itemId,
          output_index: outIdx,
          content_index: part.contentIndex,
          part: part.kind === "output_text"
            ? { type: "output_text", text: "", annotations: [] }
            : { type: "refusal", refusal: "" },
        }));
      }
      if (part.kind === "output_text") {
        out.push(sseBytes("response.output_text.delta", {
          type: "response.output_text.delta",
          item_id: itemId,
          output_index: outIdx,
          content_index: part.contentIndex,
          delta,
        }));
        out.push(sseBytes("response.output_text.done", {
          type: "response.output_text.done",
          item_id: itemId,
          output_index: outIdx,
          content_index: part.contentIndex,
          text: part.text,
        }));
      } else {
        out.push(sseBytes("response.refusal.delta", {
          type: "response.refusal.delta",
          item_id: itemId,
          output_index: outIdx,
          content_index: part.contentIndex,
          delta,
        }));
        out.push(sseBytes("response.refusal.done", {
          type: "response.refusal.done",
          item_id: itemId,
          output_index: outIdx,
          content_index: part.contentIndex,
          refusal: part.text,
        }));
      }
      out.push(sseBytes("response.content_part.done", {
        type: "response.content_part.done",
        item_id: itemId,
        output_index: outIdx,
        content_index: part.contentIndex,
        part: part.rawPart,
      }));
      recordDeliveredText(outIdx, part.contentIndex, itemId, delta);
    }
    if (includeOutputItemDone) {
      out.push(sseBytes("response.output_item.done", {
        type: "response.output_item.done",
        output_index: outIdx,
        item,
      }));
    }
  };

  return (bytes: Uint8Array): Uint8Array[] => {
    if (protocol !== "openai-responses") return [bytes];
    const parsed = parseSseJsonFrame(bytes);
    if (!parsed) return [bytes];
    const { ev, payload } = parsed;
    const type = typeof payload.type === "string" ? payload.type : ev;
    const outIdx = typeof payload.output_index === "number" ? payload.output_index : 0;
    const contentIdx = typeof payload.content_index === "number" ? payload.content_index : 0;
    const itemId = typeof payload.item_id === "string" ? payload.item_id.trim() : "";

    if (type === "response.output_item.added") {
      addedOutputs.add(outIdx);
      return [bytes];
    }
    if (type === "response.content_part.added") {
      addedParts.add(`${outIdx}:${contentIdx}`);
      return [bytes];
    }
    if (type === "response.output_text.delta" || type === "response.refusal.delta") {
      if (typeof payload.delta === "string" && payload.delta.length > 0) {
        recordDeliveredText(outIdx, contentIdx, itemId, payload.delta);
      }
      return [bytes];
    }
    if (type === "response.output_text.done" || type === "response.refusal.done") {
      const text = type === "response.output_text.done"
        ? (typeof payload.text === "string" ? payload.text : "")
        : (typeof payload.refusal === "string" ? payload.refusal : "");
      const pKey = `${outIdx}:${contentIdx}`;
      const missingDelta = computeMissingDelta(getDeliveredText(outIdx, contentIdx, itemId), text);
      if (missingDelta.length > 0) {
        const effId = itemId || `msg_syn_${outIdx}`;
        const prefix: Uint8Array[] = [];
        if (!addedOutputs.has(outIdx)) {
          addedOutputs.add(outIdx);
          prefix.push(sseBytes("response.output_item.added", {
            type: "response.output_item.added",
            output_index: outIdx,
            item: { id: effId, type: "message", status: "in_progress", role: "assistant", content: [] },
          }));
        }
        if (!addedParts.has(pKey)) {
          addedParts.add(pKey);
          prefix.push(sseBytes("response.content_part.added", {
            type: "response.content_part.added",
            item_id: effId,
            output_index: outIdx,
            content_index: contentIdx,
            part: type === "response.output_text.done"
              ? { type: "output_text", text: "", annotations: [] }
              : { type: "refusal", refusal: "" },
          }));
        }
        prefix.push(sseBytes(
          type === "response.output_text.done" ? "response.output_text.delta" : "response.refusal.delta",
          {
            type: type === "response.output_text.done" ? "response.output_text.delta" : "response.refusal.delta",
            item_id: effId,
            output_index: outIdx,
            content_index: contentIdx,
            delta: missingDelta,
          },
        ));
        recordDeliveredText(outIdx, contentIdx, effId, missingDelta);
        return [...prefix, bytes];
      }
      return [bytes];
    }
    if (type === "response.output_item.done" && isRow(payload.item)) {
      const prefix: Uint8Array[] = [];
      emitMissingPartsForMessage(prefix, outIdx, payload.item, false);
      return prefix.length ? [...prefix, bytes] : [bytes];
    }
    if (type === "response.completed" || type === "response.done") {
      const resp = isRow(payload.response) ? payload.response : payload;
      const prefix: Uint8Array[] = [];
      let hasStructuredOutputText = false;
      if (Array.isArray(resp.output)) {
        for (let i = 0; i < resp.output.length; i++) {
          const item = resp.output[i];
          if (!isRow(item) || item.type !== "message") continue;
          if (extractMessageTextParts(item).length > 0) hasStructuredOutputText = true;
          emitMissingPartsForMessage(prefix, i, item, true);
        }
      }
      if (prefix.length === 0 && !hasStructuredOutputText && typeof resp.output_text === "string" && resp.output_text.trim().length > 0) {
        const synthItem: Row = {
          id: `msg_syn_${typeof resp.id === "string" ? resp.id : "0"}`,
          type: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: resp.output_text, annotations: [] }],
        };
        emitMissingPartsForMessage(prefix, 0, synthItem, true);
      }
      return prefix.length ? [...prefix, bytes] : [bytes];
    }
    return [bytes];
  };
}

/** Each invocation owns a candidate's sanitized opening bytes and irrevocable delivery decision. */
export async function pipeApiKeySse(params: {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  observer: ReturnType<typeof createApiKeyStreamObserver>;
  interrupted: Promise<never>;
  signal: AbortSignal;
  res: ServerResponse;
  protocol: LennyProtocolKind;
  apiKey?: string;
  extraSecrets: string[];
  allowPreDeliveryFailover: boolean;
  commitHeaders: () => void;
  onProgress: () => void;
}): Promise<{ state: ApiKeyStreamState; retryBeforeDelivery: boolean; emptyStream: boolean; emptySuccess?: boolean }> {
  const { reader, observer, interrupted, signal, res } = params;
  const gate = createApiKeyStreamRedactionGate({ isSse: true, apiKey: params.apiKey, extraSecrets: params.extraSecrets });
  const normalizeResponsesFrame = createResponsesTerminalTextNormalizer(params.protocol);
  let decision: "deliver" | "retry" | "fatal" | "empty_terminal" | undefined;
  const deliveryObserver = createApiKeyStreamObserver(true, params.protocol, { onEvent(state) {
    // The first decisive complete event wins, including when multiple events share a read.
    if (decision) return;
    if (state.hasSubstantiveOutput) decision = "deliver";
    else if (state.fatalError) decision = "fatal";
    else if (state.retryableError) decision = "retry";
    else if (state.terminalOk) decision = "empty_terminal";
  } });
  let committed = false;
  let opening: Uint8Array[] = [];
  let openingBytes = 0;
  let receivedBytes = 0;
  let emptySuccessDetected = false;
  const write = async (bytes: Uint8Array) => {
    signal.throwIfAborted();
    if (res.destroyed || res.writableEnded) throw signal.reason ?? new Error("client_connection_closed");
    if (bytes.length && !res.write(bytes)) await once(res, "drain", { signal });
    signal.throwIfAborted();
  };
  const commit = async () => {
    signal.throwIfAborted();
    if (committed) return;
    committed = true;
    params.commitHeaders();
    const replay = opening;
    opening = [];
    for (const bytes of replay) {
      signal.throwIfAborted();
      await write(bytes);
    }
    signal.throwIfAborted();
  };
  const pushSafe = async (chunks: Uint8Array[]): Promise<"ok" | "retry" | "empty_success"> => {
    for (const rawBytes of chunks) {
      signal.throwIfAborted();
      if (!rawBytes.length) continue;
      for (const bytes of normalizeResponsesFrame(rawBytes)) {
        signal.throwIfAborted();
        if (!bytes.length) continue;
        if (committed) {
          if (!deliveryObserver.snapshot().hasSubstantiveOutput) {
            deliveryObserver.push(bytes);
            if (decision === "empty_terminal") {
              emptySuccessDetected = true;
              await write(buildEmptySuccessSseError(params.protocol));
              return "empty_success";
            }
          }
          await write(bytes);
          continue;
        }
        deliveryObserver.push(bytes);
        if (decision === "retry") return "retry";
        if (decision === "empty_terminal") {
          emptySuccessDetected = true;
          return "empty_success";
        }
        // Commit before exceeding the bounded opening storage, even for unrecognized events.
        if (openingBytes + bytes.length > OPENING_LIMIT_BYTES || opening.length >= OPENING_LIMIT_CHUNKS) {
          await commit();
          await write(bytes);
          continue;
        }
        opening.push(bytes);
        openingBytes += bytes.length;
        if (decision === "deliver" || decision === "fatal") await commit();
      }
    }
    return "ok";
  };
  for (;;) {
    signal.throwIfAborted();
    const next = await Promise.race([interrupted, reader.read()]);
    signal.throwIfAborted();
    if (next.done) break;
    if (!next.value?.length) continue;
    params.onProgress();
    receivedBytes += next.value.length;
    if (!params.allowPreDeliveryFailover && !committed) await commit();
    observer.push(next.value);
    const step = await pushSafe(gate.push(next.value));
    if (step === "retry") {
      return { state: observer.snapshot(), retryBeforeDelivery: true, emptyStream: false };
    }
    if (step === "empty_success") {
      if (committed) {
        signal.throwIfAborted();
        res.end();
        return { state: observer.finish(), retryBeforeDelivery: false, emptyStream: false, emptySuccess: true };
      }
      return {
        state: observer.finish(),
        retryBeforeDelivery: params.allowPreDeliveryFailover,
        emptyStream: false,
        emptySuccess: true,
      };
    }
    if (!committed && receivedBytes >= OPENING_LIMIT_BYTES) await commit();
  }
  signal.throwIfAborted();
  const state = observer.finish();
  if (receivedBytes === 0 && !committed) {
    signal.throwIfAborted();
    return {
      state,
      retryBeforeDelivery: params.allowPreDeliveryFailover,
      emptyStream: true,
    };
  }
  const tailStep = await pushSafe(gate.finish());
  if (tailStep === "retry") {
    signal.throwIfAborted();
    return { state, retryBeforeDelivery: true, emptyStream: false };
  }
  if (tailStep === "empty_success" || emptySuccessDetected) {
    signal.throwIfAborted();
    if (committed) {
      res.end();
      return { state, retryBeforeDelivery: false, emptyStream: false, emptySuccess: true };
    }
    return {
      state,
      retryBeforeDelivery: params.allowPreDeliveryFailover,
      emptyStream: false,
      emptySuccess: true,
    };
  }
  if (!committed) {
    signal.throwIfAborted();
    const safeState = deliveryObserver.finish();
    if (!safeState.hasSubstantiveOutput && safeState.terminalOk && !safeState.fatalError) {
      return {
        state,
        retryBeforeDelivery: params.allowPreDeliveryFailover,
        emptyStream: false,
        emptySuccess: true,
      };
    }
    if (!safeState.hasSubstantiveOutput && !safeState.terminalOk && !safeState.fatalError) {
      signal.throwIfAborted();
      return { state, retryBeforeDelivery: true, emptyStream: false };
    }
    await commit();
  }
  signal.throwIfAborted();
  res.end();
  return { state, retryBeforeDelivery: false, emptyStream: false };
}
