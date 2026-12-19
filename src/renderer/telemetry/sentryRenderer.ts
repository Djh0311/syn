import {
  BrowserClient, Scope, breadcrumbsIntegration, browserTracingIntegration, defaultStackParser,
  makeFetchTransport, startInactiveSpan, withScope, type BrowserOptions,
} from "@sentry/browser";
import {
  SENTRY_RELEASE, SENTRY_ENVIRONMENT, SENTRY_TRACE_PROPAGATION_TARGETS, clampTracesSampleRate,
  isForbiddenTelemetryPayload, parseSentryDsn, sanitizeBreadcrumb, sanitizeSentryEvent,
  sanitizeSentryTransaction, sanitizeTelemetryText,
} from "../../shared/sentrySanitize";

const privacy = { sendDefaultPii: false, dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false } };

type Transport = NonNullable<BrowserOptions["transport"]>;
type Config = { enabled: boolean; dsn?: string; transport?: Transport; tracesSampleRate?: number };
type Source = "window.error" | "unhandledrejection" | "error_boundary";
interface CrashPayload { source: Source; message: string; stack?: string; componentStack?: string }
let active: { scope: Scope; client: BrowserClient; retire: () => void; config: Config } | undefined;

export function configureRendererSentry(config: Config) {
  const { enabled, dsn, transport = makeFetchTransport } = config;
  if (active && enabled && active.config.dsn === dsn && active.config.transport === config.transport &&
      active.config.tracesSampleRate === config.tracesSampleRate) return;
  active?.retire();
  active = undefined;
  if (!enabled || !dsn || !parseSentryDsn(dsn)) return;

  let live = true;
  const controller = new AbortController();
  const scope = new Scope();
  // Console collection is a separate integration in SDK 11.
  const breadcrumbs = { console: false, dom: false, history: false, xhr: false, fetch: true };
  const client = new BrowserClient({
    dsn, release: SENTRY_RELEASE, environment: SENTRY_ENVIRONMENT, ...privacy,
    sendClientReports: false, traceLifecycle: "static",
    stackParser: defaultStackParser, tracePropagationTargets: [...SENTRY_TRACE_PROPAGATION_TARGETS],
    tracesSampleRate: clampTracesSampleRate(config.tracesSampleRate),
    integrations: [browserTracingIntegration({ instrumentNavigation: false, instrumentPageLoad: false,
      instrumentBfcacheRestore: false, detectRedirects: false, linkPreviousTrace: "off" }), breadcrumbsIntegration(breadcrumbs)],
    beforeSend: sanitizeSentryEvent, beforeSendTransaction: sanitizeSentryTransaction, beforeBreadcrumb: sanitizeBreadcrumb,
    transportOptions: { fetchOptions: { signal: controller.signal, credentials: "omit", redirect: "error" } },
    transport(options) {
      const delegate = transport(options);
      return { flush: timeout => delegate.flush(timeout), send: envelope =>
        live ? delegate.send(envelope) : Promise.resolve({}) };
    },
  });
  scope.setClient(client);
  client.init();
  active = { client, scope, config: { ...config }, retire() {
    live = false;
    controller.abort();
    scope.setClient(undefined);
    void Promise.resolve(client.close(1000)).catch(() => {});
  } };
}

export function getRendererSentryDebugState() {
  const options = active?.client.getOptions();
  return { enabled: !!active, hasDsn: !!active, tracesSampleRate: options?.tracesSampleRate ?? clampTracesSampleRate(),
    release: options?.release ?? SENTRY_RELEASE, environment: options?.environment ?? SENTRY_ENVIRONMENT,
    tracePropagationTargets: [...(options?.tracePropagationTargets ?? [])], sendDefaultPii: active?.client.getDataCollectionOptions().userInfo ?? false };
}

export function startRendererSpan(op: string, name: string) {
  const scope = active?.scope;
  if (!scope || isForbiddenTelemetryPayload(op + " " + name)) return { end() {} };
  const span = withScope(scope, () => startInactiveSpan({ op: sanitizeTelemetryText(op), name: sanitizeTelemetryText(name), forceTransaction: true }));
  return { end() { if (active?.scope === scope) withScope(scope, () => span.end()); } };
}

export function captureRendererException(source: Source, error: unknown, componentStack?: string) {
  const exception = error instanceof Error ? error : new Error(String(error));
  const payload = { source, message: sanitizeTelemetryText(exception.message),
    stack: exception.stack && sanitizeTelemetryText(exception.stack),
    componentStack: componentStack && sanitizeTelemetryText(componentStack) };
  try {
    const bridge = (window as { synDesktop?: { reportRendererCrash?: (p: CrashPayload) => unknown } }).synDesktop;
    void Promise.resolve(bridge?.reportRendererCrash?.(payload)).catch(() => {});
  } catch { /* Local IPC may already be closed during shutdown. */ }
  active?.scope.captureException(exception, { captureContext: { tags: { source }, extra: { componentStack } } });
}

const installedListeners = new WeakMap<Window, () => void>();
export function installRendererCrashListeners(win = window) {
  const existing = installedListeners.get(win);
  if (existing) return existing;
  const onError = (event: ErrorEvent) => {
    if (!/^ResizeObserver loop\b/.test(event.message)) captureRendererException("window.error", event.error ?? event.message);
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    if (!/^ResizeObserver loop\b/.test(String(event.reason?.message ?? event.reason))) {
      captureRendererException("unhandledrejection", event.reason);
    }
  };
  win.addEventListener("error", onError);
  win.addEventListener("unhandledrejection", onRejection);
  const remove = () => {
    if (installedListeners.get(win) !== remove) return;
    installedListeners.delete(win);
    win.removeEventListener("error", onError);
    win.removeEventListener("unhandledrejection", onRejection);
  };
  installedListeners.set(win, remove);
  return remove;
}

if (typeof window !== "undefined") installRendererCrashListeners();
