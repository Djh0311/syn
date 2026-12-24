import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { checkBrowserUrlPolicy, sanitizeSnapshotText } from "../../shared/browserBlacklist";
import {
  BROWSER_SPACES_MAX_COUNT, BrowserBoundsSchema, BrowserCookieImportRequestSchema,
  BrowserInspectRequestSchema, DEFAULT_BROWSER_SPACES, buildBrowserSpacePartition,
  type BrowserActResult, type BrowserBounds, type BrowserControlMode,
  type BrowserCookieImportRequest, type BrowserCookieImportResult,
  type BrowserHumanRequiredReason, type BrowserInspectRequest, type BrowserInspectResult,
  type BrowserPanelState, type BrowserSpace, type BrowserSpaceActivity,
} from "../../shared/contracts/browser";
import {
  attachWebContentsCrashRecovery, createBoundedRecoveryLimiter,
  type BoundedRecoveryLimiter, type GuardLogger,
} from "../stabilityGuards";
import { BrowserCdpDriver, configureBrowserOcclusionSwitches } from "./cdpDriver";
import { BrowserDomBrain, probeDomSecurityBlock } from "./domBrain";
import { BrowserWsClient } from "./browserWsClient";
import { importCookiesForSpace, startCookieBridgeServer, type CookieBridgeServerHandle, type CookieSessionAdapter } from "./cookieImporter";
import { BrowserTaskScheduler, type SpaceRuntimeSnapshot } from "./taskScheduler";
import type { BrowserDriverWebContentsLike, BrowserWarmSurfaceResult, IBrowserCdpDriver, IBrowserDomBrain } from "./browserTypes";
import { DEFAULT_BROWSER_HOME_URL, isBlankOrEmptyUrl, migratePersistedSpacesHomeUrl, resolveEffectiveDefaultHomeUrl, resolveInitialViewTargetUrl, resolveSyncedSpaceUrl, resolveVisibleSpaceUrl } from "./browserHomeUrl";

export { configureBrowserOcclusionSwitches, DEFAULT_BROWSER_HOME_URL };

export interface BrowserWebContentsAdapter extends BrowserDriverWebContentsLike {}
export interface BrowserViewAdapter {
  webContents: BrowserWebContentsAdapter;
  setBounds(bounds: BrowserBounds): void;
  setVisible(visible: boolean): void;
}
export interface HostWindowAdapter {
  isDestroyed?: () => boolean;
  isMinimized?: () => boolean;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  webContents?: { isDestroyed?: () => boolean; send?: (channel: string, ...args: unknown[]) => void };
  contentView?: { addChildView(view: unknown, index?: number): void; removeChildView(view: unknown): void };
}
export interface BrowserManagerOptions {
  dataDir?: string;
  origin?: string;
  defaultHomeUrl?: string;
  extensionDir?: string;
  logger?: GuardLogger;
  crashRecoveryMaxAttempts?: number;
  crashRecoveryWindowMs?: number;
  crashRecoveryNow?: () => number;
  getMainWindow?: () => HostWindowAdapter | null | undefined;
  createView?: (space: BrowserSpace) => Promise<BrowserViewAdapter> | BrowserViewAdapter;
  clearPartitionStorage?: (partition: string) => Promise<void>;
  getSessionCookies?: (spaceId: string) => Promise<CookieSessionAdapter>;
  onStateChange?: (state: BrowserPanelState) => void;
  onRequestExitFullscreen?: () => void;
  cdpDriver?: IBrowserCdpDriver;
  domBrain?: IBrowserDomBrain;
}

const defaultBrowserLogger: GuardLogger = {
  write: (level, message) => {
    if (level === "error") console.error(message);
    else if (level === "warn") console.warn(message);
    else console.info(message);
  },
};

const RESTORE_LOAD_TIMEOUT_MS = 10_000;
const INSPECT_SNAPSHOT_TIMEOUT_MS = 15_000;
const SECURITY_LOCK_REASONS = new Set<string>([
  "captcha", "two_factor", "payment_blocked", "password_domain_blocked",
  "forbidden_protocol", "file_picker_required", "cross_origin_frame",
]);
const VALID_HUMAN_REASONS = new Set<BrowserHumanRequiredReason>([
  "captcha", "two_factor", "payment_blocked", "password_domain_blocked",
  "human_takeover", "forbidden_protocol", "file_picker_required", "cross_origin_frame",
]);

const nowIso = (): string => new Date().toISOString();
const roundBounds = (b: BrowserBounds): BrowserBounds => ({
  x: Math.round(b.x), y: Math.round(b.y), width: Math.max(0, Math.round(b.width)), height: Math.max(0, Math.round(b.height)),
});
const normalizeHumanReason = (r: string): BrowserHumanRequiredReason =>
  VALID_HUMAN_REASONS.has(r as BrowserHumanRequiredReason) ? (r as BrowserHumanRequiredReason) : "human_takeover";

function defaultSpaces(homeUrl = DEFAULT_BROWSER_HOME_URL): BrowserSpace[] {
  const ts = nowIso();
  return DEFAULT_BROWSER_SPACES.map((s) => ({
    spaceId: s.spaceId, name: s.name, partition: buildBrowserSpacePartition(s.spaceId),
    createdAt: ts, updatedAt: ts, currentUrl: homeUrl, title: s.name, isDefault: true,
  }));
}

function createInitialRuntime(): SpaceRuntimeSnapshot {
  return {
    controlMode: "ai", humanRequired: null, loading: false,
    activity: { status: "idle", updatedAt: nowIso() },
    controlEpoch: 0, sessionEpoch: 0, surfaceReady: false, navSeq: 0, runningTasks: 0, mutatingSessionCount: 0,
  };
}

function resolveCookieExtensionDir(explicitDir?: string): string | undefined {
  if (explicitDir !== undefined) {
    const trimmed = explicitDir.trim();
    if (!trimmed) return undefined;
    const resolved = resolve(trimmed);
    try { return existsSync(resolved) && statSync(resolved).isDirectory() ? resolved : undefined; }
    catch { return undefined; }
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const currentDir = typeof __dirname === "string" ? __dirname : undefined;
  const candidates = [
    join(process.cwd(), "extras", "syn-cookie-bridge-extension"),
    ...(currentDir ? [resolve(currentDir, "..", "..", "extras", "syn-cookie-bridge-extension"), resolve(currentDir, "..", "..", "..", "extras", "syn-cookie-bridge-extension")] : []),
    ...(resourcesPath ? [join(resourcesPath, "extras", "syn-cookie-bridge-extension"), join(resourcesPath, "app.asar.unpacked", "extras", "syn-cookie-bridge-extension"), join(resourcesPath, "syn-cookie-bridge-extension")] : []),
  ];
  for (const candidate of candidates) {
    try { if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate; }
    catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") defaultBrowserLogger.write("warn", `[browser] probe extension dir skipped: ${candidate}`);
    }
  }
  return undefined;
}

export class BrowserEngineManager {
  private readonly dataDir: string;
  private readonly spacesFilePath: string;
  private readonly logger: GuardLogger;
  private readonly cdpDriver: IBrowserCdpDriver;
  private readonly domBrain: IBrowserDomBrain;
  private readonly scheduler: BrowserTaskScheduler;
  private readonly views = new Map<string, BrowserViewAdapter>();
  private readonly creatingViews = new Map<string, Promise<BrowserViewAdapter>>();
  private readonly spaceRuntime = new Map<string, SpaceRuntimeSnapshot>();
  private readonly spaceAbortControllers = new Map<string, Set<AbortController>>();
  private readonly viewCrashLimiters = new Map<string, BoundedRecoveryLimiter>();
  private readonly viewCrashGuards = new Map<string, { dispose: () => void }>();
  private readonly recoveringSpaces = new Set<string>();
  private readonly explicitBlankSpaces = new Set<string>();
  private readonly securedPartitions = new Set<string>();
  private readonly pendingWindowOpenLoads = new Map<string, Promise<void>>();
  private readonly trackedWindows = new WeakSet<object>();
  private warmPaintQueue: Promise<unknown> = Promise.resolve();
  private persistQueue: Promise<void> = Promise.resolve();
  private persistDirty = false;
  private persistInFlight: Promise<void> | null = null;
  private spacesLoadedPromise: Promise<void> | null = null;
  private bridgeServerPromise: Promise<CookieBridgeServerHandle> | null = null;
  private disposed = false;
  private spaces: BrowserSpace[];
  private activeSpaceId: string = DEFAULT_BROWSER_SPACES[0].spaceId;
  private bounds: BrowserBounds | null = null;
  private attached = false;
  private attachedHostWindow: HostWindowAdapter | null = null;
  private overlayHidden = false;
  private mountSeq = 0;
  private stateSeq = 0;
  private snapshotDataUrl: string | null = null;
  private bridgeServer: CookieBridgeServerHandle | null = null;
  private wsClient: BrowserWsClient | null = null;
  private connectedRelay = false;

  constructor(private readonly opts: BrowserManagerOptions = {}) {
    this.dataDir = opts.dataDir || join(homedir(), ".syn-v2");
    this.spacesFilePath = join(this.dataDir, "browser", "spaces.json");
    this.logger = opts.logger ?? defaultBrowserLogger;
    this.cdpDriver = opts.cdpDriver ?? new BrowserCdpDriver();
    this.domBrain = opts.domBrain ?? new BrowserDomBrain();
    this.spaces = defaultSpaces(this.getDefaultHomeUrl());
    for (const sp of this.spaces) this.spaceRuntime.set(sp.spaceId, createInitialRuntime());
    // R2-8: Immediately freeze the owning space if a delayed Page.fileChooserOpened event fires.
    this.cdpDriver.setFileChooserHandler?.((sid) => {
      void this.applyHumanLock(sid, "file_picker_required", "页面触发本地文件选择框，需人工在面板接管操作").then(() => this.emitState());
    });
    this.scheduler = new BrowserTaskScheduler({
      cdpDriver: this.cdpDriver, domBrain: this.domBrain,
      ensureSpacesLoaded: () => this.ensureSpacesLoaded(),
      getActiveSpaceId: () => this.activeSpaceId,
      getClientId: () => this.wsClient?.getClientId(),
      resolveSpace: (spaceId) => this.tryResolveSpace(spaceId),
      getSpaceRuntime: (spaceId) => this.spaceRuntime.get(spaceId),
      getSpaceSummary: (spaceId) => this.getSpaceSummary(spaceId),
      getWebContentsIfExists: (spaceId) => { const v = this.views.get(spaceId); return this.isViewAlive(v) ? v.webContents : undefined; },
      getOrCreateWebContents: async (spaceId, viewOpts) => (await this.getOrCreateView(spaceId, viewOpts)).webContents,
      setSpaceActivity: (spaceId, activity) => this.setSpaceActivity(spaceId, activity),
      setSpaceTaskRunning: (spaceId, running) => this.setSpaceTaskRunning(spaceId, running),
      registerSpaceAbortController: (spaceId, ctrl) => this.registerSpaceAbortController(spaceId, ctrl),
      applyHumanLock: (spaceId, reason, detail) => this.applyHumanLock(spaceId, reason, detail),
      formatHumanRequiredDetail: (spaceId, detail) => this.formatHumanRequiredDetail(spaceId, detail),
      ensureWarmSurface: (spaceId) => this.ensureWarmSurface(spaceId),
      getNavSeq: (spaceId) => this.getOrInitRuntime(spaceId).navSeq,
      waitForLoadQuiet: (spaceId, timeoutMs) => this.waitForLoadQuiet(spaceId, timeoutMs),
      probeSecurityBlock: (wc) => probeDomSecurityBlock(wc),
      syncSpaceMetadata: (spaceId) => {
        const view = this.views.get(spaceId);
        if (this.isViewAlive(view)) this.syncSpaceMetadata(spaceId, view.webContents.getURL(), view.webContents.getTitle());
      },
      inspectSpaceForAct: (spaceId, inspectOpts) => this.inspectSpaceInternal(spaceId, inspectOpts),
      emitState: () => { this.emitState(); },
    });
  }

  private warnErr(label: string, err: unknown): void {
    this.logger.write("warn", `[browser] ${label}: ${err instanceof Error ? err.message : String(err)}`);
  }

  private getDefaultHomeUrl(): string {
    return resolveEffectiveDefaultHomeUrl(this.opts.defaultHomeUrl, process.env.SYN_BROWSER_DEFAULT_HOME_URL);
  }

  private getOrInitRuntime(spaceId: string): SpaceRuntimeSnapshot {
    let rt = this.spaceRuntime.get(spaceId);
    if (!rt) { rt = createInitialRuntime(); this.spaceRuntime.set(spaceId, rt); }
    return rt;
  }

  private setSpaceActivity(spaceId: string, activity: BrowserSpaceActivity): void {
    const rt = this.getOrInitRuntime(spaceId);
    const prev = rt.activity;
    const changed = prev.status !== activity.status || prev.stepIndex !== activity.stepIndex ||
      prev.totalSteps !== activity.totalSteps || prev.summary !== activity.summary;
    rt.activity = activity;
    if (changed) this.emitState();
  }

  private tryResolveSpace(spaceId?: string): { ok: true; space: BrowserSpace; runtime: SpaceRuntimeSnapshot } | { ok: false; error: string } {
    if (spaceId === undefined) {
      const active = this.getActiveSpace();
      return { ok: true, space: active, runtime: this.getOrInitRuntime(active.spaceId) };
    }
    const found = this.spaces.find((s) => s.spaceId === spaceId);
    return found ? { ok: true, space: found, runtime: this.getOrInitRuntime(found.spaceId) } : { ok: false, error: `UNKNOWN_SPACE: 工作区不存在 (${spaceId})` };
  }

  resolveSpace(spaceId?: string): BrowserSpace {
    const resolved = this.tryResolveSpace(spaceId);
    if (!resolved.ok) throw new Error(resolved.error);
    return resolved.space;
  }

  private getSpaceSummary(spaceId?: string): { spaceId: string; url: string; title: string; controlMode: BrowserControlMode } {
    const resolved = this.tryResolveSpace(spaceId);
    const space = resolved.ok ? resolved.space : this.getActiveSpace();
    const rt = this.getOrInitRuntime(space.spaceId);
    const view = this.views.get(space.spaceId);
    const wc = this.isViewAlive(view) ? view.webContents : undefined;
    const url = resolveVisibleSpaceUrl(wc?.getURL(), space.currentUrl, this.getDefaultHomeUrl(), this.explicitBlankSpaces.has(space.spaceId));
    const title = sanitizeSnapshotText(wc ? wc.getTitle() || space.title || space.name : space.title || space.name, 300);
    return { spaceId: space.spaceId, url, title, controlMode: rt.controlMode };
  }

  private formatHumanRequiredDetail(spaceId: string, rawDetail: string): string {
    const space = this.spaces.find((s) => s.spaceId === spaceId);
    const clean = sanitizeSnapshotText(rawDetail || "已切换为人工接管模式", 260);
    if (clean.includes("请本轮停止对该 Space 的一切重试")) return clean;
    return `Space「${space?.name ?? spaceId}(${spaceId})」当前由人工接管（${clean}）。请本轮停止对该 Space 的一切重试并告知用户进展；其他未被接管的 Space 可继续操作。`;
  }

  private registerSpaceAbortController(spaceId: string, controller: AbortController): () => void {
    let set = this.spaceAbortControllers.get(spaceId);
    if (!set) { set = new Set<AbortController>(); this.spaceAbortControllers.set(spaceId, set); }
    set.add(controller);
    return () => { set?.delete(controller); if (set && set.size === 0) this.spaceAbortControllers.delete(spaceId); };
  }

  private abortSpaceTasks(spaceId: string, reason: string): void {
    const set = this.spaceAbortControllers.get(spaceId);
    if (!set) return;
    for (const ctrl of [...set]) if (!ctrl.signal.aborted) ctrl.abort(new Error(reason));
  }

  private freezeSpaceSync(spaceId: string, abortReason: string, hrReason: string, detail: string, summary: string): SpaceRuntimeSnapshot {
    const rt = this.getOrInitRuntime(spaceId);
    rt.controlEpoch += 1;
    rt.sessionEpoch += 1;
    rt.controlMode = "human";
    rt.humanRequired = { reason: hrReason, detail };
    rt.activity = { status: "paused", summary, updatedAt: nowIso() };
    this.abortSpaceTasks(spaceId, abortReason);
    if (spaceId === this.activeSpaceId) this.snapshotDataUrl = null;
    return rt;
  }

  private setSpaceTaskRunning(spaceId: string, running: boolean): void {
    const rt = this.getOrInitRuntime(spaceId);
    rt.runningTasks = Math.max(0, rt.runningTasks + (running ? 1 : -1));
    const view = this.views.get(spaceId);
    if (this.isViewAlive(view)) view.webContents.setBackgroundThrottling?.(rt.runningTasks === 0);
    this.emitState();
  }

  private getSpaceCrashLimiter(spaceId: string): BoundedRecoveryLimiter {
    let limiter = this.viewCrashLimiters.get(spaceId);
    if (!limiter) {
      limiter = createBoundedRecoveryLimiter({
        maxAttempts: this.opts.crashRecoveryMaxAttempts, windowMs: this.opts.crashRecoveryWindowMs, now: this.opts.crashRecoveryNow,
      });
      this.viewCrashLimiters.set(spaceId, limiter);
    }
    return limiter;
  }

  private disposeSpaceCrashGuard(spaceId: string): void {
    const existing = this.viewCrashGuards.get(spaceId);
    if (existing) { existing.dispose(); this.viewCrashGuards.delete(spaceId); }
  }

  private async recoverCrashedView(spaceId: string, crashedView: BrowserViewAdapter): Promise<void> {
    if (this.disposed || this.recoveringSpaces.has(spaceId) || this.views.get(spaceId) !== crashedView) return;
    this.recoveringSpaces.add(spaceId);
    try {
      const rt = this.getOrInitRuntime(spaceId);
      rt.controlEpoch += 1; rt.sessionEpoch += 1; rt.surfaceReady = false; rt.loading = false;
      this.abortSpaceTasks(spaceId, "render_process_gone");
      this.cdpDriver.destroySpace(spaceId);
      this.disposeSpaceCrashGuard(spaceId);
      this.detachViewPermanently(this.opts.getMainWindow?.(), crashedView);
      this.views.delete(spaceId);
      if (!this.spaces.some((s) => s.spaceId === spaceId)) return;
      const rebuilt = await this.getOrCreateView(spaceId);
      if (!this.disposed && this.attached && this.activeSpaceId === spaceId && !this.overlayHidden) this.mountView(spaceId, rebuilt);
      this.emitState();
    } finally {
      this.recoveringSpaces.delete(spaceId);
    }
  }

  attachWsClient(client: BrowserWsClient): void { this.wsClient = client; }
  setRelayConnected(connected: boolean): void {
    if (this.connectedRelay === connected) return;
    this.connectedRelay = connected;
    this.emitState();
  }

  async ensureSpacesLoaded(): Promise<void> {
    if (!this.spacesLoadedPromise) this.spacesLoadedPromise = this.loadSpacesOnce();
    return this.spacesLoadedPromise;
  }

  private async loadSpacesOnce(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.spacesFilePath, "utf8")) as { activeSpaceId?: unknown; spaces?: unknown };
      let migrated = false;
      if (Array.isArray(parsed.spaces) && parsed.spaces.length > 0) {
        const valid = parsed.spaces
          .filter((s): s is BrowserSpace => Boolean(s && typeof s === "object" && typeof (s as { spaceId?: unknown }).spaceId === "string" && (s as { spaceId: string }).spaceId.trim()))
          .slice(0, BROWSER_SPACES_MAX_COUNT)
          .map((s) => ({ ...s, partition: buildBrowserSpacePartition(s.spaceId) }));
        if (valid.length > 0) { const res = migratePersistedSpacesHomeUrl(valid, this.getDefaultHomeUrl()); this.spaces = res.spaces; migrated = res.migrated; }
      }
      if (typeof parsed.activeSpaceId === "string" && this.spaces.some((s) => s.spaceId === parsed.activeSpaceId)) {
        this.activeSpaceId = parsed.activeSpaceId;
      }
      if (migrated) await this.persistSpaces().catch((e) => this.warnErr("migrate persistSpaces skipped", e));
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") this.warnErr("load spaces.json failed", err);
      await this.persistSpaces().catch((e) => this.warnErr("persistSpaces skipped", e));
    }
    for (const sp of this.spaces) this.getOrInitRuntime(sp.spaceId);
  }

  private persistSpaces(): Promise<void> {
    if (this.disposed) return this.persistQueue;
    if (this.persistInFlight) { this.persistDirty = true; return this.persistInFlight; }
    const writeOnce = async (): Promise<void> => {
      if (this.disposed) return;
      await mkdir(dirname(this.spacesFilePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.spacesFilePath}.${randomUUID()}.tmp`;
      const persisted = this.spaces.slice(0, BROWSER_SPACES_MAX_COUNT).map((s) => ({
        spaceId: s.spaceId, name: s.name, partition: buildBrowserSpacePartition(s.spaceId), createdAt: s.createdAt, updatedAt: s.updatedAt,
        ...(s.currentUrl ? { currentUrl: s.currentUrl } : {}), ...(s.title ? { title: s.title } : {}), ...(s.isDefault !== undefined ? { isDefault: s.isDefault } : {}),
      }));
      try {
        await writeFile(tmp, JSON.stringify({ activeSpaceId: this.activeSpaceId, spaces: persisted }, null, 2), { mode: 0o600, flag: "wx" });
        const retryDelays = [20, 50, 100];
        for (let attempt = 0; ; attempt++) {
          try { await rename(tmp, this.spacesFilePath); break; } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (attempt < retryDelays.length && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) { await new Promise((r) => setTimeout(r, retryDelays[attempt])); continue; }
            throw err;
          }
        }
      } finally {
        await unlink(tmp).catch((err) => { if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") this.warnErr("cleanup tmp spaces failed", err); });
      }
    };
    const drain = async (): Promise<void> => { do { this.persistDirty = false; await writeOnce(); } while (this.persistDirty && !this.disposed); };
    const next = this.persistQueue.then(drain, drain);
    this.persistInFlight = next;
    const clearInFlight = () => { if (this.persistInFlight === next) this.persistInFlight = null; };
    this.persistQueue = next.then(clearInFlight, clearInFlight);
    return next;
  }

  getActiveSpace(): BrowserSpace {
    return this.spaces.find((s) => s.spaceId === this.activeSpaceId) ?? this.spaces[0] ?? defaultSpaces(this.getDefaultHomeUrl())[0]!;
  }

  private isWindowAlive(win: HostWindowAdapter | null | undefined): win is HostWindowAdapter { return Boolean(win && !win.isDestroyed?.()); }
  private isViewAlive(view: BrowserViewAdapter | null | undefined): view is BrowserViewAdapter {
    if (!view) return false;
    try { return !view.webContents?.isDestroyed?.(); } catch { return false; }
  }

  private hideViewKeepAlive(win: HostWindowAdapter | null | undefined, view: BrowserViewAdapter | null | undefined): void {
    if (!this.isViewAlive(view)) return;
    if (this.isWindowAlive(win)) {
      try { win.contentView?.addChildView(view, 0); } catch (err) { this.warnErr("keep-alive addChildView(0) skipped", err); }
    }
    try { view.setVisible(false); } catch (err) { this.warnErr("keep-alive setVisible(false) skipped", err); }
  }

  private detachViewPermanently(win: HostWindowAdapter | null | undefined, view: BrowserViewAdapter | null | undefined): void {
    const alive = this.isViewAlive(view);
    if (alive) { try { view.setVisible(false); } catch (err) { this.warnErr("detach setVisible(false) skipped", err); } }
    if (this.isWindowAlive(win)) { try { win.contentView?.removeChildView(view); } catch (err) { this.warnErr("removeChildView skipped", err); } }
    if (alive) { try { view.webContents.close?.(); } catch (err) { this.warnErr("webContents.close skipped", err); } }
  }

  private notifyExitFullscreen(): void {
    this.opts.onRequestExitFullscreen?.();
    const win = this.opts.getMainWindow?.();
    if (this.isWindowAlive(win) && win.webContents && !win.webContents.isDestroyed?.()) win.webContents.send?.("syn:browser-exit-fullscreen");
  }

  private async attachPartitionSecurity(space: BrowserSpace): Promise<void> {
    if (this.securedPartitions.has(space.partition)) return;
    if (this.opts.createView) { this.securedPartitions.add(space.partition); return; }
    let allInstalled = true;
    try {
      const ses = (await import("electron")).session?.fromPartition?.(space.partition);
      if (!ses) return;
      if (typeof ses.protocol?.handle === "function") {
        try { ses.protocol.handle("file", () => new Response("Forbidden", { status: 403 })); }
        catch (err) { allInstalled = false; this.warnErr("file protocol guard skipped", err); }
      }
      try { ses.setPermissionCheckHandler?.(() => false); }
      catch (err) { allInstalled = false; this.warnErr("permission check handler skipped", err); }
      try { ses.setPermissionRequestHandler?.((_wc, _permission, callback) => callback(false)); }
      catch (err) { allInstalled = false; this.warnErr("permission request handler skipped", err); }
      try { ses.on?.("will-download", (_event, item) => { if (this.getOrInitRuntime(space.spaceId).controlMode === "ai") item.cancel(); }); }
      catch (err) { allInstalled = false; this.warnErr("will-download guard skipped", err); }
      if (allInstalled) this.securedPartitions.add(space.partition);
    } catch (err) {
      this.warnErr("attachPartitionSecurity skipped", err);
    }
  }

  getState(): BrowserPanelState {
    const active = this.getActiveSpace(), activeRt = this.getOrInitRuntime(active.spaceId);
    const view = this.views.get(active.spaceId), wc = this.isViewAlive(view) ? view.webContents : undefined;
    const url = resolveVisibleSpaceUrl(wc && !wc.isDestroyed?.() ? wc.getURL() : undefined, active.currentUrl, this.getDefaultHomeUrl(), this.explicitBlankSpaces.has(active.spaceId));
    let title = active.title || active.name, canGoBack = false, canGoForward = false, isLoading = activeRt.loading;
    if (wc && !wc.isDestroyed?.()) {
      title = wc.getTitle() || title; canGoBack = wc.canGoBack(); canGoForward = wc.canGoForward();
      if (typeof wc.isLoading === "function") isLoading = wc.isLoading();
    }
    let runningSpaceCount = 0;
    const projectedSpaces: BrowserSpace[] = this.spaces.map((s) => {
      const rt = this.getOrInitRuntime(s.spaceId);
      if (rt.runningTasks > 0 || rt.activity.status === "running") runningSpaceCount += 1;
      return {
        ...s, partition: buildBrowserSpacePartition(s.spaceId),
        controlMode: rt.controlMode, humanRequired: rt.humanRequired,
        loading: rt.loading, activity: rt.activity, controlEpoch: rt.controlEpoch,
      };
    });
    return {
      activeSpaceId: active.spaceId, spaces: projectedSpaces, url, title: sanitizeSnapshotText(title, 300),
      loading: isLoading, canGoBack, canGoForward, controlMode: activeRt.controlMode,
      humanRequired: activeRt.humanRequired, overlayHidden: this.overlayHidden, snapshotDataUrl: this.snapshotDataUrl,
      ...(this.bridgeServer?.port ? { cookieBridgePort: this.bridgeServer.port } : {}),
      connectedRelay: this.connectedRelay, runningSpaceCount, stateSeq: this.stateSeq,
    };
  }

  private emitState(): BrowserPanelState {
    this.stateSeq += 1;
    const state = this.getState();
    this.opts.onStateChange?.(state);
    this.wsClient?.pushState(state);
    const win = this.opts.getMainWindow?.();
    if (this.isWindowAlive(win) && win.webContents && !win.webContents.isDestroyed?.()) win.webContents.send?.("syn:browser-state", state);
    return state;
  }

  private async loadUrlWithTimeout(spaceId: string, wc: BrowserDriverWebContentsLike, url: string, timeoutMs = RESTORE_LOAD_TIMEOUT_MS): Promise<void> {
    const loadCtrl = new AbortController(), unregister = this.registerSpaceAbortController(spaceId, loadCtrl);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        wc.loadURL(url).catch((e) => this.warnErr("restore URL failed", e)),
        new Promise<void>((resolveRace) => {
          const stop = () => { if (!wc.isDestroyed?.()) wc.stop?.(); resolveRace(); };
          if (loadCtrl.signal.aborted) { stop(); return; }
          loadCtrl.signal.addEventListener("abort", stop, { once: true });
          timer = setTimeout(stop, timeoutMs);
        }),
      ]);
    } finally { if (timer) clearTimeout(timer); unregister(); }
  }

  private async getOrCreateView(spaceId: string, opts?: { skipInitialHomeLoad?: boolean }): Promise<BrowserViewAdapter> {
    await this.ensureSpacesLoaded();
    const space = this.resolveSpace(spaceId);
    const existing = this.views.get(space.spaceId);
    if (this.isViewAlive(existing)) { if (!opts?.skipInitialHomeLoad) await this.ensureViewTargetUrlLoaded(space, existing.webContents); return existing; }
    const inflight = this.creatingViews.get(space.spaceId);
    if (inflight) return inflight;
    const creating = this.createAndWireView(space, opts).finally(() => {
      if (this.creatingViews.get(space.spaceId) === creating) this.creatingViews.delete(space.spaceId);
    });
    this.creatingViews.set(space.spaceId, creating);
    return creating;
  }

  private async createAndWireView(space: BrowserSpace, opts?: { skipInitialHomeLoad?: boolean }): Promise<BrowserViewAdapter> {
    await this.attachPartitionSecurity(space);
    const view = this.opts.createView
      ? await this.opts.createView(space)
      : (new (await import("electron")).WebContentsView({
          webPreferences: { partition: space.partition, contextIsolation: true, sandbox: true, nodeIntegration: false, focusOnNavigation: false },
        }) as unknown as BrowserViewAdapter);
    const wc = view.webContents, rt = this.getOrInitRuntime(space.spaceId);
    wc.setBackgroundThrottling?.(rt.runningTasks === 0);
    // Mount immediately (active foreground or hidden zIndex=0) to prevent macOS Electron 43 first-load alert() deadlock (MAC-PROD-P0-01).
    this.mountView(space.spaceId, view);
    // Establish initial main RenderFrameHost on cold Electron views so Page.enable never times out (MAC-PROD-R2-P0-01 / WIN-R2-P0-01).
    if (!wc.getURL()) await this.loadUrlWithTimeout(space.spaceId, wc, "about:blank");

    const applyNavPolicy = (blockedUrl: string) => {
      const check = checkBrowserUrlPolicy(blockedUrl);
      if (!check.allowed && check.reason) void this.applyHumanLock(space.spaceId, check.reason, check.detail ?? "页面导航触发安全策略拦截").then(() => this.emitState());
    };
    wc.setWindowOpenHandler?.(({ url }) => {
      const policy = checkBrowserUrlPolicy(url);
      if (!policy.allowed) { applyNavPolicy(url); return { action: "deny" }; }
      this.getOrInitRuntime(space.spaceId).navSeq += 1;
      const p = wc.loadURL(policy.normalizedUrl ?? url)
        .catch((e) => this.warnErr("windowOpen loadURL failed", e))
        .finally(() => { if (this.pendingWindowOpenLoads.get(space.spaceId) === p) this.pendingWindowOpenLoads.delete(space.spaceId); });
      this.pendingWindowOpenLoads.set(space.spaceId, p);
      return { action: "deny" };
    });

    const handlePolicyNav = (event: unknown, url: unknown) => {
      if (typeof url !== "string") return;
      const policy = checkBrowserUrlPolicy(url);
      if (policy.allowed) return;
      const ev = event as { preventDefault?: () => void } | null | undefined;
      if (typeof ev?.preventDefault === "function") ev.preventDefault();
      applyNavPolicy(url);
    };
    wc.on?.("will-navigate", handlePolicyNav);
    wc.on?.("will-redirect", handlePolicyNav);
    wc.on?.("will-frame-navigate", (ev: unknown) => {
      const d = ev as { url?: unknown; preventDefault?: () => void } | null | undefined;
      if (typeof d?.url === "string") handlePolicyNav(d, d.url);
    });
    wc.on?.("did-navigate", (_ev: unknown, url?: unknown) => {
      const curRt = this.getOrInitRuntime(space.spaceId);
      curRt.navSeq += 1;
      if (!(this.attached && !this.overlayHidden && this.activeSpaceId === space.spaceId)) curRt.surfaceReady = false;
      const liveUrl = typeof url === "string" && url ? url : this.isViewAlive(view) ? wc.getURL() : "";
      if (liveUrl) {
        const p = checkBrowserUrlPolicy(liveUrl);
        if (!p.allowed) void this.applyHumanLock(space.spaceId, p.reason ?? "forbidden_protocol", p.detail ?? "页面导航触发安全策略拦截").then(() => this.emitState());
      }
      void this.cdpDriver.onViewNavigated(space.spaceId).catch((e) => this.warnErr("onViewNavigated skipped", e));
      if (this.isViewAlive(view)) this.syncSpaceMetadata(space.spaceId, wc.getURL(), wc.getTitle());
      this.emitState();
    });
    wc.on?.("did-frame-navigate", (_ev: unknown, url: unknown) => {
      if (typeof url === "string") {
        const p = checkBrowserUrlPolicy(url);
        if (!p.allowed) void this.applyHumanLock(space.spaceId, p.reason ?? "forbidden_protocol", p.detail ?? "子框架导航触发安全策略拦截").then(() => this.emitState());
      }
    });
    wc.on?.("did-start-loading", () => { this.getOrInitRuntime(space.spaceId).loading = true; this.emitState(); });
    wc.on?.("did-stop-loading", () => {
      this.getOrInitRuntime(space.spaceId).loading = false;
      if (this.isViewAlive(view)) this.syncSpaceMetadata(space.spaceId, wc.getURL(), wc.getTitle());
      this.emitState();
    });
    wc.on?.("before-input-event", (_ev: unknown, input: unknown) => {
      const rec = input as { type?: string; key?: string; isAutoRepeat?: boolean; isComposing?: boolean } | null | undefined;
      const curRt = this.getOrInitRuntime(space.spaceId);
      if (rec?.type === "keyDown" && rec?.key === "Escape" && !rec?.isAutoRepeat && !rec?.isComposing &&
        space.spaceId === this.activeSpaceId && (curRt.controlMode === "human" || curRt.runningTasks === 0)) {
        this.notifyExitFullscreen();
      }
    });

    // Section 5: Cold human space attaches with releasedByHuman: true (zero debugger attachment).
    this.cdpDriver.attachView(space.spaceId, wc, { releasedByHuman: rt.controlMode === "human" });
    if (rt.controlMode === "ai") await this.cdpDriver.prepareForNavigation?.(space.spaceId, wc);

    this.disposeSpaceCrashGuard(space.spaceId);
    this.viewCrashGuards.set(space.spaceId, attachWebContentsCrashRecovery(wc, {
      label: `内置浏览器(${space.spaceId})`, logger: this.logger, limiter: this.getSpaceCrashLimiter(space.spaceId),
      onRecover: () => this.recoverCrashedView(space.spaceId, view),
      onLimitReached: () => {
        if (this.views.get(space.spaceId) !== view) return;
        const curRt = this.getOrInitRuntime(space.spaceId);
        curRt.controlEpoch += 1; curRt.sessionEpoch += 1; curRt.surfaceReady = false; curRt.loading = false;
        this.abortSpaceTasks(space.spaceId, "crash_recovery_limit");
        this.cdpDriver.destroySpace(space.spaceId);
        this.disposeSpaceCrashGuard(space.spaceId);
        this.detachViewPermanently(this.opts.getMainWindow?.(), view);
        this.views.delete(space.spaceId);
        this.emitState();
      },
    }));

    if (!opts?.skipInitialHomeLoad) await this.ensureViewTargetUrlLoaded(space, wc);
    if (this.disposed) {
      this.disposeSpaceCrashGuard(space.spaceId);
      this.cdpDriver.destroySpace(space.spaceId);
      this.detachViewPermanently(this.opts.getMainWindow?.(), view);
      return view;
    }
    this.views.set(space.spaceId, view);
    if (this.persistInFlight) await this.persistQueue;
    return view;
  }

  private async ensureViewTargetUrlLoaded(space: BrowserSpace, wc: BrowserDriverWebContentsLike): Promise<void> {
    if (this.disposed) return;
    const targetUrl = resolveInitialViewTargetUrl(space.currentUrl, this.getDefaultHomeUrl(), this.explicitBlankSpaces.has(space.spaceId));
    if (isBlankOrEmptyUrl(targetUrl) || !isBlankOrEmptyUrl(wc.getURL())) return;
    if (isBlankOrEmptyUrl(space.currentUrl)) space.currentUrl = targetUrl;
    const restorePolicy = checkBrowserUrlPolicy(targetUrl);
    if (restorePolicy.allowed) await this.loadUrlWithTimeout(space.spaceId, wc, targetUrl);
    else await this.applyHumanLock(space.spaceId, restorePolicy.reason ?? "forbidden_protocol", restorePolicy.detail ?? "历史网址受安全策略保护");
  }

  private syncSpaceMetadata(spaceId: string, url?: string, title?: string): void {
    const target = this.spaces.find((s) => s.spaceId === spaceId);
    if (!target) return;
    const synced = resolveSyncedSpaceUrl(url, this.explicitBlankSpaces.has(spaceId));
    if (synced.ignoreEvent) return;
    if (synced.clearExplicitBlank) this.explicitBlankSpaces.delete(spaceId);
    const nextTitle = title ? sanitizeSnapshotText(title, 300) : undefined;
    if ((!synced.effectiveUrl || synced.effectiveUrl === target.currentUrl) && (!nextTitle || nextTitle === target.title)) return;
    if (synced.effectiveUrl) target.currentUrl = synced.effectiveUrl;
    if (nextTitle) target.title = nextTitle;
    target.updatedAt = nowIso();
    void this.persistSpaces().catch((e) => this.warnErr("sync persistSpaces failed", e));
  }

  private mountView(spaceId: string, view: BrowserViewAdapter): void {
    const win = this.opts.getMainWindow?.();
    if (!this.isWindowAlive(win) || !win.contentView || !this.isViewAlive(view)) return;
    if (this.attachedHostWindow && this.attachedHostWindow !== win && this.isWindowAlive(this.attachedHostWindow)) {
      try { this.attachedHostWindow.contentView?.removeChildView(view); } catch (err) { this.warnErr("previous host removeChildView skipped", err); }
    }
    this.attachedHostWindow = win;
    if (!this.trackedWindows.has(win)) { this.trackedWindows.add(win); win.on?.("closed", () => { this.detachHostWindow(win); }); }
    const rt = this.getOrInitRuntime(spaceId);
    if (this.bounds && !this.overlayHidden && this.attached && this.activeSpaceId === spaceId) {
      win.contentView.addChildView(view); view.setBounds(roundBounds(this.bounds)); view.setVisible(true); rt.surfaceReady = true;
    } else this.hideViewKeepAlive(win, view);
  }

  detachHostWindow(win?: HostWindowAdapter | null): void {
    if (this.disposed) return;
    const targetWin = win ?? this.attachedHostWindow ?? this.opts.getMainWindow?.() ?? null;
    const isCurrentHost = !win || !this.attachedHostWindow || this.attachedHostWindow === win;
    if (isCurrentHost) { this.mountSeq += 1; this.attached = false; this.attachedHostWindow = null; this.snapshotDataUrl = null; }
    for (const [spaceId, view] of [...this.views.entries()]) {
      const alive = this.isViewAlive(view);
      if (targetWin && this.isWindowAlive(targetWin)) {
        try { targetWin.contentView?.removeChildView(view); } catch (err) { this.warnErr("detachHostWindow removeChildView skipped", err); }
      }
      if (alive) {
        if (!isCurrentHost) continue;
        try { view.setVisible(false); } catch (err) { this.warnErr("detachHostWindow setVisible(false) skipped", err); }
        this.getOrInitRuntime(spaceId).surfaceReady = false;
      } else {
        const rt = this.getOrInitRuntime(spaceId); rt.surfaceReady = false; rt.loading = false;
        this.abortSpaceTasks(spaceId, "host_window_closed");
        this.cdpDriver.destroySpace(spaceId); this.disposeSpaceCrashGuard(spaceId); this.views.delete(spaceId);
      }
    }
    if (isCurrentHost) this.emitState();
  }

  private async ensureWarmSurface(spaceId: string): Promise<BrowserWarmSurfaceResult> {
    const rt = this.getOrInitRuntime(spaceId), view = this.views.get(spaceId);
    if (!this.isViewAlive(view)) return { ready: false, reason: "SURFACE_VIEW_UNAVAILABLE: 工作区视图不可用" };
    if (this.attached && !this.overlayHidden && this.activeSpaceId === spaceId && this.bounds && this.bounds.width > 0 && this.bounds.height > 0) {
      rt.surfaceReady = true; return { ready: true };
    }
    if (rt.surfaceReady) return { ready: true };

    const runWarm = async (): Promise<BrowserWarmSurfaceResult> => {
      if (rt.surfaceReady) return { ready: true };
      const win = this.opts.getMainWindow?.();
      if (!win) { rt.surfaceReady = true; return { ready: true }; }
      if (!this.isWindowAlive(win)) return { ready: false, reason: "SURFACE_WINDOW_DESTROYED: 主窗口不可用" };
      if (win.isMinimized?.()) return { ready: false, reason: "SURFACE_MINIMIZED: 主窗口处于最小化状态" };
      const liveView = this.views.get(spaceId);
      if (!this.isViewAlive(liveView)) return { ready: false, reason: "SURFACE_VIEW_UNAVAILABLE: 工作区视图不可用" };

      const b = this.bounds && this.bounds.width > 0 && this.bounds.height > 0 ? roundBounds(this.bounds) : { x: 0, y: 0, width: 1280, height: 800 };
      if (!(this.attached && !this.overlayHidden && this.activeSpaceId === spaceId)) {
        win.contentView?.addChildView(liveView, 0);
        liveView.setVisible(false); liveView.setBounds({ ...b, width: b.width + 1 }); liveView.setBounds(b); liveView.setVisible(true);
        const warmProbe = process.platform === "win32"
          ? "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))"
          : "new Promise((r) => setTimeout(() => r(true), 24))";
        let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
        const painted = await Promise.race([
          liveView.webContents.executeJavaScript<unknown>(warmProbe).catch(() => false),
          new Promise<boolean>((r) => { fallbackTimer = setTimeout(() => r(false), 400); }),
        ]);
        if (fallbackTimer) clearTimeout(fallbackTimer);
        if (!(this.attached && !this.overlayHidden && this.activeSpaceId === spaceId) && this.isViewAlive(liveView)) liveView.setVisible(false);
        if (!painted) { rt.surfaceReady = false; return { ready: false, reason: "SURFACE_WARMUP_TIMEOUT: 后台渲染帧预热超时" }; }
      } else {
        liveView.setBounds(b);
        liveView.setVisible(true);
      }
      rt.surfaceReady = true;
      return { ready: true };
    };

    const next = this.warmPaintQueue.then(runWarm, runWarm);
    this.warmPaintQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async waitForLoadQuiet(spaceId: string, timeoutMs = 3000): Promise<void> {
    const budget = Math.min(Math.max(timeoutMs, 100), 15_000), startedAt = Date.now();
    const pendingWinOpen = this.pendingWindowOpenLoads.get(spaceId);
    if (pendingWinOpen) {
      let openTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([pendingWinOpen, new Promise<void>((r) => { openTimer = setTimeout(r, budget); })]);
      if (openTimer) clearTimeout(openTimer);
    }
    const view = this.views.get(spaceId);
    if (!this.isViewAlive(view)) return;
    const isLoading = typeof view.webContents.isLoading === "function" ? view.webContents.isLoading() : this.getOrInitRuntime(spaceId).loading;
    if (!isLoading) return;
    await new Promise<void>((resolveWait) => {
      const done = () => { clearTimeout(timer); view.webContents.removeListener?.("did-stop-loading", done); resolveWait(); };
      const timer = setTimeout(done, Math.max(50, budget - (Date.now() - startedAt)));
      view.webContents.on?.("did-stop-loading", done);
    });
  }

  private isSensitiveForScreenshot(spaceId: string, view: BrowserViewAdapter | undefined): boolean {
    const rt = this.getOrInitRuntime(spaceId);
    if (rt.controlMode === "human" || rt.humanRequired !== null) return true;
    const liveUrl = this.isViewAlive(view) ? view.webContents.getURL() : this.spaces.find((s) => s.spaceId === spaceId)?.currentUrl;
    return Boolean(liveUrl && !checkBrowserUrlPolicy(liveUrl).allowed);
  }

  async attach(rawBounds: BrowserBounds): Promise<BrowserPanelState> {
    await this.ensureSpacesLoaded();
    const seq = ++this.mountSeq;
    this.bounds = BrowserBoundsSchema.parse(rawBounds);
    this.attached = true;
    const targetSpaceId = this.activeSpaceId;
    const view = await this.getOrCreateView(targetSpaceId);
    if (seq !== this.mountSeq || this.activeSpaceId !== targetSpaceId) return this.getState();
    this.mountView(targetSpaceId, view);
    return this.emitState();
  }

  async resize(rawBounds: BrowserBounds): Promise<BrowserPanelState> {
    this.bounds = BrowserBoundsSchema.parse(rawBounds);
    if (this.attached && !this.overlayHidden) {
      const view = this.views.get(this.activeSpaceId);
      if (this.isViewAlive(view)) view.setBounds(roundBounds(this.bounds));
    }
    return this.emitState();
  }

  async setOverlayHidden(hidden: boolean): Promise<BrowserPanelState> {
    const seq = ++this.mountSeq;
    this.overlayHidden = Boolean(hidden);
    const activeId = this.activeSpaceId, view = this.views.get(activeId), win = this.opts.getMainWindow?.();
    if (this.overlayHidden) {
      if (view) this.hideViewKeepAlive(win, view);
      const rt = this.getOrInitRuntime(activeId), epochBefore = rt.controlEpoch;
      if (!this.isViewAlive(view) || this.isSensitiveForScreenshot(activeId, view)) {
        this.snapshotDataUrl = null;
      } else {
        const secBlock = await probeDomSecurityBlock(view.webContents).catch((err) => {
          this.warnErr("overlay security probe failed", err);
          return { reason: "human_takeover" as const, detail: "安全探测异常，已跳过遮挡截屏" };
        });
        if (secBlock) {
          await this.applyHumanLock(activeId, secBlock.reason, secBlock.detail);
          this.snapshotDataUrl = null;
        } else if (seq !== this.mountSeq || this.activeSpaceId !== activeId || rt.controlEpoch !== epochBefore || rt.controlMode !== "ai" || this.isSensitiveForScreenshot(activeId, view)) {
          this.snapshotDataUrl = null;
        } else if (view.webContents.capturePage) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const shot = await Promise.race([
            view.webContents.capturePage().catch(() => null),
            new Promise<null>((r) => { timer = setTimeout(() => r(null), 150); }),
          ]);
          if (timer) clearTimeout(timer);
          if (seq !== this.mountSeq || this.activeSpaceId !== activeId) return this.getState();
          this.snapshotDataUrl = rt.controlEpoch === epochBefore && rt.controlMode === "ai" && !this.isSensitiveForScreenshot(activeId, view) ? (shot?.toDataURL() ?? null) : null;
        } else {
          this.snapshotDataUrl = null;
        }
      }
    } else {
      this.snapshotDataUrl = null;
      if (this.attached) {
        const targetView = this.isViewAlive(view) ? view : await this.getOrCreateView(activeId);
        if (seq !== this.mountSeq || this.activeSpaceId !== activeId || this.overlayHidden) return this.getState();
        this.mountView(activeId, targetView);
      }
    }
    return seq === this.mountSeq ? this.emitState() : this.getState();
  }

  async detach(): Promise<BrowserPanelState> {
    this.mountSeq += 1; this.attached = false;
    const view = this.views.get(this.activeSpaceId);
    if (view) this.hideViewKeepAlive(this.opts.getMainWindow?.(), view);
    return this.emitState();
  }

  async navigate(rawUrl: string, spaceId?: string): Promise<BrowserPanelState> {
    await this.ensureSpacesLoaded();
    const target = this.resolveSpace(spaceId), rt = this.getOrInitRuntime(target.spaceId);
    // R2-9: User panel navigation cancels in-flight AI tasks on that space.
    rt.controlEpoch += 1;
    this.abortSpaceTasks(target.spaceId, "user_navigation");
    if (target.spaceId !== this.activeSpaceId) await this.switchSpace(target.spaceId, { skipInitialHomeLoad: true });
    const trimmed = rawUrl.trim();
    const candidate = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(trimmed)
      ? `http://${trimmed}`
      : /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed === "about:blank" ? trimmed : `https://${trimmed}`;
    const policy = checkBrowserUrlPolicy(candidate);
    if (isBlankOrEmptyUrl(policy.normalizedUrl ?? candidate)) this.explicitBlankSpaces.add(target.spaceId);
    else this.explicitBlankSpaces.delete(target.spaceId);
    if (!policy.allowed) {
      await this.applyHumanLock(target.spaceId, policy.reason ?? "forbidden_protocol", policy.detail ?? "目标网址触发安全策略拦截");
      if (policy.reason === "forbidden_protocol") return this.emitState();
    } else if (rt.humanRequired && rt.controlMode === "ai") {
      rt.humanRequired = null;
    }
    const view = await this.getOrCreateView(target.spaceId, { skipInitialHomeLoad: true });
    if (!this.isViewAlive(view)) return this.emitState();
    try { await view.webContents.loadURL(policy.normalizedUrl ?? candidate); }
    catch (err) {
      const winAfterErr = this.opts.getMainWindow?.();
      if (!this.isViewAlive(view) || (winAfterErr && !this.isWindowAlive(winAfterErr))) return this.emitState();
      throw err;
    }
    const win = this.opts.getMainWindow?.();
    if (this.isViewAlive(view) && !(win && !this.isWindowAlive(win))) this.syncSpaceMetadata(target.spaceId, view.webContents.getURL(), view.webContents.getTitle());
    if (this.persistInFlight) await this.persistQueue;
    return this.emitState();
  }

  async navAction(action: "back" | "forward" | "reload" | "stop", spaceId?: string): Promise<BrowserPanelState> {
    await this.ensureSpacesLoaded();
    const target = this.resolveSpace(spaceId), rt = this.getOrInitRuntime(target.spaceId);
    rt.controlEpoch += 1;
    this.abortSpaceTasks(target.spaceId, "user_navigation");
    const view = await this.getOrCreateView(target.spaceId);
    if (action === "back" && view.webContents.canGoBack()) view.webContents.goBack();
    else if (action === "forward" && view.webContents.canGoForward()) view.webContents.goForward();
    else if (action === "reload") view.webContents.reload();
    else if (action === "stop") { view.webContents.stop?.(); rt.loading = false; }
    return this.emitState();
  }

  async switchSpace(spaceId: string, opts?: { skipInitialHomeLoad?: boolean }): Promise<BrowserPanelState> {
    await this.ensureSpacesLoaded();
    const target = this.resolveSpace(spaceId), seq = ++this.mountSeq, prevView = this.views.get(this.activeSpaceId);
    if (prevView && this.activeSpaceId !== target.spaceId) this.hideViewKeepAlive(this.opts.getMainWindow?.(), prevView);
    this.activeSpaceId = target.spaceId;
    this.snapshotDataUrl = null;
    await this.persistSpaces();
    if (this.attached && !this.overlayHidden) {
      const nextView = await this.getOrCreateView(target.spaceId, opts);
      if (seq !== this.mountSeq || this.activeSpaceId !== target.spaceId || this.overlayHidden) return this.getState();
      this.mountView(target.spaceId, nextView);
    }
    return this.emitState();
  }

  async createSpace(rawName: string): Promise<BrowserPanelState> {
    await this.ensureSpacesLoaded();
    const name = rawName.trim();
    if (!name) throw new Error("Space 名称不能为空");
    if (this.spaces.length >= BROWSER_SPACES_MAX_COUNT) throw new Error(`Space 数量已达上限（${BROWSER_SPACES_MAX_COUNT}）`);
    const spaceId = `space-${randomUUID().replace(/-/g, "").slice(0, 8)}`, ts = nowIso();
    this.spaces.push({
      spaceId, name: name.slice(0, 48), partition: buildBrowserSpacePartition(spaceId),
      createdAt: ts, updatedAt: ts, currentUrl: this.getDefaultHomeUrl(), title: name.slice(0, 48), isDefault: false,
    });
    this.spaceRuntime.set(spaceId, createInitialRuntime());
    await this.persistSpaces();
    return this.switchSpace(spaceId);
  }

  async renameSpace(spaceId: string, rawName: string): Promise<BrowserPanelState> {
    await this.ensureSpacesLoaded();
    const target = this.resolveSpace(spaceId), name = rawName.trim();
    if (!name) throw new Error("Space 名称不能为空");
    target.name = name.slice(0, 48); target.updatedAt = nowIso();
    await this.persistSpaces();
    return this.emitState();
  }

  async clearSpace(spaceId: string): Promise<BrowserPanelState> {
    await this.ensureSpacesLoaded();
    const target = this.resolveSpace(spaceId);
    const rt = this.freezeSpaceSync(target.spaceId, "space_cleared", "human_takeover", "正在清空工作区数据", "正在清空工作区");
    rt.mutatingSessionCount += 1;
    const mutationEpoch = rt.controlEpoch;
    await this.cdpDriver.releaseControl(target.spaceId);
    const homeUrl = this.getDefaultHomeUrl();
    try {
      if (this.opts.clearPartitionStorage) await this.opts.clearPartitionStorage(target.partition);
      else await (await import("electron")).session.fromPartition(target.partition).clearStorageData();
      this.domBrain.clearSpace(target.spaceId);
      this.explicitBlankSpaces.delete(target.spaceId);
      target.currentUrl = homeUrl; target.title = target.name; target.updatedAt = nowIso();
      const view = this.views.get(target.spaceId);
      if (this.isViewAlive(view)) await view.webContents.loadURL(homeUrl).catch((e) => this.warnErr("clearSpace reload failed", e));
      await this.persistSpaces();
    } finally {
      rt.mutatingSessionCount = Math.max(0, rt.mutatingSessionCount - 1);
      rt.sessionEpoch += 1;
      // R2-1: Only restore AI if no stopAllSpaces / human takeover superseded mutationEpoch during clear.
      if (rt.mutatingSessionCount === 0 && rt.controlEpoch === mutationEpoch && !this.disposed && checkBrowserUrlPolicy(homeUrl).allowed) {
        rt.controlMode = "ai"; rt.humanRequired = null; rt.activity = { status: "idle", updatedAt: nowIso() };
        const view = this.views.get(target.spaceId);
        if (this.isViewAlive(view)) await this.cdpDriver.resumeControl?.(target.spaceId, view.webContents);
      }
    }
    return this.emitState();
  }

  async setControlMode(mode: BrowserControlMode, reason?: string, spaceId?: string): Promise<BrowserPanelState> {
    await this.ensureSpacesLoaded();
    const target = this.resolveSpace(spaceId), rt = this.getOrInitRuntime(target.spaceId);
    if (mode === "human") {
      this.freezeSpaceSync(target.spaceId, "human_takeover", "human_takeover", sanitizeSnapshotText(reason?.trim() || "已切换为人工接管模式", 260), "人工接管中");
      await this.cdpDriver.releaseControl(target.spaceId);
      return this.emitState();
    }
    // R2-1: Never unlock AI while clearSpace / importCookies is still mutating session credentials.
    if (rt.mutatingSessionCount > 0) {
      rt.controlMode = "human";
      rt.humanRequired = { reason: "human_takeover", detail: "正在清空或导入账号凭据，请完成后再交还 AI" };
      return this.emitState();
    }
    const view = this.views.get(target.spaceId);
    const liveUrl = this.isViewAlive(view) ? view.webContents.getURL() : target.currentUrl || this.getDefaultHomeUrl();
    const policy = checkBrowserUrlPolicy(liveUrl || "about:blank");
    if (!policy.allowed) {
      rt.controlMode = "human";
      rt.humanRequired = { reason: policy.reason ?? "forbidden_protocol", detail: policy.detail ?? "当前页面受安全策略保护，无法交还给 AI" };
      return this.emitState();
    }
    rt.controlMode = "ai"; rt.humanRequired = null; rt.activity = { status: "idle", updatedAt: nowIso() };
    if (this.isViewAlive(view)) await this.cdpDriver.resumeControl?.(target.spaceId, view.webContents);
    return this.emitState();
  }

  async stopSpace(spaceId?: string, reason?: string): Promise<BrowserPanelState> {
    await this.ensureSpacesLoaded();
    const target = this.resolveSpace(spaceId), rt = this.getOrInitRuntime(target.spaceId);
    rt.controlEpoch += 1; rt.loading = false;
    rt.activity = { status: "idle", summary: sanitizeSnapshotText(reason?.trim() || "已停止当前工作区任务", 120), updatedAt: nowIso() };
    this.abortSpaceTasks(target.spaceId, reason || "space_stopped");
    const view = this.views.get(target.spaceId);
    if (this.isViewAlive(view)) view.webContents.stop?.();
    return this.emitState();
  }

  async stopAllSpaces(reason?: string): Promise<BrowserPanelState> {
    await this.ensureSpacesLoaded();
    const detail = sanitizeSnapshotText(reason?.trim() || "用户触发全部停止，所有工作区已转人工接管", 260);
    for (const sp of this.spaces) {
      const rt = this.freezeSpaceSync(sp.spaceId, "stop_all", "human_takeover", detail, "已全部停止");
      rt.loading = false;
      const view = this.views.get(sp.spaceId);
      if (this.isViewAlive(view)) view.webContents.stop?.();
    }
    this.snapshotDataUrl = null;
    this.emitState();
    await Promise.all(this.spaces.map((sp) => this.cdpDriver.releaseControl(sp.spaceId)));
    return this.emitState();
  }

  private async applyHumanLock(spaceId: string, reason: BrowserHumanRequiredReason | string, detail: string): Promise<{ reason: string; detail: string }> {
    const rt = this.getOrInitRuntime(spaceId), cleanDetail = sanitizeSnapshotText(detail, 260);
    const hr = { reason, detail: cleanDetail };
    rt.humanRequired = hr;
    if (SECURITY_LOCK_REASONS.has(reason) || reason === "human_takeover") {
      if (rt.controlMode !== "human") { rt.controlEpoch += 1; rt.sessionEpoch += 1; }
      rt.controlMode = "human";
      rt.activity = { status: "paused", summary: cleanDetail, updatedAt: nowIso() };
      this.abortSpaceTasks(spaceId, reason);
      if (spaceId === this.activeSpaceId) this.snapshotDataUrl = null;
      await this.cdpDriver.releaseControl(spaceId);
    }
    return hr;
  }

  private buildBlockedInspect(spaceId: string, url: string, title: string, reason: string, detail: string): BrowserInspectResult {
    const clientId = this.wsClient?.getClientId();
    return {
      ok: false, blocked: true, spaceId, url, title: sanitizeSnapshotText(title, 300),
      controlMode: "human", snapshotId: "blocked", isDiff: false, elements: [], textExcerpt: "",
      humanRequired: { reason: normalizeHumanReason(reason), detail: this.formatHumanRequiredDetail(spaceId, detail) },
      ...(clientId ? { clientId } : {}), timestamp: nowIso(),
    };
  }

  private async collectGuardedSnapshot(
    spaceId: string,
    runtime: SpaceRuntimeSnapshot,
    req: BrowserInspectRequest,
    opts: { includeScreenshot: boolean; maxElements?: number; maxTextExcerpt?: number; signal?: AbortSignal },
  ): Promise<BrowserInspectResult> {
    const clientId = this.wsClient?.getClientId(), epochAtStart = runtime.controlEpoch;
    const inspectCtrl = new AbortController();
    const onOuterAbort = () => { if (!inspectCtrl.signal.aborted) inspectCtrl.abort(opts.signal?.reason ?? new Error("INSPECT_ABORTED")); };
    if (opts.signal) { if (opts.signal.aborted) onOuterAbort(); else opts.signal.addEventListener("abort", onOuterAbort, { once: true }); }
    const unregister = this.registerSpaceAbortController(spaceId, inspectCtrl);
    try {
      const view = await this.getOrCreateView(spaceId);
      if (this.pendingWindowOpenLoads.has(spaceId) || view.webContents.isLoading?.()) await this.waitForLoadQuiet(spaceId, 2000);
      const isControlAlive = (): boolean =>
        !inspectCtrl.signal.aborted && runtime.controlMode === "ai" && runtime.controlEpoch === epochAtStart && !view.webContents.isDestroyed?.();
      if (!isControlAlive()) {
        await this.cdpDriver.releaseControl(spaceId);
        const s = this.getSpaceSummary(spaceId);
        return this.buildBlockedInspect(spaceId, s.url, s.title, runtime.humanRequired?.reason ?? "human_takeover", runtime.humanRequired?.detail ?? "人工已接管");
      }
      const liveUrl = view.webContents.getURL() || "about:blank";
      const urlPolicy = checkBrowserUrlPolicy(liveUrl);
      if (!urlPolicy.allowed) {
        const locked = await this.applyHumanLock(spaceId, urlPolicy.reason ?? "forbidden_protocol", urlPolicy.detail ?? "目标网址受安全策略保护");
        this.emitState();
        return this.buildBlockedInspect(spaceId, liveUrl, view.webContents.getTitle() || "", locked.reason, locked.detail);
      }
      const result = await this.domBrain.collectSnapshot(view.webContents, {
        spaceId, controlMode: runtime.controlMode, request: req,
        includeScreenshot: opts.includeScreenshot, maxElements: opts.maxElements, maxTextExcerpt: opts.maxTextExcerpt,
        signal: inspectCtrl.signal, isControlAlive, timeoutMs: INSPECT_SNAPSHOT_TIMEOUT_MS,
        onWarning: (msg) => this.logger.write("warn", msg), cdpDriver: this.cdpDriver,
      });
      if (!isControlAlive()) {
        await this.cdpDriver.releaseControl(spaceId);
        const s = this.getSpaceSummary(spaceId);
        return this.buildBlockedInspect(spaceId, s.url, s.title, runtime.humanRequired?.reason ?? "human_takeover", runtime.humanRequired?.detail ?? "人工已接管，快照已中止");
      }
      if (result.humanRequired) {
        const locked = await this.applyHumanLock(spaceId, result.humanRequired.reason, result.humanRequired.detail);
        this.emitState();
        return this.buildBlockedInspect(spaceId, result.url, result.title, locked.reason, locked.detail);
      }
      return { ...result, ...(clientId ? { clientId } : {}) };
    } finally {
      unregister();
      opts.signal?.removeEventListener("abort", onOuterAbort);
    }
  }

  async inspect(rawReq: unknown = {}, opts: { signal?: AbortSignal } = {}): Promise<BrowserInspectResult> {
    await this.ensureSpacesLoaded();
    const req: BrowserInspectRequest = BrowserInspectRequestSchema.parse(rawReq ?? {});
    const clientId = this.wsClient?.getClientId();
    if (req.mode === "spaces") {
      const state = this.getState();
      return {
        ok: true, spaceId: state.activeSpaceId, url: state.url, title: sanitizeSnapshotText(state.title, 300),
        controlMode: state.controlMode, snapshotId: "spaces-only", isDiff: false, elements: [], textExcerpt: "",
        spaces: state.spaces, ...(clientId ? { clientId } : {}), timestamp: nowIso(),
      };
    }
    const resolved = this.tryResolveSpace(req.spaceId);
    if (!resolved.ok) {
      return {
        ok: false, spaceId: req.spaceId ?? this.activeSpaceId, url: "about:blank", title: "",
        controlMode: "ai", snapshotId: "error", isDiff: false, elements: [], textExcerpt: "",
        error: resolved.error, ...(clientId ? { clientId } : {}), timestamp: nowIso(),
      };
    }
    const { space, runtime } = resolved;
    if (runtime.controlMode === "human") {
      const s = this.getSpaceSummary(space.spaceId);
      return this.buildBlockedInspect(space.spaceId, s.url, s.title, runtime.humanRequired?.reason ?? "human_takeover", runtime.humanRequired?.detail ?? "已切换为人工接管模式");
    }
    return this.collectGuardedSnapshot(space.spaceId, runtime, req, { includeScreenshot: Boolean(req.includeScreenshot), maxElements: req.maxElements, signal: opts.signal });
  }

  private async inspectSpaceInternal(
    spaceId: string,
    opts: { returnDiff?: boolean; maxElements?: number; maxTextExcerpt?: number; signal?: AbortSignal },
  ): Promise<BrowserInspectResult> {
    const rt = this.getOrInitRuntime(spaceId);
    if (rt.controlMode === "human") return this.inspect({ spaceId, mode: "full" }, { signal: opts.signal });
    const sinceSnapshotId = this.domBrain.getLatestSnapshotId(spaceId);
    return this.collectGuardedSnapshot(
      spaceId, rt,
      { spaceId, mode: opts.returnDiff && sinceSnapshotId ? "diff" : "full", sinceSnapshotId, maxElements: opts.maxElements },
      { includeScreenshot: false, maxElements: opts.maxElements, maxTextExcerpt: opts.maxTextExcerpt, signal: opts.signal },
    );
  }

  async act(rawReq: unknown, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<BrowserActResult> {
    const res = await this.scheduler.executeAct(rawReq, opts); if (this.persistInFlight) await this.persistQueue; return res;
  }

  async importCookies(rawReq: unknown): Promise<BrowserCookieImportResult> {
    await this.ensureSpacesLoaded();
    const req: BrowserCookieImportRequest = BrowserCookieImportRequestSchema.parse(rawReq);
    const resolved = this.tryResolveSpace(req.spaceId);
    if (!resolved.ok) return { ok: false, spaceId: req.spaceId, domain: "", imported: 0, skipped: req.cookies.length, error: resolved.error };
    const rt = this.getOrInitRuntime(req.spaceId), wasAiBefore = rt.controlMode === "ai", prevHr = rt.humanRequired;
    this.freezeSpaceSync(req.spaceId, "cookies_importing", "human_takeover", "正在导入 Cookie", "正在导入 Cookie");
    rt.mutatingSessionCount += 1;
    const mutationEpoch = rt.controlEpoch;
    await this.cdpDriver.releaseControl(req.spaceId);
    this.domBrain.clearSpace(req.spaceId);
    let result: BrowserCookieImportResult | undefined;
    try {
      result = await importCookiesForSpace(req, { dataDir: this.dataDir, getSessionCookies: this.opts.getSessionCookies });
      return result;
    } finally {
      rt.mutatingSessionCount = Math.max(0, rt.mutatingSessionCount - 1);
      rt.sessionEpoch += 1;
      if (result?.blockedReason) {
        rt.controlMode = "human";
        rt.humanRequired = { reason: result.blockedReason, detail: sanitizeSnapshotText(result.error ?? "Cookie 触发安全策略拦截", 260) };
      } else if (rt.mutatingSessionCount === 0 && rt.controlEpoch === mutationEpoch) {
        if (wasAiBefore && !this.disposed) {
          rt.controlMode = "ai"; rt.humanRequired = null; rt.activity = { status: "idle", updatedAt: nowIso() };
          const view = this.views.get(req.spaceId);
          if (this.isViewAlive(view)) await this.cdpDriver.resumeControl?.(req.spaceId, view.webContents);
        } else {
          rt.controlMode = "human"; rt.humanRequired = prevHr;
        }
      }
      this.emitState();
    }
  }

  async getCookieBridgeInfo(): Promise<{ port: number; url: string; token: string; extensionDir?: string }> {
    await this.ensureSpacesLoaded();
    if (!this.bridgeServer) {
      if (!this.bridgeServerPromise) {
        this.bridgeServerPromise = startCookieBridgeServer({ getSpaces: () => this.spaces, importCookies: (req) => this.importCookies(req) })
          .then((srv) => { this.bridgeServer = srv; this.emitState(); return srv; })
          .catch((err) => { this.bridgeServerPromise = null; throw err; });
      }
      await this.bridgeServerPromise;
    }
    const srv = this.bridgeServer!, extensionDir = resolveCookieExtensionDir(this.opts.extensionDir);
    return { port: srv.port, url: srv.url, token: srv.token, ...(extensionDir ? { extensionDir } : {}) };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.wsClient?.stop();
    if (this.bridgeServerPromise) {
      await this.bridgeServerPromise.catch((err) => this.warnErr("bridgeServer settle skipped", err));
      this.bridgeServerPromise = null;
    }
    if (this.bridgeServer) { await this.bridgeServer.stop(); this.bridgeServer = null; }
    for (const sp of this.spaces) { const rt = this.getOrInitRuntime(sp.spaceId); rt.controlEpoch += 1; rt.sessionEpoch += 1; this.abortSpaceTasks(sp.spaceId, "manager_disposed"); }
    for (const spaceId of this.spaceAbortControllers.keys()) this.abortSpaceTasks(spaceId, "manager_disposed");
    this.attached = false;
    const win = this.attachedHostWindow ?? this.opts.getMainWindow?.();
    this.attachedHostWindow = null;
    // N08: Settle creatingViews BEFORE clearing viewCrashGuards / cdpDriver / views so zero handles leak.
    const pendingCreating = [...this.creatingViews.values()];
    if (pendingCreating.length > 0) {
      for (const item of await Promise.allSettled(pendingCreating)) {
        if (item.status === "fulfilled") this.detachViewPermanently(win, item.value);
      }
      this.creatingViews.clear();
    }
    for (const sp of this.spaces) this.cdpDriver.destroySpace(sp.spaceId);
    for (const spaceId of this.views.keys()) this.cdpDriver.destroySpace(spaceId);
    for (const guard of this.viewCrashGuards.values()) guard.dispose();
    this.viewCrashGuards.clear(); this.viewCrashLimiters.clear(); this.recoveringSpaces.clear();
    for (const view of this.views.values()) this.detachViewPermanently(win, view);
    this.views.clear();
    await this.persistQueue;
  }
}
