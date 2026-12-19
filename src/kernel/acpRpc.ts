import { createBlackboxLogger, pipeStreamToBlackbox } from "../shared/blackbox";
import { sanitizeTraceId } from "../shared/contracts/trace";
import {
  buildErrorEnvelope,
  generateSafeCorrelationId,
  sanitizeCorrelationId,
  sanitizeErrorText,
  sanitizePublicErrorCode,
  sanitizeRpcParams,
  type ErrorEnvelope,
} from "../shared/errorEnvelope";
import path from "node:path";
import fs from "node:fs";
import { spawnDetachedProcess, killProcessTree, watchProcessTree } from "./processTree";
import type { Entry } from "./acpEntries";

// ACP agents extend the protocol with adapter-specific JSON fields.
export type RpcData = Record<string, any>;
const handshakes = new Set(["initialize", "session/new", "session/load", "session/resume"]);
export const controlTimeoutMs = (method: string) => (handshakes.has(method) ? 90_000 : 45_000);
export const MAX_RPC_FRAME_CHARS = 36 * 1024 * 1024;

export function rpcFailure(method: string, rawError: unknown, params?: RpcData) {
  try {
    const error: RpcData = rawError && typeof rawError === "object" ? (rawError as RpcData) : { message: String(rawError ?? "RPC error") };
    const safeParams = params !== undefined ? sanitizeRpcParams(params) : undefined;
    const rawCode = error.code;
    const safeDisplayCode =
      rawCode === "process-exit" || rawCode === "timeout"
        ? rawCode
        : (sanitizePublicErrorCode(rawCode) ?? "unknown");
    const dataObj = error.data && typeof error.data === "object" && !Array.isArray(error.data) ? (error.data as RpcData) : undefined;
    const detail =
      typeof error.data === "string"
        ? error.data
        : (dataObj?.message ?? dataObj?.details ?? dataObj?.error?.message);
    const parts: string[] = [];
    for (const part of [error.exitDetail, error.message, detail]) {
      if (typeof part === "string" && part.length > 0 && !parts.includes(part)) parts.push(part);
    }
    const combinedRaw = parts.join(" · ");
    const structuredCode = dataObj?.code ?? dataObj?.error?.code ?? (rawCode !== undefined && rawCode !== "unknown" ? rawCode : undefined);
    const structuredStatus = dataObj?.status ?? dataObj?.error?.status ?? error.status;
    const explicitSourceRaw = error.source ?? dataObj?.source ?? dataObj?.error?.source;
    const explicitSource = ["upstream", "gateway", "kernel", "local"].includes(String(explicitSourceRaw))
      ? (explicitSourceRaw as "upstream" | "gateway" | "kernel" | "local")
      : undefined;
    const explicitHasUpstream =
      typeof error.hasUpstreamResponse === "boolean"
        ? error.hasUpstreamResponse
        : typeof dataObj?.hasUpstreamResponse === "boolean"
          ? dataObj.hasUpstreamResponse
          : typeof dataObj?.error?.hasUpstreamResponse === "boolean"
            ? dataObj.error.hasUpstreamResponse
            : undefined;
    const sourceHint = rawCode === "process-exit" ? "local" : rawCode === "timeout" ? "kernel" : explicitSource;
    const hasUpstreamResponse =
      explicitHasUpstream ??
      (sourceHint === undefined &&
        (typeof structuredStatus === "number" || structuredCode !== undefined || dataObj !== undefined));

    const boundaryCallId = safeParams?._meta?.callId;
    const candidateCallId = boundaryCallId ?? dataObj?.callId ?? error.callId;
    const callId = sanitizeCorrelationId(candidateCallId, typeof boundaryCallId === "string" ? boundaryCallId : undefined);
    const turnCandidate = safeParams?._meta?.turnId ?? dataObj?.turnId ?? error.turnId;
    const runId = sanitizeTraceId(safeParams?._meta?.runId ?? dataObj?.runId ?? error.runId);
    const parentCallId = safeParams?._meta?.parentCallId;
    const parentTurnId = safeParams?._meta?.parentTurnId;

    const envelope: ErrorEnvelope = buildErrorEnvelope({
      code: structuredCode,
      message: combinedRaw,
      status: typeof structuredStatus === "number" ? structuredStatus : undefined,
      source: sourceHint,
      hasUpstreamResponse,
      stage: handshakes.has(method) ? "handshake" : "prompt",
      method,
      configId: typeof safeParams?.configId === "string" ? safeParams.configId : undefined,
      callId,
      turnId: turnCandidate,
      parentCallId,
      parentTurnId,
      existingEnvelope: dataObj?.errorEnvelope ?? dataObj?.error?.errorEnvelope ?? error.errorEnvelope,
      attempts: dataObj?.attempts ?? dataObj?.error?.attempts ?? error.attempts,
    });

    const safeBody = envelope.redactedText;
    let reason = "请求失败";
    switch (envelope.category) {
      case "timeout":
        reason = (handshakes.has(method) ? "智能体启动握手超时，可点重试" : "请求超时，可点重试") + (safeBody ? "：" + safeBody : "");
        break;
      case "process_exit":
        reason = safeBody || "智能体进程已退出";
        break;
      case "login_expired":
        reason = "智能体登录已失效，请重新登录" + (safeBody ? "：" + safeBody : "");
        break;
      case "unsupported_effort":
        if (/unsupported format of modelId/i.test(combinedRaw)) {
          reason = "智能体不支持所选模型格式，请重新选择模型或思考档位" + (safeBody ? "：" + safeBody : "");
        } else if (
          method === "session/set_config_option" &&
          /effort|thought/i.test(safeParams?.configId ?? "") &&
          typeof safeParams?.value === "string"
        ) {
          const val = sanitizeErrorText(safeParams.value).split(/[\r\n]/, 1)[0].slice(0, 64);
          reason = "智能体拒绝思考档位 " + val + (safeBody ? "：" + safeBody : "");
        } else {
          reason = "当前模型不支持所选思考档位" + (safeBody ? "：" + safeBody : "");
        }
        break;
      case "unsupported_image":
        reason = "当前模型不支持图片输入" + (safeBody ? "：" + safeBody : "");
        break;
      case "model_missing":
        reason = "所选模型不存在或不可用" + (safeBody ? "：" + safeBody : "");
        break;
      case "overloaded":
        reason = "上游服务暂时过载，可稍后重试" + (safeBody ? "：" + safeBody : "");
        break;
      case "quota_exhausted":
        reason = "当前账号额度已耗尽" + (safeBody ? "：" + safeBody : "");
        break;
      case "upstream_refusal":
        reason = "上游策略拒绝了本次请求" + (safeBody ? "：" + safeBody : "");
        break;
      case "all_candidates_failed":
        reason = "全部候选账号调用失败" + (safeBody ? "：" + safeBody : "");
        break;
      default:
        reason = safeBody ? "请求失败：" + safeBody : "请求失败";
        break;
    }

    const safeUpstreamData = error.data !== undefined ? sanitizeRpcParams(error.data) : undefined;
    return Object.defineProperties(Error(`ACP ${method}（${String(safeDisplayCode)}）：${reason}`), {
      code: { value: safeDisplayCode },
      errorEnvelope: { value: envelope },
      ...(runId ? { runId: { value: runId } } : {}),
      upstreamMessage: { value: typeof error.message === "string" ? sanitizeErrorText(error.message) : undefined },
      upstreamData: { value: safeUpstreamData },
    });
  } catch (fallbackErr) {
    const safeMsg = sanitizeErrorText(fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr ?? "RPC failure"));
    const fallbackEnvelope = buildErrorEnvelope({
      code: "local_rpc_parse_error",
      message: safeMsg || "RPC 错误响应解析失败",
      source: "local",
      callId: generateSafeCorrelationId("call"),
    });
    return Object.defineProperties(Error(`ACP ${method}（unknown）：请求失败：${fallbackEnvelope.redactedText}`), {
      code: { value: "unknown" },
      errorEnvelope: { value: fallbackEnvelope },
    });
  }
}

export function attachBoundedJsonLines(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
  onOversizeLine?: (headSnippet: string) => void,
  maxChars = MAX_RPC_FRAME_CHARS,
) {
  let buf = "";
  let droppingOversized = false;
  let oversizeHead = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    let pos = 0;
    while (pos < chunk.length) {
      const nl = chunk.indexOf("\n", pos);
      const sliceEnd = nl < 0 ? chunk.length : nl;
      const part = chunk.slice(pos, sliceEnd);
      if (droppingOversized) {
        if (nl >= 0) {
          onOversizeLine?.(oversizeHead);
          droppingOversized = false;
          oversizeHead = "";
          buf = "";
        }
      } else if (buf.length + part.length > maxChars) {
        oversizeHead = (buf + part).slice(0, 256);
        buf = "";
        if (nl >= 0) {
          onOversizeLine?.(oversizeHead);
          oversizeHead = "";
        } else {
          droppingOversized = true;
        }
      } else {
        buf += part;
        if (nl >= 0) {
          const finished = buf.endsWith("\r") ? buf.slice(0, -1) : buf;
          buf = "";
          if (finished) onLine(finished);
        }
      }
      if (nl < 0) break;
      pos = nl + 1;
    }
  });
}

export class Rpc {
  readonly child;
  private id = 0;
  private pending = new Map<number, (message: RpcData) => void>();
  private exitDetail?: string;
  private frameFailure?: { code: string; message: string };
  private closing?: Promise<void>;
  constructor(
    entry: Entry,
    cwd: string,
    dir: string,
    receive: (m: RpcData) => void,
    onExit: () => void,
    extraEnv?: NodeJS.ProcessEnv,
    fullEnv = false,
  ) {
    const env = { ...entry.env, ...extraEnv };
    if (
      path.basename(entry.command) === "lenny-pi-acp" ||
      (entry.id === "lenny" && !entry.capabilities.mcp)
    ) {
      env.PI_CODING_AGENT_SESSION_DIR = path.join(dir, "pi-sessions");
      fs.mkdirSync(env.PI_CODING_AGENT_SESSION_DIR, { recursive: true, mode: 0o700 });
    }
    this.child = spawnDetachedProcess(entry.command, entry.args ?? [], cwd, env, fullEnv);
    watchProcessTree(this.child);
    const logger = createBlackboxLogger({ name: "kernel", dataDir: dir });
    pipeStreamToBlackbox(this.child.stderr, logger, "acp/stderr");
    this.child.stdin.on("error", () => {});
    const ended = (exitDetail: string) => {
      if (this.exitDetail) return;
      this.exitDetail = exitDetail;
      for (const cb of [...this.pending.values()]) cb({ error: { code: "process-exit", exitDetail } });
      onExit();
    };
    this.child.once("error", (error) => {
      logger.write("acp/error", sanitizeErrorText(error.message));
      ended("智能体进程启动失败：" + ((error as NodeJS.ErrnoException).code ?? "未知原因"));
    });
    this.child.once("close", (code, signal) => {
      if (code || signal) logger.write("acp/exit", `exitCode=${code} signal=${signal}`);
      ended("智能体进程退出，退出码 " + (code ?? "无") + (signal ? "，信号 " + signal : ""));
    });
    attachBoundedJsonLines(
      this.child.stdout,
      (line) => {
        let m: unknown;
        try {
          m = JSON.parse(line);
        } catch {
          return;
        }
        if (!m || typeof m !== "object") return;
        const msg = m as RpcData;
        if (!msg.method) {
          this.pending.get(msg.id)?.(msg);
          return;
        }
        try {
          receive(msg);
        } catch {
          if (msg.id != null) {
            this.send({ id: msg.id, error: { code: -32602, message: "Invalid parameters" } });
          }
        }
      },
      () => {
        logger.write("acp/frame", "已丢弃超出安全上限的超长 JSON-RPC 帧");
        this.settleConnectionFailure("oversized-frame", "智能体单帧输出超过安全内存上限");
      },
    );
  }
  private settleConnectionFailure(code: string, message: string) {
    // Frame-level failures cannot be attributed by regexing bytes inside the
    // frame. Settle every waiter once, then fail the connection for future use.
    if (this.frameFailure) return;
    this.frameFailure = { code, message };
    for (const cb of [...this.pending.values()]) {
      cb({ error: { code, message, source: "local", hasUpstreamResponse: false } });
    }
    void killProcessTree(this.child).catch(() => {});
  }
  send(obj: RpcData) {
    if (!this.exitDetail && !this.frameFailure) this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
  }
  call(method: string, params: RpcData, timeout = controlTimeoutMs(method)): Promise<RpcData> {
    const callId =
      typeof params?._meta?.callId === "string" && params._meta.callId.trim()
        ? sanitizeCorrelationId(params._meta.callId)
        : generateSafeCorrelationId("call");
    const runId = sanitizeTraceId(params?._meta?.runId);
    const turnId = sanitizeTraceId(params?._meta?.turnId);
    const wireParams: RpcData =
      params && typeof params === "object"
        ? {
            ...params,
            _meta: {
              ...(params._meta && typeof params._meta === "object" ? params._meta : {}),
              callId,
              ...(runId ? { runId } : {}),
              ...(turnId ? { turnId } : {}),
            },
          }
        : params;
    if (this.frameFailure) {
      return Promise.reject(rpcFailure(method, { ...this.frameFailure, source: "local", hasUpstreamResponse: false }, wireParams));
    }
    if (this.exitDetail) {
      return Promise.reject(rpcFailure(method, { code: "process-exit", exitDetail: this.exitDetail }, wireParams));
    }
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = timeout
        ? setTimeout(() => finish({ error: { code: "timeout" } }), timeout)
        : undefined;
      const finish = (m: RpcData) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pending.delete(id);
        try {
          if (m.error) reject(rpcFailure(method, m.error, wireParams));
          else resolve(m.result ?? {});
        } catch (err) {
          reject(rpcFailure(method, err, wireParams));
        }
      };
      this.pending.set(id, finish);
      this.send({ id, method, params: wireParams });
    });
  }
  init() {
    return this.call("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "syn-v2", version: "1" },
    });
  }
  close() {
    return (this.closing ??= (async () => {
      try {
        await killProcessTree(this.child);
      } catch (error) {
        this.closing = undefined;
        throw error;
      }
    })());
  }
}
