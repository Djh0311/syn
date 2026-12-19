// This module runs inside spawned plugin workers under Node's native
// TypeScript loader, so runtime imports are limited to builtins and the
// .ts-suffixed redaction helper below. Row/Source stay type-only.
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
// @ts-expect-error Node also imports this source directly and requires the .ts extension.
import { resolveLegacyPluginEntryCandidates } from "../adapters/legacy-magpie/paths.ts";
// @ts-expect-error Node also imports this source directly and requires the .ts extension.
import { redactSecrets } from "../shared/redaction.ts";
// @ts-expect-error Node also imports this source directly and requires the .ts extension.
import { TRACE_HEADER_NAMES, sanitizeTraceId } from "../shared/contracts/trace.ts";
import type { LennyProtocolKind } from "../shared/contracts/lenny";
import type { Row } from "../infra/gateway/storage";
import type { Source } from "./pluginHost";

const isRow = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
function fail(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status, statusCode: status });
}

const networkCodes = ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND"] as const;
export function networkErrorCode(error: unknown) {
  if (!isRow(error)) return;
  return networkCodes.find(code => code === error.code) ??
    networkCodes.find(code => code === error.cause?.code);
}
export interface WireError {
  code?: string;
  message: string;
  status?: number;
}
export interface PluginRequestMeta {
  protocol?: LennyProtocolKind;
  upstreamPath?: string;
  traceHeaders?: Record<string, string>;
  forwardHeaders?: Record<string, string>;
}
export type Operation =
  | { method: "models" }
  | { method: "usage"; targeted?: boolean }
  | { method: "refresh"; leadMs: number }
  | {
      method: "request";
      model: string;
      body: Row;
      sessionID?: string;
      protocol?: LennyProtocolKind;
      upstreamPath?: string;
      traceHeaders?: Record<string, string>;
      forwardHeaders?: Record<string, string>;
    };
export type ToWorker =
  | { type: "init"; source: Source; configHome: string; hasPersistence: boolean }
  | ({ type: "call"; id: number } & Operation)
  | { type: "pull"; id: number }
  | { type: "cancel"; id: number; preserveAuth?: boolean }
  | { type: "authResult"; rpcId: number; data?: Row; error?: WireError };
export type FromWorker =
  | { type: "result"; id: number; data?: Row }
  | { type: "error"; id: number; error: WireError }
  | {
      type: "head";
      id: number;
      status: number;
      statusText: string;
      headers: [string, string][];
      body: boolean;
    }
  | { type: "chunk"; id: number; data: string }
  | { type: "end"; id: number }
  | { type: "auth"; id: number; rpcId: number; method: "get" | "set"; data?: Row };

type GetAuth = () => Promise<Row>;
type FetchOptions = {
  fetch?: typeof fetch;
  baseURL?: string;
  headers?: HeadersInit;
  apiKey?: string;
};
interface Hooks {
  config?(config: Row): Promise<void> | void;
  provider?: { models?(provider: Row, ctx: { auth: Row; source?: string; accountId?: string }): Promise<Row> };
  "chat.headers"?(
    input: Row,
    output: { headers: Record<string, string> },
  ): Promise<void> | void;
  auth?: {
    loader?(get: GetAuth, provider: Row): Promise<FetchOptions>;
    usage?(get: GetAuth, provider: Row): Promise<Row>;
    rotating?: boolean;
    refreshLead?: number;
    refresh?(auth: Row): Promise<Row>;
  };
}
export type Plugin = (ctx: Row, options: Row) => Hooks | Promise<Hooks>;

export interface PluginRuntimeOptions {
  plugin?: Plugin;
  getAuth(): Promise<Row>;
  setAuth(value: Row): Promise<void>;
  hasPersistence: boolean;
  fetch?: typeof fetch;
}

export function findInstalledPluginEntry(configHome: string, source: string): string | undefined {
  return resolveLegacyPluginEntryCandidates(configHome, source).find(existsSync);
}

export async function resolvePluginFactory(
  configHome: string,
  source: string,
  injected?: Plugin,
  missingMessage = "Plugin unavailable",
  missingStatus = 503,
): Promise<{ fn: Plugin; fileKey: string }> {
  if (injected) {
    if (typeof injected !== "function") fail("Invalid plugin", missingStatus);
    return { fn: injected, fileKey: "<injected>" };
  }
  const file = findInstalledPluginEntry(configHome, source);
  if (!file) fail(missingMessage, missingStatus);
  const mod = await import(pathToFileURL(file).href);
  const fn =
    (typeof mod.default === "function" ? mod.default : mod.default?.server) ??
    Object.entries(mod).find(([k, v]) => /Plugin$/.test(k) && typeof v === "function")?.[1];
  if (typeof fn !== "function") fail("Invalid plugin", missingStatus);
  return { fn: fn as Plugin, fileKey: file };
}

// The hook runtime owns plugin loading and transport only. Credentials stay
// behind the injected callbacks; the worker never opens an auth store.
export class PluginRuntime {
  private configHome: string;
  private source: string;
  private options: PluginRuntimeOptions;
  constructor(configHome: string, source: string, options: PluginRuntimeOptions) {
    this.configHome = configHome;
    this.source = source;
    this.options = options;
  }
  private loaded?: Promise<{ hooks: Hooks; provider: Row }>;
  private refreshing = new Map<string, Promise<Row>>();
  private discoveredModels: Record<string, Row> = {};
  private rememberDiscoveredModels(payload: unknown) {
    if (!payload || typeof payload !== "object") return;
    if (Array.isArray(payload)) {
      for (const item of payload) {
        if (isRow(item) && typeof (item.modelId ?? item.id) === "string") {
          const mid = String(item.modelId ?? item.id).trim();
          if (mid) this.discoveredModels[mid] = item;
        }
      }
      return;
    }
    const obj = payload as Row;
    if (Array.isArray(obj.models) || Array.isArray(obj.data)) {
      this.rememberDiscoveredModels(obj.models ?? obj.data);
      return;
    }
    const sourceMap = isRow(obj.models) ? obj.models : obj;
    for (const [k, v] of Object.entries(sourceMap)) {
      if (!isRow(v)) continue;
      this.discoveredModels[k] = v;
      const mid = typeof (v.modelId ?? v.id) === "string" ? String(v.modelId ?? v.id).trim() : "";
      if (mid) this.discoveredModels[mid] = v;
    }
  }
  private async load() {
    const { fn } = await resolvePluginFactory(
      this.configHome,
      this.source,
      this.options.plugin,
      "Plugin unavailable",
      503,
    );
    const client = {
      auth: {
        set: async ({ body }: { body: Row }) => {
          if (!isRow(body)) fail("Invalid auth update");
          await this.options.setAuth(body);
        },
      },
    };
    const hooks = await fn(
      { client, directory: this.configHome, worktree: this.configHome },
      {},
    );
    const config: Row = { provider: {} };
    await hooks.config?.(config);
    return { hooks, provider: config.provider[this.source] ?? { id: this.source } };
  }
  private async prepare() {
    const promise = (this.loaded ??= this.load().catch((e) => {
      this.loaded = undefined;
      throw e;
    }));
    const { hooks, provider } = await promise;
    const getWithStatus = async (leadMs?: number): Promise<{ auth: Row; refreshed: boolean }> => {
      const auth = await this.options.getAuth();
      const h = hooks.auth;
      const numericExpires = typeof auth.expires === "number"
        ? auth.expires
        : typeof auth.expires === "string"
          ? (/^\d+$/.test(auth.expires.trim()) ? Number(auth.expires) : Date.parse(auth.expires))
          : NaN;
      const normalizedExpires = Number.isFinite(numericExpires)
        ? (numericExpires > 0 && numericExpires < 1e11 ? numericExpires * 1000 : numericExpires)
        : NaN;
      const needsRefresh = !Number.isFinite(normalizedExpires)
        ? Boolean(auth.refresh || auth.refresh_token || auth.refreshToken)
        : normalizedExpires <= Date.now() + Math.max(leadMs ?? 0, h?.refreshLead ?? 60000);
      if (!h?.refresh || !needsRefresh)
        return { auth, refreshed: false };
      if ((h.rotating || auth.rotating) && !this.options.hasPersistence)
        fail("轮换刷新需要 setAuth 持久化回调", 503);
      const account = typeof auth.accountId === "string" ? auth.accountId.toLowerCase() : "";
      const ongoing = this.refreshing.get(account);
      if (ongoing) return { auth: await ongoing, refreshed: true };
      const refresh = h.refresh(auth)
        .then(async (value) => {
          const merged = { ...auth, ...value };
          await this.options.setAuth(merged);
          return merged;
        })
        .finally(() => {
          this.refreshing.delete(account);
        });
      this.refreshing.set(account, refresh);
      return { auth: await refresh, refreshed: true };
    };
    const get = async (leadMs?: number): Promise<Row> => (await getWithStatus(leadMs)).auth;
    return { hooks, provider, get, getWithStatus };
  }
  async refreshAuth(leadMs: number): Promise<{ refreshed: boolean }> {
    const { getWithStatus } = await this.prepare();
    const { refreshed } = await getWithStatus(leadMs);
    return { refreshed };
  }
  async models() {
    const { hooks, provider, get } = await this.prepare();
    const auth = await get();
    if (!hooks.provider?.models && !provider.models) {
      return { __synNoModelsHook: true };
    }
    const discovered =
      (await hooks.provider?.models?.(provider, { auth, source: this.source, accountId: typeof auth.accountId === "string" ? auth.accountId : undefined })) ??
      provider.models ??
      {};
    this.rememberDiscoveredModels(discovered);
    return discovered;
  }
  async usage(targeted = false) {
    const { hooks, provider, get } = await this.prepare();
    if (targeted) {
      const auth = await get();
      return hooks.auth?.usage?.(async () => auth, provider);
    }
    return hooks.auth?.usage?.(get, provider);
  }
  async request(
    model: string,
    body: Row,
    sessionID: string | undefined,
    signal: AbortSignal,
    requestMeta?: PluginRequestMeta,
  ) {
    const { hooks, provider, get } = await this.prepare();
    await get();
    const modelCfg =
      (isRow(provider.models) && isRow(provider.models[model]) ? provider.models[model] : undefined) ??
      (isRow(this.discoveredModels[model]) ? this.discoveredModels[model] : undefined);
    const out = { headers: {} as Record<string, string> };
    await hooks["chat.headers"]?.(
      {
        sessionID,
        model: {
          ...(modelCfg?.api !== undefined ? { api: modelCfg.api } : {}),
          ...(modelCfg?.provider !== undefined ? { provider: modelCfg.provider } : {}),
          id: model,
          providerID: this.source,
        },
      },
      out,
    );
    const opts = (await hooks.auth?.loader?.(get, provider)) ?? {};
    if (
      hooks.auth?.loader &&
      !opts.fetch &&
      !opts.baseURL &&
      !opts.apiKey &&
      !opts.headers
    )
      fail("Provider sign-in required", 503);
    const modelProvider = isRow(modelCfg?.provider) ? modelCfg.provider : undefined;
    const modelApi = isRow(modelCfg?.api) ? modelCfg.api : undefined;
    const modelBase =
      (typeof modelProvider?.api === "string" && modelProvider.api.trim() ? modelProvider.api.trim() : undefined) ??
      (typeof modelProvider?.url === "string" && modelProvider.url.trim() ? modelProvider.url.trim() : undefined) ??
      (typeof modelApi?.url === "string" && modelApi.url.trim() ? modelApi.url.trim() : undefined) ??
      (typeof modelApi?.api === "string" && modelApi.api.trim() ? modelApi.api.trim() : undefined) ??
      (typeof modelCfg?.api === "string" && /^https?:\/\//i.test(modelCfg.api.trim()) ? modelCfg.api.trim() : undefined);
    const modelNpm = (
      (typeof modelProvider?.npm === "string" && modelProvider.npm.trim() ? modelProvider.npm.trim() : undefined) ??
      (typeof modelApi?.npm === "string" && modelApi.npm.trim() ? modelApi.npm.trim() : undefined) ??
      (typeof modelCfg?.npm === "string" && modelCfg.npm.trim() ? modelCfg.npm.trim() : undefined) ??
      ""
    ).toLowerCase();
    const modelBaseLower = (modelBase ?? "").toLowerCase();
    const modelProtocol: LennyProtocolKind | undefined =
      typeof modelCfg?.protocol === "string"
        ? (modelCfg.protocol as LennyProtocolKind)
        : typeof modelCfg?.api === "string" && !/^https?:\/\//i.test(modelCfg.api)
          ? (modelCfg.api as LennyProtocolKind)
          : modelNpm.includes("openai-compatible")
            ? "openai-completions"
            : modelNpm.includes("@ai-sdk/anthropic") || /\/api\/llm\/a\/v\d+(?:\/|$)/.test(modelBaseLower)
              ? "anthropic-messages"
              : modelNpm.includes("@ai-sdk/google") || /\/api\/llm\/g\/v\d+(?:\/|$)/.test(modelBaseLower)
                ? "google-generative-ai"
                : /(?:^|\/)@ai-sdk\/openai(?:$|@)/.test(modelNpm)
                  ? "openai-responses"
                  : /fireworks|\/chat\/completions(?:\/|\?|$)/.test(modelBaseLower)
                    ? "openai-completions"
                    : undefined;
    const protocol = requestMeta?.protocol ?? modelProtocol;
    const headers = new Headers(opts.headers);
    for (const [k, v] of Object.entries(out.headers)) headers.set(k, v);
    if (protocol === "anthropic-messages" && requestMeta?.forwardHeaders) {
      const ver = requestMeta.forwardHeaders["anthropic-version"];
      if (typeof ver === "string" && ver.trim() && !/[\r\n\0]/.test(ver) && !headers.has("anthropic-version")) {
        headers.set("anthropic-version", ver.trim());
      }
      const beta = requestMeta.forwardHeaders["anthropic-beta"];
      if (typeof beta === "string" && beta.trim() && !/[\r\n\0]/.test(beta)) {
        const existing = (headers.get("anthropic-beta") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        const incoming = beta.split(",").map((s) => s.trim()).filter(Boolean);
        const merged = [...new Set([...existing, ...incoming])];
        if (merged.length) headers.set("anthropic-beta", merged.join(", "));
      }
    }
    headers.set("content-type", "application/json");
    if (opts.apiKey && !headers.has("authorization"))
      headers.set("authorization", "Bearer " + opts.apiKey);
    const base = modelBase ?? opts.baseURL ?? provider.options?.baseURL ?? provider.api;
    if (!base && !opts.fetch) fail("Missing plugin transport", 503);
    const { sessionId, turnId, callId, runId, threadId, ...upstreamBody } = body;
    // Internal correlation ids must not become vendor request fields, but they
    // are intentionally propagated as bounded correlation headers so one logical
    // turn can be tied across Pi -> gateway -> worker -> upstream hop receipts.
    const tracePairs: Array<[string, unknown]> = [
      [TRACE_HEADER_NAMES.callId, requestMeta?.traceHeaders?.[TRACE_HEADER_NAMES.callId] ?? callId],
      [TRACE_HEADER_NAMES.runId, requestMeta?.traceHeaders?.[TRACE_HEADER_NAMES.runId] ?? runId],
      [TRACE_HEADER_NAMES.turnId, requestMeta?.traceHeaders?.[TRACE_HEADER_NAMES.turnId] ?? turnId],
      [TRACE_HEADER_NAMES.sessionId, requestMeta?.traceHeaders?.[TRACE_HEADER_NAMES.sessionId] ?? sessionId ?? sessionID],
      [TRACE_HEADER_NAMES.threadId, requestMeta?.traceHeaders?.[TRACE_HEADER_NAMES.threadId] ?? threadId],
    ];
    for (const [headerName, rawVal] of tracePairs) {
      const clean = sanitizeTraceId(rawVal);
      if (clean) headers.set(headerName, clean);
    }
    const resolvedPath =
      requestMeta?.upstreamPath && requestMeta.upstreamPath.startsWith("/")
        ? requestMeta.upstreamPath
        : protocol === "anthropic-messages"
          ? "/messages"
          : protocol === "openai-responses"
            ? "/responses"
            : protocol === "google-generative-ai"
              ? `/models/${encodeURIComponent(model)}:${body.stream === true ? "streamGenerateContent" : "generateContent"}`
              : "/chat/completions";
    const cleanBase = (base ?? "https://plugin.invalid/v1").replace(/\/$/, "");
    const pathHead = resolvedPath.split("?", 1)[0];
    const targetUrl = cleanBase.endsWith(pathHead) ? cleanBase + resolvedPath.slice(pathHead.length) : cleanBase + resolvedPath;
    const isGemini = protocol === "google-generative-ai" || pathHead.startsWith("/models/");
    const payload = isGemini ? upstreamBody : { ...upstreamBody, model };
    signal.throwIfAborted();
    return (opts.fetch ?? this.options.fetch ?? fetch)(targetUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal,
      redirect: "error",
    });
  }
}

const MAX_FRAME = 32 * 1024 * 1024;
const WIRE_CHUNK = 64 * 1024;

interface WorkerOp {
  id: number;
  ac: AbortController;
  rpcs: Set<number>;
  credits: number;
  waiters: { grant(): void; deny(e: unknown): void }[];
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  ended: boolean;
  preserveAuth?: boolean;
}

// stdin/stdout carry bounded NDJSON frames. Plugin console output and raw
// stdout writes are redirected to stderr so the parent can redact them.
export async function runPluginWorker() {
  const writeFrame = process.stdout.write.bind(process.stdout);
  const send = (frame: FromWorker) => {
    let line: string;
    try {
      line = JSON.stringify(frame) + "\n";
    } catch {
      line = "";
    }
    if (line && line.length <= MAX_FRAME) {
      try {
        writeFrame(line);
      } catch {
        /* The parent side is already gone. */
      }
      return;
    }
    const id = "id" in frame && typeof frame.id === "number" ? frame.id : 0;
    if (id && frame.type !== "error")
      send({
        type: "error",
        id,
        error: { message: "Unserializable plugin result", status: 502 },
      });
  };
  process.stdout.write = (
    chunk: unknown,
    encoding?: unknown,
    callback?: (error?: Error | null) => void,
  ) => {
    const target = process.stderr.write.bind(process.stderr);
    return typeof encoding === "function"
      ? target(chunk as string, encoding as () => void)
      : target(chunk as string, encoding as BufferEncoding, callback);
  };

  const opContext = new AsyncLocalStorage<WorkerOp>();
  const ops = new Map<number, WorkerOp>();
  const authRpc = new Map<
    number,
    { resolve(v: Row): void; reject(e: unknown): void; op: WorkerOp }
  >();
  let rpcSeq = 0;
  let runtime: PluginRuntime | undefined;

  const wireError = (e: unknown): WireError => {
    const err = e instanceof Error ? e : new Error("Plugin call failed");
    const row = isRow(e) ? e : {};
    const raw = row.status ?? row.statusCode ?? (isRow(row.error) ? (row.error.status ?? row.error.statusCode) : undefined);
    const rawCode =
      networkErrorCode(e) ??
      (typeof row.code === "string" && row.code.trim() ? row.code.trim() : undefined) ??
      (isRow(row.error) && typeof row.error.code === "string" && row.error.code.trim() ? row.error.code.trim() : undefined);
    return {
      ...(rawCode ? { code: redactSecrets(rawCode) } : {}),
      message: redactSecrets(err.message || "Plugin call failed"),
      ...(Number.isSafeInteger(raw) ? { status: raw as number } : {}),
    };
  };
  const interrupted = () =>
    Object.assign(new Error("Plugin operation interrupted"), {
      status: 503,
      statusCode: 503,
    });

  function authCall(method: "get" | "set", data?: Row): Promise<Row> {
    const op = opContext.getStore();
    if (!op || op.ended || (op.ac.signal.aborted && !op.preserveAuth))
      return Promise.reject(interrupted());
    const rpcId = ++rpcSeq;
    return new Promise((resolve, reject) => {
      authRpc.set(rpcId, { resolve, reject, op });
      op.rpcs.add(rpcId);
      send({ type: "auth", id: op.id, rpcId, method, ...(data === undefined ? {} : { data }) });
    });
  }

  function interrupt(op: WorkerOp, reason?: unknown) {
    const error =
      reason instanceof Error ? reason : interrupted();
    if (op.ended || !op.preserveAuth) for (const rpcId of [...op.rpcs]) {
      const entry = authRpc.get(rpcId);
      if (entry) {
        authRpc.delete(rpcId);
        entry.reject(error);
      }
    }
    if (op.ended || !op.preserveAuth) op.rpcs.clear();
    let waiter: WorkerOp["waiters"][number] | undefined;
    while ((waiter = op.waiters.shift())) waiter.deny(error);
    void op.reader?.cancel().catch(() => {});
  }

  function waitCredit(op: WorkerOp): Promise<void> {
    op.ac.signal.throwIfAborted();
    if (op.credits > 0) {
      op.credits--;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      op.waiters.push({
        grant: () => {
          op.credits--;
          resolve();
        },
        deny: reject,
      });
    });
  }
  function takeCredit(op: WorkerOp) {
    op.credits++;
    let waiter: WorkerOp["waiters"][number] | undefined;
    while (op.credits > 0 && (waiter = op.waiters.shift())) waiter.grant();
  }

  async function pump(op: WorkerOp) {
    const reader = op.reader!;
    let buffered: Uint8Array | undefined;
    let offset = 0;
    for (;;) {
      if (buffered && offset < buffered.length) {
        await waitCredit(op);
        const piece = buffered.subarray(offset, offset + WIRE_CHUNK);
        offset += piece.length;
        if (offset >= buffered.length) buffered = undefined;
        send({ type: "chunk", id: op.id, data: Buffer.from(piece).toString("base64") });
        continue;
      }
      op.ac.signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) return;
      if (!value?.length) continue;
      buffered = value;
      offset = 0;
    }
  }

  function startCall(frame: ToWorker & { type: "call" }) {
    const id = frame.id;
    if (!runtime || !Number.isSafeInteger(id) || id < 0 || ops.has(id)) {
      if (Number.isSafeInteger(id) && id >= 0)
        send({
          type: "error",
          id,
          error: { message: "Plugin worker unavailable", status: 503 },
        });
      return;
    }
    const op: WorkerOp = {
      id,
      ac: new AbortController(),
      rpcs: new Set(),
      credits: 0,
      waiters: [],
      ended: false,
    };
    ops.set(id, op);
    op.ac.signal.addEventListener("abort", () => interrupt(op, op.ac.signal.reason), {
      once: true,
    });
    opContext.run(op, async () => {
      const finish = (out: FromWorker & { id: number }) => {
        if (op.ended) return;
        op.ended = true;
        ops.delete(id);
        interrupt(op);
        send(out);
      };
      try {
        if (frame.method === "request") {
          if (typeof frame.model !== "string" || !isRow(frame.body))
            fail("Invalid request operation");
          const res = await runtime!.request(
            frame.model,
            frame.body,
            frame.sessionID,
            op.ac.signal,
            { protocol: frame.protocol, upstreamPath: frame.upstreamPath, traceHeaders: frame.traceHeaders, forwardHeaders: frame.forwardHeaders },
          );
          send({
            type: "head",
            id,
            status: res.status,
            statusText: res.statusText,
            headers: [...res.headers.entries()],
            body: res.body !== null,
          });
          if (res.body) {
            op.reader = res.body.getReader();
            await pump(op);
          }
          finish({ type: "end", id });
        } else {
          const data =
            frame.method === "models" ? await runtime!.models() : frame.method === "refresh" ? await runtime!.refreshAuth(frame.leadMs) : await runtime!.usage(frame.method === "usage" && frame.targeted);
          if (data !== undefined && !isRow(data)) fail("Invalid plugin result");
          finish({ type: "result", id, ...(data === undefined ? {} : { data }) });
        }
      } catch (e) {
        finish({ type: "error", id, error: wireError(e) });
      }
    });
  }

  function handle(frame: ToWorker) {
    if (!isRow(frame) || typeof frame.type !== "string") return;
    switch (frame.type) {
      case "init":
        if (
          typeof frame.source === "string" &&
          typeof frame.configHome === "string"
        )
          runtime = new PluginRuntime(frame.configHome, frame.source, {
            getAuth: () => authCall("get"),
            setAuth: async (value) => {
              await authCall("set", value);
            },
            hasPersistence: frame.hasPersistence === true,
          });
        return;
      case "call":
        return startCall(frame);
      case "pull": {
        const op = ops.get(frame.id);
        if (op) takeCredit(op);
        return;
      }
      case "cancel": {
        const op = ops.get(frame.id);
        if (op) {
          op.preserveAuth = frame.preserveAuth === true;
          op.ac.abort(interrupted());
        }
        return;
      }
      case "authResult": {
        const entry = authRpc.get(frame.rpcId);
        if (!entry) return;
        authRpc.delete(frame.rpcId);
        entry.op.rpcs.delete(frame.rpcId);
        if (frame.error) {
          const status = frame.error.status;
          entry.reject(
            Object.assign(new Error(frame.error.message || "Auth callback failed"), {
              code: networkErrorCode(frame.error),
              ...(Number.isSafeInteger(status)
                ? { status, statusCode: status }
                : {}),
            }),
          );
        } else entry.resolve(isRow(frame.data) ? frame.data : {});
        return;
      }
    }
  }

  let partial = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    partial += chunk;
    if (partial.length > MAX_FRAME) process.exit(1);
    let index: number;
    while ((index = partial.indexOf("\n")) >= 0) {
      const line = partial.slice(0, index);
      partial = partial.slice(index + 1);
      if (!line) continue;
      let frame: ToWorker;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      try {
        handle(frame);
      } catch {
        try {
          process.stderr.write("plugin worker frame dispatch failed\n");
        } catch {
          /* Diagnostic sink may already be closed. */
        }
      }
    }
  });
  // EOF means the host is tearing down; in-flight operations do not delay exit.
  process.stdin.once("end", () => process.exit(0));
  process.stdin.once("error", () => process.exit(1));
  process.stdin.resume();
}
