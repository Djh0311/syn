// @vitest-environment happy-dom
import fs from "node:fs";
import { join } from "node:path";
import { performance as realClock } from "node:perf_hooks";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { act, createElement as h, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createUxSensorStore } from "../src/main/uxSensorStore";
import { DEFAULT_TELEMETRY_CONFIG as defaults, formatUtcClockTenths, parseUxSensorEvent, sanitizeAriaLabel,
  type UxSensorEvent } from "../src/shared/uxSensorSchema";
import { createUxSensor, uxSensor } from "../src/renderer/telemetry/uxSensor";
import { getTelemetryConfig, setTelemetryConfig } from "../src/renderer/telemetry/telemetryState";
import { ChatTranscript } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import { decodePercentRuns, stripUserPath } from "../src/shared/pathPrivacy";

const secret = "sk-test-1234567890abcdefghij";
const ts_iso = "2026-11-28T14:03:27.450Z";
const sync = { ts_iso, kind: "sync", viewport: { w: 1000, h: 700, dpr: 1 } } as const;
const anchor = { ...sync, kind: "click_anchor", x: -1, y: 2, role: null, testId: null,
  componentPath: ["button"], ariaLabel: null, renderMs: 0 };
const cleanup: Array<() => void> = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date(ts_iso));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) fn();
  await setTelemetryConfig(defaults);
  delete window.synDesktop;
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
function tempDir() {
  const dir = fs.mkdtempSync(join(process.cwd(), ".ux-test-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function root() {
  const r = createRoot(document.body.appendChild(document.createElement("div")));
  cleanup.push(() => act(() => r.unmount()));
  return r;
}
function fixture(sensorEnabled = false, recordingMode = false, receive?: (batch: UxSensorEvent[]) => void) {
  const flags = { sensorEnabled, recordingMode };
  const batches: UxSensorEvent[][] = [];
  let elapsed = 0, nextFrame = 0;
  const flushTimes: number[] = [];
  const frames = new Map<number, FrameRequestCallback>();
  const sensor = createUxSensor({ getConfig: () => flags, flushBatch: batch => {
    flushTimes.push(Date.now());
    if (receive) receive(batch); else batches.push(batch);
  },
    perfNow: () => elapsed, raf(cb) { frames.set(++nextFrame, cb); return nextFrame; },
    cancelRaf: id => { frames.delete(id); }, setTimer: (cb, ms) => Number(setTimeout(cb, ms)),
    clearTimer: id => clearTimeout(id) });
  cleanup.push(sensor.dispose);
  const section = document.body.appendChild(document.createElement("section"));
  const button = section.appendChild(document.createElement("button"));
  function frame() {
    elapsed += 16;
    for (const [id, cb] of [...frames]) { frames.delete(id); cb(elapsed); }
  }
  function rows() { sensor.flushNow({ force: true }); return batches.flat(); }
  return { sensor, button, section, flags, batches, frames, flushTimes, frame, rows, advance: (ms: number) => { elapsed += ms; } };
}
it("strictly validates UTC, coordinates, viewport, path and each event's exact fields", () => {
  expect(parseUxSensorEvent(anchor)).toEqual(anchor);
  expect(parseUxSensorEvent(sync)).toEqual(sync);
  for (const key of ["value", "innerText", "textContent", "href", "src", "title"]) {
    for (const event of [anchor, sync, ...[["rage_click","count"], ["dead_click","durationMs"], ["truncation","overflowPx"]].map(([kind, field]) => {
      const { renderMs, ...base } = anchor;
      return { ...base, kind, [field]: 3 };
    })]) expect(() => parseUxSensorEvent({ ...event, [key]: "private" })).toThrow();
  }
  for (const patch of [{ x: .1 }, { y: 2.1 }, { componentPath: Array(7).fill("nav") },
    { ts_iso: ts_iso.replace("Z", "+00:00") }, { viewport: { ...sync.viewport, extra: true } }]) {
    expect(() => parseUxSensorEvent({ ...anchor, ...patch })).toThrow();
  }
  expect(() => parseUxSensorEvent({ ...sync, role: null })).toThrow();
});
it("enables immediately, measures two frames, expires stalled frames and detaches", () => {
  const f = fixture();
  f.button.click();
  expect(f.sensor.recordSync()).toBe(false);
  expect(f.rows()).toEqual([]);
  f.flags.recordingMode = true;
  f.sensor.refresh();
  f.button.click();
  f.frame();
  expect(f.sensor.getStats().bufferLength).toBe(0);
  f.frame();
  vi.advanceTimersByTime(1000);
  expect(f.sensor.getStats()).toMatchObject({ pendingRafs: 0, pendingTimers: 0, listenerAttached: true });
  expect(f.rows()).toMatchObject([{ kind: "click_anchor", renderMs: 32 }]);
  f.button.click();
  vi.advanceTimersByTime(1000);
  expect(f.sensor.getStats()).toMatchObject({ pendingRafs: 0, pendingTimers: 0 });
  f.flags.recordingMode = false;
  f.sensor.refresh();
  expect(f.sensor.getStats().listenerAttached).toBe(false);
});
it("keeps input secrets, passwords, ignored subtrees and account names out of JSONL", () => {
  const f = fixture(true, true);
  const input = f.section.appendChild(document.createElement("input"));
  input.type = "password";
  input.click();
  f.section.dataset.sensorIgnore = "true";
  f.button.click();
  f.frame(); f.frame();
  expect(f.rows()).toEqual([]);
  delete f.section.dataset.sensorIgnore;
  input.type = "text";
  input.value = secret;
  input.click();
  f.button.setAttribute("aria-label", secret);
  f.button.click();
  f.frame(); f.frame();
  const events = f.rows();
  expect(events).toHaveLength(2);
  for (const raw of ["/home/alice/secret", "C:\\Users\\alice\\proj", "C:/Users/alice/proj", "/Users/alice/proj"]) {
    expect(sanitizeAriaLabel(raw)).not.toContain("alice");
  }
  expect(sanitizeAriaLabel(secret + "说明".repeat(100))!.length).toBeLessThanOrEqual(40);
  const dir = tempDir();
  const store = createUxSensorStore({ dataDir: dir });
  expect(store.appendBatch([...events, { ...anchor, ariaLabel: secret }, { ...anchor, value: secret }])).toEqual({ written: 3, rejected: 1 });
  expect(fs.readFileSync(join(dir, "logs/ux-friction.jsonl"), "utf8")).not.toMatch(/sk-test-1234567890abcdefghij|"value"|"innerText"/);
});
it("observes local blocks and dialogs for 500 ms, suppresses repeatable and intentional overflow", async () => {
  const f = fixture(true);
  const modal = document.body.appendChild(document.createElement("div"));
  modal.setAttribute("role", "dialog");
  f.button.click();
  expect(f.sensor.getStats().activeObservers).toBe(1);
  f.section.append(document.createElement("span"));
  await vi.advanceTimersByTimeAsync(1);
  expect(f.sensor.getStats().activeObservers).toBe(0);
  f.button.click();
  vi.advanceTimersByTime(500);
  expect(f.rows().filter(e => e.kind === "dead_click")).toHaveLength(1);
  f.button.click();
  expect(f.rows().some(e => e.kind === "rage_click")).toBe(true);
  f.section.dataset.repeatable = "";
  Object.defineProperties(f.button, { scrollWidth: { value: 30 }, clientWidth: { value: 10 } });
  f.button.className = "truncate";
  f.button.title = "完整说明";
  for (let i = 0; i < 5; i++) f.button.click();
  expect(f.rows().filter(e => e.kind === "rage_click")).toHaveLength(1);
  expect(f.rows().some(e => e.kind === "truncation")).toBe(false);
  f.button.removeAttribute("title");
  f.button.click();
  expect(f.rows().some(e => e.kind === "truncation")).toBe(true);
});
it("突发限流 — 10,000 delegated clicks bound the frame backlog and disk cadence", () => {
  const f = fixture(true, true);
  const event = new MouseEvent("click", { bubbles: true });
  const samples = new Float64Array(10000);
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  setFlagsFromString("--no-expose-gc");
  gc();
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < samples.length; i++) {
    const start = realClock.now();
    f.button.dispatchEvent(event);
    samples[i] = realClock.now() - start;
  }
  expect(f.sensor.getStats().pendingRafs).toBeLessThanOrEqual(20);
  f.frame(); f.frame();
  vi.advanceTimersByTime(9999);
  expect(f.batches).toHaveLength(0);
  vi.advanceTimersByTime(1);
  expect(f.batches).toHaveLength(1);
  expect(f.batches[0].length).toBeLessThanOrEqual(20);
  gc();
  const growth = process.memoryUsage().heapUsed - before;
  const p95 = samples.sort()[9500];
  console.info("10,000 clicks: p95 (ms), retained heap delta (bytes)", p95, growth);
  expect(p95).toBeLessThan(1);
  expect(growth).toBeLessThan(5 * 1024 * 1024);
});
it("retains the newest 500 rows when the batch scheduler is suspended", () => {
  const f = fixture(false, true);
  for (let i = 0; i < 510; i++) {
    f.advance(1001);
    vi.setSystemTime(Date.now() + 1001);
    expect(f.sensor.recordSync()).toBe(true);
  }
  expect(f.sensor.getStats().bufferLength).toBe(500);
  expect(f.rows()[0].ts_iso).toBe(new Date(Date.parse(ts_iso) + 11 * 1001).toISOString());
});
it("rotates only three private files, atomically persists config and sanitizes crash logs", () => {
  const dir = tempDir();
  vi.stubEnv("SYN_V2_DATA_DIR", dir);
  expect(createUxSensorStore()).toMatchObject({ maxBytes: 5 * 1024 * 1024, maxFiles: 3 });
  const store = createUxSensorStore({ maxBytes: Buffer.byteLength(JSON.stringify(sync)) + 1 });
  expect(store.appendBatch(Array(10).fill(sync))).toEqual({ written: 10, rejected: 0 });
  const logs = join(dir, "logs");
  expect(fs.readdirSync(logs).sort()).toEqual(["ux-friction.jsonl", "ux-friction.jsonl.1", "ux-friction.jsonl.2"]);
  expect(store.loadTelemetryConfig()).toEqual(defaults);
  store.saveTelemetryConfig({ ...defaults, sensorEnabled: true });
  expect(createUxSensorStore().loadTelemetryConfig()).toEqual({ ...defaults, sensorEnabled: true });
  store.writeCrashRecord({ component: "renderer", source: "window.error", name: "Error", message: secret, stack: "/home/alice/proj" });
  expect(fs.readFileSync(join(logs, "crashes.log"), "utf8")).not.toMatch(/sk-test-|alice/);
  if (process.platform !== "win32") {
    expect(fs.statSync(logs).mode & 0o777).toBe(0o700);
    for (const path of [...fs.readdirSync(logs).map(file => join(logs, file)), join(dir, "telemetry-config.json")])
      expect(fs.statSync(path).mode & 0o777).toBe(0o600);
  }
});
const paths = ["qa.nameZQ", "Qa TesterZQ"].flatMap(n => [
  "/home/" + n + "/x", "/home/" + n, "/Users/" + n, "C:\\Users\\" + n + "\\app.js",
  "c:/users/" + n + "/app.js", "C:%5CUsers%5C" + n + "%5Capp.js",
  "file:///C:/%55sers/" + n + "/app.js", "/mnt/c/Users/" + n + "/x", "\\\\?\\C:\\Users\\" + n + "\\x",
]);
it("B1 strips both account names in all nine path forms", () => {
  for (const path of paths) for (const clean of [stripUserPath, sanitizeAriaLabel]) {
    expect(clean(path)).toContain("<user>");
    expect(clean(path)).not.toMatch(/ZQ/);
  }
  expect(decodePercentRuns("%253Ffoo%FF")).toBe("?foo%FF");
  expect(decodePercentRuns("%25253F")).toBe("%3F");
});
it("B2 removes account names from both persisted logs", () => {
  const dir = tempDir(), store = createUxSensorStore({ dataDir: dir });
  expect(store.appendBatch(paths.map(ariaLabel => ({ ...anchor, ariaLabel })))).toEqual({ written: 18, rejected: 0 });
  for (const path of paths) store.writeCrashRecord({ component: "renderer", source: "window.error", name: "Error", message: path });
  for (const file of ["crashes.log", "ux-friction.jsonl"]) {
    const log = fs.readFileSync(join(dir, "logs", file), "utf8");
    expect(log.match(/<user>/g)).toHaveLength(18);
    expect(log).not.toMatch(/ZQ/);
  }
});
function persisted(f: ReturnType<typeof fixture>) {
  const dir = tempDir(), store = createUxSensorStore({ dataDir: dir });
  f.frame(); f.frame();
  const events = f.rows();
  expect(store.appendBatch(events)).toEqual({ written: events.length, rejected: 0 });
  const log = fs.readFileSync(join(dir, "logs/ux-friction.jsonl"), "utf8");
  expect(log).not.toMatch(/ZQ/);
  return log.trim().split("\n").map(line => parseUxSensorEvent(JSON.parse(line)));
}
it("C1 mouse and keyboard activations omit registered titles and markdown labels on disk", () => {
  const f = fixture(true, true);
  f.sensor.setPrivateLabels([" 合成首轮内容ZQ ", " ", "一"]);
  expect(f.sensor.getStats().privateLabelCount).toBe(1);
  for (const label of ["归档对话 合成首轮内容ZQ", "合成首轮内容ZQ", "放大图片 合成图片说明ZQ"]) {
    const b = f.section.appendChild(document.createElement("button"));
    if (label.startsWith("放大")) b.parentElement!.className = "markdown";
    b.setAttribute("aria-label", label);
    for (const detail of [1, 0]) b.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
  }
  const anchors = persisted(f).filter(e => e.kind === "click_anchor");
  expect(anchors.map(e => e.ariaLabel)).toEqual(Array(6).fill(null));
});
it("C2 invalid structural identifiers fall back locally and fail store validation", () => {
  const f = fixture(false, true);
  f.button.dataset.testid = "合成标记ZQ";
  f.button.setAttribute("role", "合成ZQ");
  f.button.click();
  expect(persisted(f)).toMatchObject([{ testId: null, role: null, componentPath: ["button", "section", "body", "html"] }]);
  const store = createUxSensorStore({ dataDir: tempDir() });
  for (const fields of [{ role: "合成ZQ" }, { testId: "合成ZQ" }, { componentPath: ["合成ZQ"] }])
    expect(store.appendBatch([{ ...anchor, ...fields }])).toEqual({ written: 0, rejected: 1 });
});
it("C3 preserves a static action label on disk", () => {
  const f = fixture(false, true);
  f.button.setAttribute("aria-label", "新建对话");
  f.button.click();
  expect(persisted(f)).toMatchObject([{ ariaLabel: "新建对话" }]);
});
it("D-04 repairs a corrupt file by atomically saving a complete configuration", () => {
  const dir = tempDir(), store = createUxSensorStore({ dataDir: dir });
  fs.writeFileSync(join(dir, "telemetry-config.json"), "{");
  expect(() => store.loadTelemetryConfig()).toThrow();
  store.saveTelemetryConfig({ ...defaults, sensorEnabled: true });
  expect(store.loadTelemetryConfig()).toEqual({ ...defaults, sensorEnabled: true });
});
function transcript(streaming = false, compact = false) {
  const r = root();
  act(() => r.render(h(compact ? "aside" : "div", compact ? { id: "work-panel" } : { "data-testid": "chat-shell" },
    h(ChatTranscript, { compact, items: [{ type: "assistant", itemId: "a", threadId: "t",
      createdAt: ts_iso, text: "reply", status: streaming ? "streaming" : "completed" }] }),
    compact && h("button", {}, "面板操作"))));
  expect(document.querySelector("[data-chat-role]")).toBeTruthy();
}
const dead = (f: ReturnType<typeof fixture>) => f.rows().filter(e => e.kind === "dead_click");
it("E1 real streaming transcript and outside button create zero watches and dead clicks", () => {
  transcript(true);
  const f = fixture(true), observe = vi.spyOn(MutationObserver.prototype, "observe");
  f.sensor.setStreaming(true);
  f.button.click();
  expect(observe).not.toHaveBeenCalled();
  expect(f.sensor.getStats().activeObservers).toBe(0);
  vi.advanceTimersByTime(600);
  expect(dead(f)).toHaveLength(0);
});
it("E2 starting a stream synchronously cancels an existing watch", () => {
  transcript();
  const f = fixture(true);
  f.button.click();
  expect(f.sensor.getStats().activeObservers).toBe(1);
  f.sensor.setStreaming(true);
  expect(f.sensor.getStats()).toMatchObject({ activeObservers: 0, pendingTimers: 0, streaming: true });
  vi.advanceTimersByTime(600);
  expect(dead(f)).toHaveLength(0);
  f.sensor.dispose();
  expect(f.sensor.getStats().streaming).toBe(true);
});
it("E3 compact work-panel transcript excludes even panel controls from observation", () => {
  transcript(false, true);
  fixture(true);
  const observe = vi.spyOn(MutationObserver.prototype, "observe");
  document.querySelector<HTMLButtonElement>("#work-panel > button")!.click();
  expect(observe).not.toHaveBeenCalled();
});
it("E5 a dead button outside the idle transcript produces one dead click", () => {
  transcript();
  const f = fixture(true);
  f.button.click();
  vi.advanceTimersByTime(600);
  expect(dead(f)).toHaveLength(1);
});
it("G1 nav button opening a sibling dialog under the app produces no dead click", async () => {
  const f = fixture(true), app = document.body.appendChild(document.createElement("div"));
  app.id = "app";
  app.appendChild(document.createElement("nav")).append(f.button);
  f.button.click();
  app.appendChild(document.createElement("div")).setAttribute("role", "dialog");
  await vi.advanceTimersByTimeAsync(600);
  expect(dead(f)).toHaveLength(0);
});
it("G2 opening a body portal counts as feedback", async () => {
  const f = fixture(true);
  f.button.click();
  document.body.append(document.createElement("aside"));
  await vi.advanceTimersByTimeAsync(600);
  expect(dead(f)).toHaveLength(0);
});
it("G3 an unrelated dialog updating every 100 ms cannot hide a dead button", async () => {
  const f = fixture(true);
  const modal = document.body.appendChild(document.createElement("div"));
  modal.setAttribute("role", "dialog");
  f.button.click();
  for (let i = 0; i < 6; i++) {
    modal.textContent = String(i);
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(dead(f)).toHaveLength(1);
});
it("G4 a dead button without a block ancestor reports once", () => {
  const f = fixture(true);
  document.body.appendChild(document.createElement("div")).appendChild(document.createElement("div")).append(f.button);
  f.button.click();
  vi.advanceTimersByTime(500);
  expect(dead(f)).toHaveLength(1);
});
it("G5 observes only two local subtrees and releases all registrations", () => {
  const f = fixture(true), modal = document.body.appendChild(document.createElement("div"));
  modal.setAttribute("role", "dialog");
  modal.append(f.section);
  const spy = vi.spyOn(MutationObserver.prototype, "observe");
  f.button.click();
  expect(spy.mock.calls.filter(([, opts]) => opts?.subtree).map(([target]) => target)).toEqual([f.section, modal]);
  vi.advanceTimersByTime(500);
  expect(f.sensor.getStats().activeObservers).toBe(0);
});
function labelFixture(type: string, external = false) {
  const f = fixture(true, true), label = f.section.appendChild(document.createElement("label"));
  const caption = label.appendChild(document.createElement(external ? "b" : "span"));
  const input = (external ? f.section : label).appendChild(document.createElement("input"));
  input.setAttribute("type", type);
  if (external) { input.id = "pw"; label.htmlFor = input.id; }
  caption.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  f.frame(); f.frame();
  vi.advanceTimersByTime(600);
  return f.rows();
}
it("H1 wrapped password label yields zero events", () => { expect(labelFixture("password")).toEqual([]); });
it("H2 external password label yields zero events", () => { expect(labelFixture("password", true)).toEqual([]); });
it("H3 mixed-case passwords and credential autocomplete yield zero events", () => {
  const f = fixture(true, true), input = f.section.appendChild(document.createElement("input"));
  input.setAttribute("type", "PassWord"); input.click();
  input.type = "text";
  for (const hint of ["current-password", "one-time-code"]) { input.setAttribute("autocomplete", hint); input.click(); }
  f.frame(); f.frame();
  vi.advanceTimersByTime(600);
  expect(f.rows()).toEqual([]);
});
it("H4 ordinary text label yields one anchor", () => {
  expect(labelFixture("text").map(e => e.kind)).toEqual(["click_anchor"]);
});
it("J1 opt-out five milliseconds after a scheduled flush drains the next batch", () => {
  const f = fixture(false, true);
  f.sensor.recordSync();
  vi.advanceTimersByTime(10000);
  f.sensor.recordSync();
  vi.advanceTimersByTime(5);
  f.flags.recordingMode = false; f.sensor.refresh();
  expect(f.batches.map(b => b.length)).toEqual([1, 1]);
  expect(f.sensor.getStats()).toMatchObject({ bufferLength: 0, batchTimerPending: false });
});
function checkCadence(times: number[]) {
  for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(10000);
}
it("J2 sixty seconds of steady traffic flush at most six times", () => {
  const f = fixture(false, true);
  for (let i = 0; i < 60; i++) {
    f.advance(1000); expect(f.sensor.recordSync()).toBe(true); vi.advanceTimersByTime(1000);
  }
  expect(f.flushTimes).toHaveLength(6);
  checkCadence(f.flushTimes);
});
it("J3 each pagehide drains exactly one new batch", () => {
  const f = fixture(false, true);
  for (let i = 1; i <= 2; i++) {
    f.sensor.recordSync(); window.dispatchEvent(new Event("pagehide"));
    expect(f.batches).toHaveLength(i);
    expect(f.sensor.getStats().bufferLength).toBe(0);
  }
});

it("K3 all rolling one-second windows admit at most 18 ordinary events plus two syncs", () => {
  const f = fixture(false, true), admissions: number[] = [];
  for (let i = 0; i < 150; i++) {
    const before = f.sensor.getStats().bufferLength;
    f.button.click(); f.frame(); f.frame();
    for (let j = 0; j < f.sensor.getStats().bufferLength - before; j++) admissions.push(i * 32 + 32);
    if (f.sensor.recordSync()) admissions.push(i * 32 + 32);
  }
  let peak = 0;
  for (const t of admissions) peak = Math.max(peak, admissions.filter(ms => ms > t - 1000 && ms <= t).length);
  expect(peak).toBe(20);
});
it("D-10 rotation tightens inherited 0644 permissions on every retained volume", () => {
  if (process.platform === "win32") return;
  const dir = tempDir(), store = createUxSensorStore({ dataDir: dir, maxBytes: 110 });
  store.appendBatch([sync, sync, sync]);
  const paths = ["", ".1", ".2"].map(suffix => join(dir, "logs/ux-friction.jsonl" + suffix));
  for (const path of paths) fs.chmodSync(path, 0o644);
  store.appendBatch([sync]);
  for (const path of paths) expect(fs.statSync(path).mode & 0o777).toBe(0o600);
});
it("D-11 a 500-line batch opens and writes each retained volume once", () => {
  const dir = tempDir(), store = createUxSensorStore({ dataDir: dir, maxBytes: 6300 });
  const rows = Array.from({ length: 500 }, (_, x) => ({ ...anchor, x }));
  const open = vi.spyOn(fs, "openSync"), write = vi.spyOn(fs, "writeFileSync");
  expect(store.appendBatch(rows)).toEqual({ written: 500, rejected: 0 });
  expect(open).toHaveBeenCalledTimes(3);
  expect(write).toHaveBeenCalledTimes(3);
  const retained = [".2", ".1", ""].flatMap(suffix => fs.readFileSync(join(dir, "logs/ux-friction.jsonl" + suffix), "utf8")
    .trim().split("\n").map(row => JSON.parse(row).x));
  expect(retained).toEqual(rows.slice(-retained.length).map(r => r.x));
});
it("D-12 hiding the document synchronously cancels click frames, timers and watches", () => {
  const f = fixture(true, true);
  f.button.click();
  expect(f.sensor.getStats()).toMatchObject({ activeObservers: 1, pendingRafs: 1 });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  expect(f.sensor.getStats()).toMatchObject({ activeObservers: 0, pendingTimers: 0, pendingRafs: 0 });
  expect(f.frames.size).toBe(0);
  vi.advanceTimersByTime(1000);
  expect(f.rows()).toEqual([]);
});
it("D-19 siblings stay distinct and icon clicks share the owning button's rage count", () => {
  const f = fixture(true);
  const buttons = Array.from({ length: 3 }, () => f.section.appendChild(document.createElement("button")));
  buttons.forEach(b => b.click());
  expect(f.rows().filter(e => e.kind === "rage_click")).toHaveLength(0);
  const nested = buttons[2].appendChild(document.createElement("span"));
  buttons[2].className = "truncate"; buttons[2].title = "完整说明";
  for (const el of [nested, buttons[2]]) Object.defineProperty(el, "scrollWidth", { value: 30 });
  nested.click(); buttons[2].click();
  expect(f.rows().map(e => e.kind)).toEqual(["rage_click"]);
});
it("D-22 host timers and frame queue return to baseline one second after a click", () => {
  const f = fixture(true, true);
  f.button.click(); f.frame(); f.frame();
  vi.advanceTimersByTime(1000);
  expect(f.frames.size).toBe(0);
  // Only the shared ten-second batch timer is exempt from the one-second deadline.
  expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
});
function collectGarbage() {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  setFlagsFromString("--no-expose-gc");
  return gc;
}
it("D-22 recording admits all 10,000 clicks within latency, heap and cadence budgets", () => {
  const chat = document.body.appendChild(document.createElement("div"));
  chat.dataset.testid = "chat-shell";
  for (let i = 0; i < 200; i++) chat.append(document.createElement("article"));
  let count = 0;
  const f = fixture(false, true, batch => { count += batch.length; });
  const samples = new Float64Array(10000), event = new MouseEvent("click", { bubbles: true });
  const gc = collectGarbage();
  gc(); const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < samples.length; i++) {
    f.advance(28);
    const start = realClock.now();
    f.button.dispatchEvent(event);
    samples[i] = realClock.now() - start;
    f.frame(); f.frame();
    vi.advanceTimersByTime(60);
  }
  vi.advanceTimersByTime(10000);
  gc();
  const growth = process.memoryUsage().heapUsed - before, p95 = samples.sort()[9500];
  console.info("recording: rows, p95 ms, retained heap bytes", count, p95, growth);
  expect(count).toBe(10000);
  expect(p95).toBeLessThan(1);
  expect(growth).toBeLessThan(5 * 1024 * 1024);
  checkCadence(f.flushTimes);
}, 30000);
it("D-22 sensor admits 10,000 observed clicks with local DOM feedback", async () => {
  const f = fixture(true), event = new MouseEvent("click", { bubbles: true });
  f.button.dataset.repeatable = "";
  const observe = vi.spyOn(MutationObserver.prototype, "observe"), samples = new Float64Array(10000);
  for (let i = 0; i < samples.length; i++) {
    f.advance(60); vi.advanceTimersByTime(60);
    const start = realClock.now();
    f.button.dispatchEvent(event);
    samples[i] = realClock.now() - start;
    f.section.dataset.feedback = String(i);
    await Promise.resolve();
  }
  const p95 = samples.sort()[9500];
  console.info("sensor: observe calls, p95 ms", observe.mock.calls.length, p95);
  expect(observe.mock.calls.length).toBeGreaterThanOrEqual(10000);
  expect(observe.mock.calls.filter(([target, options]) => target === f.section && options?.subtree)).toHaveLength(10000);
  expect(f.sensor.getStats().activeObservers).toBe(0);
  expect(dead(f)).toEqual([]);
  expect(p95).toBeLessThan(1);
}, 30000);

it("D-12 late callbacks after a suspension discard stale anchors and dead clicks", () => {
  const f = fixture(true, true);
  f.button.click();
  f.advance(2000);
  vi.setSystemTime(Date.now() + 2000);
  f.frame(); f.frame();
  vi.advanceTimersByTime(500);
  expect(f.rows()).toEqual([]);
  expect(f.sensor.getStats()).toMatchObject({ activeObservers: 0, pendingTimers: 0, pendingRafs: 0 });
});

it("appends both first writes from two stores sharing a directory", () => {
  const dir = tempDir();
  const first = createUxSensorStore({dataDir:dir}), second = createUxSensorStore({dataDir:dir});
  const file = join(dir,"logs/ux-friction.jsonl");
  // Both writers observed an absent file before either opened it.
  first.appendBatch([sync]);
  const stat = vi.spyOn(fs,"statSync").mockReturnValueOnce(undefined!);
  try { second.appendBatch([anchor]); }
  finally { stat.mockRestore(); }
  expect(fs.readFileSync(file,"utf8").trim().split("\n").map(row=>JSON.parse(row).kind)).toEqual([sync.kind,anchor.kind]);
});

it("retains only the newest groups when a batch rotates several existing volumes", () => {
  const dir = tempDir(), store = createUxSensorStore({dataDir:dir,maxBytes:Buffer.byteLength(JSON.stringify(sync))+1});
  for (const count of [3,2,4]) {
    store.appendBatch(Array(count).fill(sync));
    for (const suffix of ["",".1",".2"]) {
      expect(fs.readFileSync(join(dir,"logs/ux-friction.jsonl"+suffix),"utf8").trim().split("\n")).toHaveLength(1);
    }
  }
});
