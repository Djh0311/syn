// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { CommandPalette } from "../src/renderer/widgets/AppShell/CommandPalette";
import { ProjectSettingsModal } from "../src/renderer/widgets/ProjectSettingsModal";
import { SettingsPanel } from "../src/renderer/features/settings/SettingsPanel";
import { acceleratorFromKeyEvent, SpotlightSettings } from "../src/renderer/features/settings/SettingsView";
import { formatUsage } from "../src/renderer/features/usage/UsageCharts";
import { tokensDetailTitle, tokensLabel } from "../src/renderer/features/usage/UsageLedgerPanels";
import { scanAge } from "../src/renderer/features/ops/FleetScanStatus";
import { readAgeLabel } from "../src/renderer/store/gatewayLabels";
import { trayMemoryLabel, trayMenu, type TrayThread } from "../src/main/trayTicker";
import { KernelSnapshot, type ProjectRecord, type TurnUsageRecord } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { ensureTestStorage } from "./testStorage";

vi.mock("../src/renderer/store/sessionHistoryClient", () => ({
  sessionHistoryClient: () => ({
    scan: async () => ({}),
    search: async () => ({ items: [] }),
    restore: async () => ({ threadId: "restored" }),
  }),
}));

const at = new Date().toISOString();
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };
const snapshot = KernelSnapshot.parse({
  epoch: "e", seq: 1, machine: { machineId: "n", hostname: "n", displayName: "本机", osKind: "linux" },
  settings: {}, entries: [],
  projects: [{ projectId: "p", machineId: "n", name: "项目", cwd: "/tmp/p", ...times }],
  threads: [], pendingApprovals: [], touchedFilesByThread: {},
});
const node: store.NodeView = { config: { nodeId: "n", label: "本机", baseUrl: "http://127.0.0.1:9", token: "", isLocal: true }, status: "online", snapshot };
const initial = store.useWorkbench.getState();
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  ensureTestStorage();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  store.useWorkbench.setState({ ...initial, nodes: { n: node }, selected: undefined, items: [] }, true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  store.useWorkbench.setState(initial, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as unknown as { synDesktop?: unknown }).synDesktop;
});
const render = (el: ReturnType<typeof h>) => act(async () => root.render(el));
const click = async (el: Element | null | undefined) => act(async () => { expect(el).toBeTruthy(); (el as HTMLElement).click(); });
const buttons = (text: string) => [...document.querySelectorAll("button")].filter(b => b.textContent === text);

it("uses compact K/M/B token labels while preserving exact input/cache/output details", () => {
  expect(formatUsage(1500, "tokens")).toBe("1.5K");
  expect(formatUsage(1_500_000, "tokens")).toBe("1.5M");
  expect(formatUsage(1_500_000_000, "tokens")).toBe("1.5B");
  const usage = { totalTokens: null, inputTokens: 800_000, cacheReadTokens: 100_000, outputTokens: 700_000 } as TurnUsageRecord;
  expect(tokensLabel(usage)).toBe("1.5M Token");
  expect(tokensDetailTitle(usage)).toBe("共 1,500,000 Token（输入 800,000 · 缓存命中 100,000 · 输出 700,000）");
  expect(tokensLabel({ totalTokens: null, inputTokens: 80, outputTokens: 20 } as TurnUsageRecord)).toBe("100 Token（输入 + 输出）");
});

it("delegates gateway and fleet ages to the shared relative-time wording", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  expect(scanAge("2026-01-01T11:55:00Z", now)).toBe("5 分钟前");
  expect(scanAge(null, now)).toBe("暂无扫描");
  expect(readAgeLabel(new Date(Date.now() - 2 * 3600_000).toISOString())).toMatch(/小时前$/);
  expect(readAgeLabel("not-a-date")).toBeNull();
});

it("keeps tray rows backward compatible, labels machines when present, and switches memory to GB", () => {
  const actions = { open() {}, spotlight() {}, release() {}, quit() {}, locate() {} };
  const thread: TrayThread = { nodeId: "n", threadId: "t", title: "对话", status: "running" };
  expect(trayMenu([thread], actions)[2].label).toBe("跑中 · 对话");
  expect(trayMenu([{ ...thread, machineLabel: "本机" }], actions)[2].label).toBe("跑中 · [本机] 对话");
  expect(trayMemoryLabel({ desktopBytes: 1.5 * 1024 ** 3 })).toContain("桌面 1.5 GB");
  const main = readFileSync("src/main/main.ts", "utf8");
  expect(main).not.toContain("checkSecrets");
  expect(main).toContain("return { text }");
  expect(main).toContain("t.machineLabel.length > 128");
  expect(readFileSync("src/renderer/traySync.ts", "utf8")).toContain("machineLabel: node.config.label.slice(0, 128)");
});

it("moves the work-time sleep blocker back to general settings and out of notifications", async () => {
  vi.spyOn(store, "governanceClient").mockReturnValue({
    getSettings: async () => ({ preventSleepWhileWorking: false }),
  } as never);
  await render(h(SettingsPanel, { nodeId: "n", section: "通用与外观" }));
  const sleepSwitch = document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="工作时防止休眠"]');
  expect(sleepSwitch).toBeTruthy();
  expect(sleepSwitch!.getAttribute("aria-checked")).toBe("false");
  await render(h(SettingsPanel, { nodeId: "n", section: "通知与飞书" }));
  expect(document.body.textContent).not.toContain("工作时防止休眠");
});

it("records Electron accelerators and cancels recording with Escape", async () => {
  expect(acceleratorFromKeyEvent({ key: " ", ctrlKey: false, metaKey: false, altKey: true, shiftKey: false })).toBe("Alt+Space");
  expect(acceleratorFromKeyEvent({ key: " ", ctrlKey: true, metaKey: false, altKey: false, shiftKey: true })).toBe("CommandOrControl+Shift+Space");
  expect(acceleratorFromKeyEvent({ key: " ", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false })).toBeNull();
  window.synDesktop = {
    platform: "linux",
    spotlightStatus: async () => ({ enabled: true, registered: true, conflict: false, accelerator: "Ctrl+Alt+Space" }),
    configureSpotlight: vi.fn(async () => ({ enabled: true, registered: true, conflict: false, accelerator: "Ctrl+Alt+Space" })),
  } as never;
  await render(h(SpotlightSettings, { nodeId: "n" }));
  const input = document.querySelector<HTMLInputElement>('[aria-label="唤起快捷键"]')!;
  expect(input.value).toBe("Ctrl+Alt+Space");
  await act(async () => input.focus());
  await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: " ", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true })));
  expect(input.value).toBe("CommandOrControl+Shift+Space");
  await act(async () => input.focus());
  await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  expect(input.value).toBe("CommandOrControl+Shift+Space");
});

it("uses physical key codes and platform modifiers for Mac Spotlight recording", async () => {
  window.synDesktop = { platform: "darwin" } as never;
  expect(acceleratorFromKeyEvent({ key: "\u00A0", code: "Space", ctrlKey: false, metaKey: false, altKey: true, shiftKey: false })).toBe("Alt+Space");
  expect(acceleratorFromKeyEvent({ key: "ß", code: "KeyS", ctrlKey: false, metaKey: false, altKey: true, shiftKey: false })).toBe("Alt+S");
  expect(acceleratorFromKeyEvent({ key: " ", code: "Space", ctrlKey: false, metaKey: true, altKey: false, shiftKey: false })).toBe("Command+Space");
  expect(acceleratorFromKeyEvent({ key: " ", code: "Space", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe("Control+Space");
  expect(acceleratorFromKeyEvent({ key: "A", code: "KeyA", ctrlKey: false, metaKey: false, altKey: false, shiftKey: true })).toBeNull();
  window.synDesktop = { platform: "linux" } as never;
  expect(acceleratorFromKeyEvent({ key: " ", code: "Space", ctrlKey: false, metaKey: true, altKey: false, shiftKey: false })).toBe("Super+Space");

  window.synDesktop = {
    platform: "darwin",
    spotlightStatus: async () => ({ enabled: true, registered: true, conflict: false, accelerator: "Alt+Space" }),
    configureSpotlight: vi.fn(async () => ({ enabled: true, registered: true, conflict: false, accelerator: "Alt+Space" })),
  } as never;
  await render(h(SpotlightSettings, { nodeId: "n" }));
  const input = document.querySelector<HTMLInputElement>('[aria-label="唤起快捷键"]')!;
  await act(async () => input.focus());
  await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "\u00A0", code: "Space", altKey: true, bubbles: true, cancelable: true })));
  expect(input.value).toBe("Alt+Space");
  await act(async () => input.focus());
  await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "A", code: "KeyA", shiftKey: true, bubbles: true, cancelable: true })));
  expect(input.value).toBe("请按新的组合键…");
  expect(document.body.textContent).toContain("全局快捷键需要包含 Ctrl、Alt 或 Command");
});

it("shows registration conflicts without a simultaneous saved message", async () => {
  const updateSettings = vi.fn(async () => ({}));
  vi.spyOn(store, "governanceClient").mockReturnValue({ updateSettings } as never);
  window.synDesktop = {
    platform: "linux",
    spotlightStatus: async () => ({ enabled: true, registered: true, conflict: false, accelerator: "Ctrl+Alt+Space" }),
    configureSpotlight: vi.fn(async () => ({ enabled: true, registered: false, conflict: true, accelerator: "Ctrl+Alt+Space" })),
  } as never;
  await render(h(SpotlightSettings, { nodeId: "n" }));
  await click(buttons("保存快捷键")[0]);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(document.body.textContent).toContain("快捷键冲突");
  expect(document.body.textContent).toContain("请换一个组合键");
  expect(document.body.textContent).not.toContain("快捷键已保存");
});

it("keeps the selected command-palette row tied to its stable key when thread order changes", async () => {
  const older = "2026-01-01T10:00:00.000Z";
  const newer = "2026-01-01T11:00:00.000Z";
  const thread = (id: string, title: string, lastActivityAt: string) => ({ threadId: id, title, projectId: "p", entryId: "agent", status: "idle" as const, archived: false, originKind: "user" as const, queuedCount: 0, createdAt: at, updatedAt: at, lastActivityAt });
  const put = (threads: ReturnType<typeof thread>[]) => store.useWorkbench.setState({
    nodes: { n: { ...node, snapshot: { ...snapshot, threads } } },
  });
  put([thread("old", "旧活动", older), thread("new", "新活动", newer)]);
  await render(h(CommandPalette, { close: vi.fn(), openThread: vi.fn(), newChat: vi.fn() }));
  const selected = () => document.querySelector('[role="option"][aria-selected="true"]');
  expect(selected()?.textContent).toContain("新活动");
  await act(async () => put([thread("old", "旧活动", "2026-01-01T12:00:00.000Z"), thread("new", "新活动", newer)]));
  expect(selected()?.textContent).toContain("新活动");
});

it("shows an explicit searching state and does not issue remote body search for an empty query", async () => {
  const searchKb = vi.fn(async () => []);
  vi.spyOn(store, "governanceClient").mockReturnValue({ searchKb } as never);
  await render(h(CommandPalette, { close: vi.fn(), openThread: vi.fn(), newChat: vi.fn() }));
  expect(searchKb).not.toHaveBeenCalled();
  const input = document.querySelector<HTMLInputElement>('[aria-label="搜索对话、项目或页面"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "没有结果");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(document.body.textContent).toContain("正在搜索历史与知识库…");
  expect(document.body.textContent).not.toContain("没有找到「没有结果」");
  await act(async () => new Promise(resolve => setTimeout(resolve, 240)));
  expect(searchKb).toHaveBeenCalled();
  expect(document.body.textContent).toContain("没有找到「没有结果」");
});

it("shows archive for non-system projects and archives directly without extra confirm modal", async () => {
  const update = vi.spyOn(store, "updateProject").mockResolvedValue({} as never);
  const project = { projectId: "p", machineId: "n", name: "项目", cwd: "/tmp/p", isSystem: false, ...times } as ProjectRecord;
  await render(h(ProjectSettingsModal, { nodeId: "n", project, close: vi.fn() }));
  expect(buttons("归档项目")).toHaveLength(1);
  await click(buttons("归档项目")[0]);
  expect(update).toHaveBeenCalledWith("n", "p", { archived: true });
});
