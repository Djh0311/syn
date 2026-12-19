import { stripUserPath } from "../shared/pathPrivacy";
import { randomUUID } from "node:crypto";
import { createBlackboxLogger, type BlackboxLogger } from "../shared/blackbox";
import {
  SENTRY_ENVIRONMENT, SENTRY_RELEASE, SENTRY_TRACE_PROPAGATION_TARGETS, clampTracesSampleRate,
  parseSentryDsn, sanitizeBreadcrumb, sanitizeSentryEvent, sanitizeSentryTransaction, sanitizeTelemetryText,
} from "../shared/sentrySanitize";

type Fields = Record<string, unknown>;
type Options = { dataDir?: string; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; random?: () => number };
type Config = { enabled: boolean; dsn?: string; tracesSampleRate?: number };
type CrashOptions = {
  dataDir: string;
  logger?: Pick<BlackboxLogger, "write">;
  onCrash?: (kind: string, error: unknown) => void;
};

function crashLog(dataDir: string) {
  return createBlackboxLogger({ name: "crashes", dataDir, maxBytes: 5 * 1024 * 1024, maxFiles: 3 });
}

export function recordRendererCrashLocally(dataDir: string, payload: unknown) {
  if (!payload || typeof payload !== "object") return;
  const { source, message, stack, componentStack } = payload as Fields;
  if (source !== "window.error" && source !== "unhandledrejection" && source !== "error_boundary") return;
  const detail = [message, stack, componentStack].filter((s): s is string => typeof s === "string")
    .map(s => sanitizeTelemetryText(stripUserPath(s)).slice(0, 65536)).join("\n");
  crashLog(dataDir).write(source, detail);
}

function frames(stack: string | undefined) {
  return stack?.split("\n").flatMap(line => {
    const match = /^\s*at (?:(.*?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line);
    return match ? [{ function: match[1] || "?", filename: match[2], lineno: +match[3], colno: +match[4] }] : [];
  }).reverse();
}

const id = () => randomUUID().replaceAll("-", "");

export function createMainSentry({ dataDir, env = process.env, fetchImpl = fetch, random = Math.random }: Options = {}) {
  let destination = parseSentryDsn(env.SYN_SENTRY_DSN ?? "");
  let enabled = false;
  let tracesSampleRate = clampTracesSampleRate();

  const breadcrumbs: Fields[] = [];

  function addBreadcrumb(input: Fields) {
    if (!enabled) return;
    const crumb = sanitizeBreadcrumb(input);
    if (!crumb) return;
    breadcrumbs.push(crumb);
    if (breadcrumbs.length > 100) breadcrumbs.shift();
  }

  function configure(config: Config) {
    breadcrumbs.length = 0;
    destination = parseSentryDsn(config.dsn ?? env.SYN_SENTRY_DSN ?? "");
    enabled = config.enabled && !!destination;
    tracesSampleRate = clampTracesSampleRate(config.tracesSampleRate);
  }

  function getResolvedOptions() {
    return { enabled, hasDsn: !!destination, release: SENTRY_RELEASE, environment: SENTRY_ENVIRONMENT,
      sendDefaultPii: false, tracesSampleRate, tracePropagationTargets: SENTRY_TRACE_PROPAGATION_TARGETS };
  }

  async function send(type: "event" | "transaction", fields: Fields) {
    if (!enabled || !destination) return;
    try {
      const event_id = id();
      const body = { breadcrumbs: [...breadcrumbs], ...fields, event_id, platform: "node", release: SENTRY_RELEASE, environment: SENTRY_ENVIRONMENT };
      const event = type === "transaction" ? sanitizeSentryTransaction(body) : sanitizeSentryEvent(body);
      if (!event) return;
      const payload = JSON.stringify(event);
      await fetchImpl(destination.endpoint, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { "Content-Type": "application/x-sentry-envelope",
          "X-Sentry-Auth": "Sentry sentry_version=7, sentry_key=" + destination.publicKey },
        body: [JSON.stringify({ event_id, sent_at: new Date().toISOString() }),
          JSON.stringify({ type, length: Buffer.byteLength(payload) }), payload].join("\n"),
      });
    } catch { /* Delivery is best effort. */ }
  }

  async function captureException(error: unknown, context?: Fields) {
    if (!enabled) return;
    try {
      const value = error instanceof Error ? error.message : String(error);
      const trace = error instanceof Error ? frames(error.stack) : undefined;
      const { request, tags, contexts, extra, ...details } = context ?? {};
      await send("event", { request, tags, contexts, level: "error", timestamp: Date.now() / 1000,
        exception: { values: [{ type: error instanceof Error ? error.name : "Error", value,
          ...(trace?.length ? { stacktrace: { frames: trace } } : {}) }] }, extra: { ...details, ...(typeof extra === "object" && extra !== null ? extra : {}) } });
    } catch { /* Crash diagnostics must never throw. */ }
  }

  function startSlowSpan({ op, name, thresholdMs = 500, data }: { op: string; name: string; thresholdMs?: number; data?: Fields }) {
    const target = destination;
    const start = Date.now();
    const clock = performance.now();
    let eligible = enabled;
    return { async end() {
      if (!eligible || !enabled || target !== destination) return;
      eligible = false;
      const duration = performance.now() - clock;
      if (duration < thresholdMs) return;
      if (random() >= tracesSampleRate) return;
      await send("transaction", { type: "transaction", transaction: name, start_timestamp: start / 1000,
        timestamp: (start + duration) / 1000, spans: [], contexts: { trace: { op, trace_id: id(), span_id: id().slice(0, 16), data } } });
    } };
  }

  function installMainCrashHandlers(options: Omit<CrashOptions, "dataDir"> & { dataDir?: string }) {
    const dir = options.dataDir ?? dataDir;
    if (!dir) throw new Error("Crash handlers require a data directory");
    const crashes = crashLog(dir);
    let exiting = false;
    function record(kind: string, error: unknown) {
      try {
        const detail = error instanceof Error ? error.stack ?? error.message : String(error);
        crashes.write(kind, sanitizeTelemetryText(stripUserPath(detail)));
        options.logger?.write("error", kind + " (see crashes.log)");
      } catch { /* Malformed exceptions must not recurse. */ }
      return captureException(error, { source: kind });
    }
    const uncaught = async (error: unknown) => {
      const delivery = record("uncaughtException", error);
      if (exiting || !options.onCrash) return;
      exiting = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([delivery, new Promise<void>(resolve => { timer = setTimeout(resolve, 1500); })]);
        options.onCrash("uncaughtException", error);
      } catch { /* The crash observer is best effort. */ }
      finally { clearTimeout(timer); }
    };
    const rejected = (reason: unknown) => record("unhandledRejection", reason);
    process.on("uncaughtException", uncaught);
    process.on("unhandledRejection", rejected);
    return () => {
      process.off("uncaughtException", uncaught);
      process.off("unhandledRejection", rejected);
    };
  }
  return { configure, getResolvedOptions, captureException, startSlowSpan, addBreadcrumb, installMainCrashHandlers };
}

export const mainSentry = createMainSentry();
export const { installMainCrashHandlers } = mainSentry;
