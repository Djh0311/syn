// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs, { writeFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";
import { compileFunction } from "node:vm";
import { TelemetrySettings } from "../src/renderer/features/settings/SettingsView";
import { App } from "../src/renderer/App";
import { KernelSnapshot } from "../src/shared/protocol";
import { DEFAULT_TELEMETRY_CONFIG } from "../src/shared/uxSensorSchema";
import { getRendererSentryDebugState } from "../src/renderer/telemetry/sentryRenderer";
import { setTelemetryConfig, hydrateTelemetryConfig, getTelemetryConfig } from "../src/renderer/telemetry/telemetryState";
import { createUxSensor, uxSensor } from "../src/renderer/telemetry/uxSensor";
import * as workbench from "../src/renderer/store/workbenchStore";
import { ensureTestStorage } from "./testStorage";

const ipc = vi.hoisted(() => {
  type Handler = (event: unknown, payload?: unknown) => unknown;
  const handlers = new Map<string, Handler>();
  const webContents = { mainFrame: {}, on: vi.fn(), setWindowOpenHandler: vi.fn() };
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  return { event, handlers, on: vi.fn(), invoke: vi.fn(async (channel: string, payload?: unknown) => {
    const handler = handlers.get(channel);
    if (!handler) throw Error("Missing IPC handler " + channel);
    return handler(event, payload);
  }) };
});
vi.mock("../src/renderer/features/archived/ArchivedView", () => ({
  ArchivedView() { throw Error("boundary fixture /Users/alice/project.ts?t=private&path=video"); },
}));

const dsn = ["https://", "public", "@example.invalid/42"].join("");
const network = vi.fn<typeof fetch>(async () => new Response("{}"));
let dir: string;
const initial = workbench.useWorkbench.getState();
function localFile(name: string) {
  const file = join(dir, name);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  return readFileSync(file, "utf8");
}
// Execute the compiled CommonJS entries with Electron's window/IPC transport replaced.
const nativeRequire = createRequire(import.meta.url);
let desktopProcess: EventEmitter;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function boot(envDsn = "") {
  const loaded = deferred<void>();
  desktopProcess = Object.assign(new EventEmitter(), { platform: "linux", pid: 123,
    env: { SYN_V2_DATA_DIR: dir, SYN_SENTRY_DSN: envDsn }, stdout: new PassThrough(), stderr: new PassThrough() });
  const electron = {
    app: { on: ipc.on, whenReady: () => Promise.resolve(), isPackaged: true },
    BrowserWindow: class {
      webContents = ipc.event.sender;
      on = vi.fn(); once = vi.fn(); isDestroyed = () => false;
      loadFile() { loaded.resolve(); return Promise.resolve(); }
    },
    ipcMain: { handle: (name: string, fn: (event: unknown, payload?: unknown) => unknown) => ipc.handlers.set(name, fn), on: vi.fn() },
    ipcRenderer: { invoke: ipc.invoke, send: vi.fn(), on: vi.fn() },
    contextBridge: { exposeInMainWorld: (name: string, value: unknown) => Object.assign(window, { [name]: value }) },
  };
  const dist = join(process.cwd(), "dist/main");
  const load = (name: string) => name === "electron" ? electron : nativeRequire(name);
  for (const name of ["main", "preload"]) {
    const file = join(dist, name + ".cjs");
    const run = compileFunction(readFileSync(file, "utf8"),
      ["module", "exports", "require", "__dirname", "__filename", "process", "fetch", "Math"], { filename: file });
    const module = { exports: {} };
    run(module, module.exports, load, dist, file, desktopProcess, network, Object.assign(Object.create(Math), { random: () => 0.1 }));
  }
  await loaded.promise;
  // Boot probes the local settings fixture once. No telemetry is allowed during boot.
  expect(network.mock.calls.filter(([url]) => String(url).includes(".invalid"))).toHaveLength(0);
  network.mockClear();
}
beforeEach(async () => {
  dir = mkdtempSync(join(process.cwd(), ".integration-telemetry-"));
  Object.defineProperty(network, "toString", { configurable: true, value: () => "function fetch() { [native code] }" });
  vi.stubGlobal("fetch", network);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  ensureTestStorage();
  vi.spyOn(workbench, "bootstrap").mockResolvedValue();
  await boot();
  await hydrateTelemetryConfig();
});
afterEach(() => {
  delete window.synDesktop;
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks(); vi.unstubAllGlobals(); network.mockClear();
  ipc.handlers.clear(); ipc.invoke.mockClear(); ipc.on.mockClear();
});

it("enforces the trusted bridge and stores validated batches, crashes and config privately", async () => {
  const api = window.synDesktop!;
  const sync = { kind: "sync", ts_iso: new Date().toISOString(), viewport: { w: 10, h: 20, dpr: 1 } };
  for (const channel of ["syn:ux-sensor-flush", "syn:report-renderer-crash", "syn:telemetry-get-config", "syn:telemetry-set-config"]) {
    expect(() => ipc.handlers.get(channel)!({ sender: ipc.event.sender, senderFrame: {} })).toThrow("无效的窗口");
  }
  expect(api.openFilePath).toBeTypeOf("function");
  expect(api.showItemInFolder).toBeTypeOf("function");
  expect(ipc.handlers.has("syn:open-file") && ipc.handlers.has("syn:show-item-in-folder")).toBe(true);
  expect(await api.getTelemetryConfig()).toEqual(DEFAULT_TELEMETRY_CONFIG);
  await expect(api.setTelemetryConfig({ sentryEnabled: 1 })).rejects.toThrow();
  await expect(api.setTelemetryConfig({ unknown: true })).rejects.toThrow();
  await expect(api.flushUxSensor(Array(501).fill(sync))).rejects.toThrow();
  await expect(ipc.invoke("syn:ux-sensor-flush", {})).rejects.toThrow();
  await expect(api.reportRendererCrash({ source: "other", message: "ignored" })).rejects.toThrow();
  expect(await api.flushUxSensor([sync, { ...sync, value: "private" }])).toEqual({ written: 0, rejected: 2 });
  await api.reportRendererCrash({ source: "window.error", message: "offline /home/alice/project sk-test-1234567890abcdefghij" });
  expect(localFile("logs/crashes.log")).toContain("offline /home/<user>/project");
  expect(localFile("logs/crashes.log")).not.toContain("sk-test");
  expect(network).not.toHaveBeenCalled();
});

it("hydrates App and drives the overlay, delegated listener, boundaries and both transports without restart", async () => {
  ensureTestStorage();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(workbench, "bootstrap").mockResolvedValue();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { App } = await import("../src/renderer/App");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const api = window.synDesktop!;
  const sensor = createUxSensor({ enableDomObserver: true });
  try {
    await act(async () => root.render(createElement(App)));
    expect(ipc.invoke).toHaveBeenCalledWith("syn:telemetry-get-config");
    expect(host.querySelector('[data-testid="chat-shell"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="recording-utc-clock"]')).toBeNull();
    // F-094: default App boot leaves global uxSensor disabled until explicitly opted in.
    expect(uxSensor.getStats().listenerAttached).toBe(false);
    expect(getRendererSentryDebugState().enabled).toBe(false);
    expect(network).not.toHaveBeenCalled();
    await act(async () => { await setTelemetryConfig({ sensorEnabled: true }); });
    expect(sensor.getStats().listenerAttached).toBe(true);
    expect(host.querySelector('[data-testid="recording-utc-clock"]')).toBeNull();
    await act(async () => { await setTelemetryConfig({ sensorEnabled: false, recordingMode: true, sentryEnabled: true, sentryDsn: dsn }); });
    expect(getRendererSentryDebugState().enabled).toBe(true);
    expect(host.querySelector('[data-testid="recording-utc-clock"]')).toBeNull();
    expect(sensor.recordSync()).toBe(true);
    await sensor.flushNow({ force: true });
    expect(localFile("logs/ux-friction.jsonl").trim().split("\n").map(row => JSON.parse(row).kind)).toEqual(["sync"]);
    expect(JSON.parse(localFile("telemetry-config.json"))).toEqual(await api.getTelemetryConfig());

    // Delay only the stubbed business response past the real slow-request threshold.
    network.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 520));
      return new Response("{}");
    });
    const target = "http://127.0.0.1:18940/api/health?t=private&path=video";
    await api.httpRequest({ method: "GET", url: target, headers: { accept: "application/json" } });
    const business = network.mock.calls.find(([input]) => String(input) === target);
    expect(business?.[1]?.headers).toEqual({ accept: "application/json" });
    const sent = () => network.mock.calls.filter(([input]) => String(input).includes("example.invalid"));
    expect(sent().some(([, init]) => String(init?.body).includes('"type":"transaction"'))).toBe(true);

    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="归档"]')!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("重新尝试渲染");
    expect(localFile("logs/crashes.log")).toContain("[error_boundary]");
    await vi.waitFor(() => expect(sent().some(([, init]) => String(init?.body).includes("boundary fixture"))).toBe(true));
    for (const [, init] of sent()) expect(String(init?.body)).not.toMatch(/alice|t=private|path=video|click_anchor|ux-friction/);

    await act(async () => { await setTelemetryConfig({ ...DEFAULT_TELEMETRY_CONFIG }); });
    expect(host.querySelector('[data-testid="recording-utc-clock"]')).toBeNull();
    expect(sensor.getStats().listenerAttached).toBe(false);
    expect(getRendererSentryDebugState().enabled).toBe(false);
    const count = sent().length;
    window.dispatchEvent(new ErrorEvent("error", { message: "local only after disable" }));
    expect(localFile("logs/crashes.log")).toContain("local only after disable");
    expect(sent()).toHaveLength(count);
  } finally {
    sensor.dispose();
    await act(async () => root.unmount());
    host.remove();
    workbench.useWorkbench.setState(initial, true);
  }
});

it("checks the wired production artifacts for recording code", () => {
  expect(existsSync("dist/renderer/index.html")).toBe(true);
  const renderer = [];
  for (const name of readdirSync("dist", { recursive: true, encoding: "utf8" })) {
    const p = join("dist", name);
    if (!statSync(p).isFile()) continue;
    const content = readFileSync(p, "utf8");
    expect(content).not.toMatch(/replayIntegration|rrweb|@sentry-internal\/replay/i);
    if (name.endsWith(".js")) renderer.push(content);
  }
  expect(renderer.join("")).toContain("beforeSendTransaction");
  for (const file of ["dist/main/preload.cjs", "dist/main/main.cjs"]) {
    expect(readFileSync(file, "utf8")).toContain("syn:report-renderer-crash");
  }
});

const api = () => window.synDesktop!;
const sync = { kind: "sync", ts_iso: new Date().toISOString(), viewport: { w: 300, h: 200, dpr: 1 } };
const dead = { ...sync, kind: "dead_click", x: 1, y: 2, role: "button", testId: null, ariaLabel: null, componentPath: [], durationMs: 500 };
const configPath = () => join(dir, "telemetry-config.json");
async function mounted(check: (host: HTMLElement) => Promise<void> | void, element = createElement(App)) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(element));
    await check(host);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    workbench.useWorkbench.setState(initial, true);
  }
}
it("B2 scrubs all eighteen path vectors through the packaged crash IPC", async () => {
  for (const n of ["qa.nameZQ", "Qa TesterZQ"]) for (const message of ["/home/" + n + "/x", "/home/" + n, "/Users/" + n,
    "C:\\Users\\" + n + "\\app.js", "c:/users/" + n + "/app.js", "C:%5CUsers%5C" + n + "%5Capp.js",
    "file:///C:/%55sers/" + n + "/app.js", "/mnt/c/Users/" + n + "/x", "\\\\?\\C:\\Users\\" + n + "\\x"]) {
    await api().reportRendererCrash({ source: "window.error", message });
  }
  const log = localFile("logs/crashes.log");
  expect(log.match(/<user>/g)).toHaveLength(18);
  expect(log).not.toMatch(/ZQ/);
});
function injectThread(status: "idle" | "running") {
  const time = new Date().toISOString();
  const snapshot = KernelSnapshot.parse({
    epoch: "e", seq: 1, machine: { machineId: "n", hostname: "test", displayName: "测试", osKind: "linux" },
    entries: [], projects: [], pendingApprovals: [], touchedFilesByThread: {}, threads: [{ threadId: "t",
      title: "合成首轮内容ZQ", projectId: "p", entryId: "a", status, archived: false, createdAt: time, updatedAt: time, lastActivityAt: time }],
  });
  workbench.useWorkbench.setState({ nodes: { n: { status: "online", config: { nodeId: "n", label: "测试",
    baseUrl: "http://localhost", isLocal: true, token: "" }, snapshot } } });
}
it("C4 synchronously registers private thread titles when opt-in sensor is active", async () => {
  const sensor = createUxSensor({ enableDomObserver: true });
  try {
    await mounted(() => act(() => {
      injectThread("idle");
      const titles = Object.values(workbench.useWorkbench.getState().nodes).flatMap(
        (n) => n.snapshot?.threads.map((t) => t.title) ?? [],
      );
      sensor.setPrivateLabels(titles);
      expect(sensor.getStats().privateLabelCount).toBeGreaterThanOrEqual(1);
      sensor.setPrivateLabels([]);
      workbench.useWorkbench.setState(initial, true);
    }));
    expect(sensor.getStats().privateLabelCount).toBe(0);
  } finally {
    sensor.dispose();
  }
});
it("E4 synchronously follows streaming state when opt-in sensor is active", async () => {
  const sensor = createUxSensor({ enableDomObserver: true });
  try {
    await mounted(() => act(() => {
      injectThread("running");
      sensor.setStreaming(true);
      expect(sensor.getStats().streaming).toBe(true);
      injectThread("idle");
      sensor.setStreaming(false);
      expect(sensor.getStats().streaming).toBe(false);
      workbench.useWorkbench.setState(initial, true);
    }));
  } finally {
    sensor.dispose();
  }
});
function failSave() {
  return vi.spyOn(fs, "renameSync").mockImplementation(() => { throw Error("fixture write failure"); });
}
async function offlineRequests() {
  desktopProcess.emit("unhandledRejection", Error("main fixture"));
  network.mockImplementationOnce(async () => {
    await new Promise(resolve => setTimeout(resolve, 520));
    return new Response("{}");
  });
  const target = "http://127.0.0.1:18940/api/health";
  await api().httpRequest({ method: "GET", url: target });
  expect(network.mock.calls.map(([url]) => String(url))).toEqual([target]);
}
it("D4a withdrawal wins immediately even if persisting a mixed patch fails", async () => {
  writeFileSync(configPath(), JSON.stringify({ ...DEFAULT_TELEMETRY_CONFIG, sentryEnabled: true, sentryDsn: dsn }));
  await boot();
  await mounted(async () => {
    expect(getRendererSentryDebugState().enabled).toBe(true);
    failSave();
    await act(async () => {
      const saving = setTelemetryConfig({ sentryEnabled: false, sensorEnabled: true });
      expect(getRendererSentryDebugState().enabled).toBe(false);
      const result = await saving;
      expect(result).toMatchObject({ persisted: false, config: { sentryEnabled: false, sensorEnabled: false } });
    });
    expect(await api().getTelemetryConfig()).toEqual(getTelemetryConfig());
    await offlineRequests();
  });
});
it("D4b a failed grant never enables either process", async () => {
  await mounted(async () => {
    failSave();
    await expect(setTelemetryConfig({ sentryEnabled: true, sentryDsn: dsn })).rejects.toThrow();
    expect(getRendererSentryDebugState().enabled).toBe(false);
    expect(getTelemetryConfig().sentryEnabled).toBe(false);
    expect((await api().getTelemetryConfig()).sentryEnabled).toBe(false);
    await offlineRequests();
  });
});
it("D4c corrupt storage starts offline and can be replaced on first save", async () => {
  writeFileSync(configPath(), "{");
  await boot(dsn);
  expect(await api().getTelemetryConfig()).toEqual(DEFAULT_TELEMETRY_CONFIG);
  expect(await api().setTelemetryConfig({ sensorEnabled: true })).toMatchObject({ persisted: true });
  expect(JSON.parse(localFile("telemetry-config.json")).sensorEnabled).toBe(true);
});
it("F1 an environment DSN requires affirmative consent at first startup", async () => {
  await boot(dsn);
  expect(await api().getTelemetryConfig()).toMatchObject({ sentryEnabled: false, sentryDsn: dsn });
  await offlineRequests();
  expect(await api().setTelemetryConfig({ sentryEnabled: true })).toMatchObject({ config: { sentryEnabled: true, sentryDsn: dsn } });
});
it("F2 preserves the unresolved reference across edits while the environment is absent", async () => {
  writeFileSync(configPath(), JSON.stringify({ ...DEFAULT_TELEMETRY_CONFIG, sentryDsn: "$SYN_SENTRY_DSN" }));
  await boot();
  expect((await api().getTelemetryConfig()).sentryDsn).toBe("");
  await api().setTelemetryConfig({ sensorEnabled: true });
  expect(JSON.parse(localFile("telemetry-config.json")).sentryDsn).toBe("$SYN_SENTRY_DSN");
  await boot(dsn);
  expect((await api().getTelemetryConfig()).sentryDsn).toBe(dsn);
});
it("F3 preserves explicit clear on restart with the environment set", async () => {
  await boot(dsn);
  await api().setTelemetryConfig({ sentryDsn: "" });
  await boot(dsn);
  expect((await api().getTelemetryConfig()).sentryDsn).toBe("");
});
it("F4 never writes the inherited DSN literal", async () => {
  await boot(dsn);
  for (const patch of [{ sentryEnabled: true }, { sentryDsn: dsn }, { sentryEnabled: false }]) {
    await api().setTelemetryConfig(patch);
    expect(localFile("telemetry-config.json")).not.toContain(dsn);
    expect(JSON.parse(localFile("telemetry-config.json")).sentryDsn).toBe("$SYN_SENTRY_DSN");
  }
});
it("F5 a patch preceding hydrate completion preserves all untouched fields", async () => {
  await boot(dsn);
  await api().setTelemetryConfig({ sensorEnabled: true });
  const before = await api().getTelemetryConfig();
  const gate = deferred<typeof before>();
  vi.spyOn(api(), "getTelemetryConfig").mockReturnValueOnce(gate.promise);
  const hydration = hydrateTelemetryConfig();
  await setTelemetryConfig({ recordingMode: true });
  gate.resolve(before);
  await hydration;
  expect(ipc.invoke).toHaveBeenCalledWith("syn:telemetry-set-config", { recordingMode: true });
  expect(JSON.parse(localFile("telemetry-config.json"))).toMatchObject({ sensorEnabled: true, recordingMode: true, sentryDsn: "$SYN_SENTRY_DSN" });
  expect(getTelemetryConfig()).toEqual(await api().getTelemetryConfig());
});
it("I1 the disabled main process creates no event file", async () => {
  expect(await api().flushUxSensor([sync])).toEqual({ written: 0, rejected: 1 });
  expect(existsSync(join(dir, "logs/ux-friction.jsonl"))).toBe(false);
});
it("I2 independently gates sensor and recording event kinds", async () => {
  await api().setTelemetryConfig({ sensorEnabled: true });
  expect(await api().flushUxSensor([sync, dead])).toEqual({ written: 1, rejected: 1 });
  await api().setTelemetryConfig({ sensorEnabled: false, recordingMode: true });
  expect(await api().flushUxSensor([dead, sync])).toEqual({ written: 1, rejected: 1 });
  expect(localFile("logs/ux-friction.jsonl").trim().split("\n").map(row => JSON.parse(row).kind)).toEqual(["dead_click", "sync"]);
});
it("I3 drains the last click anchor before opt-out and rejects subsequent sync", async () => {
  const sensor = createUxSensor({ enableDomObserver: true });
  try {
    await mounted(async host => {
      await act(async () => { await setTelemetryConfig({ recordingMode: true }); });
      host.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await vi.waitFor(() => expect(sensor.getStats().bufferLength).toBe(1));
      await act(async () => { await setTelemetryConfig({ recordingMode: false }); });
      expect(await api().flushUxSensor([sync])).toEqual({ written: 0, rejected: 1 });
      expect(localFile("logs/ux-friction.jsonl").trim().split("\n").map(row => JSON.parse(row).kind)).toEqual(["click_anchor"]);
    });
  } finally {
    sensor.dispose();
  }
});
it("N2 shows only configured status with an empty password field", async () => {
  await setTelemetryConfig({ sentryDsn: dsn });
  await mounted(host => {
    expect(host.innerHTML).not.toContain(dsn);
    expect(host.textContent).toContain("已配置");
    const input = host.querySelector("input")!;
    expect([input.type, input.value, input.autocomplete]).toEqual(["password", "", "off"]);
    expect(input.getAttribute("spellcheck")).toBe("false");
  }, createElement(TelemetrySettings));
});
it("N3 invalid DSNs are rejected without reflecting the input", async () => {
  const bad = "bad-input-ZQ";
  await expect(api().setTelemetryConfig({ sentryDsn: bad })).rejects.toThrow(/^DSN 格式无效$/);
  expect((await api().getTelemetryConfig()).sentryDsn).toBe("");
});
