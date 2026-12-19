// Steady-state flushes run at most once per 10 seconds. Each pagehide, opt-out or
// dispose may flush once immediately; the next batch starts a fresh 10-second timer.
import { ClickAnchorEventSchema, FrictionMarkEventSchema, SyncEventSchema, parseUxSensorEvent, eventAriaLabel, sanitizeFrictionNote, validRole, validTestId, validPathPart, validViewId,
  type TelemetryConfig, type UxSensorEvent } from "../../shared/uxSensorSchema";
import { getTelemetryConfig, subscribeTelemetryConfig, telemetryBridge } from "./telemetryState";

type Flags = Pick<TelemetryConfig, "sensorEnabled" | "recordingMode">;
type Options = {
  getConfig?: () => Flags; flushBatch?: (batch: UxSensorEvent[]) => unknown;
  now?: () => number; perfNow?: () => number; raf?: (cb: FrameRequestCallback) => number;
  cancelRaf?: (id: number) => void; setTimer?: (cb: () => void, ms: number) => number;
  clearTimer?: (id: number) => void; doc?: Document; win?: Window;
  /** Disable click-triggered DOM MutationObserver by default on the global singleton (F-094). */
  enableDomObserver?: boolean;
};
const chat = '[data-testid="chat-shell"], #work-panel, [data-chat-role], [data-chat-transcript]';
const streaming = '[data-chat-streaming="true"], [data-streaming="true"]';
const dialog = '[role="dialog"], [aria-modal="true"]';
const block = "section, aside, nav, header, footer, form, " + dialog;
const controls = 'button, a, summary, [role="button"], [role="menuitem"], [role="tab"]';

// A sliding window of the last 20 admissions, constant time even for a burst on a second boundary.
function quota(capacity: number) {
  const times = new Float64Array(capacity).fill(-Infinity);
  let oldest = 0;
  return {
    full: (ms: number) => ms - times[oldest] < 1000,
    take(ms: number) { times[oldest] = ms; oldest = (oldest + 1) % times.length; },
  };
}
export function createUxSensor({
  getConfig = getTelemetryConfig, flushBatch = batch => telemetryBridge()?.flushUxSensor?.(batch),
  now = () => Date.now(), perfNow = () => performance.now(), doc = globalThis.document, win = globalThis.window,
  raf = win?.requestAnimationFrame?.bind(win), cancelRaf = win?.cancelAnimationFrame?.bind(win),
  setTimer = (cb, ms) => win.setTimeout(cb, ms), clearTimer = id => win.clearTimeout(id),
  enableDomObserver = true,
}: Options = {}) {
  const clicks = quota(18), ordinary = quota(18), sync = quota(2);
  const ring: UxSensorEvent[] = [];
  let head = 0, attached = false;
  let batchTimer: number | undefined, lastFlush = -Infinity;
  const frames = new Set<number>(), timers = new Set<number>();
  const anchorTimers = new Set<number>();
  const watches = new Set<() => void>();
  let lastControl: Element | null = null, recent: number[] = [];
  let streamingFlag = false;
  const forwardedInputs = new WeakSet<Element>();
  const isStreaming = () => streamingFlag || Boolean(doc.querySelector(streaming));
  const privateLabels = new Set<string>();
  const normalize = (text: string) => text.trim().replace(/\s+/g, " ");
  function setPrivateLabels(terms: Iterable<string>) {
    privateLabels.clear();
    for (const term of terms) {
      const label = normalize(term);
      if (label.length >= 2) privateLabels.add(label);
    }
  }
  function setStreaming(active: boolean) {
    if (active && !streamingFlag) for (const stop of watches) stop();
    streamingFlag = active;
  }
  const viewport = () => ({ w: Math.round(win.innerWidth), h: Math.round(win.innerHeight), dpr: Number(win.devicePixelRatio) || 1 });

  function flushNow({ force = false } = {}) {
    if (!ring.length || (!force && perfNow() - lastFlush < 10000)) return;
    if (batchTimer !== undefined) clearTimer(batchTimer);
    batchTimer = undefined;
    lastFlush = perfNow();
    const batch = ring.slice(head).concat(ring.slice(0, head));
    ring.length = head = 0;
    return flushBatch(batch);
  }
  function scheduleFlush() {
    if (ring.length && batchTimer === undefined) batchTimer = setTimer(() => {
      batchTimer = undefined;
      void Promise.resolve(flushNow({ force: true })).catch(() => {});
    }, 10000);
  }
  function enqueue(event: UxSensorEvent) {
    const ms = perfNow();
    const events = event.kind === "sync" ? sync : ordinary;
    if (events.full(ms)) return false;
    events.take(ms);
    if (ring.length < 500) ring.push(event);
    else { ring[head] = event; head = (head + 1) % 500; }
    scheduleFlush();
    return true;
  }
  function timer(cb: () => void, delay: number) {
    const id = setTimer(() => { timers.delete(id); cb(); }, delay);
    timers.add(id);
    return id;
  }
  function stopTimer(id: number) { clearTimer(id); timers.delete(id); }
  function frame(cb: () => void) {
    const id = raf(() => { frames.delete(id); cb(); });
    frames.add(id);
    return id;
  }
  function metadata(e: MouseEvent, el: Element, time: number) {
    const componentPath: string[] = [];
    for (let p: Element | null = el; p && componentPath.length < 6; p = p.parentElement) {
      const tag = p.tagName.toLowerCase();
      const candidate = p.getAttribute("data-testid") || p.getAttribute("role") || tag;
      componentPath.push(validPathPart.test(candidate) ? candidate : validPathPart.test(tag) ? tag : "element");
    }
    const role = el.getAttribute("role"), testId = el.getAttribute("data-testid");
    let label = el.closest("[data-chat-role], [data-item-id], .markdown") ? null : el.getAttribute("aria-label");
    if (label && privateLabels.size) {
      const normalized = normalize(label);
      for (const term of privateLabels) if (normalized.includes(term)) { label = null; break; }
    }
    return { ts_iso: new Date(time).toISOString(), x: Math.round(e.clientX), y: Math.round(e.clientY),
      viewport: viewport(), role: role && validRole.test(role) ? role : null,
      testId: testId && validTestId.test(testId) ? testId : null, componentPath,
      ariaLabel: eventAriaLabel(label) };
  }
  type Meta = ReturnType<typeof metadata>;
  function anchor(meta: Meta, start: number) {
    if (!raf || doc.hidden) return;
    const deadline = start + 950;
    let id = frame(() => {
      if (perfNow() >= deadline || doc.hidden) { stopTimer(expiry); anchorTimers.delete(expiry); return; }
      id = frame(() => {
        stopTimer(expiry);
        anchorTimers.delete(expiry);
        if (perfNow() < deadline && !doc.hidden && getConfig().recordingMode) enqueue(ClickAnchorEventSchema.parse({
          ...meta, kind: "click_anchor", renderMs: Math.max(0, perfNow() - start),
        }));
      });
    });
    const expiry = timer(() => { cancelRaf?.(id); frames.delete(id); anchorTimers.delete(expiry); }, 950);
    anchorTimers.add(expiry);
  }
  function watch(el: Element, meta: Meta) {
    if (!enableDomObserver || isStreaming() || doc.hidden) return;
    const control = el.closest(controls);
    if (!control || control.matches(':disabled, [disabled], [aria-disabled="true"]') || el.closest(chat)) return;
    const targets = new Set([control.closest(block) ?? control.parentElement, control.closest(dialog)]);
    // Allow normal timer jitter, but discard an expiry delivered after a long suspension.
    const latestReport = now() + 500 + 16;
    const observer = new MutationObserver(stop);
    let expiry: number;
    function stop() {
      observer.disconnect();
      stopTimer(expiry);
      watches.delete(stop);
    }
    const subtrees = new Set<Element>();
    for (const target of targets) {
      if (!target || target.matches("body, html, #root") || target.closest(chat) || target.querySelector(chat) || target.closest('[hidden], [aria-hidden="true"]')) continue;
      subtrees.add(target);
      observer.observe(target, { subtree: true, childList: true, attributes: true, characterData: true });
    }
    for (let parent = control.parentElement; parent; parent = parent.parentElement) {
      // The subtree registration already includes direct childList changes.
      if (!subtrees.has(parent)) observer.observe(parent, { childList: true });
      if (parent === doc.body) break;
    }
    watches.add(stop);
    expiry = timer(() => {
      stop();
      if (getConfig().sensorEnabled && el.isConnected && !isStreaming() && !doc.hidden && now() <= latestReport) {
        enqueue(parseUxSensorEvent({ ...meta, kind: "dead_click", durationMs: 500 }));
      }
    }, 500);
  }
  function sensitiveInput(node: Element | null | undefined) {
    if (node?.tagName.toLowerCase() !== "input") return false;
    return (node as HTMLInputElement).type.toLowerCase() === "password" ||
      node.getAttribute("type")?.toLowerCase() === "password" ||
      /password|one-time-code/i.test(node.getAttribute("autocomplete") ?? "");
  }
  function onClick(e: MouseEvent) {
    const start = perfNow();
    if (clicks.full(start) || ordinary.full(start)) return;
    const el = e.target as Element | null;
    if (!el?.closest || doc.hidden) return;
    const ignored = '[data-sensor-ignore="true"]';
    for (const target of e.composedPath?.() ?? [el]) {
      const node = target as Element;
      if (!node.closest) continue;
      if (node.closest(ignored) || sensitiveInput(node)) return;
    }
    const label = el.closest("label");
    const associated = label?.htmlFor ? doc.getElementById(label.htmlFor) : label?.querySelector("input");
    if (sensitiveInput(el.closest("input")) || sensitiveInput(label?.control) || sensitiveInput(associated)) return;
    // Label activation dispatches a second click to the linked control in the same task.
    if (e.detail === 0 && forwardedInputs.delete(el)) return;
    const linked = label?.control ?? associated;
    if (linked && linked !== el && linked.tagName.toLowerCase() === "input") {
      forwardedInputs.add(linked);
      queueMicrotask(() => forwardedInputs.delete(linked));
    }
    const config = getConfig();
    if (!config.sensorEnabled && !config.recordingMode) return;
    clicks.take(start);
    const meta = metadata(e, el, now());
    if (config.recordingMode) anchor(meta, start);
    if (!config.sensorEnabled) return;
    const control = el.closest(controls) ?? el;
    const repeat = el.closest("[data-repeatable]");
    if (repeat && repeat.getAttribute("data-repeatable") !== "false") recent = [];
    else {
      recent = control === lastControl ? recent.filter(t => start - t <= 800) : [];
      lastControl = control;
      recent.push(start);
      if (recent.length >= 3) enqueue(parseUxSensorEvent({ ...meta, kind: "rage_click", count: recent.length }));
    }
    const truncTarget = el.closest("[title], .truncate") ?? el;
    const overflowPx = truncTarget.scrollWidth - truncTarget.clientWidth;
    if (overflowPx > 1 && !(Boolean(truncTarget.getAttribute("title")?.trim()) &&
      (truncTarget.classList.contains("truncate") || win.getComputedStyle(truncTarget).textOverflow === "ellipsis"))) {
      enqueue(parseUxSensorEvent({ ...meta, kind: "truncation", overflowPx }));
    }
    if (isStreaming()) for (const stop of watches) stop();
    else watch(el, meta);
  }
  function recordSync() {
    if (!getConfig().recordingMode) return false;
    return enqueue(SyncEventSchema.parse({ kind: "sync", ts_iso: new Date(now()).toISOString(), viewport: viewport() }));
  }
  function recordFrictionMark(input: {
    view: string;
    trigger: "hotkey" | "button";
    note?: string | null;
    target?: Element | null;
    x?: number;
    y?: number;
  }) {
    const safeView = validViewId.test(input.view) ? input.view : "unknown";
    const rawEl = input.target ?? doc?.activeElement ?? doc?.body ?? null;
    const el = rawEl?.closest?.("[data-testid], button, a, input, select, textarea, [role]") ?? rawEl;
    const componentPath: string[] = [];
    for (let p: Element | null = el; p && componentPath.length < 6; p = p.parentElement) {
      const tag = p.tagName.toLowerCase();
      const candidate = p.getAttribute("data-testid") || p.getAttribute("role") || tag;
      componentPath.push(validPathPart.test(candidate) ? candidate : validPathPart.test(tag) ? tag : "element");
    }
    const roleAttr = el?.getAttribute("role") ?? null;
    const testIdAttr = el?.getAttribute("data-testid") ?? null;
    let label = el && !el.closest("[data-chat-role], [data-item-id], .markdown") ? el.getAttribute("aria-label") : null;
    if (label && privateLabels.size) {
      const normalized = normalize(label);
      for (const term of privateLabels) if (normalized.includes(term)) { label = null; break; }
    }
    const event = FrictionMarkEventSchema.parse({
      kind: "friction_mark",
      ts_iso: new Date(now()).toISOString(),
      x: Math.round(input.x ?? 0),
      y: Math.round(input.y ?? 0),
      viewport: viewport(),
      role: roleAttr && validRole.test(roleAttr) ? roleAttr : null,
      testId: testIdAttr && validTestId.test(testIdAttr) ? testIdAttr : null,
      ariaLabel: eventAriaLabel(label),
      componentPath,
      view: safeView,
      trigger: input.trigger,
      note: sanitizeFrictionNote(input.note),
    });
    enqueue(event);
    void Promise.resolve(flushNow({ force: true })).catch(() => {});
    return event;
  }
  function cancelAnchors() {
    for (const id of frames) cancelRaf?.(id);
    frames.clear();
    for (const id of anchorTimers) stopTimer(id);
    anchorTimers.clear();
  }
  function cancelClicks() {
    cancelAnchors();
    for (const stop of watches) stop();
    lastControl = null;
    recent = [];
  }
  function visibilityChange() { if (doc.visibilityState === "hidden") cancelClicks(); }
  function pagehide() {
    cancelClicks();
    void Promise.resolve(flushNow({ force: true })).catch(() => {});
  }
  function refresh() {
    const { sensorEnabled, recordingMode } = getConfig();
    if (!sensorEnabled) {
      lastControl = null;
      for (const stop of watches) stop();
      recent = [];
    }
    if (!recordingMode) cancelAnchors();
    if (!sensorEnabled && !recordingMode) detach(true);
    else if (doc && !attached) {
      doc.addEventListener("click", onClick, { capture: true, passive: true });
      doc.addEventListener("visibilitychange", visibilityChange);
      win.addEventListener("pagehide", pagehide);
      attached = true;
      scheduleFlush();
    }
  }
  function detach(force = false) {
    if (attached) {
      doc.removeEventListener("click", onClick, true);
      doc.removeEventListener("visibilitychange", visibilityChange);
      win.removeEventListener("pagehide", pagehide);
    }
    attached = false;
    cancelClicks();
    if (batchTimer !== undefined) clearTimer(batchTimer);
    batchTimer = undefined;
    void Promise.resolve(flushNow({ force })).catch(() => {});
  }
  const unsubscribe = subscribeTelemetryConfig(refresh);
  refresh();
  return { refresh, setPrivateLabels, setStreaming, recordSync, recordFrictionMark, flushNow, dispose() { unsubscribe(); detach(true); },
    getStats: () => ({ activeObservers: watches.size, pendingRafs: frames.size, pendingTimers: timers.size,
      privateLabelCount: privateLabels.size, streaming: streamingFlag,
      batchTimerPending: batchTimer !== undefined, bufferLength: ring.length, listenerAttached: attached }) };
}
export const uxSensor = createUxSensor({ enableDomObserver: false });
