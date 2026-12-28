import { FileSaves, saveFileName } from "./fileSave";
import { cleanupStaleRemoteTempCopies, copyLocalFile, readClipboardFiles, stageTempFileCopy } from "./fileClipboard";
import type { StageTempFileCopyOptions } from "../shared/contracts/desktopBridge";
import { isSystemOpenSafePath } from "../shared/fileLinkProtocol";
import { collectNodeOrigins, fetchPairingProbe, fetchPairingWsTicket, resolveProxyOriginAccess, sanitizeSynDeepLink } from "./deepLinkAndProxyGuard";
import { fetchAllNodesTrayThreads, releaseIdleAcrossNodes, trayPresentation, trayMenu, trayThreadsFromSnapshot, startTrayFallback, electronMemory, type TrayMemory, type TrayThread } from "./trayTicker";
import { TrustedWindows, createSpotlight, openFileInMain, shortcutController, transferToMain } from "./spotlightWindow";
import { registerMascot } from "./mascotWindow";
import { configureSpotlightWithPersistence, createSpotlightSettingsPersister } from "./spotlightPersistence";
import { fetchForDesktopProxy, formatProxyTransportError, proxyTimeoutMs } from "./proxyTimeout";
import { readLocalCallerToken } from "../infra/localCallerToken";
import { createOAuthRelayManager, validateOAuthRelayCompletePath, validateOAuthRelayTarget } from "./oauthRelay";
import { createBlackboxLogger, mirrorProcessOutput, pipeStreamToBlackbox } from "../shared/blackbox";
import { createUxSensorStore } from "./uxSensorStore";
import { createMainSentry, recordRendererCrashLocally } from "./sentryMain";
import { parseSentryDsn, sanitizeUrlOriginPath } from "../shared/sentrySanitize";
import { DEFAULT_TELEMETRY_CONFIG, RendererCrashReportSchema, TelemetryConfigSchema, type TelemetryConfig } from "../shared/uxSensorSchema";
import { createServices } from "./services";
import { decodeImageData, decodeImagePayload, sanitizeImageFileName, type SaveImageResult } from "./imageSave";
import { clearDesktopCachesOnUpgrade, isDesktopUpdaterRunning } from "./upgradeCache";
import { spawn as spawnDetached } from "node:child_process";
import {
  acquireDesktopInstanceLock,
  detectDesktopFileLocks,
  readDesktopUpgradeState,
  releaseDesktopInstanceLock,
} from "../shared/desktopUpgrade";
import {
  canUseDetachedSelfRecovery,
  executeSafeModeRollback,
  prepareDetachedSafeModeRecovery,
  resetBootGuard,
  type SafeModeBootReport,
} from "./safeMode";
import * as electronNs from "electron";
import { app, Notification, shell, BrowserWindow, dialog, Tray, Menu, ipcMain, utilityProcess, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { link, mkdir, readFile, rename, writeFile, unlink } from "node:fs/promises";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir, networkInterfaces, release, tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, win32 } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { HttpProxyRequest, MachineNodeConfig, KernelHealth, type HttpProxyResponse } from "../shared/protocol";

import { RemoteHttpError, RemoteKernelClient } from "../shared/remoteClient";
import { registerWindowControlIpc } from "./windowControls";
import { readFailedDeltaBackupId, registerWinUpdaterHandoffIpc } from "./winUpdaterHandoff";
import { registerBrowserIpcHandlers } from "./browser/browserIpc";
import { configureBrowserOcclusionSwitches } from "./browser/browserManager";
import {
  createMainBrowserWindow,
  fetchTrayMemoryMetrics,
  loadMainWindowContent,
  resolveBootContext,
  resolveConfiguredTrayNodes,
  resolveDesktopTrayIcon,
} from "./windowAssembly";
import {
  attachRendererGoneGuard,
  installGpuCrashRecovery,
  installWindowsStdinShutdownGuard,
  runWithMacTccGuard,
} from "./stabilityGuards";

export function createSleepBlockerController(api: {start(type: "prevent-app-suspension"): number; stop(id:number):void}) {
  let id: number | undefined;
  const release = () => { if (id !== undefined) { api.stop(id); id = undefined; } };
  return { update(running:number, enabled:boolean) {
    if (running > 0 && enabled) { if (id === undefined) id = api.start("prevent-app-suspension"); }
    else release();
  }, release };
}
const sleepBlocker = createSleepBlockerController(
  "powerSaveBlocker" in electronNs ? electronNs.powerSaveBlocker : { start: () => 0, stop: () => {} },
);
app.on("before-quit", () => sleepBlocker.release());
app.on("will-quit", () => sleepBlocker.release());
ipcMain.handle("syn:set-sleep-blocker", (event, running: unknown, enabled: unknown) => {
  trusted(event);
  if (typeof running !== "number" || !Number.isSafeInteger(running) || running < 0 || typeof enabled !== "boolean") throw Error("Invalid sleep blocker request");
  sleepBlocker.update(running, enabled);
});

const isSmokeStubMode = process.env.SYN_SMOKE_STUB_SIDE_EFFECTS === "1";
const port = process.env.SYN_V2_CDP_PORT;
if (port && /^\d+$/.test(port) && +port > 0 && +port <= 65535) app.commandLine.appendSwitch("remote-debugging-port", port);
configureBrowserOcclusionSwitches(app);
const dataDir = process.env.SYN_V2_DATA_DIR || join(homedir(), ".syn-v2");
const logger = createBlackboxLogger({ name: "desktop-main", dataDir });
const uxSensorStore = createUxSensorStore({ dataDir });
const oauthRelay = createOAuthRelayManager();
const mainSentry = createMainSentry({ dataDir });
const stopCrashHandlers = mainSentry.installMainCrashHandlers({ logger, onCrash: () => app.exit(1) });
const envDsn = process.env.SYN_SENTRY_DSN ?? "";
const envDsnReference = "$SYN_SENTRY_DSN";
let storedConfig = DEFAULT_TELEMETRY_CONFIG;
try {
  storedConfig = uxSensorStore.loadTelemetryConfig();
  if (storedConfig === DEFAULT_TELEMETRY_CONFIG && parseSentryDsn(envDsn)) {
    storedConfig = { ...storedConfig, sentryDsn: envDsnReference };
  }
} catch {
  logger.write("warn", "Telemetry configuration could not be loaded");
}
function applyTelemetryConfig(stored: TelemetryConfig) {
  storedConfig = stored;
  const dsn = stored.sentryDsn === envDsnReference ? (parseSentryDsn(envDsn) ? envDsn : "") : stored.sentryDsn;
  mainSentry.configure({ enabled: stored.sentryEnabled, dsn });
  return { ...stored, sentryDsn: dsn };
}
let telemetryConfig = applyTelemetryConfig(storedConfig);
mirrorProcessOutput(logger);
logger.write("info", "Desktop starting");
const nodesPath = join(dataDir, "desktop-nodes.json");
const kernelPort = String(Number(process.env.SYN_V2_PORT || 18940));
const origin = "http://127.0.0.1:" + kernelPort;
let tray: Tray | undefined;
let win: BrowserWindow | null = null;
let mainOpening: Promise<void> | undefined;
let quitting = false;
let currentBootReport: SafeModeBootReport | null = null;
let instanceLockHeld = false;
const trustedWindows = new TrustedWindows();
const loadSubWindow = (window: BrowserWindow, mode: string) =>
  !app.isPackaged && process.env.VITE_DEV_SERVER_URL
    ? (() => { const u = new URL(process.env.VITE_DEV_SERVER_URL); u.searchParams.set("window", mode); return window.loadURL(u.href); })()
    : window.loadFile(join(__dirname, "../renderer/index.html"), { query: { window: mode } });
const spotlight = createSpotlight({ dataDir, preload: join(__dirname, "preload.cjs"), registry: trustedWindows, load: window => loadSubWindow(window, "spotlight") });
const mascot = registerMascot({ dataDir, preload: join(__dirname, "preload.cjs"), rendererDir: join(__dirname, "../renderer"), registry: trustedWindows, trusted, loadWindow: (w, m) => loadSubWindow(w, m), origin, fetchFn: (i, init) => desktopFetch(i, init), getToken: async () => (await localCredential(await cachedNodes().catch(() => []))) ?? undefined, openMainWindow: show, openSpotlight: q => spotlight.show(q), onTrayUpdate: updateTray, logger });
const spotlightShortcut = shortcutController(
  !isSmokeStubMode && "globalShortcut" in electronNs ? electronNs.globalShortcut : { register: () => false, unregister: () => {} },
  process.platform,
  () => { void spotlight.toggle().catch(() => logger.write("warn", "Spotlight window unavailable")); },
);
app.on("will-quit", () => spotlightShortcut.release());
ipcMain.handle("syn:spotlight-status", event => { trusted(event); return spotlightShortcut.status(); });
const persistSpotlight = createSpotlightSettingsPersister({
  origin,
  fetchFn: (input, init) => desktopFetch(input, init),
  getToken: async () => (await localCredential(await cachedNodes().catch(() => []))) ?? undefined,
});
ipcMain.handle("syn:spotlight-configure", async (event, enabled, accelerator) => {
  trusted(event);
  if (typeof enabled !== "boolean" || typeof accelerator !== "string" || !accelerator.trim() || accelerator.length > 120) throw Error("无效的快捷键配置");
  return configureSpotlightWithPersistence(spotlightShortcut, enabled, accelerator, persistSpotlight, () => spotlight.hide());
});
ipcMain.handle("syn:spotlight-hide", event => { trusted(event); spotlight.hide(); });
ipcMain.handle("syn:spotlight-clipboard", event => {
  trusted(event); const text = "clipboard" in electronNs ? electronNs.clipboard.readText() : ""; return { text };
});
ipcMain.handle("syn:spotlight-transfer", async (event, target) => {
  trusted(event);
  if (!target || typeof target.nodeId !== "string" || typeof target.threadId !== "string" || !target.threadId || target.threadId.length > 256 || target.nodeId.length > 256) throw Error("无效的对话");
  if (mainOpening) await mainOpening;
  await transferToMain(() => win, openWindow, target);
  spotlight.hide();
});
ipcMain.handle("syn:spotlight-open-file", async (event, target) => {
  trusted(event);
  const hasNodeScope = target?.nodeScope === "kb" || target?.nodeScope === "user_root";
  const hasProjectId = typeof target?.projectId === "string" && target.projectId.length > 0;
  if (
    !target ||
    typeof target.nodeId !== "string" ||
    !target.nodeId ||
    typeof target.relPath !== "string" ||
    !target.relPath ||
    target.relPath.length > 1024 ||
    (!hasProjectId && !hasNodeScope)
  ) {
    throw Error("无效的文件");
  }
  if (mainOpening) await mainOpening;
  await openFileInMain(() => win, openWindow, target);
});

async function health(timeoutMs = 800) {
  try {
    const response = await fetch(origin + "/api/health", { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    return response.ok && KernelHealth.parse(await response.json()).ok;
  } catch { return false; }
}

const services = createServices({
  platform: process.platform, port: kernelPort, health, nics: networkInterfaces,
  disableBridge: process.env.SYN_V2_DISABLE_AUTO_BRIDGE === "1",
  launch: (file, args) => {
    const child = utilityProcess.fork(join(__dirname, file), args, {
      stdio: "pipe",
      env: { ...process.env, SYN_V2_LAUNCHED_BY: "desktop" },
    });
    if (child.stdout) pipeStreamToBlackbox(child.stdout, logger, file + "/stdout");
    if (child.stderr) pipeStreamToBlackbox(child.stderr, logger, file + "/stderr");
    return child;
  },
});

async function cachedNodes() {
  try { return MachineNodeConfig.array().parse(JSON.parse(await readFile(nodesPath, "utf8"))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw Error("机器配置读取失败"); }
}

async function cacheNodes(nodes: MachineNodeConfig[]) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const temp = nodesPath + "." + randomUUID();
  try {
    // F-032: never persist plaintext node Bearer tokens onto desktop local storage (NTFS/home).
    const cached = nodes.map(n => ({ ...n, token: "" }));
    await writeFile(temp, JSON.stringify(cached), { mode: 0o600, flag: "wx" });
    await rename(temp, nodesPath);
  } finally { await unlink(temp).catch(() => {}); }
}

async function backupLegacyNodes() {
  const backup = nodesPath + ".pre-m5";
  if (existsSync(backup)) return;
  let bytes: Buffer;
  try { bytes = await readFile(nodesPath); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  const temp = backup + "." + randomUUID();
  try {
    await writeFile(temp, bytes, { mode: 0o600, flag: "wx" });
    try { await link(temp, backup); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  } finally { await unlink(temp).catch(() => {}); }
}

async function localCredential(nodes: MachineNodeConfig[]) {
  if (existsSync(join(dataDir, "auth.json"))) return readLocalCallerToken(dataDir, "desktop");
  return nodes.find(n => new URL(n.baseUrl).origin === origin)?.token;
}

// The proxy and the main-process client both send replayable JSON requests.
async function desktopFetchWithTimeout(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
  timeoutMs?: number,
): Promise<Response> {
  const response = await fetchForDesktopProxy(input, init, timeoutMs);
  if (response.status !== 401 || input instanceof Request || new URL(input).origin !== origin) return response;
  const headers = new Headers(init?.headers);
  if (!headers.has("authorization")) return response;
  const token = readLocalCallerToken(dataDir, "desktop");
  if (!token) return response;
  await response.body?.cancel();
  headers.set("authorization", "Bearer " + token);
  return fetchForDesktopProxy(input, { ...init, headers, redirect: "error" }, timeoutMs);
}
const desktopFetch: typeof fetch = (input, init) => desktopFetchWithTimeout(input, init);

async function bootstrap() {
  const cached = await cachedNodes().catch(() => []);
  const token = await localCredential(cached);
  let nodes = cached.map(n => n.isLocal && !token ? { ...n, token: "" } : n);
  if (token) {
    const client = new RemoteKernelClient(origin, { token, fetch: desktopFetch });
    try {
      let configs = await client.listNodeConfigs(AbortSignal.timeout(2000));
      if (!configs.some(n => !n.isLocal) && cached.some(n => !n.isLocal && new URL(n.baseUrl).origin !== origin)) {
        const legacy = cached.filter(n => !n.isLocal && new URL(n.baseUrl).origin !== origin);
        try { await client.saveNodes([configs[0], ...legacy], { initializeOnly: true, signal: AbortSignal.timeout(4000) }); }
        catch (error) { if (!(error instanceof RemoteHttpError && error.status === 412)) throw error; }
        configs = await client.listNodeConfigs(AbortSignal.timeout(2000));
      }
      nodes = configs.map(n => n.isLocal ? { ...n, baseUrl: origin, token } : n);
      await backupLegacyNodes();
      await cacheNodes(nodes).catch(() => {});
    } catch {
      const local = cached.find(n => n.isLocal || new URL(n.baseUrl).origin === origin);
      nodes = [{ nodeId: local?.nodeId ?? "local-" + kernelPort,
        label: local?.label ?? (process.platform === "darwin" ? "Mac" : process.platform === "win32" || /microsoft/i.test(release()) ? "台式机 · WSL" : "本机"),
        baseUrl: origin, isLocal: true, token }, ...cached.filter(n => n !== local && !n.isLocal)];
    }
  }
  rememberNodeOrigins(nodes);
  return { nodes, defaultDataDir: dataDir };
}

const activeProxies = new Map<string, AbortController>();
let configuredNodeOrigins = new Set<string>();
let nodeOriginsInitialized = false;
function rememberNodeOrigins(list: readonly MachineNodeConfig[]) {
  configuredNodeOrigins = new Set(collectNodeOrigins(list));
  nodeOriginsInitialized = true;
}

async function proxy(input: unknown): Promise<HttpProxyResponse> {
  const req = HttpProxyRequest.parse(input);
  const url = new URL(req.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("无效的内核地址");
  if (!url.pathname.startsWith("/api/")) throw new Error("无效的内核路径");
  const access = await resolveProxyOriginAccess({
    url, localOrigin: origin, configuredOrigins: configuredNodeOrigins, initialized: nodeOriginsInitialized,
    loadCachedOrigins: async () => collectNodeOrigins(await cachedNodes().catch(() => [])),
  });
  if (!nodeOriginsInitialized && access.initialized) { configuredNodeOrigins = access.configuredOrigins; nodeOriginsInitialized = true; }
  if (!access.allowed) throw new Error("拒绝向未配置的外部地址发起代理请求");
  const controller = new AbortController();
  if (req.requestId) activeProxies.set(req.requestId, controller);
  const reqTimeoutMs = proxyTimeoutMs(req.method, url.pathname, req.body);
  const timeoutSignal = AbortSignal.timeout(reqTimeoutMs);
  const signal = AbortSignal.any([controller.signal, timeoutSignal]);
  const span = mainSentry.startSlowSpan({ op: "http.client", name: req.method + " " + sanitizeUrlOriginPath(url.href) });
  try {
    const res = await desktopFetchWithTimeout(
      url,
      { method: req.method, headers: req.headers, body: req.body, redirect: "error", signal },
      reqTimeoutMs,
    );
    const limit = 64 * 1024 * 1024;
    const chunks: Buffer[] = [];
    let length = 0;
    if (Number(res.headers.get("content-length")) > limit) {
      await res.body?.cancel();
      throw new Error("响应超过 64 MiB");
    }
    const reader = res.body?.getReader();
    if (reader) {
      try {
        for (;;) {
          if (signal.aborted) {
            await reader.cancel();
            if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
            throw new DOMException("Timed out", "TimeoutError");
          }
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.byteLength;
          if (length > limit) { await reader.cancel(); throw new Error("响应超过 64 MiB"); }
          chunks.push(Buffer.from(chunk.value));
        }
      } finally { reader.releaseLock(); }
    }
    const bytes = Buffer.concat(chunks, length);
    const headers = Object.fromEntries(res.headers);
    if (res.headers.has("content-encoding")) {
      delete headers["content-encoding"];
      delete headers["content-length"];
    }
    return { status: res.status, headers,
      ...(req.binary ? { bodyBase64: bytes.toString("base64") } : { bodyText: bytes.toString("utf8") }) };
  } catch (error) {
    const formatted = formatProxyTransportError(error, controller.signal.aborted);
    if ("throwMessage" in formatted) throw new Error(formatted.throwMessage);
    return formatted;
  } finally {
    void span.end();
    if (req.requestId && activeProxies.get(req.requestId) === controller) activeProxies.delete(req.requestId);
  }
}

const smokeSideEffects: Array<{ kind: string; at: string; detail: Record<string, unknown> }> = [];
function recordSmokeSideEffect(kind: string, detail: Record<string, unknown>) {
  if (!isSmokeStubMode) return;
  const entry = { kind, at: new Date().toISOString(), detail };
  smokeSideEffects.push(entry);
  if (smokeSideEffects.length > 200) smokeSideEffects.shift();
  const logFile = process.env.SYN_SMOKE_SIDE_EFFECT_LOG;
  if (logFile) {
    import("node:fs").then((m) => {
      try { m.appendFileSync(logFile, JSON.stringify(entry) + "\n", "utf8"); } catch {}
    }).catch(() => {});
  }
}

function trusted(event: IpcMainInvokeEvent | IpcMainEvent) {
  trustedWindows.assert(event);
}
registerWindowControlIpc({
  ipcMain,
  trusted,
  getWindow: () => win,
  fromWebContents: (sender) =>
    typeof BrowserWindow?.fromWebContents === "function" ? BrowserWindow.fromWebContents(sender) : undefined,
});
if (isSmokeStubMode) {
  ipcMain.handle("syn:smoke-side-effects", (event) => {
    trusted(event);
    return [...smokeSideEffects];
  });
}
ipcMain.handle("syn:ux-sensor-flush", (event, events: unknown) => {
  trusted(event);
  if (!Array.isArray(events) || events.length > 500) throw Error("Invalid sensor batch");
  const allowed = events.filter(item => {
    switch (item?.kind) {
      case "click_anchor": case "sync": return telemetryConfig.recordingMode;
      case "rage_click": case "dead_click": case "truncation": return telemetryConfig.sensorEnabled;
      case "friction_mark": return true;
      default: return false;
    }
  });
  const { written, rejected } = uxSensorStore.appendBatch(allowed);
  return { written, rejected: rejected + events.length - allowed.length };
});
ipcMain.handle("syn:report-renderer-crash", (event, payload: unknown) => {
  trusted(event);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw Error("Invalid crash report");
  const report = { ts_iso: new Date().toISOString(), name: "Error", ...payload };
  // Preserve reports from deep React trees while enforcing the storage bounds.
  for (const [key, limit] of [["message", 4000], ["stack", 16000], ["componentStack", 8000]] as const) {
    const value: unknown = Reflect.get(report, key);
    if (typeof value === "string" && value.length > limit) Reflect.set(report, key, "[oversized field omitted]");
  }
  const result = RendererCrashReportSchema.safeParse(report);
  if (!result.success) throw Error("Invalid crash report");
  recordRendererCrashLocally(dataDir, result.data);
});
ipcMain.handle("syn:telemetry-get-config", event => {
  trusted(event);
  return telemetryConfig;
});
const telemetryPatch = TelemetryConfigSchema.partial();
ipcMain.handle("syn:telemetry-set-config", (event, patch: unknown) => {
  trusted(event);
  const result = telemetryPatch.safeParse(patch);
  if (!result.success) throw Error("Invalid telemetry configuration");
  const update = result.data;
  if (update.sentryDsn && update.sentryDsn !== envDsnReference && !parseSentryDsn(update.sentryDsn)) throw Error("DSN 格式无效");
  if (update.sentryDsn && update.sentryDsn === envDsn) update.sentryDsn = envDsnReference;
  const next = { ...storedConfig, ...update };
  const withdrawals = Object.entries(update).filter(([, value]) => value === false || value === "");
  if (withdrawals.length) telemetryConfig = applyTelemetryConfig({ ...storedConfig, ...Object.fromEntries(withdrawals) });
  try {
    uxSensorStore.saveTelemetryConfig(next);
  } catch {
    if (withdrawals.length) return { config: telemetryConfig, persisted: false };
    throw Error("无法保存遥测配置");
  }
  telemetryConfig = applyTelemetryConfig(next);
  return { config: telemetryConfig, persisted: true };
});
ipcMain.on("syn:http-abort", (event, requestId) => {
  try { trusted(event); } catch { return; }
  if (typeof requestId === "string") activeProxies.get(requestId)?.abort();
});
ipcMain.handle("syn:http", async (event, req) => { trusted(event); return await proxy(req); });
ipcMain.handle("syn:probe-node", (event, target) => { trusted(event); return fetchPairingProbe(target, desktopFetchWithTimeout); });
ipcMain.handle("syn:probe-ws-ticket", (event, target) => { trusted(event); return fetchPairingWsTicket(target, desktopFetchWithTimeout); });
let nodeWrites = Promise.resolve();
function serializeNodes<T>(run: () => Promise<T>) {
  const result = nodeWrites.then(run);
  nodeWrites = result.then(() => {}, () => {});
  return result;
}
ipcMain.handle("syn:bootstrap", event => { trusted(event); return serializeNodes(bootstrap); });
ipcMain.handle("syn:delete-node", async (event, id: unknown) => {
  trusted(event);
  const nodeId = MachineNodeConfig.shape.nodeId.parse(id);
  return serializeNodes(async () => {
    const cached = await cachedNodes();
    const token = await localCredential(cached);
    if (!token) throw Error("需要本机内核的配对 Token");
    const client = new RemoteKernelClient(origin, { token, fetch: desktopFetch });
    await client.deleteNode(nodeId);
    const remaining = cached.filter(n => n.nodeId !== nodeId);
    await cacheNodes(remaining);
    rememberNodeOrigins(remaining);
  });
});
ipcMain.handle("syn:save", async (event, input) => {
  trusted(event);
  return serializeNodes(async () => {
    const nodes = MachineNodeConfig.array().parse(input);
    const token = await localCredential(nodes);
    if (!token) throw Error("需要本机内核的配对 Token");
    const client = new RemoteKernelClient(origin, { token, fetch: desktopFetch });
    try {
      await client.saveNodes(nodes.map(n => n.isLocal ? { ...n, token: "" } : n), { signal: AbortSignal.timeout(4500) });
    } catch { throw Error("无法保存到本机内核"); }
    await cacheNodes(nodes).catch(() => {});
    rememberNodeOrigins(nodes);
  });
});
function show() {
  if (quitting) return;
  if (!win || win.isDestroyed()) void openWindow().catch(() => logger.write("warn", "Main window unavailable"));
  else { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
}
ipcMain.handle("syn:notify", (event, title, body, target) => {
  trusted(event);
  if (typeof title !== "string" || !title.length || title.length > 256 || typeof body !== "string" || body.length > 4096)
    throw new Error("提醒内容长度无效");
  if (isSmokeStubMode) {
    recordSmokeSideEffect("notify", { title, bodyLength: body.length, threadId: target?.threadId });
    return;
  }
  if (!Notification.isSupported()) return;
  const notice = new Notification({ title, body });
  const destination = {nodeId:typeof target?.nodeId === "string" ? target.nodeId : undefined,
    threadId:typeof target?.threadId === "string" ? target.threadId : undefined};
  notice.on("click", async () => {
    if (quitting) return;
    if (!win || win.isDestroyed()) await openWindow();
    if (quitting || !win || win.isDestroyed()) return;
    show();
    if (destination.threadId && !win.webContents?.isDestroyed?.()) win.webContents.send("syn:notification-click", destination);
  });
  notice.show();
});
let trayThreads: TrayThread[] = [];
let trayUnknown = false;
let stopTrayFallback: (() => void) | undefined;
let trayMemory: TrayMemory = {};
let memoryReadAt = -Infinity;
let memoryReading = false;
let memoryTimer: ReturnType<typeof setInterval> | undefined;
function appMemory(rendererPid?: number) {
  try { return electronMemory(typeof app.getAppMetrics === "function" ? app.getAppMetrics() : [], { mainPid: process.pid, rendererPid }); }
  catch { return electronMemory([], { mainPid: process.pid, rendererPid }); }
}
ipcMain.handle("syn:app-memory", event => {
  trusted(event);
  return appMemory(event.sender.getOSProcessId?.());
});
let cachedMachineLabel: string | undefined;
function defaultLocalMachineLabel() {
  return cachedMachineLabel ?? (process.platform === "darwin" ? "Mac" : process.platform === "win32" || /microsoft/i.test(release()) ? "台式机 · WSL" : "本机");
}
async function resolveConfiguredNodes(): Promise<MachineNodeConfig[]> {
  return resolveConfiguredTrayNodes({
    origin,
    kernelPort,
    cachedNodes,
    localCredential,
    fetchFn: desktopFetch,
    defaultLocalLabel: defaultLocalMachineLabel,
    onLocalLabel: (label) => { cachedMachineLabel = label; },
  });
}
async function refreshTrayMemory() {
  if (!tray || memoryReading || Date.now() - memoryReadAt < 30000) return;
  memoryReadAt = Date.now(); memoryReading = true;
  try {
    const token = (await localCredential(await cachedNodes().catch(() => []))) ?? undefined;
    trayMemory = await fetchTrayMemoryMetrics({
      origin,
      machineLabel: defaultLocalMachineLabel(),
      prevMemory: trayMemory,
      token,
      fetchFn: desktopFetch,
    });
  } finally { memoryReading = false; if (!quitting) updateTray(); }
}
function ensureTrayFallback() {
  if ((win && !win.isDestroyed()) || !tray || quitting || stopTrayFallback) return;
  if (!trayThreads.length) {
    trayUnknown = true;
    updateTray();
  }
  stopTrayFallback = startTrayFallback({
    fetchSnapshot: () =>
      fetchAllNodesTrayThreads(
        resolveConfiguredNodes,
        (node) =>
          new RemoteKernelClient(node.baseUrl, {
            token: node.token || undefined,
            fetch: desktopFetch,
          }).snapshot(AbortSignal.timeout(8000)),
        Date.now(),
      ),
    onUpdate: (res) => { if (quitting) return; trayThreads = res.threads; trayUnknown = false; updateTray(); },
    onUnknown: () => { if (quitting) return; trayThreads = []; trayUnknown = true; updateTray(); },
    intervalMs: 10000,
  });
}
app.on("will-quit", () => { stopTrayFallback?.(); clearInterval(memoryTimer); });
async function releaseIdle() {
  if (quitting) return;
  if (win && !win.isDestroyed() && !win.webContents?.isDestroyed?.()) { win.webContents.send("syn:release-idle-memory"); return; }
  await releaseIdleAcrossNodes(resolveConfiguredNodes, async (node) => {
    const baseUrl = node.baseUrl.replace(/\/+$/, "");
    const response = await desktopFetch(`${baseUrl}/api/ops/memory/release-idle`, {
      method: "POST",
      headers: node.token ? { authorization: "Bearer " + node.token } : {},
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw Error(`释放空闲内存失败 (${node.label || node.nodeId})`);
  });
}
function updateTray() {
  if (!tray || quitting) return;
  const view = trayPresentation(trayThreads, trayUnknown);
  if (process.platform === "darwin") tray.setTitle?.(view.title);
  tray.setToolTip?.(view.tooltip);
  tray.setContextMenu(Menu.buildFromTemplate(trayMenu(trayThreads, {
    open: show, quit: () => app.quit(),
    spotlight: () => { void spotlight.toggle().catch(() => logger.write("warn", "Spotlight unavailable")); },
    mascot: () => { void mascot.toggle().catch(() => logger.write("warn", "Mascot unavailable")); }, mascotVisible: mascot.isEnabled(),
    release: () => { void releaseIdle().catch(() => logger.write("warn", "Idle release failed")); },
    locate: target => { void transferToMain(() => win, openWindow, target).catch(() => logger.write("warn", "Main window unavailable")); },
  }, { ...trayMemory, desktopBytes: appMemory().totalBytes }, trayUnknown)));
  void refreshTrayMemory();
}
ipcMain.handle("syn:tray-sync", (event, threads: unknown) => {
  trusted(event);
  if (quitting || !win || win.isDestroyed() || event.sender !== win.webContents) throw Error("Main window required");
  if (!Array.isArray(threads) || threads.length > 10000 || threads.some(t => !t || !["running", "approval", "error"].includes(t.status) || [t.nodeId, t.threadId, t.title].some(v => typeof v !== "string" || v.length > 512) || (t.machineLabel !== undefined && (typeof t.machineLabel !== "string" || t.machineLabel.length > 128)))) throw Error("Invalid tray state");
  stopTrayFallback?.(); stopTrayFallback = undefined;
  trayUnknown = false; trayThreads = threads; updateTray();
});
export { decodeImageData, decodeImagePayload, sanitizeImageFileName };
function imageFromData(raw: unknown) {
  const bytes = decodeImageData(raw);
  if (!("nativeImage" in electronNs)) throw Error("图片功能不可用");
  const image = electronNs.nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) throw Error("无效图片");
  const size = image.getSize();
  if (size.width * size.height > 40000000) throw Error("图片尺寸过大");
  return image;
}
const fileSaves = new FileSaves();
const saveOwners = new WeakSet<Electron.WebContents>();
ipcMain.handle("syn:file-save", async (event, name: string, size: number, sourcePath?: string) => {
  trusted(event);
  const sender = event.sender;
  const owner = sender.id;
  const options = { defaultPath: saveFileName(name) };
  const parent = BrowserWindow.fromWebContents(sender);
  const result = await (parent ? dialog.showSaveDialog(parent, options) : dialog.showSaveDialog(options));
  if (result.canceled || !result.filePath || sender.isDestroyed()) return null;
  if (sourcePath && existsSync(sourcePath) && existsSync(result.filePath) && realpathSync.native(result.filePath) === realpathSync.native(sourcePath))
    throw new Error("请选一个不同于原件的位置");
  const id = await fileSaves.start(owner, result.filePath, size);
  if (sender.isDestroyed()) { await fileSaves.cancel(owner, id); return null; }
  if (!saveOwners.has(sender)) {
    saveOwners.add(sender);
    const cleanup = () => { void fileSaves.cancelOwner(owner).catch((e) => console.warn("清理复制临时文件失败", e)); };
    sender.once("destroyed", cleanup);
    sender.on("render-process-gone", cleanup);
    sender.on("did-start-loading", cleanup);
  }
  return id;
});
ipcMain.handle("syn:file-write", (event, id, offset, chunk, sha256) => {
  trusted(event);
  return fileSaves.write(event.sender.id, id, offset, chunk, sha256);
});
ipcMain.handle("syn:file-finish", (event, id) => {
  trusted(event);
  return fileSaves.finish(event.sender.id, id);
});
ipcMain.handle("syn:file-cancel", (event, id) => {
  trusted(event);
  return fileSaves.cancel(event.sender.id, id);
});
ipcMain.handle("syn:copy-file", (event, targetPath) => {
  trusted(event);
  return copyLocalFile(validateLocalEntryPath(targetPath, true), electronNs.clipboard);
});
ipcMain.handle("syn:read-clipboard-files", (event) => {
  trusted(event);
  return readClipboardFiles(electronNs.clipboard);
});
ipcMain.handle("syn:stage-temp-file-copy", (event, opts: unknown) => {
  trusted(event);
  return stageTempFileCopy(opts as StageTempFileCopyOptions, electronNs.clipboard, (p) =>
    isSmokeStubMode ? (recordSmokeSideEffect("openFile", { path: p }), Promise.resolve("")) : shell.openPath(p),
  );
});
ipcMain.handle("syn:trash-local-item", async (event, localPath: unknown) => {
  trusted(event);
  try {
    const safePath = validateLocalEntryPath(localPath, true);
    if (isSmokeStubMode) { recordSmokeSideEffect("trashItem", { path: safePath }); return { ok: true }; }
    await shell.trashItem(safePath);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});
ipcMain.handle("syn:copy-image", (event, raw: unknown) => {
  trusted(event);
  if (!("clipboard" in electronNs) || typeof electronNs.clipboard.writeImage !== "function") throw Error("图片复制不可用");
  electronNs.clipboard.writeImage(imageFromData(raw));
});
ipcMain.handle("syn:save-image", async (event, raw: unknown, suggestedName?: unknown): Promise<SaveImageResult> => {
  trusted(event);
  const decoded = decodeImagePayload(raw);
  const defaultPath = sanitizeImageFileName(suggestedName, decoded.ext, decoded.filter.extensions);
  const parentWindow =
    typeof BrowserWindow?.fromWebContents === "function"
      ? (BrowserWindow.fromWebContents(event.sender) ?? undefined)
      : undefined;
  const saveOptions = { defaultPath, filters: [decoded.filter] };
  const result = parentWindow
    ? await dialog.showSaveDialog(parentWindow, saveOptions)
    : await dialog.showSaveDialog(saveOptions);
  if (result.canceled || !result.filePath) return { saved: false };
  await writeFile(result.filePath, decoded.bytes);
  return { saved: true, filePath: result.filePath };
});
ipcMain.handle("syn:oauth-relay-start", async (event, rawInput: unknown) => {
  trusted(event);
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) throw Error("Invalid OAuth relay request");
  const input = rawInput as Record<string, unknown>;
  const kind = input.kind === "mcp" ? "mcp" : input.kind === "terminal" ? "terminal" : "account";
  const nodes = await cachedNodes().catch(() => []);
  const { nodeOrigin, completePath } = validateOAuthRelayTarget({
    nodeBaseUrl: input.nodeBaseUrl,
    completePath: input.completePath,
    localOrigin: origin,
    configuredNodeUrls: nodes.flatMap((n) => [n.baseUrl, ...(n.alternateUrls ?? [])]),
  });
  let authToken = typeof input.authToken === "string" && input.authToken.trim() ? input.authToken.trim() : undefined;
  if (!authToken && nodeOrigin === origin) {
    authToken = (await localCredential(nodes)) ?? undefined;
  }
  const provider = typeof input.provider === "string" ? input.provider.trim() : undefined;
  const hostLabel = input.hostLabel === "localhost" || input.hostLabel === "127.0.0.1" ? input.hostLabel : undefined;
  const preferredPort = typeof input.preferredPort === "number" && Number.isInteger(input.preferredPort)
    ? input.preferredPort : kind === "account" && provider?.toLowerCase() === "codex" ? 1455 : undefined;
  const listenPort = typeof input.listenPort === "number" && Number.isInteger(input.listenPort) && input.listenPort >= 1 && input.listenPort <= 65535
    ? input.listenPort : undefined;
  const machineId = typeof input.machineId === "string" && input.machineId.trim() ? input.machineId.trim() : undefined;
  return await oauthRelay.start({
    kind, provider, hostLabel, preferredPort, listenPort, machineId,
    callbackPath: typeof input.callbackPath === "string" ? input.callbackPath : undefined,
    nodeBaseUrl: nodeOrigin, completePath, authToken,
    expectedState: typeof input.expectedState === "string" ? input.expectedState : undefined,
    relayToken: typeof input.relayToken === "string" ? input.relayToken : undefined,
    fetchImpl: desktopFetch,
  });
});
ipcMain.handle("syn:oauth-relay-bind", async (event, rawInput: unknown) => {
  trusted(event);
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) throw Error("Invalid OAuth relay bind");
  const input = rawInput as Record<string, unknown>;
  if (typeof input.relayId !== "string" || !input.relayId) throw Error("Missing relayId");
  let nodeBaseUrl: string | undefined;
  let completePath = input.completePath !== undefined ? validateOAuthRelayCompletePath(input.completePath) : undefined;
  if (input.nodeBaseUrl !== undefined) {
    const nodes = await cachedNodes().catch(() => []);
    const validated = validateOAuthRelayTarget({
      nodeBaseUrl: input.nodeBaseUrl,
      completePath: completePath ?? "/api/gateway/accounts/login/pending/complete",
      localOrigin: origin,
      configuredNodeUrls: nodes.flatMap((n) => [n.baseUrl, ...(n.alternateUrls ?? [])]),
    });
    nodeBaseUrl = validated.nodeOrigin;
    if (input.completePath !== undefined) completePath = validated.completePath;
  }
  return oauthRelay.bind(input.relayId, {
    ...(nodeBaseUrl ? { nodeBaseUrl } : {}),
    completePath,
    expectedState: typeof input.expectedState === "string" ? input.expectedState : undefined,
    relayToken: typeof input.relayToken === "string" ? input.relayToken : undefined,
    machineId: typeof input.machineId === "string" ? input.machineId : undefined,
  });
});
ipcMain.handle("syn:oauth-relay-wait", async (event, relayId: unknown) => {
  trusted(event);
  if (typeof relayId !== "string" || !relayId) throw Error("Missing relayId");
  return await oauthRelay.waitForResult(relayId);
});
ipcMain.handle("syn:oauth-relay-cancel", (event, relayId: unknown) => {
  trusted(event);
  if (typeof relayId !== "string" || !relayId) throw Error("Missing relayId");
  return oauthRelay.cancel(relayId);
});
ipcMain.handle("syn:open-external", async (event, raw:unknown) => {
  trusted(event);
  if (typeof raw !== "string") throw Error("Invalid URL");
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw Error("Invalid URL");
  if (isSmokeStubMode) {
    recordSmokeSideEffect("openExternal", { protocol: url.protocol, host: url.hostname, pathname: url.pathname });
    return;
  }
  await shell.openExternal(url.href);
});
export const LOCAL_WSL_UNC_RE = /^\\\\(?:wsl\.localhost|wsl\$)\\[\w.-]+(?:\\|$)/i;
function isAllowedWinDesktopPath(target: string): boolean {
  return /^[a-z]:\\[^:]*$/i.test(target) || LOCAL_WSL_UNC_RE.test(target);
}
export function validateLocalEntryPath(p: unknown, allowDirectory = false): string {
  const isWin = process.platform === "win32";
  const pathApi = isWin ? win32 : { isAbsolute, normalize };
  if (typeof p !== "string" || !pathApi.isAbsolute(p)) throw Error("需要本机绝对路径");
  const local = pathApi.normalize(p);
  if (!(isWin ? isAllowedWinDesktopPath(local) : !/^[\\/]{2}/.test(local)))
    throw Error(isWin ? "需要本机盘符或 WSL 路径" : "需要本机绝对路径");
  const st = statSync(local, { throwIfNoEntry: false });
  if (!st || (!st.isFile() && !(allowDirectory && st.isDirectory())))
    throw Error(allowDirectory ? "文件或目录不存在" : "文件不存在");
  const real = realpathSync.native(local);
  if (!(isWin ? isAllowedWinDesktopPath(real) : !/^[\\/]{2}/.test(real))) throw Error("需要本机绝对路径");
  return local;
}
export function validateShowItemInFolderPath(p: unknown): string {
  return validateLocalEntryPath(p, false);
}

export function validateOpenFilePath(p: unknown): string {
  const local = validateShowItemInFolderPath(p);
  const target = realpathSync.native(local);
  const allowedTarget = process.platform === "win32" ? isAllowedWinDesktopPath(target) : !/^[\\/]{2}/.test(target);
  if (!isSystemOpenSafePath(local) || !isSystemOpenSafePath(target) || !allowedTarget)
    throw Error("不支持用系统应用打开此文件");
  return target;
}

ipcMain.handle("syn:show-item-in-folder", (event, p) => {
  trusted(event);
  const safePath = validateShowItemInFolderPath(p);
  if (isSmokeStubMode) {
    recordSmokeSideEffect("showItemInFolder", { path: safePath });
    return;
  }
  shell.showItemInFolder(safePath);
});
ipcMain.handle("syn:open-file", async (event, p) => {
  trusted(event);
  const safePath = validateOpenFilePath(p);
  if (isSmokeStubMode) {
    recordSmokeSideEffect("openFile", { path: safePath });
    return;
  }
  const error = await shell.openPath(safePath);
  if (error) throw Error(error);
});
ipcMain.handle("syn:open-path", async (event, p) => {
  trusted(event);
  const isWin = process.platform === "win32";
  const pathApi = isWin ? win32 : { isAbsolute, normalize };
  if (typeof p !== "string" || !pathApi.isAbsolute(p)) throw new Error("请选择本机目录");
  p = pathApi.normalize(p);
  const localWslShare = isWin && LOCAL_WSL_UNC_RE.test(p);
  const onTccSlow = (hint: { path?: string; message: string }) => {
    if (!event.sender?.isDestroyed?.()) event.sender?.send?.("syn:tcc-slow-hint", hint);
  };
  return runWithMacTccGuard({
    targetPath: p,
    onSlowHint: onTccSlow,
    run: async () => {
      if ((!localWslShare && /^[\\/]{2}/.test(p)) || !statSync(p, { throwIfNoEntry: false })?.isDirectory())
        throw new Error("请选择本机目录");
      if (isSmokeStubMode) {
        recordSmokeSideEffect("openPath", { path: p });
        return;
      }
      const error = await shell.openPath(p);
      if (error) throw new Error("无法打开目录");
    },
  });
});
ipcMain.handle("syn:directory", async (event, defaultPath?: unknown) => {
  trusted(event);
  let safeDefault: string | undefined;
  if (typeof defaultPath === "string" && defaultPath.trim()) {
    const isWin = process.platform === "win32";
    const candidate = (isWin ? win32.normalize : normalize)(defaultPath.trim());
    if (isWin && LOCAL_WSL_UNC_RE.test(candidate)) {
      let cur = candidate;
      while (cur) {
        if (statSync(cur, { throwIfNoEntry: false })?.isDirectory()) { safeDefault = cur; break; }
        const parent = win32.dirname(cur);
        if (!parent || parent === cur || !LOCAL_WSL_UNC_RE.test(parent)) break;
        cur = parent;
      }
    } else if ((isWin ? win32.isAbsolute : isAbsolute)(candidate) && statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) {
      safeDefault = candidate;
    }
  }
  const result = await runWithMacTccGuard({
    alwaysArmOnDarwin: true,
    targetPath: safeDefault,
    onSlowHint: (hint) => {
      if (!event.sender?.isDestroyed?.()) event.sender?.send?.("syn:tcc-slow-hint", hint);
    },
    run: () =>
      dialog.showOpenDialog(win!, {
        properties: ["openDirectory"],
        ...(safeDefault ? { defaultPath: safeDefault } : {}),
      }),
  });
  return result.canceled ? null : result.filePaths[0] ?? null;
});
let triggerSafeModeRecovery: ((errorDetail: string) => Promise<{ ok: boolean }>) | undefined;
function openWindow(): Promise<void> {
  if (mainOpening) return mainOpening;
  mainOpening = createMainWindow().finally(() => { mainOpening = undefined; });
  return mainOpening;
}
async function createMainWindow() {
  const { currentAsarPath, currentInstallDir, bootReport } = resolveBootContext({
    dataDir,
    isPackaged: app.isPackaged,
    resourcesPath: (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
    execPath: typeof process.execPath === "string" ? process.execPath : undefined,
    argv: Array.isArray(process.argv) ? process.argv : [],
    env: process.env,
    existingReport: currentBootReport,
  });
  currentBootReport = bootReport;
  win = createMainBrowserWindow({
    dataDir,
    defaultPreloadScript: join(__dirname, "preload.cjs"),
    safeMode: currentBootReport.safeMode,
    platform: process.platform,
    trustedWindows,
    mascot,
  });
  const rendererGoneGuard = attachRendererGoneGuard(win, { logger, onLimitReached: (detail) => { void triggerSafeModeRecovery?.(detail).catch((err) => logger.write("warn", `Safe Mode recovery failed: ${String(err)}`)); } });
  win.on("closed", () => { win = null; sleepBlocker.release(); rendererGoneGuard.dispose(); triggerSafeModeRecovery = undefined; if (!quitting) ensureTrayFallback(); });
  triggerSafeModeRecovery = await loadMainWindowContent({
    window: win,
    dataDir,
    currentAsarPath,
    currentInstallDir,
    isPackaged: app.isPackaged,
    devServerUrl: process.env.VITE_DEV_SERVER_URL,
    rendererHtmlPath: join(__dirname, "../renderer/index.html"),
    appVersion: typeof app.getVersion === "function" ? app.getVersion() : undefined,
    isQuitting: () => quitting,
    getBootReport: () => currentBootReport,
    setBootReport: (report) => { currentBootReport = report; },
    logger,
    onDidFinishLoad: flushPendingDeepLinks,
  });
}
const pendingDeepLinks: string[] = [];
function flushPendingDeepLinks() {
  if (!win || win.isDestroyed?.() || win.webContents?.isLoadingMainFrame?.()) return;
  while (pendingDeepLinks.length > 0) {
    const next = pendingDeepLinks.shift()!;
    win.webContents?.send?.("syn:deep-link", next);
  }
}
function handleIncomingDeepLink(raw: unknown) {
  const safeUrl = sanitizeSynDeepLink(raw);
  if (!safeUrl) return;
  pendingDeepLinks.push(safeUrl);
  if (app.isReady?.()) {
    show();
    flushPendingDeepLinks();
  }
}
for (const arg of Array.isArray(process.argv) ? process.argv.slice(1) : []) {
  const safeUrl = sanitizeSynDeepLink(arg);
  if (safeUrl) pendingDeepLinks.push(safeUrl);
}
let servicesStopped = false;
const hasSingleInstanceLock =
  typeof app.requestSingleInstanceLock === "function" ? app.requestSingleInstanceLock() : true;
if (!hasSingleInstanceLock) {
  servicesStopped = true;
  app.quit();
}
try {
  if (!isSmokeStubMode && hasSingleInstanceLock && typeof app.setAsDefaultProtocolClient === "function") {
    app.setAsDefaultProtocolClient("syn");
  }
} catch {}
app.on?.("open-url", (event, url) => {
  event?.preventDefault?.();
  handleIncomingDeepLink(url);
});
app.on?.("second-instance", (_event, argv) => {
  const linkArg = Array.isArray(argv) ? argv.find((a) => sanitizeSynDeepLink(a)) : undefined;
  if (linkArg) {
    handleIncomingDeepLink(linkArg);
  } else if (app.isReady?.()) {
    show();
  }
});
ipcMain.on("syn:titlebar-theme", (event, light: unknown) => {
  try { trusted(event); } catch { return; }
  if (process.platform === "win32" && !quitting && win && !win.isDestroyed() && typeof win.setTitleBarOverlay === "function") {
    try { win.setTitleBarOverlay({ color: "#00000000", symbolColor: light ? "#52525b" : "#a1a1aa", height: 40 }); } catch {}
  }
});
ipcMain.handle("syn:safe-mode-status", (event) => {
  trusted(event);
  return currentBootReport;
});
ipcMain.handle("syn:safe-mode-rollback", (event, rawOpts?: unknown) => {
  trusted(event);
  // MF-3: Strictly restrict Safe Mode rollback IPC to Safe Mode sessions; never accept arbitrary installDir from renderer.
  if (!currentBootReport?.safeMode) {
    throw Error("仅允许在安全恢复模式下执行此操作；常规模式请通过内核落槌能力回退");
  }
  const opts = rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts) ? (rawOpts as Record<string, unknown>) : {};
  const backupId = typeof opts.backupId === "string" && opts.backupId.trim() ? opts.backupId.trim() : undefined;
  const installDir = currentBootReport.installDir ?? readDesktopUpgradeState(dataDir).installDir ?? undefined;
  const outcome = executeSafeModeRollback({
    dataDir,
    installDir,
    backupId,
    currentPid: process.pid,
    selfExecPath: typeof process.execPath === "string" ? process.execPath : undefined,
  });
  if (outcome.ok) {
    currentBootReport = { ...currentBootReport, upgradeState: readDesktopUpgradeState(dataDir, { installDir }) };
    logger.write("info", `Safe Mode rollback restored desktop version ${outcome.restoredVersion}`);
    return outcome;
  }
  // B2: On Windows, if Safe Mode holds locks on its own running exe/asar, hand off to built-in powershell.exe
  // running desktop-recovery.ps1 (completely outside installDir, zero syn-v2.exe self-lock, zero force kill).
  if (process.platform === "win32" && canUseDetachedSelfRecovery(outcome)) {
    try {
      const plan = prepareDetachedSafeModeRecovery({
        dataDir,
        installDir,
        waitPid: process.pid,
        relaunch: true,
        platform: "win32",
      });
      const child = spawnDetached(plan.executable, plan.args, {
        cwd: tmpdir(),
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      logger.write("info", `Safe Mode rollback handed off to detached Windows recovery script (waitPid=${process.pid})`);
      setTimeout(() => {
        if (typeof app.quit === "function") app.quit();
      }, 300);
      return {
        ok: true,
        mode: "detached_handoff" as const,
        restoredVersion: currentBootReport.rollbackTargetVersion ?? "previous",
        backupId: currentBootReport.rollbackBackupId ?? "",
        installDir: installDir ?? "",
        exeSha256: "",
        asarSha256: "",
        message: "已交由 Windows 独立恢复脚本接管：当前恢复窗即将正常退出，待文件占用释放后自动成对回退并重启 Syn。",
      };
    } catch (handoffErr) {
      logger.write("warn", `Detached Safe Mode recovery handoff failed: ${String(handoffErr)}`);
    }
  }
  logger.write("warn", `Safe Mode rollback blocked/failed (${outcome.code}): ${outcome.message}`);
  return outcome;
});
ipcMain.handle("syn:safe-mode-relaunch", (event) => {
  trusted(event);
  if (!currentBootReport?.safeMode) {
    throw Error("仅允许在安全恢复模式下触发安全重启");
  }
  resetBootGuard(dataDir);
  if (typeof app.relaunch === "function") app.relaunch();
  if (typeof app.exit === "function") app.exit(0);
  return { ok: true };
});
ipcMain.handle("syn:enter-safe-mode", async (event) => {
  trusted(event);
  if (triggerSafeModeRecovery) {
    return triggerSafeModeRecovery("前端启动看门狗 10 秒超时触发安全模式");
  }
  if (typeof app.relaunch === "function") app.relaunch({ args: ["--safe-mode"] });
  if (typeof app.exit === "function") app.exit(0);
  return { ok: true };
});
ipcMain.handle("syn:desktop-upgrade-status", (event, installDirInput?: unknown) => {
  trusted(event);
  const explicitInstallDir =
    typeof installDirInput === "string" && installDirInput.trim() ? installDirInput.trim() : undefined;
  const hintInstallDir = explicitInstallDir ?? currentBootReport?.installDir ?? undefined;
  const state = readDesktopUpgradeState(dataDir, { installDir: hintInstallDir });
  const targetInstallDir = hintInstallDir ?? state.installDir ?? undefined;
  // MF-3: Never hide the running desktop's own desktop-instance.lock when reporting normal-mode D2 status.
  const lockReport = targetInstallDir
    ? detectDesktopFileLocks(targetInstallDir, {
        dataDir,
        exeRelPath: state.exeRelPath ?? undefined,
        asarRelPath: state.asarRelPath ?? undefined,
      })
    : null;
  const updaterRunning = isDesktopUpdaterRunning(dataDir, targetInstallDir, state.asarRelPath, logger);
  const failedDeltaBackupId = process.platform === "win32" ? readFailedDeltaBackupId(dataDir) : undefined;
  return { state, lockReport, updaterRunning, safeMode: currentBootReport, ...(failedDeltaBackupId && { failedDeltaBackupId }) };
});
registerWinUpdaterHandoffIpc({ ipcMain, trusted, dataDir, getInstallDir: () => currentBootReport?.installDir, appQuit: () => app.quit() });
registerBrowserIpcHandlers({ ipcMain, trusted, getMainWindow: () => win, dataDir, origin });
app.whenReady().then(async () => {
  if (!hasSingleInstanceLock || quitting) return;
  try {
    const currentAppVersion = typeof app.getVersion === "function" ? app.getVersion() : "";
    if (currentAppVersion) {
      const userDataDir = (() => {
        try {
          return typeof app.getPath === "function" ? app.getPath("userData") : undefined;
        } catch {
          return undefined;
        }
      })();
      const sessionApi = "session" in electronNs ? electronNs.session : undefined;
      const cacheResult = await clearDesktopCachesOnUpgrade({
        dataDir,
        currentVersion: currentAppVersion,
        userDataDir,
        clearSessionCache:
          sessionApi?.defaultSession && typeof sessionApi.defaultSession.clearCache === "function"
            ? () => sessionApi.defaultSession.clearCache()
            : undefined,
        logger,
      });
      if (cacheResult.cleared) {
        logger.write(
          "info",
          `Cleared desktop caches on ${cacheResult.reason} (${cacheResult.previousVersion ?? "none"} -> ${cacheResult.currentVersion})`,
        );
      }
    }
  } catch (err) {
    logger.write("warn", `Upgrade cache cleanup skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
  const { currentAsarPath: packagedAsar, currentInstallDir: installDir, bootReport } = resolveBootContext({
    dataDir,
    isPackaged: app.isPackaged,
    resourcesPath: (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
    execPath: typeof process.execPath === "string" ? process.execPath : undefined,
    argv: Array.isArray(process.argv) ? process.argv : [],
    env: process.env,
    existingReport: null,
  });
  void packagedAsar;
  try {
    if (typeof process.pid === "number" && Number.isSafeInteger(process.pid) && process.pid > 0) {
      acquireDesktopInstanceLock(dataDir, { pid: process.pid, installDir });
      instanceLockHeld = true;
    }
  } catch {}
  currentBootReport = bootReport;
  if (currentBootReport.safeMode) {
    logger.write("warn", `Starting desktop in Safe Mode (${currentBootReport.reason ?? "unknown"}): ${currentBootReport.detail}`);
    show();
    app.on("activate", show);
    return;
  }
  await services.ensureServices();
  if (quitting) return;
  if (process.platform === "win32" || process.platform === "darwin") {
    tray = new Tray(resolveDesktopTrayIcon(process.platform, join(__dirname, "../../build")));
    updateTray();
    tray.on("click", show);
    ensureTrayFallback();
    memoryTimer = setInterval(updateTray, 30000);
  }
  try {
    cleanupStaleRemoteTempCopies();
  } catch (err) {
    logger.write("warn", `Stale remote copy cleanup skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const token = await localCredential(await cachedNodes().catch(() => []));
    const response = await desktopFetch(origin + "/api/settings", { headers: token ? { authorization: "Bearer " + token } : {}, signal: AbortSignal.timeout(2000) });
    const settings = response.ok ? await response.json() : {};
    spotlightShortcut.configure(settings.spotlightEnabled !== false, typeof settings.spotlightShortcut === "string" ? settings.spotlightShortcut : undefined);
  } catch { spotlightShortcut.configure(true); }
  show(); void mascot.start().catch(() => logger.write("warn", "Mascot start failed"));
  app.on("activate", show);
});
app.on("before-quit", event => {
  if (servicesStopped) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  mainSentry.configure({ enabled: false });
  oauthRelay.closeAll();
  stopTrayFallback?.(); stopTrayFallback = undefined; clearInterval(memoryTimer);
  logger.write("info", "Desktop quitting");
  void Promise.race([services.stopAll(), delay(6000)]).finally(() => {
    servicesStopped = true;
    app.quit();
  });
});
const gpuCrashGuard = installGpuCrashRecovery({ app, logger, getWindow: () => win });
const windowsStdinGuard = installWindowsStdinShutdownGuard({
  logger,
  onRequestQuit: () => app.quit?.(),
});
app.on("will-quit", () => {
  try {
    cleanupStaleRemoteTempCopies();
  } catch (err) {
    logger.write("warn", `Remote copy exit cleanup skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
  mascot.dispose(); gpuCrashGuard.dispose();
  windowsStdinGuard.dispose();
  if (instanceLockHeld) {
    releaseDesktopInstanceLock(dataDir, process.pid);
    instanceLockHeld = false;
  }
  stopCrashHandlers();
});
app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && !services.shouldKeepAliveOnClose()) app.quit();
});
