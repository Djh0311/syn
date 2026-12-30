// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelSnapshot, type BackgroundJob, type MorningReport } from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import * as store from "../src/renderer/store/workbenchStore";
import {
  DEFAULT_PERSISTED_RECORD_MAX_KEYS,
  isBooleanRecord,
  isPlainObject,
  isStringArray,
  pruneRecordKeys,
  readPersisted,
  usePersistedState,
  writePersisted,
} from "../src/renderer/store/persistedState";
import { readSavedBotRecipes, rememberBotRecipe, usePersistedState as botsUsePersistedState } from "../src/renderer/features/bots/BotsView";
import { ApiKeyVendorModelList } from "../src/renderer/widgets/VendorModelList/ApiKeyVendorModelList";
import { ModelSwitchboardView } from "../src/renderer/features/usage/ModelSwitchboardView";
import { LiveRoutingFeed } from "../src/renderer/features/usage/LiveRoutingFeed";
import { MemoryPanel } from "../src/renderer/features/memory/MemoryView";
import { MorningBriefingView } from "../src/renderer/features/memory/morning/MorningBriefingView";
import { useMorningSessionStore } from "../src/renderer/store/morningSessionStore";
import { FileDrawer } from "../src/renderer/widgets/FileDrawer";
import { ModulesJobsPanel } from "../src/renderer/features/ops/ModulesJobsPanel";
import { OpsView } from "../src/renderer/features/ops/OpsView";
import { ensureTestStorage } from "./testStorage";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const at = "2026-12-10T00:00:00.000Z";
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };

const baseSnap = KernelSnapshot.parse({
  epoch: "e",
  seq: 1,
  machine: { machineId: "m1", displayName: "测试节点", hostname: "node.example.test", osKind: "linux" },
  entries: [],
  projects: [{ projectId: "p1", machineId: "m1", name: "项目一", cwd: "/tmp/p1", ...times }],
  threads: [{ threadId: "t1", projectId: "p1", entryId: "codex", title: "对话", status: "idle", archived: false, ...times }],
  pendingApprovals: [],
  touchedFilesByThread: {},
});

const baseNode: store.NodeView = {
  config: { nodeId: "n1", label: "测试节点", baseUrl: "http://100.64.0.10:3900", token: "", isLocal: true },
  status: "online",
  snapshot: baseSnap,
};

let root: Root;
let host: HTMLDivElement;
const initialWorkbench = store.useWorkbench.getState();

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  store.useWorkbench.setState({ ...initialWorkbench, nodes: { n1: baseNode }, selected: { nodeId: "n1", threadId: "t1" } }, true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  localStorage.clear();
  store.useWorkbench.setState(initialWorkbench, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderEl(el: React.ReactElement) {
  await act(async () => root.render(el));
  await act(async () => {});
}

async function remount(el: React.ReactElement) {
  await act(async () => root.unmount());
  root = createRoot(host);
  await renderEl(el);
}

async function clickEl(el: Element | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
  await act(async () => {});
}

async function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => {});
}

describe("v0.3.3 W-2 persistedState, view migrations, search fix, and layout base", () => {
  it("1. persistedState validates shapes safely, prunes bounded records, and survives broken storage", () => {
    expect(isPlainObject({ a: 1 })).toBe(true);
    expect(isPlainObject(null)).toBe(false);
    expect(isPlainObject([])).toBe(false);
    expect(isBooleanRecord({ a: true, b: false })).toBe(true);
    expect(isBooleanRecord({ a: "true" })).toBe(false);
    expect(isStringArray(["a", "b"])).toBe(true);
    expect(isStringArray(["a", 1])).toBe(false);

    const oversized: Record<string, boolean> = {};
    for (let i = 0; i < 245; i++) oversized[`dir-${i}`] = true;
    const prunedDefault = pruneRecordKeys(oversized);
    expect(Object.keys(prunedDefault).length).toBe(DEFAULT_PERSISTED_RECORD_MAX_KEYS);
    expect(prunedDefault["dir-244"]).toBe(true);
    expect(prunedDefault["dir-0"]).toBeUndefined();
    expect(Object.keys(pruneRecordKeys(oversized, 12)).length).toBe(12);

    localStorage.setItem("bad-json", "{broken");
    localStorage.setItem("arr-for-obj", "[1,2,3]");
    localStorage.setItem("null-for-obj", "null");
    localStorage.setItem("obj-for-arr", '{"a":1}');
    expect(readPersisted("bad-json", { ok: true })).toEqual({ ok: true });
    expect(readPersisted("arr-for-obj", {})).toEqual({});
    expect(readPersisted("null-for-obj", {})).toEqual({});
    expect(readPersisted("obj-for-arr", ["x"])).toEqual(["x"]);

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage quota");
    });
    expect(() => readPersisted("k", "fallback")).not.toThrow();
    expect(readPersisted("k", "fallback")).toBe("fallback");
    expect(() => writePersisted("k", "val")).not.toThrow();
  });

  it("2. BotsView re-exports persistedState.usePersistedState and uses safe recipe persistence", () => {
    expect(botsUsePersistedState).toBe(usePersistedState);
    localStorage.setItem("syn-ui:bot-saved-recipes", JSON.stringify([{ bad: true }, { id: "b1", name: "Bot", mode: "oneshot", content: "step 1", savedAt: 100 }]));
    expect(readSavedBotRecipes()).toHaveLength(1);
    rememberBotRecipe({ id: "b2", name: "Bot2", mode: "persistent", content: "step 2", savedAt: 200 });
    expect(readSavedBotRecipes().map((r) => r.id)).toEqual(["b2", "b1"]);
  });

  it("3. styles.css layers .field inside @layer components and ApiKeyVendorModelList uses non-overlapping flex search + per-provider persistence", async () => {
    const css = fs.readFileSync(path.join(REPO_ROOT, "src/renderer/styles.css"), "utf8");
    expect(css).toMatch(/@layer\s+components\s*\{[\s\S]*\.field\s*\{/);

    const models = [
      { id: "anthropic/claude-sonnet-4", displayName: "Claude Sonnet 4", vendor: "Anthropic", enabled: true },
      { id: "deepseek/deepseek-chat:free", displayName: "DeepSeek Free", vendor: "DeepSeek", enabled: false },
    ];
    await renderEl(
      h(ApiKeyVendorModelList, {
        providerId: "openrouter",
        providerDisplayName: "OpenRouter",
        models,
        onToggleModel: vi.fn(),
        onBulkToggleModels: vi.fn(),
      }),
    );

    const searchInput = host.querySelector<HTMLInputElement>('[data-testid="apikey-model-search-openrouter"]')!;
    const container = searchInput.parentElement!;
    expect(container.className).toContain("flex");
    expect(container.className).toContain("items-center");
    expect(searchInput.className).not.toContain("pl-7");

    await setInputValue(searchInput, "claude");
    const freeBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("限免推荐"));
    await clickEl(freeBtn);
    const collapseBtn = host.querySelector('[data-testid="apikey-vendor-group-openrouter-Anthropic"] button[aria-expanded]');
    // Switch back to all so Anthropic group renders, then collapse it
    const allBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("全部"));
    await clickEl(allBtn);
    await clickEl(host.querySelector('[data-testid="apikey-vendor-group-openrouter-Anthropic"] button[aria-expanded]'));

    expect(localStorage.getItem("syn-ui:apikey-model-query:openrouter")).toBe("claude");
    expect(localStorage.getItem("syn-ui:apikey-model-filter:openrouter")).toBe("all");
    expect(JSON.parse(localStorage.getItem("syn-ui:apikey-collapsed-vendors:openrouter")!)).toEqual({ Anthropic: true });

    await remount(
      h(ApiKeyVendorModelList, {
        providerId: "openrouter",
        providerDisplayName: "OpenRouter",
        models,
        onToggleModel: vi.fn(),
        onBulkToggleModels: vi.fn(),
      }),
    );
    expect(host.querySelector<HTMLInputElement>('[data-testid="apikey-model-search-openrouter"]')?.value).toBe("claude");
    expect(host.querySelector('[data-testid="apikey-vendor-group-openrouter-Anthropic"] button[aria-expanded]')?.getAttribute("aria-expanded")).toBe("false");
  });

  it("4. ModelSwitchboardView and LiveRoutingFeed persist filter/channel/show/expanded across remounts", async () => {
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue({
      at,
      machine: baseSnap.machine,
      revision: "r1",
      canChange: true,
      canArrangeAccounts: true,
      claudeNote: "",
      routingLabels: {},
      affinityLabels: {},
      agy: { strategy: "", accounts: [] },
      codex: { strategy: "", accounts: [] },
      lenny: {
        routing: "",
        affinity: "session",
        groups: 1,
        multi: 1,
        mixed: false,
        sources: [
          { id: "cursor", name: "Cursor", revision: "rc1", enabled: true, remainingPct: 80, health: "ok", modelCount: 1 },
          { id: "factory", name: "Factory", revision: "rf1", enabled: true, remainingPct: 80, health: "ok", modelCount: 1 },
        ],
      },
      models: [
        { id: "m1", name: "GPT-5", vendor: "OpenAI", offers: [{ source: "cursor", enabled: true }, { source: "factory", enabled: false }] },
      ],
      mcpConnections: [],
    } as never);
    vi.spyOn(store, "invokeCapability").mockResolvedValue({ result: { providers: [] }, idempotentReplay: false });

    await renderEl(h(ModelSwitchboardView, { nodeId: "n1" }));
    await clickEl(host.querySelector('[data-testid="switchboard-source-gateway"]'));
    await clickEl([...host.querySelectorAll("button")].find((b) => b.textContent === "已开启"));
    await remount(h(ModelSwitchboardView, { nodeId: "n1" }));
    expect(host.querySelector('[data-testid="switchboard-source-gateway"]')?.getAttribute("aria-selected")).toBe("true");
    expect([...host.querySelectorAll("button")].find((b) => b.textContent === "已开启")?.getAttribute("aria-pressed")).toBe("true");

    vi.spyOn(RemoteKernelClient.prototype, "gatewayLiveFeed").mockResolvedValue({
      events: [{ at, entryId: "codex", provider: "codex", model: "GPT-5", account: "A", status: "ok", durationMs: 12, why: "首选" }],
    });
    await remount(h(LiveRoutingFeed, { nodeId: "n1" }));
    await clickEl([...host.querySelectorAll("button")].find((b) => b.textContent === "Codex"));
    const logToggle = [...host.querySelectorAll("button")].find((b) => b.getAttribute("aria-expanded") !== null && b.textContent?.includes("最近"));
    if (logToggle) await clickEl(logToggle);
    expect(localStorage.getItem("syn-ui:live-feed-entry")).toBe("codex");
    await remount(h(LiveRoutingFeed, { nodeId: "n1" }));
    expect([...host.querySelectorAll("button")].find((b) => b.textContent === "Codex")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("5. MemoryView (0 line growth), MorningBriefingView, FileDrawer, ModulesJobsPanel, and OpsView persist state", async () => {
    const memoryLines = fs.readFileSync(path.join(REPO_ROOT, "src/renderer/features/memory/MemoryView.tsx"), "utf8").trimEnd().split("\n").length;
    const opsLines = fs.readFileSync(path.join(REPO_ROOT, "src/renderer/features/ops/OpsView.tsx"), "utf8").trimEnd().split("\n").length;
    expect(memoryLines).toBeLessThanOrEqual(1727);
    expect(opsLines).toBeLessThanOrEqual(2055);

    vi.spyOn(store, "governanceClient").mockReturnValue({
      listMemoryChanges: async () => ({ items: [], hasMore: false }),
      listModules: async () => [],
      listJobs: async () => [{ id: "j1", kind: "memory.distill", status: "dead", attempts: 3, maxAttempts: 3, createdAt: 1, updatedAt: 2 } as BackgroundJob],
    } as never);
    await renderEl(
      h(MemoryPanel, {
        nodeId: "n1",
        state: {
          startupContext: {
            docPath: "我是谁.md",
            label: "我是谁（精简版）",
            charCount: 12,
            content: "line 1",
            fullContent: "line 1\nline 2",
            verificationHint: "",
            promptBlock: "",
            includesProjectCards: false,
            updatedAt: at,
          },
          history: [],
          proposals: [],
          dailyState: null,
        },
        reload: vi.fn(),
      }),
    );
    await clickEl([...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "全文"));
    expect(localStorage.getItem("syn-ui:memory-whoami-expanded")).toBe("true");

    vi.spyOn(store, "getRenewals").mockRejectedValue(new Error("offline"));
    vi.spyOn(store, "loadUsageSummary").mockRejectedValue(new Error("offline"));
    const report: MorningReport = {
      date: "2026-12-10",
      relPath: null,
      summaryLines: ["## 今日主线", "- 晨报摘要"],
      changes: [],
      pendingDecisions: [],
    };
    await remount(h(MorningBriefingView, { nodeId: "n1", report, reload: vi.fn() }));
    // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
    // 旧预期：点击「情报」切页条并将 syn-ui:morning-view 持久化为 "intel"
    // 新预期：旧版「今日总览|项目|情报」切页条已物理移除，改为一页纸布局并通过 morningSessionStore 持久化滚动位置
    const scroller = host.querySelector<HTMLDivElement>('[data-testid="morning-briefing-view"] > div.overflow-y-auto')!;
    expect(scroller).toBeTruthy();
    await act(async () => {
      scroller.scrollTop = 180;
      scroller.dispatchEvent(new Event("scroll"));
    });
    expect(useMorningSessionStore.getState().sessionsByReportKey["n1:2026-12-10"]?.scrollTop).toBe(180);
    await remount(h(MorningBriefingView, { nodeId: "n1", report, reload: vi.fn() }));
    expect(host.querySelector<HTMLDivElement>('[data-testid="morning-briefing-view"] > div.overflow-y-auto')?.scrollTop).toBe(180);

    vi.spyOn(store, "loadProjectFiles").mockImplementation(async (_n, _p, dir) => ({
      dir,
      entries: dir === "" ? [{ name: "src", relPath: "src", isDir: true }] : [{ name: "a.ts", relPath: "src/a.ts", isDir: false, sizeBytes: 10 }],
    }) as never);
    vi.spyOn(store, "loadProjectGitStatus").mockResolvedValue({ isGitRepo: false, files: [] } as never);
    await remount(h(FileDrawer, { node: baseNode, thread: baseSnap.threads[0] }));
    await clickEl(host.querySelector('[data-project-file="src"]'));
    expect(JSON.parse(localStorage.getItem("syn-ui:file-drawer-expanded:p1")!)).toEqual({ src: true });
    await remount(h(FileDrawer, { node: baseNode, thread: baseSnap.threads[0] }));
    expect(host.querySelector('[data-project-file="src/a.ts"]')).toBeTruthy();

    await remount(h(ModulesJobsPanel, { nodeId: "n1" }));
    expect(localStorage.getItem("syn-ui:ops-jobs-expanded-kinds")).toBeNull();

    vi.spyOn(RemoteKernelClient.prototype, "opsDevices").mockResolvedValue({ devices: [], missedJobs: [] } as never);
    vi.spyOn(RemoteKernelClient.prototype, "opsBackupCard").mockResolvedValue({ backup: { status: "ok", latestSuccessAt: at } } as never);
    await remount(h(OpsView, { initialDevice: "node-alpha" }));
    expect(localStorage.getItem("syn-ui:ops-selected-device")).toBe("node-alpha");
  });
});
