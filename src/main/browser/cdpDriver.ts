import {
  checkBrowserUrlPolicy, checkHighRiskActionText, isHighRiskActionLabel, sanitizeSnapshotText,
} from "../../shared/browserBlacklist";
import type { BrowserActionStep, BrowserHumanRequiredReason } from "../../shared/contracts/browser";
import type {
  BrowserDialogRecord, BrowserDriverWebContentsLike, BrowserStepExecutionContext,
  IBrowserCdpDriver, IBrowserDomBrain, StepExecutionOutcome, StoredDomRefMeta,
} from "./browserTypes";

export interface BrowserAppCommandLineLike {
  commandLine?: {
    appendSwitch?: (theSwitch: string, value?: string) => void;
    getSwitchValue?: (theSwitch: string) => string;
    hasSwitch?: (theSwitch: string) => boolean;
  };
}

export function configureBrowserOcclusionSwitches(
  appLike: BrowserAppCommandLineLike | null | undefined,
  platform: NodeJS.Platform = process.platform,
): void {
  const cli = appLike?.commandLine;
  if (!cli || typeof cli.appendSwitch !== "function") return;
  if (typeof cli.hasSwitch !== "function" || !cli.hasSwitch("disable-backgrounding-occluded-windows")) {
    cli.appendSwitch("disable-backgrounding-occluded-windows");
  }
  if (platform === "win32") {
    const existing = (typeof cli.getSwitchValue === "function" ? cli.getSwitchValue("disable-features") : "") || "";
    const parts = existing.split(",").map((s) => s.trim()).filter(Boolean);
    if (!parts.includes("CalculateNativeWinOcclusion")) {
      parts.push("CalculateNativeWinOcclusion");
      cli.appendSwitch("disable-features", parts.join(","));
    }
  }
}

interface SpaceCdpState {
  wc: BrowserDriverWebContentsLike; hasDebugger: boolean; releasedByHuman: boolean; fileChooserTrapped: boolean;
  attachInflight?: Promise<boolean>; recentDialogs: BrowserDialogRecord[];
  onMessage: (_event: unknown, method: string, params?: Record<string, unknown>) => void;
  onDetach: (_event: unknown, reason?: string) => void; lastError?: string;
}
interface VerifiedTargetPayload {
  found?: boolean; tag?: string; role?: string; name?: string; label?: string; href?: string; contextKey?: string; inputType?: string;
  crossOriginFrame?: boolean; occluded?: boolean; zeroSize?: boolean; editable?: boolean; triggersFileInput?: boolean;
  docToken?: string; docSeq?: number; superseded?: boolean; centerX?: number; centerY?: number; probeId?: string; error?: string;
}
interface ClickProbeReadout { pointerDown: number; clickDelivered: number; hitTargetOk: boolean; wrongTargetHit: boolean; wrongTargetTag?: string; isTrusted: boolean; }
interface CdpCommandGuard { signal?: AbortSignal; isControlAlive?: () => boolean; }

const MAX_RECENT_DIALOGS = 20, CLICK_SETTLE_MS = 35;
const CDP_CMD_TIMEOUT_MS = 15_000, PAGE_ENABLE_TIMEOUT_MS = 5_000, NAV_TIMEOUT_MS = 25_000, SCRIPT_TIMEOUT_MS = 10_000;
const KEY_CODE_MAP: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: "Enter", vk: 13, text: "\r" }, Backspace: { code: "Backspace", vk: 8 }, Tab: { code: "Tab", vk: 9 }, Escape: { code: "Escape", vk: 27 },
  ArrowUp: { code: "ArrowUp", vk: 38 }, ArrowDown: { code: "ArrowDown", vk: 40 }, ArrowLeft: { code: "ArrowLeft", vk: 37 }, ArrowRight: { code: "ArrowRight", vk: 39 },
  Space: { code: "Space", vk: 32, text: " " }, " ": { code: "Space", vk: 32, text: " " },
};

const formatError = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isNodeMissingCdpError = (msg: string): boolean => /could not find node|no node with given id|node with given id does not belong/i.test(msg);
const normIdentity = (text: string): string => sanitizeSnapshotText(text || "", 160).replace(/\s+/g, " ").trim();

const blockedOutcome = (error: string, extra?: Partial<Pick<StepExecutionOutcome, "dispatchedInput" | "blockedReason" | "humanRequired">>): StepExecutionOutcome => ({
  ok: false, dispatchedInput: extra?.dispatchedInput ?? false, verification: "blocked", error,
  ...(extra?.blockedReason ? { blockedReason: extra.blockedReason } : {}),
  ...(extra?.humanRequired ? { humanRequired: extra.humanRequired } : {}),
});
const humanBlockedOutcome = (reason: BrowserHumanRequiredReason | string, detail: string, error = detail, blockedReason?: string, dispatchedInput = false): StepExecutionOutcome =>
  blockedOutcome(error, { dispatchedInput, ...(blockedReason ? { blockedReason } : {}), humanRequired: { reason, detail } });
const filePickerOutcome = (dispatchedInput = false): StepExecutionOutcome =>
  humanBlockedOutcome("file_picker_required", "文件上传需人工在面板接管选择本地文件", "FILE_PICKER_HUMAN_REQUIRED", undefined, dispatchedInput);
const inputCatchOutcome = (err: unknown, dispatched: boolean, targetText?: string): StepExecutionOutcome => {
  const msg = formatError(err);
  return { ok: false, dispatchedInput: dispatched, verification: dispatched ? "uncertain" : "blocked", ...(targetText ? { targetText } : {}), error: msg === "SPACE_CONTROL_CHANGED" ? "SPACE_CONTROL_CHANGED" : sanitizeSnapshotText(msg, 240) };
};

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(false); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(!signal.aborted); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, timeoutMs: number, timeoutError: string): Promise<T> {
  if (signal?.aborted) {
    let suppressedErr = "";
    promise.catch((err) => { suppressedErr = formatError(err); return suppressedErr; });
    return Promise.reject(new Error("SPACE_CONTROL_CHANGED"));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return; settled = true; clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(new Error("SPACE_CONTROL_CHANGED")));
    const timer = setTimeout(() => finish(() => reject(new Error(timeoutError))), timeoutMs);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    promise.then((val) => finish(() => resolve(val)), (err) => finish(() => reject(err)));
  });
}

async function waitWithAbort(waitFn: (() => Promise<void>) | undefined, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  if (!waitFn) return true;
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<boolean>((resolve) => { onAbort = () => resolve(false); signal.addEventListener("abort", onAbort, { once: true }); });
  const loadPromise = waitFn().then(() => !signal.aborted).catch((err) => !signal.aborted && !formatError(err).includes("SPACE_CONTROL_CHANGED"));
  const ok = await Promise.race([loadPromise, abortPromise]);
  if (onAbort) signal.removeEventListener("abort", onAbort);
  return ok;
}

const PAGE_ROOT_TRAVERSAL_FN = `
  const visitRoots = (root, cb, depth, errs) => {
    if (!root || depth > 4) return null;
    const hit = cb(root); if (hit) return hit;
    for (const n of (root.querySelectorAll ? root.querySelectorAll("*") : [])) {
      if (n.shadowRoot) { const r = visitRoots(n.shadowRoot, cb, depth + 1, errs); if (r) return r; }
      if ((n.tagName || "").toLowerCase() === "iframe") {
        try { if (n.contentDocument) { const r = visitRoots(n.contentDocument, cb, depth + 1, errs); if (r) return r; } }
        catch (err) { errs.push(String(err && err.message ? err.message : err)); }
      }
    }
    return null;
  };
`;

function buildTargetVerifyScript(params: {
  ref?: string; selector?: string; textHint?: string; scrollInPage: boolean; installClickProbe: boolean; probeId: string;
}): string {
  return `(() => {
    const cfg = ${JSON.stringify(params)}, errs = [], reg = window[Symbol.for("__syn_dom_reg_v2__")];
    const PROBE_SYM = Symbol.for("__syn_click_probe_v2__"), TARGET_SYM = Symbol.for("__syn_target_cache_v2__");
    ${PAGE_ROOT_TRAVERSAL_FN}
    const superseded = Boolean(cfg.ref && reg && reg.supersededRefs && reg.supersededRefs.has(cfg.ref));
    let el = null;
    if (cfg.ref) {
      const wr = reg && reg.refToEl ? reg.refToEl.get(cfg.ref) : null, cand = wr && wr.deref ? wr.deref() : null;
      if (cand && cand.isConnected) el = cand;
    }
    if (!el && !cfg.ref && cfg.selector) {
      el = visitRoots(document, (r) => {
        if (!r.querySelector) return null;
        try { return r.querySelector(cfg.selector); } catch (err) { errs.push(String(err && err.message ? err.message : err)); return null; }
      }, 0, errs);
    }
    if (!el && !cfg.ref && cfg.textHint) {
      const needle = String(cfg.textHint).trim().toLowerCase();
      el = visitRoots(document, (r) => {
        for (const n of (r.querySelectorAll ? r.querySelectorAll("a,button,[role='button'],[role='link'],input[type='submit'],input[type='button']") : [])) {
          const hay = String(n.innerText || n.textContent || n.value || n.getAttribute("aria-label") || "").trim().toLowerCase();
          if (hay === needle || hay.includes(needle)) return n;
        }
        return null;
      }, 0, errs);
    }
    if (!el || !el.isConnected) return { found: false, superseded, docToken: reg ? reg.docToken : undefined, docSeq: reg ? reg.docSeq : undefined, error: "STALE_REF" };

    const tag = (el.tagName || "").toLowerCase(), inputType = tag === "input" ? ((el.getAttribute("type") || "text").toLowerCase()) : "";
    const role = el.getAttribute("role") || (tag === "a" ? "link" : tag === "button" ? "button" : tag);
    const aria = el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || "";
    const rawText = String(el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 160);
    const name = String(aria || rawText || el.getAttribute("name") || "").trim().slice(0, 160), label = String(rawText || aria || el.value || "").trim().slice(0, 160);
    const href = el.getAttribute("href") || undefined;
    const disabledOrRo = Boolean(el.disabled || el.readOnly || el.getAttribute("aria-disabled") === "true" || el.getAttribute("aria-readonly") === "true");
    const editable = !disabledOrRo && (tag === "textarea" || Boolean(el.isContentEditable) || (tag === "input" && !["button","submit","reset","checkbox","radio","file","image","hidden","range","color"].includes(inputType || "text")));

    let triggersFileInput = tag === "input" && inputType === "file";
    if (!triggersFileInput) {
      const lbl = tag === "label" ? el : (el.closest ? el.closest("label") : null);
      if (lbl) {
        const ctrl = lbl.control, forId = lbl.getAttribute("for"), rn = lbl.getRootNode ? lbl.getRootNode() : document;
        const byId = forId && rn && rn.getElementById ? rn.getElementById(forId) : null;
        if ((ctrl && (ctrl.tagName || "").toLowerCase() === "input" && (ctrl.getAttribute("type") || "").toLowerCase() === "file") ||
            (lbl.querySelector && lbl.querySelector("input[type='file']")) ||
            (byId && (byId.tagName || "").toLowerCase() === "input" && (byId.getAttribute("type") || "").toLowerCase() === "file")) triggersFileInput = true;
      }
    }

    let crossOriginFrame = false;
    if (tag === "iframe") {
      try { if (!el.contentDocument || !el.contentDocument.documentElement) crossOriginFrame = true; }
      catch (err) { crossOriginFrame = true; errs.push(String(err && err.message ? err.message : err)); }
    }

    const parts = [], row = el.closest ? el.closest("tr,li,[role='row'],[data-ticket],[data-id],[data-row-id],[data-item-id],form,section,article") : null;
    if (row) {
      const rid = row.getAttribute("data-ticket") || row.getAttribute("data-row-id") || row.getAttribute("data-item-id") || row.getAttribute("data-id") || row.id || "";
      let rt = String(row.innerText || row.textContent || "").replace(/\\s+/g, " ").trim();
      if (rawText && rt.includes(rawText)) rt = rt.replace(rawText, " ").replace(/\\s+/g, " ").trim();
      const s = (rid ? rid + ":" : "") + rt.slice(0, 80); if (s) parts.push("row=" + s);
    }
    const sid = el.id || el.getAttribute("name") || el.getAttribute("data-id") || el.getAttribute("data-ticket") || el.getAttribute("href") || "";
    if (sid) parts.push("self=" + String(sid).slice(0, 60));
    const contextKey = parts.join("|").slice(0, 160) || undefined;

    if (cfg.scrollInPage && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center", inline: "nearest" });
    const rect = el.getBoundingClientRect(), docToken = reg ? reg.docToken : undefined, docSeq = reg ? reg.docSeq : undefined;
    if (rect.width <= 0 || rect.height <= 0) return { found: true, tag, role, name, label, href, contextKey, inputType, editable, triggersFileInput, crossOriginFrame, docToken, docSeq, superseded, zeroSize: true };

    let ox = 0, oy = 0, guard = 0, curWin = el.ownerDocument && el.ownerDocument.defaultView ? el.ownerDocument.defaultView : window;
    while (curWin && curWin !== window && guard++ < 6) {
      const fEl = curWin.frameElement; if (!fEl) break;
      const fr = fEl.getBoundingClientRect(); ox += fr.left; oy += fr.top;
      curWin = fEl.ownerDocument && fEl.ownerDocument.defaultView ? fEl.ownerDocument.defaultView : null;
    }

    const localCx = rect.left + rect.width / 2, localCy = rect.top + rect.height / 2, root = el.getRootNode ? el.getRootNode() : el.ownerDocument;
    let occluded = false;
    if (root && typeof root.elementFromPoint === "function") {
      const hit = root.elementFromPoint(localCx, localCy);
      if (hit && hit !== el && !el.contains(hit)) {
        const hitIsAssocLabel = (hit.tagName || "").toLowerCase() === "label" && (hit.control === el || (el.id && hit.getAttribute("for") === el.id));
        if (!hitIsAssocLabel) occluded = true;
      }
    }

    const cache = window[TARGET_SYM] || (window[TARGET_SYM] = new Map());
    cache.set(cfg.probeId, new WeakRef(el)); setTimeout(() => cache.delete(cfg.probeId), 5000);

    if (cfg.installClickProbe && !occluded && !crossOriginFrame && !triggersFileInput) {
      const probes = window[PROBE_SYM] || (window[PROBE_SYM] = new Map()), doc = el.ownerDocument || document;
      const st = { pointerDown: 0, clickDelivered: 0, hitTargetOk: false, wrongTargetHit: false, wrongTargetTag: "", isTrusted: false, cleanup: null };
      const onCap = (ev) => {
        const path = typeof ev.composedPath === "function" ? ev.composedPath() : [];
        const matched = ev.target === el || el.contains(ev.target) || path.includes(el);
        if (ev.type === "mousedown" || ev.type === "pointerdown") { if (matched) st.pointerDown += 1; return; }
        if (ev.type === "click") {
          if (matched) { st.clickDelivered += 1; st.hitTargetOk = true; st.isTrusted = Boolean(ev.isTrusted); }
          else if (!st.hitTargetOk) { st.wrongTargetHit = true; st.wrongTargetTag = ev.target && ev.target.tagName ? String(ev.target.tagName).toLowerCase() : "unknown"; }
        }
      };
      doc.addEventListener("click", onCap, true); doc.addEventListener("mousedown", onCap, true); doc.addEventListener("pointerdown", onCap, true);
      const timer = setTimeout(() => { if (st.cleanup) st.cleanup(); }, 2000);
      st.cleanup = () => { clearTimeout(timer); doc.removeEventListener("click", onCap, true); doc.removeEventListener("mousedown", onCap, true); doc.removeEventListener("pointerdown", onCap, true); probes.delete(cfg.probeId); };
      probes.set(cfg.probeId, st);
    }
    return { found: true, tag, role, name, label, href, contextKey, inputType: inputType || undefined, editable, triggersFileInput, crossOriginFrame, occluded, docToken, docSeq, superseded, centerX: Math.round(localCx + ox), centerY: Math.round(localCy + oy), probeId: cfg.probeId };
  })()`;
}

function buildExtractScript(selector?: string): string {
  return `(() => {
    const sel = ${JSON.stringify(selector ?? null)}, errs = [];
    ${PAGE_ROOT_TRAVERSAL_FN}
    if (sel) {
      const target = visitRoots(document, (r) => (r.querySelector ? r.querySelector(sel) : null), 0, errs);
      return target ? { found: true, text: String(target.innerText || target.textContent || "").trim() } : { found: false, text: "" };
    }
    const parts = [];
    visitRoots(document, (r) => { if (r.body) { const t = String(r.body.innerText || r.body.textContent || "").trim(); if (t) parts.push(t); } return null; }, 0, errs);
    return { found: true, text: parts.join("\\n") };
  })()`;
}

export class BrowserCdpDriver implements IBrowserCdpDriver {
  private readonly states = new Map<string, SpaceCdpState>();
  private fileChooserHandler?: (spaceId: string) => void;
  private probeSeq = 0;

  setFileChooserHandler(handler: (spaceId: string) => void): void {
    this.fileChooserHandler = handler;
  }

  private detachListeners(state: SpaceCdpState): void {
    if (!state.hasDebugger || !state.wc.debugger) return;
    try { state.wc.debugger.removeListener("message", state.onMessage); state.wc.debugger.removeListener("detach", state.onDetach); }
    catch (err) { state.lastError = formatError(err); }
  }
  private isControlLost(spaceId: string, guard?: CdpCommandGuard): boolean {
    return Boolean(guard?.signal?.aborted || (guard?.isControlAlive && !guard.isControlAlive()) || this.states.get(spaceId)?.releasedByHuman);
  }
  private consumeFileChooserTrapped(spaceId: string): boolean {
    const st = this.states.get(spaceId); if (!st || !st.fileChooserTrapped) return false; st.fileChooserTrapped = false; return true;
  }
  private async ensureAttached(spaceId: string, wc: BrowserDriverWebContentsLike, opts: { enableFocus: boolean }, signal?: AbortSignal): Promise<boolean> {
    if (!wc.debugger || wc.isDestroyed?.() || signal?.aborted) return false;
    let state = this.states.get(spaceId);
    if (!state || state.wc !== wc) { this.attachView(spaceId, wc); state = this.states.get(spaceId); }
    if (!state || !state.hasDebugger || state.releasedByHuman) return false;
    if (!state.attachInflight) {
      const dbg = wc.debugger;
      const run = (async (): Promise<boolean> => {
        try {
          if (!dbg.isAttached()) dbg.attach("1.3");
          await raceWithAbort(dbg.sendCommand("Page.enable"), undefined, PAGE_ENABLE_TIMEOUT_MS, "CDP_PAGE_ENABLE_TIMEOUT");
          if (state.releasedByHuman) return false;
          try { await raceWithAbort(dbg.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true }), undefined, 2_000, "CDP_COMMAND_TIMEOUT"); }
          catch (err) { state.lastError = `file chooser intercept unsupported: ${formatError(err)}`; }
          return !state.releasedByHuman;
        } catch (err) { state.lastError = formatError(err); return false; }
      })();
      state.attachInflight = run;
      void run.finally(() => { if (state.attachInflight === run) state.attachInflight = undefined; });
    }
    let attached = false;
    try { attached = await raceWithAbort(state.attachInflight, signal, PAGE_ENABLE_TIMEOUT_MS + 2_500, "CDP_PAGE_ENABLE_TIMEOUT"); }
    catch (err) { state.lastError = formatError(err); return false; }
    if (!attached || state.releasedByHuman || signal?.aborted) return false;
    if (opts.enableFocus) {
      try { await raceWithAbort(wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true }), signal, CDP_CMD_TIMEOUT_MS, "CDP_COMMAND_TIMEOUT"); }
      catch (err) { state.lastError = formatError(err); return false; }
    }
    return !state.releasedByHuman && !signal?.aborted;
  }
  attachView(spaceId: string, wc: BrowserDriverWebContentsLike, opts?: { releasedByHuman?: boolean }): void {
    const prev = this.states.get(spaceId); if (prev) this.detachListeners(prev);
    const hasDebugger = Boolean(wc.debugger), releasedByHuman = Boolean(opts?.releasedByHuman);
    const state: SpaceCdpState = {
      wc, hasDebugger, releasedByHuman, fileChooserTrapped: false, recentDialogs: prev ? prev.recentDialogs : [],
      onMessage: (_event, method, params) => {
        if (!wc.debugger) return;
        if (method === "Page.javascriptDialogOpening") {
          const dialogType = String(params?.type || "alert"), message = sanitizeSnapshotText(String(params?.message || ""), 240);
          const accept = dialogType === "beforeunload" || dialogType === "confirm" ? false : true;
          void wc.debugger.sendCommand("Page.handleJavaScriptDialog", { accept }).catch((err) => { state.lastError = `handleJavaScriptDialog failed: ${formatError(err)}`; });
          state.recentDialogs.push({ type: dialogType, message, action: "dismissed" });
          if (state.recentDialogs.length > MAX_RECENT_DIALOGS) state.recentDialogs.shift();
        } else if (method === "Page.fileChooserOpened") {
          state.fileChooserTrapped = true;
          void wc.debugger.sendCommand("Page.handleFileChooser", { action: "cancel" }).catch((err) => { state.lastError = `handleFileChooser failed: ${formatError(err)}`; });
          this.fileChooserHandler?.(spaceId);
        }
      },
      onDetach: (_event, reason) => { state.lastError = reason ? `debugger detached: ${reason}` : "debugger detached"; },
    };
    this.states.set(spaceId, state);
    if (!hasDebugger || !wc.debugger) return;
    wc.debugger.on("message", state.onMessage); wc.debugger.on("detach", state.onDetach);
  }
  async resumeControl(spaceId: string, wc?: BrowserDriverWebContentsLike): Promise<void> {
    let state = this.states.get(spaceId);
    if (wc && (!state || state.wc !== wc)) { this.attachView(spaceId, wc); state = this.states.get(spaceId); }
    if (state) { state.releasedByHuman = false; state.fileChooserTrapped = false; }
    const targetWc = wc ?? state?.wc;
    if (targetWc?.debugger && !targetWc.isDestroyed?.()) await this.ensureAttached(spaceId, targetWc, { enableFocus: false });
  }
  async prepareForNavigation(spaceId: string, wc: BrowserDriverWebContentsLike, opts?: { signal?: AbortSignal }): Promise<boolean> {
    let state = this.states.get(spaceId);
    if (!state || state.wc !== wc) { this.attachView(spaceId, wc); state = this.states.get(spaceId); }
    return Boolean(state && !state.releasedByHuman && wc.debugger && !wc.isDestroyed?.() && await this.ensureAttached(spaceId, wc, { enableFocus: false }, opts?.signal));
  }
  async onViewNavigated(spaceId: string): Promise<void> {
    const st = this.states.get(spaceId);
    if (st && st.hasDebugger && !st.releasedByHuman && !st.wc.isDestroyed?.()) await this.ensureAttached(spaceId, st.wc, { enableFocus: false });
  }
  async releaseControl(spaceId: string): Promise<void> {
    const state = this.states.get(spaceId); if (!state) return;
    state.releasedByHuman = true; state.fileChooserTrapped = false;
    if (!state.hasDebugger || !state.wc.debugger?.isAttached()) return;
    try { await raceWithAbort(state.wc.debugger.sendCommand("Page.setInterceptFileChooserDialog", { enabled: false }), undefined, 2_000, "CDP_COMMAND_TIMEOUT"); }
    catch (err) { state.lastError = `disable file chooser intercept failed: ${formatError(err)}`; }
    try { await raceWithAbort(state.wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: false }), undefined, 2_000, "CDP_COMMAND_TIMEOUT"); }
    catch (err) { state.lastError = `disable focus emulation failed: ${formatError(err)}`; }
    try { if (state.wc.debugger.isAttached()) state.wc.debugger.detach(); }
    catch (err) { state.lastError = `debugger detach failed: ${formatError(err)}`; }
  }
  destroySpace(spaceId: string): void {
    const state = this.states.get(spaceId); if (!state) return;
    this.detachListeners(state);
    if (state.hasDebugger && state.wc.debugger?.isAttached()) { try { state.wc.debugger.detach(); } catch (err) { state.lastError = formatError(err); } }
    this.states.delete(spaceId);
  }
  consumeRecentDialogs(spaceId: string): BrowserDialogRecord[] {
    const st = this.states.get(spaceId); if (!st || st.recentDialogs.length === 0) return [];
    const copy = [...st.recentDialogs]; st.recentDialogs.length = 0; return copy;
  }
  async sendCommand<T = unknown>(spaceId: string, wc: BrowserDriverWebContentsLike, method: string, commandParams?: Record<string, unknown>, guard?: CdpCommandGuard): Promise<T> {
    if (this.isControlLost(spaceId, guard)) throw new Error("SPACE_CONTROL_CHANGED");
    const ready = await this.ensureAttached(spaceId, wc, { enableFocus: false }, guard?.signal);
    if (this.isControlLost(spaceId, guard)) throw new Error("SPACE_CONTROL_CHANGED");
    if (!ready || !wc.debugger) throw new Error("CDP_DEBUGGER_UNAVAILABLE");
    return raceWithAbort(wc.debugger.sendCommand<T>(method, commandParams), guard?.signal, CDP_CMD_TIMEOUT_MS, "CDP_COMMAND_TIMEOUT");
  }
  private evalJs<T>(wc: BrowserDriverWebContentsLike, code: string, signal: AbortSignal, timeoutMs = SCRIPT_TIMEOUT_MS): Promise<T> {
    return raceWithAbort(wc.executeJavaScript<T>(code), signal, timeoutMs, "SCRIPT_TIMEOUT");
  }

  private async clickAtCoords(
    spaceId: string, wc: BrowserDriverWebContentsLike, x: number, y: number, guard: CdpCommandGuard, markDispatched?: () => void,
  ): Promise<{ abortedAfterPress: boolean }> {
    if (this.isControlLost(spaceId, guard)) throw new Error("SPACE_CONTROL_CHANGED");
    const ready = await this.ensureAttached(spaceId, wc, { enableFocus: false }, guard.signal);
    if (this.isControlLost(spaceId, guard)) throw new Error("SPACE_CONTROL_CHANGED");
    if (!ready || !wc.debugger) throw new Error("CDP_DEBUGGER_UNAVAILABLE");
    markDispatched?.();
    await raceWithAbort(wc.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1, buttons: 1 }), guard.signal, CDP_CMD_TIMEOUT_MS, "CDP_COMMAND_TIMEOUT");
    if (this.isControlLost(spaceId, guard)) {
      if (wc.debugger.isAttached()) {
        await wc.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1, buttons: 0 }).catch((err) => { const st = this.states.get(spaceId); if (st) st.lastError = `mouseReleased cleanup failed: ${formatError(err)}`; });
      }
      return { abortedAfterPress: true };
    }
    await this.sendCommand(spaceId, wc, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1, buttons: 0 }, guard);
    return { abortedAfterPress: false };
  }
  private async dispatchKeyViaCdp(
    spaceId: string, wc: BrowserDriverWebContentsLike, key: string, guard: CdpCommandGuard, markDispatched?: () => void,
  ): Promise<void> {
    if (this.isControlLost(spaceId, guard)) throw new Error("SPACE_CONTROL_CHANGED");
    const ready = await this.ensureAttached(spaceId, wc, { enableFocus: false }, guard.signal);
    if (this.isControlLost(spaceId, guard)) throw new Error("SPACE_CONTROL_CHANGED");
    if (!ready || !wc.debugger) throw new Error("CDP_DEBUGGER_UNAVAILABLE");
    const spec = KEY_CODE_MAP[key] ?? { code: key.length === 1 ? `Key${key.toUpperCase()}` : key, vk: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0, text: key.length === 1 ? key : undefined };
    const base = { key, code: spec.code, windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk };
    markDispatched?.();
    await raceWithAbort(wc.debugger.sendCommand("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base, ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}) }), guard.signal, CDP_CMD_TIMEOUT_MS, "CDP_COMMAND_TIMEOUT");
    if (this.isControlLost(spaceId, guard)) {
      if (wc.debugger.isAttached()) {
        await wc.debugger.sendCommand("Input.dispatchKeyEvent", { type: "keyUp", ...base }).catch((err) => { const st = this.states.get(spaceId); if (st) st.lastError = `keyUp cleanup failed: ${formatError(err)}`; });
      }
      throw new Error("SPACE_CONTROL_CHANGED");
    }
    await this.sendCommand(spaceId, wc, "Input.dispatchKeyEvent", { type: "keyUp", ...base }, guard);
  }
  async executeStep(wc: BrowserDriverWebContentsLike, step: BrowserActionStep, ctx: BrowserStepExecutionContext, brain: IBrowserDomBrain): Promise<StepExecutionOutcome> {
    const guard: CdpCommandGuard = { signal: ctx.signal, isControlAlive: ctx.isControlAlive };
    const isAborted = (): boolean => ctx.signal.aborted || !ctx.isControlAlive();
    if (isAborted()) return blockedOutcome("SPACE_CONTROL_CHANGED");
    const risk = brain.inspectStepForHighRisk(ctx.spaceId, step, step.type === "navigate" ? undefined : (wc.getURL() || "about:blank"));
    if (risk.blocked) { const r = risk.reason ?? "payment_blocked", d = risk.detail ?? "高危操作已被安全策略拦截"; return humanBlockedOutcome(r, d, d, r); }
    try {
      if (step.type === "navigate" || step.type === "back" || step.type === "forward" || step.type === "reload") return await this.executeNavigationStep(wc, step, ctx, isAborted);
      if (step.type === "wait") return await this.executeWaitStep(wc, step, ctx, isAborted);
      if (step.type === "extract") return await this.executeExtractStep(wc, step, ctx);
      if (step.type === "scroll") return await this.executeScrollStep(wc, step, ctx, isAborted);
      const warm = await ctx.ensureWarmSurface();
      if (!warm.ready) return blockedOutcome(warm.reason || "SURFACE_NOT_READY");
      if (isAborted()) return blockedOutcome("SPACE_CONTROL_CHANGED");
      const state = this.states.get(ctx.spaceId);
      if (state) { state.releasedByHuman = false; state.fileChooserTrapped = false; }
      return step.type === "press" ? await this.executePressStep(wc, step.key, ctx, guard, isAborted) : await this.executeTargetInputStep(wc, step, ctx, brain, guard, isAborted);
    } catch (err) {
      const msg = formatError(err);
      return msg === "SPACE_CONTROL_CHANGED" || isAborted() ? blockedOutcome("SPACE_CONTROL_CHANGED") : blockedOutcome(sanitizeSnapshotText(msg, 240));
    }
  }
  private async executeNavigationStep(wc: BrowserDriverWebContentsLike, step: Extract<BrowserActionStep, { type: "navigate" | "back" | "forward" | "reload" }>, ctx: BrowserStepExecutionContext, isAborted: () => boolean): Promise<StepExecutionOutcome> {
    let targetUrl: string | undefined;
    if (step.type === "navigate") {
      const policy = checkBrowserUrlPolicy(step.url);
      if (!policy.allowed) { const r = policy.reason ?? "forbidden_protocol", d = policy.detail ?? "目标 URL 被安全策略拦截"; return humanBlockedOutcome(r, d, d, r); }
      targetUrl = policy.normalizedUrl ?? step.url;
    }
    if (isAborted()) return blockedOutcome("SPACE_CONTROL_CHANGED");
    const st = this.states.get(ctx.spaceId);
    if (st) { st.releasedByHuman = false; st.fileChooserTrapped = false; }
    if (wc.debugger) {
      const attached = await this.ensureAttached(ctx.spaceId, wc, { enableFocus: false }, ctx.signal);
      if (isAborted() || st?.releasedByHuman) return blockedOutcome("SPACE_CONTROL_CHANGED");
      if (!attached) return blockedOutcome("CDP_ATTACH_FAILED: 调试器初始化失败，已中止导航以防原生弹窗失控");
    }
    if (isAborted() || st?.releasedByHuman) return blockedOutcome("SPACE_CONTROL_CHANGED");
    if (step.type === "navigate") {
      try { await raceWithAbort(wc.loadURL(targetUrl!), ctx.signal, NAV_TIMEOUT_MS, "NAVIGATION_TIMEOUT"); }
      catch (err) { wc.stop?.(); const msg = formatError(err); return blockedOutcome(msg === "SPACE_CONTROL_CHANGED" || isAborted() ? "SPACE_CONTROL_CHANGED" : msg, { dispatchedInput: true }); }
    } else if (step.type === "back") { if (wc.canGoBack()) wc.goBack(); }
    else if (step.type === "forward") { if (wc.canGoForward()) wc.goForward(); }
    else wc.reload();
    const quietOk = await waitWithAbort(ctx.waitForLoadQuiet ? () => ctx.waitForLoadQuiet!() : undefined, ctx.signal);
    if (!quietOk || isAborted()) { wc.stop?.(); return blockedOutcome("SPACE_CONTROL_CHANGED", { dispatchedInput: true }); }
    if (wc.debugger && !this.states.get(ctx.spaceId)?.releasedByHuman) await this.onViewNavigated(ctx.spaceId);
    return { ok: true, dispatchedInput: true, verification: "verified" };
  }
  private async executeWaitStep(wc: BrowserDriverWebContentsLike, step: Extract<BrowserActionStep, { type: "wait" }>, ctx: BrowserStepExecutionContext, isAborted: () => boolean): Promise<StepExecutionOutcome> {
    if (step.selector) {
      const deadline = Date.now() + Math.min(step.ms ?? 5000, 30_000), probeCode = buildExtractScript(step.selector);
      while (true) {
        if (isAborted()) return blockedOutcome("SPACE_CONTROL_CHANGED");
        const probe = await this.evalJs<{ found?: boolean }>(wc, probeCode, ctx.signal);
        if (probe?.found) return { ok: true, dispatchedInput: false, verification: "verified" };
        const remaining = deadline - Date.now();
        if (remaining <= 0) return { ok: false, dispatchedInput: false, verification: "verified", error: `WAIT_SELECTOR_TIMEOUT: 等待目标元素超时 ${step.selector}` };
        if (!(await sleepAbortable(Math.min(50, remaining), ctx.signal)) || isAborted()) return blockedOutcome("SPACE_CONTROL_CHANGED");
      }
    }
    return !(await sleepAbortable(Math.min(step.ms ?? 250, 30_000), ctx.signal)) || isAborted() ? blockedOutcome("SPACE_CONTROL_CHANGED") : { ok: true, dispatchedInput: false, verification: "verified" };
  }
  private async executeExtractStep(wc: BrowserDriverWebContentsLike, step: Extract<BrowserActionStep, { type: "extract" }>, ctx: BrowserStepExecutionContext): Promise<StepExecutionOutcome> {
    const raw = await this.evalJs<{ found?: boolean; text?: string }>(wc, buildExtractScript(step.selector), ctx.signal);
    if (!raw?.found) return { ok: false, dispatchedInput: false, verification: "verified", error: `EXTRACT_TARGET_NOT_FOUND: 未找到提取目标 ${step.selector ?? ""}`.trim() };
    const extractedText = sanitizeSnapshotText(raw.text ?? "", 4000);
    return step.expectText && !extractedText.includes(step.expectText)
      ? { ok: false, dispatchedInput: false, verification: "verified", extractedText, error: `EXTRACT_EXPECT_MISMATCH: 未包含预期文本 "${step.expectText}"` }
      : { ok: true, dispatchedInput: false, verification: "verified", extractedText };
  }
  private async executeScrollStep(wc: BrowserDriverWebContentsLike, step: Extract<BrowserActionStep, { type: "scroll" }>, ctx: BrowserStepExecutionContext, isAborted: () => boolean): Promise<StepExecutionOutcome> {
    if (isAborted()) return blockedOutcome("SPACE_CONTROL_CHANGED");
    const delta = (step.amount ?? 480) * (step.direction === "up" ? -1 : 1);
    await this.evalJs(wc, `(() => {
      const ref = ${JSON.stringify(step.ref ?? null)};
      if (ref) { const reg = window[Symbol.for("__syn_dom_reg_v2__")], wr = reg && reg.refToEl ? reg.refToEl.get(ref) : null, el = wr && wr.deref ? wr.deref() : null; if (el && el.isConnected && typeof el.scrollBy === "function") { el.scrollBy({ top: ${delta}, behavior: "auto" }); return { ok: true }; } }
      window.scrollBy({ top: ${delta}, behavior: "auto" }); return { ok: true };
    })()`, ctx.signal);
    return { ok: true, dispatchedInput: true, verification: "verified" };
  }
  private async executePressStep(wc: BrowserDriverWebContentsLike, key: string, ctx: BrowserStepExecutionContext, guard: CdpCommandGuard, isAborted: () => boolean): Promise<StepExecutionOutcome> {
    let dispatched = false;
    try {
      if (wc.debugger) {
        if (!(await this.ensureAttached(ctx.spaceId, wc, { enableFocus: true }, ctx.signal))) return blockedOutcome("CDP_ATTACH_FAILED");
        if (this.isControlLost(ctx.spaceId, guard)) return blockedOutcome("SPACE_CONTROL_CHANGED");
        await this.dispatchKeyViaCdp(ctx.spaceId, wc, key, guard, () => { dispatched = true; });
      } else {
        if (isAborted()) return blockedOutcome("SPACE_CONTROL_CHANGED");
        dispatched = true;
        await this.evalJs(wc, `(() => { const t = document.activeElement || document.body; t.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true })); t.dispatchEvent(new KeyboardEvent("keyup", { key: ${JSON.stringify(key)}, bubbles: true })); return { ok: true }; })()`, ctx.signal);
      }
      return this.consumeFileChooserTrapped(ctx.spaceId) ? filePickerOutcome(true) : { ok: true, dispatchedInput: true, verification: "verified" };
    } catch (err) { return inputCatchOutcome(err, dispatched); }
  }

  private async executeTargetInputStep(
    wc: BrowserDriverWebContentsLike, step: Extract<BrowserActionStep, { type: "click" | "type" | "select" }>,
    ctx: BrowserStepExecutionContext, brain: IBrowserDomBrain, guard: CdpCommandGuard, isAborted: () => boolean,
  ): Promise<StepExecutionOutcome> {
    const expectedMeta: StoredDomRefMeta | undefined = step.ref ? brain.lookupRefMeta(ctx.spaceId, step.ref) : undefined;
    if (step.ref && !expectedMeta) return blockedOutcome("STALE_REF: 目标引用已过期，请重新 inspect");
    let scrolledViaCdp = false;
    if (wc.debugger) {
      await this.ensureAttached(ctx.spaceId, wc, { enableFocus: true }, ctx.signal);
      if (this.isControlLost(ctx.spaceId, guard)) return blockedOutcome("SPACE_CONTROL_CHANGED");
      if (expectedMeta?.backendNodeId !== undefined) {
        try { await this.sendCommand(ctx.spaceId, wc, "DOM.scrollIntoViewIfNeeded", { backendNodeId: expectedMeta.backendNodeId }, guard); scrolledViaCdp = true; }
        catch (err) {
          const msg = formatError(err);
          if (msg === "SPACE_CONTROL_CHANGED") return blockedOutcome("SPACE_CONTROL_CHANGED");
          if (isNodeMissingCdpError(msg)) return blockedOutcome("STALE_REF: 目标元素已不存在或已失效");
          const st = this.states.get(ctx.spaceId); if (st) st.lastError = `CDP scroll fallback: ${msg}`;
        }
      }
    }

    this.probeSeq += 1;
    const probeId = `p_${ctx.spaceId}_${this.probeSeq}`;
    const verified = await this.evalJs<VerifiedTargetPayload>(wc, buildTargetVerifyScript({
      ref: step.ref, selector: step.selector, textHint: step.type === "click" ? step.text : undefined,
      scrollInPage: !scrolledViaCdp, installClickProbe: step.type === "click", probeId,
    }), ctx.signal);

    const latestFirstRef = brain.getLatestElements(ctx.spaceId)[0]?.ref;
    const latestDocSeq = latestFirstRef ? brain.lookupRefMeta(ctx.spaceId, latestFirstRef)?.docSeq : undefined;
    const preflightFail = this.validateVerifiedTarget(step, verified, expectedMeta, latestDocSeq);
    if (preflightFail) return preflightFail;
    if (this.isControlLost(ctx.spaceId, guard)) return blockedOutcome("SPACE_CONTROL_CHANGED");

    const x = verified.centerX!, y = verified.centerY!, navSeqBefore = ctx.getNavSeq();
    const targetText = verified.label ? sanitizeSnapshotText(verified.label, 120) : undefined;
    if (step.type === "click") return this.dispatchClickAndVerify(wc, ctx, guard, x, y, probeId, navSeqBefore, targetText);
    if (step.type === "type") return this.dispatchTypeAndVerify(wc, step, ctx, guard, x, y, probeId, navSeqBefore);
    return this.dispatchSelectAndVerify(wc, step, ctx, guard, x, y, probeId, isAborted);
  }

  private validateVerifiedTarget(
    step: Extract<BrowserActionStep, { type: "click" | "type" | "select" }>,
    v: VerifiedTargetPayload | null | undefined, expected: StoredDomRefMeta | undefined, latestDocSeq?: number,
  ): StepExecutionOutcome | null {
    if (step.ref && !expected) return blockedOutcome("STALE_REF: 目标引用已过期，请重新 inspect");
    if (step.ref && expected?.superseded) return blockedOutcome("TARGET_CONTEXT_CHANGED: 目标元素身份或所在行上下文已变化，请重新 inspect");
    if (!v || !v.found) {
      return v?.superseded ? blockedOutcome("TARGET_CONTEXT_CHANGED: 目标元素身份或所在行上下文已变化，请重新 inspect") : blockedOutcome("STALE_REF: 目标元素已不存在或已失效");
    }
    if (v.crossOriginFrame) return humanBlockedOutcome("cross_origin_frame", "目标位于跨源 iframe 内，需人工在面板接管操作", "CROSS_ORIGIN_FRAME");
    if (v.triggersFileInput || (v.tag === "input" && v.inputType === "file")) return filePickerOutcome();
    if (v.tag === "input" && v.inputType === "password") return humanBlockedOutcome("password_domain_blocked", "密码输入框受保护，已拦截并转交人工操作", "禁止自动操作密码输入框", "password_domain_blocked");
    const liveLabel = v.label || v.name || "";
    if (liveLabel && isHighRiskActionLabel(liveLabel)) {
      const detail = checkHighRiskActionText(liveLabel).detail ?? `高危支付动作拦截：${sanitizeSnapshotText(liveLabel, 60)}`;
      return humanBlockedOutcome("payment_blocked", detail, detail, "payment_blocked");
    }
    if (step.ref && expected) {
      const curDocSeq = v.docSeq ?? latestDocSeq;
      const docMismatch = (expected.docSeq !== undefined && curDocSeq !== undefined && expected.docSeq !== curDocSeq) ||
        (expected.docSeq !== undefined && latestDocSeq !== undefined && expected.docSeq !== latestDocSeq);
      const changed = Boolean(v.superseded || docMismatch ||
        (expected.tag && v.tag && expected.tag !== v.tag) || (expected.role && v.role && expected.role !== v.role) ||
        normIdentity(expected.name ?? "") !== normIdentity(v.name ?? "") ||
        normIdentity(expected.href ?? "") !== normIdentity(v.href ?? "") ||
        normIdentity(expected.contextKey ?? "") !== normIdentity(v.contextKey ?? ""));
      if (changed) return blockedOutcome("TARGET_CONTEXT_CHANGED: 目标元素身份或所在行上下文已变化，请重新 inspect");
    }
    if (step.type === "type" && !v.editable) return blockedOutcome("TARGET_NOT_EDITABLE: 目标元素不可编辑");
    if (step.type === "select" && v.tag !== "select") return blockedOutcome("TARGET_MISMATCH: 目标不是下拉框元素");
    if (v.zeroSize || v.centerX === undefined || v.centerY === undefined) return blockedOutcome("TARGET_NOT_VISIBLE: 目标元素不可见");
    if (v.occluded) return blockedOutcome("TARGET_OCCLUDED: 目标被上层元素遮挡");
    return null;
  }

  private async dispatchClickAndVerify(
    wc: BrowserDriverWebContentsLike, ctx: BrowserStepExecutionContext, guard: CdpCommandGuard,
    x: number, y: number, probeId: string, navSeqBefore: number, targetText?: string,
  ): Promise<StepExecutionOutcome> {
    if (this.isControlLost(ctx.spaceId, guard)) return blockedOutcome("SPACE_CONTROL_CHANGED");
    let dispatched = false;
    try {
      if (wc.debugger) {
        const clickRes = await this.clickAtCoords(ctx.spaceId, wc, x, y, guard, () => { dispatched = true; });
        if (clickRes.abortedAfterPress) return { ok: false, dispatchedInput: true, verification: "uncertain", targetText, error: "SPACE_CONTROL_CHANGED" };
      } else {
        dispatched = true;
        await this.evalJs(wc, `(() => {
          const cache = window[Symbol.for("__syn_target_cache_v2__")], wr = cache && cache.get(${JSON.stringify(probeId)});
          const el = (wr && wr.deref ? wr.deref() : null) || document.elementFromPoint(${x}, ${y});
          if (el && typeof el.click === "function") el.click(); return { ok: true };
        })()`, ctx.signal);
      }
    } catch (err) { return inputCatchOutcome(err, dispatched, targetText); }

    await sleepAbortable(CLICK_SETTLE_MS, ctx.signal);
    if (this.consumeFileChooserTrapped(ctx.spaceId)) return filePickerOutcome(true);
    if (ctx.getNavSeq() !== navSeqBefore) return { ok: true, dispatchedInput: true, verification: "dispatched", targetText };
    if (this.isControlLost(ctx.spaceId, guard)) return { ok: false, dispatchedInput: true, verification: "uncertain", targetText, error: "SPACE_CONTROL_CHANGED" };

    let probe: ClickProbeReadout | null = null;
    try {
      probe = await this.evalJs<ClickProbeReadout | null>(wc, `(() => {
        const probes = window[Symbol.for("__syn_click_probe_v2__")], st = probes && probes.get(${JSON.stringify(probeId)});
        if (!st) return null;
        const out = { pointerDown: st.pointerDown, clickDelivered: st.clickDelivered, hitTargetOk: st.hitTargetOk, wrongTargetHit: st.wrongTargetHit, wrongTargetTag: st.wrongTargetTag, isTrusted: st.isTrusted };
        if (st.cleanup) st.cleanup(); return out;
      })()`, ctx.signal);
    } catch (err) {
      const st = this.states.get(ctx.spaceId); if (st) st.lastError = `click probe read failed: ${formatError(err)}`;
      if (ctx.getNavSeq() !== navSeqBefore) return { ok: true, dispatchedInput: true, verification: "dispatched", targetText };
      return { ok: false, dispatchedInput: true, verification: "uncertain", targetText, error: "CLICK_OUTCOME_UNCERTAIN: 点击已发出但探针读取异常，为防重复提交已停止自动重试，请先 inspect 核实" };
    }
    if (probe && probe.clickDelivered >= 1 && probe.hitTargetOk && !probe.wrongTargetHit) return { ok: true, dispatchedInput: true, verification: "verified", targetText };
    if (probe?.wrongTargetHit) return { ok: false, dispatchedInput: true, verification: "uncertain", targetText, error: `CLICK_HIT_WRONG_TARGET: 实际命中 ${probe.wrongTargetTag || "其他元素"}` };
    return { ok: false, dispatchedInput: true, verification: "uncertain", targetText, error: "CLICK_OUTCOME_UNCERTAIN: 点击已发出但未观测到目标响应，为防重复提交已停止自动重试，请先 inspect 核实" };
  }

  private async dispatchTypeAndVerify(
    wc: BrowserDriverWebContentsLike, step: Extract<BrowserActionStep, { type: "type" }>,
    ctx: BrowserStepExecutionContext, guard: CdpCommandGuard, x: number, y: number, probeId: string, navSeqBefore: number,
  ): Promise<StepExecutionOutcome> {
    const resolveTargetExpr = `(() => { const c = window[Symbol.for("__syn_target_cache_v2__")], wr = c && c.get(${JSON.stringify(probeId)}), el = wr && wr.deref ? wr.deref() : null; return (el && el.isConnected) ? el : document.activeElement; })()`;
    const interruptedAfterInput = (): StepExecutionOutcome => ({ ok: false, dispatchedInput: true, verification: "uncertain", error: "SPACE_CONTROL_CHANGED" });
    if (this.isControlLost(ctx.spaceId, guard)) return blockedOutcome("SPACE_CONTROL_CHANGED");
    let dispatched = false;
    try {
      if (wc.debugger) {
        const clickRes = await this.clickAtCoords(ctx.spaceId, wc, x, y, guard, () => { dispatched = true; });
        if (clickRes.abortedAfterPress || this.isControlLost(ctx.spaceId, guard)) return interruptedAfterInput();
        if (step.clear) {
          await this.evalJs(wc, `(() => {
            const el = ${resolveTargetExpr}; if (!el) return false; el.focus();
            if (typeof el.select === "function") el.select();
            else if (el.isContentEditable) { const win = el.ownerDocument.defaultView || window, sel = win.getSelection(), r = el.ownerDocument.createRange(); r.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(r); }
            return true;
          })()`, ctx.signal);
          if (this.isControlLost(ctx.spaceId, guard)) return interruptedAfterInput();
          await this.dispatchKeyViaCdp(ctx.spaceId, wc, "Backspace", guard, () => { dispatched = true; });
        }
        if (step.text.length > 0) {
          if (this.isControlLost(ctx.spaceId, guard)) return interruptedAfterInput();
          await this.sendCommand(ctx.spaceId, wc, "Input.insertText", { text: step.text }, guard);
        }
      } else {
        dispatched = true;
        await this.evalJs(wc, `(() => {
          const el = ${resolveTargetExpr}; if (!el) return { ok: false }; el.focus();
          const tag = (el.tagName || "").toLowerCase();
          if ("value" in el) {
            const nextVal = ${step.clear ? JSON.stringify(step.text) : `String(el.value || "") + ${JSON.stringify(step.text)}`};
            const setter = Object.getOwnPropertyDescriptor(tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")?.set;
            if (setter) setter.call(el, nextVal); else el.value = nextVal;
          } else if (el.isContentEditable) el.textContent = ${step.clear ? JSON.stringify(step.text) : `(el.textContent || "") + ${JSON.stringify(step.text)}`};
          el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return { ok: true };
        })()`, ctx.signal);
      }
      if (this.consumeFileChooserTrapped(ctx.spaceId)) return filePickerOutcome(true);
      if (this.isControlLost(ctx.spaceId, guard)) return interruptedAfterInput();
      if (ctx.getNavSeq() !== navSeqBefore) return { ok: true, dispatchedInput: true, verification: "dispatched" };
      const readback = await this.evalJs<{ ok: boolean; value: string; sameTargetFocused: boolean; isContentEditable: boolean }>(wc, `(() => {
        const el = ${resolveTargetExpr};
        if (!el) return { ok: false, value: "", sameTargetFocused: false, isContentEditable: false };
        const isCE = Boolean(el.isContentEditable), val = "value" in el ? String(el.value ?? "") : String(el.innerText || el.textContent || "");
        const r = el.getRootNode ? el.getRootNode() : document, ae = r && r.activeElement;
        const sameTargetFocused = Boolean(el.isConnected && (ae === el || (ae && el.contains(ae))));
        return { ok: true, value: val, sameTargetFocused, isContentEditable: isCE };
      })()`, ctx.signal);
      const effective = Boolean(
        readback?.ok && (step.clear
          ? (readback.isContentEditable ? readback.value.trim() === step.text.trim() : readback.value === step.text)
          : (step.text.length === 0 ? true : readback.value.includes(step.text))),
      );
      if (!effective) return { ok: false, dispatchedInput: true, verification: "uncertain", error: "TYPE_NO_EFFECT: 输入后未检测到输入框值更新" };
      if (step.pressEnter) {
        if (!readback.sameTargetFocused) {
          return { ok: false, dispatchedInput: true, verification: "uncertain", error: "TYPE_FOCUS_LOST_BEFORE_ENTER: 输入后焦点已离开原输入框，已阻止发送回车" };
        }
        if (this.isControlLost(ctx.spaceId, guard)) return interruptedAfterInput();
        if (wc.debugger) await this.dispatchKeyViaCdp(ctx.spaceId, wc, "Enter", guard, () => { dispatched = true; });
        else {
          await this.evalJs(wc, `(() => {
            const el = ${resolveTargetExpr}; if (!el) return false;
            el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
            el.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", bubbles: true })); return true;
          })()`, ctx.signal);
        }
        if (ctx.getNavSeq() !== navSeqBefore) return { ok: true, dispatchedInput: true, verification: "dispatched" };
      }
      return { ok: true, dispatchedInput: true, verification: "verified" };
    } catch (err) { return inputCatchOutcome(err, dispatched); }
  }

  private async dispatchSelectAndVerify(
    wc: BrowserDriverWebContentsLike, step: Extract<BrowserActionStep, { type: "select" }>,
    ctx: BrowserStepExecutionContext, guard: CdpCommandGuard, x: number, y: number, probeId: string, isAborted: () => boolean,
  ): Promise<StepExecutionOutcome> {
    if (this.isControlLost(ctx.spaceId, guard)) return blockedOutcome("SPACE_CONTROL_CHANGED");
    let dispatched = false;
    try {
      if (wc.debugger) {
        const clickRes = await this.clickAtCoords(ctx.spaceId, wc, x, y, guard, () => { dispatched = true; });
        if (clickRes.abortedAfterPress || this.isControlLost(ctx.spaceId, guard)) return { ok: false, dispatchedInput: true, verification: "uncertain", error: "SPACE_CONTROL_CHANGED" };
      }
      if (this.consumeFileChooserTrapped(ctx.spaceId)) return filePickerOutcome(dispatched);
      if (isAborted() || this.isControlLost(ctx.spaceId, guard)) return dispatched ? { ok: false, dispatchedInput: true, verification: "uncertain", error: "SPACE_CONTROL_CHANGED" } : blockedOutcome("SPACE_CONTROL_CHANGED");
      dispatched = true;
      const res = await this.evalJs<{ ok: boolean }>(wc, `(() => {
        const cache = window[Symbol.for("__syn_target_cache_v2__")], wr = cache && cache.get(${JSON.stringify(probeId)}), el = wr && wr.deref ? wr.deref() : null;
        if (!el || (el.tagName || "").toLowerCase() !== "select") return { ok: false };
        const desired = ${JSON.stringify(step.value)}, match = Array.from(el.options || []).find((o) => o.value === desired || String(o.text || "").trim() === desired);
        const nextVal = match ? match.value : desired, setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
        if (setter) setter.call(el, nextVal); else el.value = nextVal;
        el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return { ok: el.value === nextVal };
      })()`, ctx.signal);
      return res?.ok ? { ok: true, dispatchedInput: true, verification: "verified" } : { ok: false, dispatchedInput: true, verification: "uncertain", error: `TYPE_NO_EFFECT: 下拉框未能切换至 "${step.value}"` };
    } catch (err) { return inputCatchOutcome(err, dispatched); }
  }
}
