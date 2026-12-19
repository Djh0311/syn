import type {
  BrowserActionStep,
  BrowserBounds,
  BrowserControlMode,
  BrowserElementNode,
  BrowserHumanRequiredReason,
  BrowserInspectRequest,
  BrowserInspectResult,
  BrowserStepVerification,
} from "../../shared/contracts/browser";

/**
 * Minimal structural contract matching Electron's `webContents.debugger`
 * so CDP driver logic can run against both live Electron and unit-test mocks.
 */
export interface BrowserDebuggerLike {
  attach(protocolVersion?: string): void;
  detach(): void;
  isAttached(): boolean;
  sendCommand<T = unknown>(method: string, commandParams?: Record<string, unknown>): Promise<T>;
  on(event: "message" | "detach", listener: (...args: any[]) => void): unknown;
  removeListener(event: "message" | "detach", listener: (...args: any[]) => void): unknown;
}

/**
 * Structural WebContents contract shared across BrowserCdpDriver, BrowserDomBrain,
 * TaskScheduler, and BrowserEngineManager.
 */
export interface BrowserDriverWebContentsLike {
  loadURL(url: string): Promise<void>;
  getURL(): string;
  getTitle(): string;
  isLoading?(): boolean;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  reload(): void;
  stop?(): void;
  executeJavaScript<T = unknown>(code: string, userGesture?: boolean): Promise<T>;
  capturePage?(): Promise<{ toDataURL(): string }>;
  on?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
  setWindowOpenHandler?(handler: (details: { url: string }) => { action: "allow" | "deny" }): void;
  isDestroyed?(): boolean;
  close?(): void;
  getZoomFactor?(): number;
  setBackgroundThrottling?(allowed: boolean): void;
  debugger?: BrowserDebuggerLike;
}

export interface BrowserDialogRecord {
  type: string;
  message: string;
  action: "dismissed";
}

export interface BrowserWarmSurfaceResult {
  ready: boolean;
  reason?: string;
}

/**
 * Execution guard context passed from TaskScheduler/BrowserEngineManager into BrowserCdpDriver.
 * Every input dispatch must re-check `signal.aborted` and `isControlAlive()` immediately prior
 * to sending real pointer/keyboard commands.
 */
export interface BrowserStepExecutionContext {
  spaceId: string;
  partition: string;
  enqueuedEpoch: number;
  signal: AbortSignal;
  isControlAlive: () => boolean;
  ensureWarmSurface: () => Promise<BrowserWarmSurfaceResult>;
  getNavSeq: () => number;
  waitForLoadQuiet?: (timeoutMs?: number) => Promise<void>;
}

export interface StepExecutionOutcome {
  ok: boolean;
  dispatchedInput: boolean;
  verification: BrowserStepVerification;
  extractedText?: string;
  targetText?: string;
  error?: string;
  blockedReason?: string;
  humanRequired?: {
    reason: BrowserHumanRequiredReason | string;
    detail: string;
  };
}

/**
 * Cached DOM element metadata retained per space for backendNodeId + context fingerprint matching.
 */
export interface StoredDomRefMeta {
  ref: string;
  backendNodeId?: number;
  frameId?: string;
  tag: string;
  role: string;
  name: string;
  text?: string;
  value?: string;
  href?: string;
  contextKey?: string;
  inIframe?: boolean;
  inShadow?: boolean;
  occluded?: boolean;
  crossOriginFrame?: boolean;
  inputType?: string;
  bounds?: BrowserBounds;
  docSeq?: number;
  superseded?: boolean;
}

export interface BrowserStoredSnapshotEntry {
  snapshotId: string;
  url: string;
  elements: BrowserElementNode[];
  refMetaByRef?: ReadonlyMap<string, StoredDomRefMeta>;
}

export interface BrowserCollectSnapshotOptions {
  spaceId: string;
  controlMode: BrowserControlMode;
  request?: BrowserInspectRequest;
  screenshotDataUrl?: string;
  includeScreenshot?: boolean;
  humanRequired?: {
    reason: BrowserHumanRequiredReason | string;
    detail: string;
  } | null;
  maxElements?: number;
  maxTextExcerpt?: number;
  signal?: AbortSignal;
  isControlAlive?: () => boolean;
  timeoutMs?: number;
  onWarning?: (msg: string) => void;
  cdpDriver?: IBrowserCdpDriver;
}

export interface IBrowserDomBrain {
  collectSnapshot(
    wc: BrowserDriverWebContentsLike,
    opts: BrowserCollectSnapshotOptions,
  ): Promise<BrowserInspectResult>;
  clearSpace(spaceId: string): void;
  lookupRefMeta(spaceId: string, ref: string): StoredDomRefMeta | undefined;
  storeSnapshot(spaceId: string, entry: BrowserStoredSnapshotEntry): void;
  getLatestElements(spaceId: string): BrowserElementNode[];
  getLatestSnapshotId(spaceId: string): string | undefined;
  inspectStepForHighRisk(
    spaceId: string,
    step: BrowserActionStep,
    currentUrl?: string,
  ): {
    blocked: boolean;
    reason?: BrowserHumanRequiredReason;
    detail?: string;
  };
}

export interface IBrowserCdpDriver {
  attachView(
    spaceId: string,
    wc: BrowserDriverWebContentsLike,
    opts?: { releasedByHuman?: boolean },
  ): void;
  onViewNavigated(spaceId: string): Promise<void>;
  releaseControl(spaceId: string): Promise<void>;
  resumeControl?(spaceId: string, wc?: BrowserDriverWebContentsLike): Promise<void>;
  prepareForNavigation?(
    spaceId: string,
    wc: BrowserDriverWebContentsLike,
    opts?: { signal?: AbortSignal },
  ): Promise<boolean>;
  setFileChooserHandler?(handler: (spaceId: string) => void): void;
  destroySpace(spaceId: string): void;
  consumeRecentDialogs(spaceId: string): BrowserDialogRecord[];
  executeStep(
    wc: BrowserDriverWebContentsLike,
    step: BrowserActionStep,
    ctx: BrowserStepExecutionContext,
    brain: IBrowserDomBrain,
  ): Promise<StepExecutionOutcome>;
  sendCommand?<T = unknown>(
    spaceId: string,
    wc: BrowserDriverWebContentsLike,
    method: string,
    commandParams?: Record<string, unknown>,
    guard?: { signal?: AbortSignal; isControlAlive?: () => boolean },
  ): Promise<T>;
}
