import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { buildLennyTurnGatewayReceipt, type LennyTurnGatewayReceipt } from "./routeAttribution";
import { generateSafeCorrelationId, isPublicSafeIdentifier, sanitizeErrorText, sanitizePublicErrorEnvelope, type ErrorEnvelope } from "../../shared/protocol";
import { guardPureLaborProxyRequest, type PureLaborProxyPolicy } from "./pureLaborProxyPolicy";
import { sanitizeTraceId } from "../../shared/contracts/trace";
import {
  PURE_LABOR_POOL_PROVIDER_ID,
  parseApiKeyModelId,
} from "../../shared/contracts/apiKeyProviders";
import {
  MANUAL_SELECTED_TARGET_HEADER,
  normalizeManualSelectedTarget,
  serializeManualApiKeySelectionHeader,
  type ManualSelectedApiKeyTarget,
} from "../../shared/contracts/paidBillingPolicy";
import { redactSecrets } from "../../shared/redaction";

export { MANUAL_SELECTED_TARGET_HEADER, type ManualSelectedApiKeyTarget };

export interface ActiveTurnTrace {
  turnId?: string;
  runId?: string;
  callId?: string;
  recordCallId?: (callId: string) => void;
  manualSelectedTarget?: ManualSelectedApiKeyTarget;
}

export interface LennySessionProxy {
  readonly port: number;
  readonly origin: string;
  readonly sessionId: string;
  getTurnReceipts(turnId: string): LennyTurnGatewayReceipt[];
  close(): Promise<void>;
}

export async function startLennySessionProxy(
  ownGatewayUrl: string,
  opts: {
    sessionId?: string;
    threadId?: string;
    threadAccount?: string;
    isSensitiveProject?: () => boolean;
    getActiveTrace: () => ActiveTurnTrace | undefined;
    pureLabor?: PureLaborProxyPolicy | (() => PureLaborProxyPolicy);
  },
): Promise<LennySessionProxy> {
  const target = new URL(ownGatewayUrl);
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new Error("Invalid Lenny upstream gateway protocol");
  }
  const sessionId = sanitizeTraceId(opts.sessionId) ?? `relay-${randomUUID()}`;
  const transport = target.protocol === "https:" ? https : http;
  const basePath = target.pathname === "/" ? "" : target.pathname.replace(/\/+$/, "");
  const receiptsByTurn = new Map<string, LennyTurnGatewayReceipt[]>();
  let callSeq = 0;
  let sawGatewaySession = false;

  const pushReceipt = (turnId: string, receipt: LennyTurnGatewayReceipt) => {
    let list = receiptsByTurn.get(turnId);
    if (!list) {
      list = [];
      receiptsByTurn.set(turnId, list);
      while (receiptsByTurn.size > 64) {
        const oldest = receiptsByTurn.keys().next().value;
        if (oldest === undefined) break;
        receiptsByTurn.delete(oldest);
      }
    }
    if (list.length < 32) list.push(receipt);
  };

  const server = http.createServer(async (req, res) => {
    const reqPath = req.url ?? "/";
    const trace = opts.getActiveTrace();
    if (!/^\/v1(?:beta)?(?:\/|\?|$)/.test(reqPath)) {
      if (trace?.turnId) {
        pushReceipt(trace.turnId, {
          turnId: trace.turnId,
          callId: trace.callId,
          status: 404,
          complete: false,
          error: "Not found",
          errorCode: "not_found",
        });
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    let body: string | undefined;
    let pureLaborPolicy: PureLaborProxyPolicy | undefined;
    if (opts.pureLabor) {
      try {
        pureLaborPolicy = typeof opts.pureLabor === "function" ? opts.pureLabor() : opts.pureLabor;
        body = await guardPureLaborProxyRequest(req, res, pureLaborPolicy, () => !!trace?.turnId && opts.getActiveTrace()?.turnId === trace?.turnId, () => opts.isSensitiveProject?.() ?? false);
      } catch {
        if (!res.headersSent) res.writeHead(403).end();
        return;
      }
    }
    if (opts.pureLabor && (body === undefined || !trace?.turnId || trace.turnId !== opts.getActiveTrace()?.turnId)) {
      if (!res.headersSent) res.writeHead(403).end();
      return;
    }
    const headers: http.OutgoingHttpHeaders = body === undefined ? {} : {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
      "x-syn-pure-labor-only": "1",
    };
    let existingCallId: string | undefined;
    for (const [k, v] of Object.entries(body === undefined ? req.headers : {})) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (
        lower === "host" ||
        lower === "x-syn-thread-account" ||
        lower === "x-syn-sensitive-project" ||
        lower === MANUAL_SELECTED_TARGET_HEADER ||
        lower === "x-syn-desktop-ui" ||
        lower === "x-syn-internal-capability" ||
        lower === "x-syn-session-id" ||
        lower === "x-lenny-session"
      ) {
        continue;
      }
      if (trace?.turnId && lower === "x-syn-turn-id") continue;
      if (trace?.runId && lower === "x-syn-run-id") continue;
      if (opts.threadId && lower === "x-syn-thread-id") continue;
      if (lower === "x-syn-call-id") {
        const str = Array.isArray(v) ? v[0] : v;
        if (typeof str === "string" && str.trim()) existingCallId = str.trim();
      }
      headers[k] = v;
    }
    headers.host = target.host;
    if (!opts.pureLabor && opts.threadAccount) headers["X-Syn-Thread-Account"] = opts.threadAccount;
    if (trace?.manualSelectedTarget) {
      const normalizedManual = normalizeManualSelectedTarget(trace.manualSelectedTarget);
      let allowManualForward = Boolean(normalizedManual && !opts.pureLabor);
      if (normalizedManual && opts.pureLabor && pureLaborPolicy) {
        const parsedPolicy = parseApiKeyModelId(pureLaborPolicy.modelId);
        allowManualForward = Boolean(
          parsedPolicy &&
            parsedPolicy.providerId !== PURE_LABOR_POOL_PROVIDER_ID &&
            normalizedManual.providerId === parsedPolicy.providerId &&
            normalizedManual.upstreamModelId.toLowerCase() === parsedPolicy.modelId.toLowerCase(),
        );
      }
      if (allowManualForward && normalizedManual) {
        const encodedManualTarget = serializeManualApiKeySelectionHeader(normalizedManual);
        if (encodedManualTarget) {
          headers["X-Syn-Desktop-Ui"] = "1";
          headers["X-Syn-Manual-Target"] = encodedManualTarget;
        }
      }
    }
    const activeTurnId = trace?.turnId;
    let effectiveCallId = existingCallId;
    if (activeTurnId) {
      headers["X-Syn-Turn-Id"] = activeTurnId;
      if (!effectiveCallId) {
        callSeq += 1;
        const candidateCallId = callSeq === 1 ? sanitizeTraceId(trace?.callId) : undefined;
        effectiveCallId =
          candidateCallId && isPublicSafeIdentifier(candidateCallId, { maxLen: 128 })
            ? candidateCallId
            : generateSafeCorrelationId("call");
        headers["X-Syn-Call-Id"] = effectiveCallId;
      }
      trace?.recordCallId?.(effectiveCallId);
    }
    headers["X-Syn-Session-Id"] = sessionId;
    if (trace?.runId) headers["X-Syn-Run-Id"] = trace.runId;
    if (opts.threadId) headers["X-Syn-Thread-Id"] = opts.threadId;
    if (!opts.pureLabor && opts.isSensitiveProject?.()) headers["X-Syn-Sensitive-Project"] = "1";

    const isInferencePath = !/^\/v1\/models(?:\/|\?|$)/i.test(reqPath) && /^\/v1(?:beta)?\//.test(reqPath);
    const effectiveBasePath =
      basePath && /^\/v1(?:beta)?$/i.test(basePath) && /^\/v1(?:beta)?(?:\/|\?|$)/i.test(reqPath)
        ? ""
        : basePath;
    const upstreamUrl = new URL(`${effectiveBasePath}${reqPath}`, target.origin);
    let upstreamResRef: http.IncomingMessage | undefined;

    const upstreamReq = transport.request(
      upstreamUrl,
      { method: req.method, headers },
      (upstreamRes) => {
        upstreamResRef = upstreamRes;
        if (upstreamRes.headers["x-syn-call-id"] || upstreamRes.headers["x-syn-request-id"]) sawGatewaySession = true;
        for (const name of ["x-syn-call-id", "x-syn-request-id"]) {
          const raw = upstreamRes.headers[name];
          const id = sanitizeTraceId(Array.isArray(raw) ? raw[0] : raw);
          if (id && redactSecrets(id) === id) {
            trace?.recordCallId?.(id);
            if (name === "x-syn-call-id") effectiveCallId = id;
          }
        }
        if (!res.headersSent) {
          const responseHeaders = opts.pureLabor
            ? Object.fromEntries(Object.entries(upstreamRes.headers).filter(([name]) => ["content-type", "content-encoding", "content-length"].includes(name)))
            : upstreamRes.headers;
          res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
        }
        upstreamRes.pipe(res);

        const status = upstreamRes.statusCode ?? 502;
        if (activeTurnId && (isInferencePath || status >= 400)) {
          const receipt = buildLennyTurnGatewayReceipt(activeTurnId, effectiveCallId, status, upstreamRes.headers);
          pushReceipt(activeTurnId, receipt);
          if (status >= 400) {
            const chunks: Buffer[] = [];
            let size = 0;
            upstreamRes.on("data", (chunk: Buffer | string) => {
              if (size >= 16_384) return;
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              chunks.push(buf);
              size += buf.length;
            });
            upstreamRes.on("end", () => {
              const rawText = Buffer.concat(chunks).toString("utf8").trim();
              if (!rawText) return;
              try {
                const parsed = JSON.parse(rawText) as Record<string, any>;
                const env = parsed?.errorEnvelope ?? parsed?.error?.errorEnvelope;
                if (env && typeof env === "object") {
                  const cleanEnv = sanitizePublicErrorEnvelope(env as ErrorEnvelope, { turnId: activeTurnId });
                  if (cleanEnv) {
                    receipt.errorEnvelope = cleanEnv;
                    receipt.error = cleanEnv.redactedText;
                    if (cleanEnv.code !== undefined) receipt.errorCode = String(cleanEnv.code);
                    if (!receipt.account && Array.isArray(cleanEnv.attempts)) {
                      const lastAtt = cleanEnv.attempts.at(-1);
                      if (lastAtt?.accountKey && lastAtt.accountKey !== "unknown") receipt.account = lastAtt.accountKey;
                      if (!receipt.provider && lastAtt?.source && lastAtt.source !== "gateway") receipt.provider = lastAtt.source;
                    }
                  }
                }
                if (!receipt.error) {
                  const msg = parsed?.error?.message ?? (typeof parsed?.error === "string" ? parsed.error : parsed?.message);
                  if (typeof msg === "string" && msg.trim()) receipt.error = sanitizeErrorText(msg);
                }
                if (!receipt.errorCode) {
                  const code = parsed?.error?.code ?? parsed?.code;
                  if (typeof code === "string" || typeof code === "number") receipt.errorCode = String(code);
                }
              } catch {
                if (!receipt.error) receipt.error = sanitizeErrorText(rawText).slice(0, 280);
              }
            });
          }
          upstreamRes.on("error", () => {
            receipt.complete = false;
          });
          upstreamRes.on("close", () => {
            if (!upstreamRes.complete) receipt.complete = false;
          });
        }

        upstreamRes.on("error", (err) => {
          if (!res.destroyed) res.destroy(err);
        });
      },
    );

    const destroyUpstream = (err?: Error) => {
      if (!upstreamReq.destroyed) upstreamReq.destroy(err);
      if (upstreamResRef && !upstreamResRef.destroyed) upstreamResRef.destroy(err);
    };

    req.on("aborted", () => { destroyUpstream(); });
    req.on("error", (err) => { destroyUpstream(err); });
    res.on("close", () => { if (!res.writableEnded) destroyUpstream(); });

    upstreamReq.on("error", (err) => {
      if (activeTurnId) {
        pushReceipt(activeTurnId, {
          turnId: activeTurnId,
          callId: effectiveCallId,
          status: 502,
          complete: false,
          error: sanitizeErrorText(err.message) || "Bad Gateway",
          errorCode: "gateway_unreachable",
        });
      }
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Bad Gateway", message: err.message }));
      } else if (!res.destroyed) {
        res.destroy(err);
      }
    });

    if (body === undefined) req.pipe(upstreamReq);
    else upstreamReq.end(body);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });

  server.on("error", (err) => {
    console.warn("[lenny-session-proxy] server error:", err);
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Lenny session proxy failed to bind loopback port");
  }
  const port = addr.port;
  const origin = `http://127.0.0.1:${port}`;
  let closePromise: Promise<void> | undefined;

  return {
    port,
    origin,
    sessionId,
    getTurnReceipts(turnId: string) {
      return [...(receiptsByTurn.get(turnId) ?? [])];
    },
    close() {
      if (!closePromise) {
        const clearUpstreamSession = () => !sawGatewaySession ? Promise.resolve() : new Promise<void>((resolve) => {
          const req = transport.request(
            new URL("/v1/internal/reasoning-session", target.origin),
            { method: "DELETE", headers: { host: target.host, "X-Syn-Session-Id": sessionId }, timeout: 500 },
            (resp) => { resp.resume(); resp.once("end", resolve); },
          );
          req.once("error", () => resolve());
          req.once("timeout", () => { req.destroy(); resolve(); });
          req.end();
        });
        closePromise = Promise.all([
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections?.();
          }),
          clearUpstreamSession(),
        ]).then(() => undefined);
      }
      return closePromise;
    },
  };
}
