import { randomUUID } from "node:crypto";
import {
  checkBrowserUrlPolicy, checkHighRiskActionText, detectCaptchaOrTwoFactor,
  isHighRiskActionLabel, sanitizeSnapshotText, type CaptchaTwoFactorSignals,
} from "../../shared/browserBlacklist";
import type {
  BrowserActionStep, BrowserControlMode, BrowserElementNode,
  BrowserHumanRequiredReason, BrowserInspectRequest, BrowserInspectResult,
} from "../../shared/contracts/browser";
import type {
  BrowserCollectSnapshotOptions, BrowserDriverWebContentsLike,
  BrowserStoredSnapshotEntry, IBrowserCdpDriver, IBrowserDomBrain, StoredDomRefMeta,
} from "./browserTypes";

export interface RawDomCapture {
  url: string; title: string; textExcerpt: string;
  elements: Array<BrowserElementNode & { inputType?: string; backendNodeId?: number; frameId?: string }>;
  markers?: string[]; hasPasswordInput?: boolean; hasOtpInput?: boolean; hasVisibleInput?: boolean;
  truncatedDom?: boolean; docToken?: string; docSeq?: number; supersededRefs?: string[];
}
export interface SnapshotDiff { added: BrowserElementNode[]; removedRefs: string[]; changed: BrowserElementNode[]; }

interface SpaceDomState {
  snapshots: BrowserStoredSnapshotEntry[]; nextRefFloor: number; docSeq: number;
  lastDocToken?: string; refHistory: Map<string, StoredDomRefMeta>;
}
interface CdpDomNodeLike { children?: CdpDomNodeLike[]; shadowRoots?: CdpDomNodeLike[]; contentDocument?: CdpDomNodeLike; }

const MAX_SNAPSHOTS_PER_SPACE = 20, MAX_REF_HISTORY_PER_SPACE = 4_000;
const MAX_CDP_DOM_NODES = 15_000, MAX_CDP_BIND_REFS = 120;
const DEFAULT_MAX_ELEMENTS = 120, DEFAULT_MAX_TEXT_EXCERPT = 4000;
let enrichSeq = 0;

const VALID_HUMAN_REASONS = new Set<BrowserHumanRequiredReason>([
  "captcha", "two_factor", "payment_blocked", "password_domain_blocked",
  "human_takeover", "forbidden_protocol", "file_picker_required", "cross_origin_frame",
]);
const normalizeHumanReason = (r: string): BrowserHumanRequiredReason =>
  VALID_HUMAN_REASONS.has(r as BrowserHumanRequiredReason) ? (r as BrowserHumanRequiredReason) : "human_takeover";
const parseRefNum = (ref: string): number => { const m = /^@e?(\d+)$/.exec(ref.trim()); return m ? Number(m[1]) : 0; };
export const createSnapshotId = (): string => `snap_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, timeoutMs: number, timeoutError: string): Promise<T> {
  if (signal?.aborted) {
    let suppressedErr = "";
    promise.catch((err) => { suppressedErr = err instanceof Error ? err.message : String(err); return suppressedErr; });
    return Promise.reject(new Error("SPACE_CONTROL_CHANGED"));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(new Error("SPACE_CONTROL_CHANGED")));
    const timer = setTimeout(() => finish(() => reject(new Error(timeoutError))), timeoutMs);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    promise.then((val) => finish(() => resolve(val)), (err) => finish(() => reject(err)));
  });
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(false); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(!signal?.aborted); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function execJsWithTransientRetry<T>(
  wc: { isLoading?(): boolean; executeJavaScript<R = unknown>(code: string): Promise<R> },
  code: string, signal: AbortSignal | undefined, timeoutMs: number, timeoutError: string,
): Promise<T> {
  try {
    return await raceWithAbort(wc.executeJavaScript<T>(code), signal, timeoutMs, timeoutError);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const isTransient = errMsg !== timeoutError && errMsg !== "SPACE_CONTROL_CHANGED" &&
      Boolean(wc.isLoading?.() || /Render frame was disposed|Script failed to execute/i.test(errMsg));
    if (signal?.aborted || !isTransient) throw err;
    if (!(await sleepAbortable(120, signal))) throw new Error("SPACE_CONTROL_CHANGED");
    return raceWithAbort(wc.executeJavaScript<T>(code), signal, timeoutMs, timeoutError);
  }
}

function normalizeElementNode(
  raw: RawDomCapture["elements"][number], index: number, docSeq: number,
): { node: BrowserElementNode; meta: StoredDomRefMeta } {
  const ref = raw.ref?.trim() || `@e${index + 1}`, tag = (raw.tag || "div").toLowerCase();
  const inputType = (raw.inputType || "").toLowerCase();
  const isPwd = inputType === "password" || raw.role === "password" || /\bpassword\b/i.test(raw.name || "");
  const name = sanitizeSnapshotText(raw.name || "", 160);
  const text = raw.text ? sanitizeSnapshotText(raw.text, 240) : undefined;
  const value = isPwd || raw.value === undefined ? undefined : sanitizeSnapshotText(raw.value, 200);
  const href = raw.href ? sanitizeSnapshotText(raw.href, 320) : undefined;
  const contextKey = raw.contextKey ? sanitizeSnapshotText(raw.contextKey, 160) : undefined;

  const node: BrowserElementNode = {
    ref, role: raw.role || tag, tag, name,
    ...(text ? { text } : {}), ...(value !== undefined ? { value } : {}), ...(href ? { href } : {}),
    ...(raw.disabled !== undefined ? { disabled: Boolean(raw.disabled) } : {}),
    ...(raw.checked !== undefined ? { checked: Boolean(raw.checked) } : {}),
    ...(raw.bounds ? { bounds: raw.bounds } : {}), ...(contextKey ? { contextKey } : {}),
    ...(raw.inIframe ? { inIframe: true } : {}), ...(raw.inShadow ? { inShadow: true } : {}),
    ...(raw.occluded ? { occluded: true } : {}), ...(raw.crossOriginFrame ? { crossOriginFrame: true } : {}),
  };
  return {
    node,
    meta: {
      ...node, docSeq,
      ...(raw.backendNodeId !== undefined ? { backendNodeId: raw.backendNodeId } : {}),
      ...(raw.frameId ? { frameId: raw.frameId } : {}),
      ...(inputType ? { inputType } : {}),
    },
  };
}

function elementsEqual(a: BrowserElementNode, b: BrowserElementNode): boolean {
  return (
    a.role === b.role && a.tag === b.tag && a.name === b.name &&
    (a.text ?? "") === (b.text ?? "") && (a.value ?? "") === (b.value ?? "") &&
    (a.href ?? "") === (b.href ?? "") && (a.contextKey ?? "") === (b.contextKey ?? "") &&
    Boolean(a.disabled) === Boolean(b.disabled) && Boolean(a.checked) === Boolean(b.checked) &&
    Boolean(a.occluded) === Boolean(b.occluded) && Boolean(a.inIframe) === Boolean(b.inIframe) &&
    Boolean(a.inShadow) === Boolean(b.inShadow) && Boolean(a.crossOriginFrame) === Boolean(b.crossOriginFrame)
  );
}

function metaIdentityChanged(prev: StoredDomRefMeta, next: StoredDomRefMeta): boolean {
  return (
    prev.tag !== next.tag || prev.role !== next.role || prev.name !== next.name ||
    (prev.href ?? "") !== (next.href ?? "") || (prev.contextKey ?? "") !== (next.contextKey ?? "") ||
    (prev.docSeq !== undefined && next.docSeq !== undefined && prev.docSeq !== next.docSeq)
  );
}

export function computeSnapshotDiff(prev: readonly BrowserElementNode[], next: readonly BrowserElementNode[]): SnapshotDiff {
  const prevByRef = new Map(prev.map((n) => [n.ref, n])), nextByRef = new Map(next.map((n) => [n.ref, n]));
  const added: BrowserElementNode[] = [], changed: BrowserElementNode[] = [], removedRefs: string[] = [];
  for (const node of next) {
    const oldNode = prevByRef.get(node.ref);
    if (!oldNode) added.push(node); else if (!elementsEqual(oldNode, node)) changed.push(node);
  }
  for (const oldNode of prev) if (!nextByRef.has(oldNode.ref)) removedRefs.push(oldNode.ref);
  return { added, removedRefs, changed };
}

function exceedsCdpNodeBudget(root: CdpDomNodeLike | undefined, limit: number): boolean {
  if (!root) return false;
  const stack: CdpDomNodeLike[] = [root];
  let count = 0;
  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (++count > limit) return true;
    if (curr.children) stack.push(...curr.children);
    if (curr.shadowRoots) stack.push(...curr.shadowRoots);
    if (curr.contentDocument) stack.push(curr.contentDocument);
  }
  return false;
}

async function sendCdpCommand<T>(
  spaceId: string, wc: BrowserDriverWebContentsLike, cdpDriver: IBrowserCdpDriver | undefined,
  method: string, params?: Record<string, unknown>,
  guard?: { signal?: AbortSignal; isControlAlive?: () => boolean },
): Promise<T> {
  if (guard?.signal?.aborted || (guard?.isControlAlive && !guard.isControlAlive())) throw new Error("SPACE_CONTROL_CHANGED");
  if (cdpDriver?.sendCommand) return cdpDriver.sendCommand<T>(spaceId, wc, method, params, guard);
  if (!wc.debugger) throw new Error("CDP_DEBUGGER_UNAVAILABLE");
  if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
  return wc.debugger.sendCommand<T>(method, params);
}

async function enrichCaptureWithBackendNodeIds(
  spaceId: string, wc: BrowserDriverWebContentsLike, cdpDriver: IBrowserCdpDriver | undefined,
  capture: RawDomCapture, guard: { signal?: AbortSignal; isControlAlive: () => boolean },
): Promise<{ truncatedDom: boolean; cdpError?: string }> {
  if (!wc.debugger || capture.elements.length === 0 || !guard.isControlAlive()) return { truncatedDom: Boolean(capture.truncatedDom) };
  let truncatedDom = Boolean(capture.truncatedDom), createdObjectGroup = false;
  const objectGroup = `syn-dom-brain-${++enrichSeq}`;
  try {
    const docResp = await sendCdpCommand<{ root?: CdpDomNodeLike }>(spaceId, wc, cdpDriver, "DOM.getDocument", { depth: 6, pierce: true }, guard);
    if (exceedsCdpNodeBudget(docResp?.root, MAX_CDP_DOM_NODES)) truncatedDom = true;
    const refsToBind = capture.elements.filter((el) => !el.crossOriginFrame && el.ref).slice(0, MAX_CDP_BIND_REFS).map((el) => el.ref);
    if (refsToBind.length === 0 || !guard.isControlAlive()) return { truncatedDom };
    const evalRes = await sendCdpCommand<{ result?: { objectId?: string } }>(spaceId, wc, cdpDriver, "Runtime.evaluate", {
      expression: `(() => {
        const reg = window[Symbol.for("__syn_dom_reg_v2__")], out = Object.create(null);
        if (!reg || !reg.refToEl) return out;
        for (const ref of ${JSON.stringify(refsToBind)}) {
          const wr = reg.refToEl.get(ref), el = wr && wr.deref ? wr.deref() : null;
          if (el && el.isConnected) out[ref] = el;
        }
        return out;
      })()`,
      objectGroup, returnByValue: false,
    }, guard);
    createdObjectGroup = true;
    const mapObjectId = evalRes?.result?.objectId;
    if (!mapObjectId || !guard.isControlAlive()) return { truncatedDom };
    const propsRes = await sendCdpCommand<{ result?: Array<{ name: string; value?: { objectId?: string } }> }>(
      spaceId, wc, cdpDriver, "Runtime.getProperties", { objectId: mapObjectId, ownProperties: true }, guard,
    );
    const byRef = new Map(capture.elements.map((item) => [item.ref, item]));
    for (const entry of propsRes?.result ?? []) {
      if (!guard.isControlAlive()) break;
      const target = byRef.get(entry.name), nodeObjectId = entry.value?.objectId;
      if (!target || !nodeObjectId) continue;
      try {
        const desc = await sendCdpCommand<{ node?: { backendNodeId?: number; frameId?: string } }>(
          spaceId, wc, cdpDriver, "DOM.describeNode", { objectId: nodeObjectId }, guard,
        );
        if (typeof desc?.node?.backendNodeId === "number") target.backendNodeId = desc.node.backendNodeId;
        if (typeof desc?.node?.frameId === "string") target.frameId = desc.node.frameId;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        if (/detached|destroyed|SPACE_CONTROL_CHANGED/i.test(detail)) return { truncatedDom, cdpError: detail };
      }
    }
    return { truncatedDom };
  } catch (err) {
    return { truncatedDom, cdpError: err instanceof Error ? err.message : String(err) };
  } finally {
    if (createdObjectGroup && guard.isControlAlive() && wc.debugger?.isAttached()) {
      await sendCdpCommand(spaceId, wc, cdpDriver, "Runtime.releaseObjectGroup", { objectGroup }, guard).catch(
        (err) => (err instanceof Error ? err.message : String(err)),
      );
    }
  }
}

export class BrowserDomBrain implements IBrowserDomBrain {
  private readonly statesBySpace = new Map<string, SpaceDomState>();

  private getOrCreateSpaceState(spaceId: string): SpaceDomState {
    let state = this.statesBySpace.get(spaceId);
    if (!state) { state = { snapshots: [], nextRefFloor: 1, docSeq: 0, refHistory: new Map() }; this.statesBySpace.set(spaceId, state); }
    return state;
  }

  getLatestElements(spaceId: string): BrowserElementNode[] {
    const h = this.statesBySpace.get(spaceId)?.snapshots; return h && h.length > 0 ? h[h.length - 1]!.elements : [];
  }
  getLatestSnapshotId(spaceId: string): string | undefined {
    const h = this.statesBySpace.get(spaceId)?.snapshots; return h && h.length > 0 ? h[h.length - 1]!.snapshotId : undefined;
  }

  lookupRefMeta(spaceId: string, ref: string): StoredDomRefMeta | undefined {
    const state = this.statesBySpace.get(spaceId);
    if (!state) return undefined;
    const fromHistory = state.refHistory.get(ref);
    if (fromHistory) return fromHistory;
    for (let i = state.snapshots.length - 1; i >= 0; i -= 1) {
      const entry = state.snapshots[i]!, hit = entry.refMetaByRef?.get(ref);
      if (hit) return hit;
      const node = entry.elements.find((el) => el.ref === ref);
      if (node) return { ...node };
    }
    return undefined;
  }

  private recordRefMeta(state: SpaceDomState, meta: StoredDomRefMeta): void {
    const existing = state.refHistory.get(meta.ref);
    if (!existing) {
      if (state.refHistory.size >= MAX_REF_HISTORY_PER_SPACE) {
        const oldestKey = state.refHistory.keys().next().value;
        if (oldestKey !== undefined) state.refHistory.delete(oldestKey);
      }
      state.refHistory.set(meta.ref, { ...meta, docSeq: meta.docSeq ?? (state.docSeq || undefined) });
      return;
    }
    if (existing.superseded || metaIdentityChanged(existing, meta)) {
      state.refHistory.set(meta.ref, { ...existing, superseded: true });
      return;
    }
    state.refHistory.set(meta.ref, {
      ...existing,
      ...(meta.backendNodeId !== undefined ? { backendNodeId: meta.backendNodeId } : {}),
      ...(meta.frameId ? { frameId: meta.frameId } : {}),
      ...(meta.bounds ? { bounds: meta.bounds } : {}),
      ...(meta.value !== undefined ? { value: meta.value } : {}),
      ...(meta.occluded !== undefined ? { occluded: meta.occluded } : {}),
      ...(meta.inputType ? { inputType: meta.inputType } : {}),
    });
  }

  storeSnapshot(spaceId: string, entry: BrowserStoredSnapshotEntry): void {
    const state = this.getOrCreateSpaceState(spaceId);
    let maxRefNum = 0;
    if (entry.refMetaByRef) {
      for (const meta of entry.refMetaByRef.values()) { this.recordRefMeta(state, meta); maxRefNum = Math.max(maxRefNum, parseRefNum(meta.ref)); }
    } else {
      for (const node of entry.elements) { this.recordRefMeta(state, { ...node, docSeq: state.docSeq || undefined }); maxRefNum = Math.max(maxRefNum, parseRefNum(node.ref)); }
    }
    if (maxRefNum >= state.nextRefFloor) state.nextRefFloor = maxRefNum + 1;
    state.snapshots.push(entry);
    if (state.snapshots.length > MAX_SNAPSHOTS_PER_SPACE) state.snapshots.splice(0, state.snapshots.length - MAX_SNAPSHOTS_PER_SPACE);
  }

  clearSpace(spaceId: string): void {
    const prev = this.statesBySpace.get(spaceId);
    if (!prev) return;
    prev.snapshots.length = 0; prev.refHistory.clear(); prev.lastDocToken = undefined; prev.docSeq += 1;
  }

  private buildBlockedInspectResult(
    spaceId: string, url: string, title: string, controlMode: BrowserControlMode, reason: BrowserHumanRequiredReason, detail: string,
  ): BrowserInspectResult {
    this.clearSpace(spaceId);
    return {
      ok: false, spaceId, url, title: sanitizeSnapshotText(title || "", 200),
      controlMode, snapshotId: createSnapshotId(), isDiff: false, elements: [], textExcerpt: "",
      humanRequired: { reason, detail: sanitizeSnapshotText(detail, 240) }, blocked: true, timestamp: new Date().toISOString(),
    };
  }

  private checkPreBlock(
    url: string, controlMode: BrowserControlMode, humanRequired?: { reason: BrowserHumanRequiredReason | string; detail: string } | null,
  ): { reason: BrowserHumanRequiredReason; detail: string } | null {
    if (controlMode === "human") {
      return { reason: humanRequired ? normalizeHumanReason(humanRequired.reason) : "human_takeover", detail: humanRequired?.detail ?? "当前工作区处于人工接管模式，已停止采样与截图以保护隐私" };
    }
    if (humanRequired) return { reason: normalizeHumanReason(humanRequired.reason), detail: humanRequired.detail };
    const policy = checkBrowserUrlPolicy(url);
    return !policy.allowed && policy.reason ? { reason: policy.reason, detail: policy.detail ?? "当前页面触发安全策略拦截" } : null;
  }

  private detectCaptureBlock(capture: RawDomCapture): { reason: BrowserHumanRequiredReason; detail: string } | null {
    const policy = checkBrowserUrlPolicy(capture.url);
    if (!policy.allowed && policy.reason) return { reason: policy.reason, detail: policy.detail ?? "当前页面触发安全策略拦截" };
    const ch = detectCaptchaOrTwoFactor({
      url: capture.url, title: sanitizeSnapshotText(capture.title || "", 200),
      text: sanitizeSnapshotText(capture.textExcerpt || "", 4000), markers: capture.markers,
      hasPasswordInput: capture.hasPasswordInput, hasOtpInput: capture.hasOtpInput, hasVisibleInput: capture.hasVisibleInput,
    });
    return ch.detected && ch.reason ? { reason: ch.reason, detail: ch.detail ?? "检测到验证码或二次验证，已停止自动操作并转人工" } : null;
  }

  async collectSnapshot(wc: BrowserDriverWebContentsLike, opts: BrowserCollectSnapshotOptions): Promise<BrowserInspectResult> {
    const liveUrl = wc.getURL() || "about:blank", liveTitle = wc.getTitle() || "";
    const isAlive = (): boolean => !opts.signal?.aborted && (opts.isControlAlive ? opts.isControlAlive() : opts.controlMode === "ai");
    const humanAbort = (u: string, t: string) => this.buildBlockedInspectResult(opts.spaceId, u, t, "human", "human_takeover", "人工已接管");
    if (!isAlive()) return humanAbort(liveUrl, liveTitle);
    const preBlock = this.checkPreBlock(liveUrl, opts.controlMode, opts.humanRequired);
    if (preBlock) return this.buildBlockedInspectResult(opts.spaceId, liveUrl, liveTitle, opts.controlMode, preBlock.reason, preBlock.detail);

    const state = this.getOrCreateSpaceState(opts.spaceId);
    const maxElements = opts.maxElements ?? opts.request?.maxElements ?? DEFAULT_MAX_ELEMENTS;
    const maxTextExcerpt = opts.maxTextExcerpt ?? DEFAULT_MAX_TEXT_EXCERPT;
    const timeoutMs = opts.timeoutMs ?? 10_000;
    let raw: RawDomCapture | undefined;
    try {
      raw = await execJsWithTransientRetry<RawDomCapture>(
        wc,
        buildDomCaptureScript(maxElements, maxTextExcerpt, state.nextRefFloor, state.lastDocToken, state.docSeq),
        opts.signal,
        timeoutMs,
        "SNAPSHOT_CAPTURE_TIMEOUT",
      );
    } catch (err) {
      if (!isAlive()) return humanAbort(liveUrl, liveTitle);
      const errMsg = err instanceof Error ? err.message : String(err);
      opts.onWarning?.(`[domBrain] snapshot capture failed: ${errMsg}`);
      return this.buildBlockedInspectResult(opts.spaceId, liveUrl, liveTitle, opts.controlMode, "human_takeover", "页面快照采集异常或超时，已暂停自动读取以保护敏感内容");
    }
    const capture: RawDomCapture = {
      url: raw?.url || liveUrl, title: raw?.title ?? liveTitle, textExcerpt: raw?.textExcerpt ?? "",
      elements: Array.isArray(raw?.elements) ? raw.elements : [], markers: raw?.markers,
      hasPasswordInput: raw?.hasPasswordInput, hasOtpInput: raw?.hasOtpInput, hasVisibleInput: raw?.hasVisibleInput,
      truncatedDom: raw?.truncatedDom, docToken: raw?.docToken, docSeq: raw?.docSeq, supersededRefs: raw?.supersededRefs,
    };
    if (!isAlive()) return humanAbort(capture.url, capture.title);
    const captureBlock = this.detectCaptureBlock(capture);
    if (captureBlock) return this.buildBlockedInspectResult(opts.spaceId, capture.url, capture.title, opts.controlMode, captureBlock.reason, captureBlock.detail);

    const bindOutcome = await enrichCaptureWithBackendNodeIds(opts.spaceId, wc, opts.cdpDriver, capture, { signal: opts.signal, isControlAlive: isAlive });
    if (bindOutcome.truncatedDom) capture.truncatedDom = true;
    if (bindOutcome.cdpError) opts.onWarning?.(`[domBrain] CDP node enrichment degraded: ${bindOutcome.cdpError}`);
    if (!isAlive()) return humanAbort(capture.url, capture.title);

    let screenshotDataUrl = opts.screenshotDataUrl;
    if ((opts.includeScreenshot ?? opts.request?.includeScreenshot) && !screenshotDataUrl && wc.capturePage) {
      if (!isAlive()) return humanAbort(capture.url, capture.title);
      const preShotBlock = await probeDomSecurityBlock(wc, { signal: opts.signal, timeoutMs: Math.min(3_000, timeoutMs) });
      if (!isAlive()) return humanAbort(capture.url, capture.title);
      if (preShotBlock) return this.buildBlockedInspectResult(opts.spaceId, capture.url, capture.title, opts.controlMode, preShotBlock.reason, preShotBlock.detail);
      try {
        screenshotDataUrl = (await raceWithAbort(wc.capturePage(), opts.signal, timeoutMs, "SCREENSHOT_CAPTURE_TIMEOUT")).toDataURL();
      } catch (err) {
        screenshotDataUrl = undefined;
        if (!isAlive()) return humanAbort(capture.url, capture.title);
        const errMsg = err instanceof Error ? err.message : String(err);
        opts.onWarning?.(`[domBrain] capturePage failed: ${errMsg}`);
        if (errMsg.includes("destroyed")) {
          return this.buildBlockedInspectResult(opts.spaceId, capture.url, capture.title, opts.controlMode, "human_takeover", "页面视图已销毁，无法完成快照");
        }
      }
    }
    if (!isAlive()) return humanAbort(capture.url, capture.title);
    const result = this.buildInspectResult({
      spaceId: opts.spaceId, controlMode: opts.controlMode, capture, request: opts.request,
      screenshotDataUrl, humanRequired: opts.humanRequired, maxElements, maxTextExcerpt,
    });
    return isAlive() ? result : humanAbort(capture.url, capture.title);
  }

  buildInspectResult(opts: {
    spaceId: string; controlMode: BrowserControlMode; capture: RawDomCapture; request?: BrowserInspectRequest;
    screenshotDataUrl?: string; humanRequired?: { reason: BrowserHumanRequiredReason | string; detail: string } | null;
    maxElements?: number; maxTextExcerpt?: number;
  }): BrowserInspectResult {
    const block = this.checkPreBlock(opts.capture.url, opts.controlMode, opts.humanRequired) ?? this.detectCaptureBlock(opts.capture);
    if (block) return this.buildBlockedInspectResult(opts.spaceId, opts.capture.url, opts.capture.title, opts.controlMode, block.reason, block.detail);

    const state = this.getOrCreateSpaceState(opts.spaceId);
    if (opts.capture.docToken && opts.capture.docToken !== state.lastDocToken) { state.docSeq += 1; state.lastDocToken = opts.capture.docToken; }
    else if (state.docSeq === 0) state.docSeq = 1;
    for (const oldRef of opts.capture.supersededRefs ?? []) {
      const existing = state.refHistory.get(oldRef);
      if (existing) state.refHistory.set(oldRef, { ...existing, superseded: true });
    }

    const maxElements = opts.maxElements ?? opts.request?.maxElements ?? DEFAULT_MAX_ELEMENTS;
    const maxTextExcerpt = opts.maxTextExcerpt ?? DEFAULT_MAX_TEXT_EXCERPT;
    const safeTitle = sanitizeSnapshotText(opts.capture.title || "", 200);
    const safeExcerpt = sanitizeSnapshotText(opts.capture.textExcerpt || "", maxTextExcerpt);
    const truncatedDom = Boolean(opts.capture.truncatedDom || opts.capture.elements.length > maxElements || (opts.capture.textExcerpt || "").length > maxTextExcerpt);

    const normalizedElements: BrowserElementNode[] = [], refMetaByRef = new Map<string, StoredDomRefMeta>();
    for (const [index, raw] of opts.capture.elements.slice(0, maxElements).entries()) {
      const { node, meta } = normalizeElementNode(raw, index, state.docSeq);
      normalizedElements.push(node); refMetaByRef.set(meta.ref, meta);
    }

    const snapshotId = createSnapshotId();
    const baseEntry = opts.request?.sinceSnapshotId
      ? state.snapshots.find((entry) => entry.snapshotId === opts.request?.sinceSnapshotId)
      : state.snapshots[state.snapshots.length - 1];
    let isDiff = false, baseSnapshotId: string | undefined, elementsOut = normalizedElements;
    let added: BrowserElementNode[] | undefined, removedRefs: string[] | undefined, changed: BrowserElementNode[] | undefined;
    if (opts.request?.mode === "diff" && baseEntry) {
      const diff = computeSnapshotDiff(baseEntry.elements, normalizedElements);
      isDiff = true; baseSnapshotId = baseEntry.snapshotId; added = diff.added; removedRefs = diff.removedRefs; changed = diff.changed; elementsOut = [];
    }
    this.storeSnapshot(opts.spaceId, { snapshotId, elements: normalizedElements, url: opts.capture.url, refMetaByRef });

    return {
      ok: true, spaceId: opts.spaceId, url: opts.capture.url, title: safeTitle, controlMode: opts.controlMode,
      snapshotId, ...(baseSnapshotId ? { baseSnapshotId } : {}), isDiff, elements: elementsOut,
      ...(added ? { added } : {}), ...(removedRefs ? { removedRefs } : {}), ...(changed ? { changed } : {}),
      textExcerpt: safeExcerpt, ...(opts.screenshotDataUrl ? { screenshotDataUrl: opts.screenshotDataUrl } : {}),
      ...(truncatedDom ? { truncatedDom: true } : {}), timestamp: new Date().toISOString(),
    };
  }

  inspectStepForHighRisk(spaceId: string, step: BrowserActionStep, currentUrl?: string): { blocked: boolean; reason?: BrowserHumanRequiredReason; detail?: string } {
    if (step.type === "navigate") {
      const p = checkBrowserUrlPolicy(step.url);
      return p.allowed ? { blocked: false } : { blocked: true, reason: p.reason ?? "forbidden_protocol", detail: p.detail ?? "目标 URL 被安全策略拦截" };
    }
    if (currentUrl) {
      const lp = checkBrowserUrlPolicy(currentUrl);
      if (!lp.allowed) return { blocked: true, reason: lp.reason ?? "forbidden_protocol", detail: lp.detail ?? "当前页面 URL 被安全策略拦截" };
    }
    const isPointerOrInput = step.type === "click" || step.type === "type" || step.type === "select";
    const candidates: string[] = [];
    if (step.type === "click" && typeof step.text === "string") candidates.push(step.text);
    if (isPointerOrInput && "ref" in step && typeof step.ref === "string") {
      const meta = this.lookupRefMeta(spaceId, step.ref);
      if (meta) {
        if (meta.crossOriginFrame) return { blocked: true, reason: "cross_origin_frame", detail: "目标位于跨源 iframe 中，需人工在面板接管操作" };
        if (meta.inputType === "password") return { blocked: true, reason: "password_domain_blocked", detail: "禁止自动操作或填写密码输入框" };
        if (meta.inputType === "file") return { blocked: true, reason: "file_picker_required", detail: "文件上传需人工在面板接管选择本地文件" };
        candidates.push(meta.name, meta.text ?? "", meta.value ?? "");
      }
    }
    if (isPointerOrInput) {
      for (const candidate of candidates) {
        if (!isHighRiskActionLabel(candidate)) continue;
        const check = checkHighRiskActionText(candidate);
        if (check.blocked) return { blocked: true, reason: check.reason ?? "payment_blocked", detail: check.detail };
      }
    }
    return { blocked: false };
  }
}

const DOM_SECURITY_HELPERS = `
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const win = el.ownerDocument && el.ownerDocument.defaultView ? el.ownerDocument.defaultView : window, st = win.getComputedStyle(el);
    if (!st || st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
    const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0;
  };
  const collectMarkers = (root, markers) => {
    for (const [label, sel] of [
      ["cf-turnstile", ".cf-turnstile, iframe[src*='challenges.cloudflare.com']"], ["g-recaptcha", ".g-recaptcha, iframe[src*='recaptcha']"],
      ["h-captcha", ".h-captcha, iframe[src*='hcaptcha']"], ["geetest", ".geetest_holder, .geetest_widget"],
      ["captcha_input", "input[name*='captcha' i], input[id*='captcha' i], img[src*='captcha' i]"]
    ]) { if (!markers.includes(label) && root.querySelector && root.querySelector(sel)) markers.push(label); }
  };
  const scanInputFlags = (el, flags) => {
    const tag = (el.tagName || "").toLowerCase();
    if (tag === "input") {
      const t = ((el.getAttribute("type") || "text") + "").toLowerCase();
      if (t === "password") flags.hasPasswordInput = true;
      if (isVisible(el)) {
        if (!["hidden", "checkbox", "radio", "submit", "button", "reset", "file", "image", "range", "color"].includes(t)) flags.hasVisibleInput = true;
        const ac = (el.getAttribute("autocomplete") || "").toLowerCase(), nm = (el.getAttribute("name") || el.id || "").toLowerCase();
        if (ac === "one-time-code" || /(?:otp|totp|2fa)/i.test(nm)) flags.hasOtpInput = true;
      }
    } else if (tag === "textarea" && isVisible(el)) flags.hasVisibleInput = true;
  };
`;

export function buildDomChallengeProbeScript(): string {
  return `(() => {
    ${DOM_SECURITY_HELPERS}
    const markers = [], textParts = [], errs = [], flags = { hasPasswordInput: false, hasOtpInput: false, hasVisibleInput: false };
    const scan = (root, depth) => {
      if (!root || depth > 4) return;
      collectMarkers(root, markers);
      if (root.body) { const c = String(root.body.innerText || root.body.textContent || "").trim(); if (c) textParts.push(c.slice(0, 1200)); }
      for (const el of (root.querySelectorAll ? root.querySelectorAll("*") : [])) {
        scanInputFlags(el, flags);
        if (el.shadowRoot) scan(el.shadowRoot, depth + 1);
        if ((el.tagName || "").toLowerCase() === "iframe") {
          if (/recaptcha|hcaptcha|challenges\\.cloudflare\\.com|captcha/i.test(el.getAttribute("src") || "") && !markers.includes("captcha_iframe")) markers.push("captcha_iframe");
          try { if (el.contentDocument) scan(el.contentDocument, depth + 1); }
          catch (err) { errs.push(String(err && err.message ? err.message : err)); }
        }
      }
    };
    scan(document, 0);
    return { url: String(location.href || ""), title: String(document.title || ""), text: textParts.join("\\n").slice(0, 2000), markers, ...flags };
  })()`;
}

export function buildDomCaptureScript(
  maxElements = DEFAULT_MAX_ELEMENTS, maxTextExcerpt = DEFAULT_MAX_TEXT_EXCERPT,
  refFloor = 1, lastDocToken?: string, currentDocSeq = 0,
): string {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(maxElements)));
  const safeTextLimit = Math.max(200, Math.min(8000, Math.floor(maxTextExcerpt)));
  const safeFloor = Math.max(1, Math.floor(refFloor));
  return `(() => {
    const LIMIT = ${safeLimit}, TEXT_LIMIT = ${safeTextLimit}, NODE_BUDGET = ${MAX_CDP_DOM_NODES};
    const INTERACTIVE_SEL = "a[href],button,input,select,textarea,[role='button'],[role='link'],[role='checkbox'],[role='radio'],[role='tab'],[role='menuitem'],[contenteditable='true']";
    const REG_SYM = Symbol.for("__syn_dom_reg_v2__");
    let reg = window[REG_SYM];
    if (!reg) {
      reg = { docToken: Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10), docSeq: ${currentDocSeq + 1}, nextId: ${safeFloor - 1}, elToEntry: new WeakMap(), refToEl: new Map(), supersededRefs: new Set() };
      window[REG_SYM] = reg;
    } else {
      reg.nextId = Math.max(reg.nextId || 0, ${safeFloor - 1});
      if (!reg.elToEntry) reg.elToEntry = new WeakMap();
      if (!reg.supersededRefs) reg.supersededRefs = new Set();
      if (reg.docToken === ${JSON.stringify(lastDocToken ?? null)} && ${currentDocSeq} > 0) reg.docSeq = ${currentDocSeq};
      else if (reg.docToken !== ${JSON.stringify(lastDocToken ?? null)}) reg.docSeq = Math.max(reg.docSeq || 0, ${currentDocSeq + 1});
    }
    for (const [oldRef, wr] of reg.refToEl.entries()) { const t = wr && wr.deref ? wr.deref() : null; if (!t || !t.isConnected) reg.refToEl.delete(oldRef); }
    const roundSuperseded = [];
    const assignRef = (el, sig) => {
      const prev = reg.elToEntry.get(el);
      if (prev && prev.sig === sig) { if (!reg.refToEl.has(prev.ref)) reg.refToEl.set(prev.ref, new WeakRef(el)); return prev.ref; }
      if (prev && prev.sig !== sig) { reg.refToEl.delete(prev.ref); reg.supersededRefs.add(prev.ref); roundSuperseded.push(prev.ref); }
      reg.nextId += 1; const nextRef = "@e" + reg.nextId;
      reg.elToEntry.set(el, { ref: nextRef, sig }); reg.refToEl.set(nextRef, new WeakRef(el)); return nextRef;
    };
    ${DOM_SECURITY_HELPERS}
    const computeContextKey = (el, ownText) => {
      const parts = [], row = el.closest ? el.closest("tr,li,[role='row'],[data-ticket],[data-id],[data-row-id],[data-item-id],form,section,article") : null;
      if (row) {
        const rid = row.getAttribute("data-ticket") || row.getAttribute("data-row-id") || row.getAttribute("data-item-id") || row.getAttribute("data-id") || row.id || "";
        let rt = String(row.innerText || row.textContent || "").replace(/\\s+/g, " ").trim();
        if (ownText && rt.includes(ownText)) rt = rt.replace(ownText, " ").replace(/\\s+/g, " ").trim();
        const s = (rid ? rid + ":" : "") + rt.slice(0, 80); if (s) parts.push("row=" + s);
      }
      const sid = el.id || el.getAttribute("name") || el.getAttribute("data-id") || el.getAttribute("data-ticket") || el.getAttribute("href") || "";
      if (sid) parts.push("self=" + String(sid).slice(0, 60));
      return parts.join("|").slice(0, 160) || undefined;
    };
    const isOccluded = (el, rect) => {
      const root = el.getRootNode ? el.getRootNode() : el.ownerDocument;
      if (!root || typeof root.elementFromPoint !== "function") return false;
      const win = el.ownerDocument && el.ownerDocument.defaultView ? el.ownerDocument.defaultView : window;
      const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
      if (cx < 0 || cy < 0 || cx > win.innerWidth || cy > win.innerHeight) return false;
      const hit = root.elementFromPoint(cx, cy);
      if (!hit || hit === el || el.contains(hit)) return false;
      const hitIsAssocLabel = (hit.tagName || "").toLowerCase() === "label" && (hit.control === el || (el.id && hit.getAttribute("for") === el.id));
      return !hitIsAssocLabel;
    };
    const markers = [], elements = [], textParts = [], errs = [], flags = { hasPasswordInput: false, hasOtpInput: false, hasVisibleInput: false };
    let visited = 0, truncatedDom = false;
    const walk = (root, ox, oy, inIframe, inShadow, depth) => {
      if (!root || depth > 4) return;
      collectMarkers(root, markers);
      if (root.body) { const txt = String(root.body.innerText || root.body.textContent || "").trim(); if (txt) textParts.push(txt.slice(0, TEXT_LIMIT)); }
      for (const el of (root.querySelectorAll ? root.querySelectorAll("*") : [])) {
        if (++visited > NODE_BUDGET) { truncatedDom = true; break; }
        scanInputFlags(el, flags);
        if (el.matches && el.matches(INTERACTIVE_SEL)) {
          if (elements.length >= LIMIT) truncatedDom = true;
          else if (isVisible(el)) {
            const tag = (el.tagName || "").toLowerCase(), inputType = tag === "input" ? ((el.getAttribute("type") || "text").toLowerCase()) : "";
            const isPwd = tag === "input" && inputType === "password", role = el.getAttribute("role") || (tag === "a" ? "link" : tag === "button" ? "button" : tag);
            const rawText = String(el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 160);
            const name = String(el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || rawText || el.getAttribute("name") || "").trim().slice(0, 160);
            const contextKey = computeContextKey(el, rawText), href = el.getAttribute("href") || undefined;
            const ref = assignRef(el, [tag, role, name, href || "", contextKey || ""].join("\\u001f")), rect = el.getBoundingClientRect();
            const value = !isPwd && (tag === "input" || tag === "textarea" || tag === "select") ? String(el.value ?? "").slice(0, 200) : undefined;
            elements.push({
              ref, role, tag, inputType: inputType || undefined, name, text: rawText || undefined, value,
              href,
              disabled: (el.disabled || el.getAttribute("aria-disabled") === "true") || undefined,
              checked: tag === "input" && (inputType === "checkbox" || inputType === "radio") ? Boolean(el.checked) : undefined,
              contextKey, inIframe: inIframe || undefined, inShadow: inShadow || undefined, occluded: isOccluded(el, rect) || undefined,
              bounds: { x: Math.round(rect.x + ox), y: Math.round(rect.y + oy), width: Math.round(rect.width), height: Math.round(rect.height) }
            });
          }
        }
        if (el.shadowRoot) walk(el.shadowRoot, ox, oy, inIframe, true, depth + 1);
        if ((el.tagName || "").toLowerCase() === "iframe") {
          const src = el.getAttribute("src") || "";
          if (/recaptcha|hcaptcha|challenges\\.cloudflare\\.com|captcha/i.test(src) && !markers.includes("captcha_iframe")) markers.push("captcha_iframe");
          let childDoc = null, crossOrigin = false;
          try { childDoc = el.contentDocument; if (!childDoc || !childDoc.documentElement) crossOrigin = true; }
          catch (err) { crossOrigin = true; errs.push(String(err && err.message ? err.message : err)); }
          const fr = el.getBoundingClientRect();
          if (!crossOrigin && childDoc) walk(childDoc, ox + fr.left, oy + fr.top, true, inShadow, depth + 1);
          else if (isVisible(el) && elements.length < LIMIT) {
            const fname = String(el.getAttribute("title") || el.getAttribute("name") || src || "cross-origin iframe").slice(0, 160);
            elements.push({
              ref: assignRef(el, ["iframe", "iframe", fname, src].join("\\u001f")), role: "iframe", tag: "iframe", name: fname, href: src || undefined,
              inIframe: true, crossOriginFrame: true, bounds: { x: Math.round(fr.x + ox), y: Math.round(fr.y + oy), width: Math.round(fr.width), height: Math.round(fr.height) }
            });
          }
        }
      }
    };
    walk(document, 0, 0, false, false, 0);
    return {
      url: String(location.href || ""), title: String(document.title || ""), textExcerpt: textParts.join("\\n").slice(0, TEXT_LIMIT),
      elements, markers, ...flags, docToken: reg.docToken, docSeq: reg.docSeq,
      ...(roundSuperseded.length > 0 ? { supersededRefs: roundSuperseded } : {}), truncatedDom: truncatedDom || undefined
    };
  })()`;
}

export async function probeDomSecurityBlock(
  wc: { getURL(): string; getTitle(): string; isLoading?(): boolean; executeJavaScript<T = unknown>(code: string): Promise<T> },
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<{ reason: BrowserHumanRequiredReason; detail: string } | null> {
  const liveUrl = wc.getURL() || "about:blank", policy = checkBrowserUrlPolicy(liveUrl);
  if (!policy.allowed && policy.reason) return { reason: policy.reason, detail: policy.detail ?? "当前页面 URL 触发安全策略拦截" };
  let probe: CaptchaTwoFactorSignals | undefined;
  try {
    probe = await execJsWithTransientRetry<CaptchaTwoFactorSignals>(
      wc,
      buildDomChallengeProbeScript(),
      opts?.signal,
      opts?.timeoutMs ?? 5_000,
      "SECURITY_PROBE_TIMEOUT",
    );
  } catch (err) {
    const errMsg = sanitizeSnapshotText(err instanceof Error ? err.message : String(err), 80);
    return {
      reason: "human_takeover",
      detail: errMsg
        ? `页面安全探测异常或超时，已暂停自动读取以保护敏感内容：${errMsg}`
        : "页面安全探测异常或超时，已暂停自动读取以保护敏感内容",
    };
  }
  const ch = detectCaptchaOrTwoFactor({
    url: probe?.url || liveUrl, title: probe?.title || wc.getTitle() || "", text: probe?.text || "",
    markers: probe?.markers, hasPasswordInput: probe?.hasPasswordInput, hasOtpInput: probe?.hasOtpInput, hasVisibleInput: probe?.hasVisibleInput,
  });
  if (ch.detected && ch.reason) return { reason: ch.reason, detail: ch.detail ?? "检测到验证码或二次验证，已停止自动操作并转人工" };
  return null;
}
