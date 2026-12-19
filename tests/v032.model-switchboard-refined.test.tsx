// @vitest-environment happy-dom
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listApiKeyProviders, upsertApiKeyProvider } from "../src/account-gateway/apiKeyProviders";
import { ApiKeyProvidersSection } from "../src/renderer/widgets/VendorModelList/ApiKeyProvidersSection";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { ApiKeyProviderPublic } from "../src/shared/contracts/apiKeyProviders";
import type { GatewayRoutingResponse, KernelSnapshot } from "../src/shared/protocol";
import { KernelSnapshot as KernelSnapshotSchema } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { ModelSwitchboardView } from "../src/renderer/features/usage/ModelSwitchboardView";
import { OpsView } from "../src/renderer/features/ops/OpsView";
import { ensureTestStorage } from "./testStorage";

const nowIso = "2026-12-09T12:00:00.000Z";
const machine = { machineId: "n1", hostname: "syn-box", displayName: "主力机", osKind: "linux" as const };
const localConfig = { nodeId: "n1", label: "主力机", baseUrl: "http://127.0.0.1:4100", token: "tok", isLocal: true };

function makeSnapshot(): KernelSnapshot {
  return KernelSnapshotSchema.parse({
    epoch: "e1",
    seq: 1,
    machine,
    entries: [],
    projects: [],
    threads: [],
    pendingApprovals: [],
    touchedFilesByThread: {},
    tools: [],
  });
}

function makeRoutingFixture(overrides?: Partial<GatewayRoutingResponse>): GatewayRoutingResponse {
  return {
    at: nowIso,
    machine,
    canChange: true,
    canArrangeAccounts: true,
    claudeNote: "",
    revision: "rev-1",
    agy: { strategy: "sticky", accounts: [] },
    codex: { strategy: "sticky", accounts: [] },
    lenny: {
      routing: "balanced",
      affinity: "prefer",
      groups: 3,
      multi: 2,
      mixed: false,
      sources: [
        { id: "factory", name: "Factory", revision: "rf1", enabled: true, remainingPct: 80, health: "ok", modelCount: 2 },
        { id: "cursor", name: "Cursor", revision: "rc1", enabled: true, remainingPct: 75, health: "ok", modelCount: 2 },
        { id: "devin", name: "Devin", revision: "rd1", enabled: true, remainingPct: 60, health: "ok", modelCount: 1 },
      ],
    },
    models: [
      {
        id: "claude-opus-4-6",
        name: "Claude Opus 4.6",
        vendor: "anthropic",
        contextTokens: 200_000,
        offers: [
          { source: "factory", enabled: true, calls24h: 12 },
          { source: "cursor", enabled: true, calls24h: 5 },
          { source: "devin", enabled: false, calls24h: 0 },
        ],
      },
      {
        id: "gpt-5-4-codex",
        name: "GPT-5.4 Codex",
        vendor: "openai",
        contextTokens: 256_000,
        offers: [
          { source: "factory", enabled: false, calls24h: 0 },
          { source: "cursor", enabled: false, calls24h: 0 },
        ],
      },
    ],
    mcpConnections: [],
    ...overrides,
  };
}

function makeProviders(): ApiKeyProviderPublic[] {
  return [
    {
      providerId: "openrouter",
      displayName: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      enabled: true,
      hasApiKey: true,
      keyHint: "sk-or-***",
      models: [
        { id: "openai/gpt-5.4", displayName: "GPT-5.4 (API)", contextWindow: 256_000, vendor: "OpenAI", enabled: true },
        { id: "openrouter/muse-ember-1.1:free", displayName: "Muse Ember 1.1", contextWindow: 128_000, vendor: "Muse", enabled: true },
      ],
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      providerId: "deepseek",
      displayName: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1",
      enabled: true,
      hasApiKey: true,
      keyHint: "sk-ds-***",
      models: [
        { id: "deepseek-reasoner", displayName: "DeepSeek R2", contextWindow: 128_000, vendor: "DeepSeek", enabled: true },
      ],
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      providerId: "disabled-p",
      displayName: "Disabled Vendor",
      baseUrl: "https://disabled.test/v1",
      enabled: false,
      hasApiKey: false,
      models: [{ id: "meta-llama/llama-4", displayName: "Llama 4", enabled: true }],
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];
}

let root: Root;
let host: HTMLDivElement;

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  ensureTestStorage();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  clearResourceStore();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  store.useWorkbench.setState({
    nodes: { n1: { config: localConfig, status: "online", snapshot: makeSnapshot() } },
    gatewayRevision: 1,
    opsVersion: 1,
  });
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  clearResourceStore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("W-2R2 Option A Refined ModelSwitchboardView + OpsView PluginStatusCard", () => {
  it("1. renders a single unified master switch per Syn Gateway model (zero channel pills) and toggles all offers at once", async () => {
    let routing = makeRoutingFixture();
    const providers = makeProviders();
    vi.spyOn(store, "loadGatewayRouting").mockImplementation(async () => routing);
    const updateGw = vi.spyOn(store, "updateGatewayModels").mockImplementation(async (_nid, body) => {
      const nextModels = routing.models.map((m) => ({
        ...m,
        offers: m.offers.map((o) => {
          const srcReq = body.sources.find((s) => s.source === o.source);
          const ch = srcReq?.changes.find((c) => c.id === m.id);
          return ch ? { ...o, enabled: ch.enabled } : o;
        }),
      }));
      routing = { ...routing, models: nextModels };
      return routing;
    });
    vi.spyOn(store, "invokeCapability").mockImplementation(async (_nid, cap) => {
      if (cap === "gateway_apikey_providers_list") return { result: { providers }, idempotentReplay: false };
      throw new Error(`Unexpected capability: ${cap}`);
    });
    const toastSuccess = vi.spyOn(toast, "success");

    await act(async () => root.render(h(ModelSwitchboardView, { nodeId: "n1" })));
    await flush();

    // Zero per-channel clickable pills (Factory / Cursor / Devin / Warp)
    expect(host.querySelectorAll('[data-testid="channel-pill"]')).toHaveLength(0);
    // Every model row has exactly 1 master switch
    const rows = [...host.querySelectorAll('[data-testid="switchboard-model-row"]')];
    expect(rows.length).toBe(5);
    for (const row of rows) {
      expect(row.querySelectorAll('button[aria-checked]')).toHaveLength(1);
    }

    // Turning OFF Claude Opus 4.6 disables ALL 3 underlying gateway offers at once
    const opusToggle = host.querySelector<HTMLButtonElement>('[data-testid="switchboard-toggle-gateway::claude-opus-4-6"]')!;
    expect(opusToggle.getAttribute("aria-checked")).toBe("mixed");
    await act(async () => opusToggle.click());
    await flush();

    expect(updateGw).toHaveBeenCalledTimes(1);
    expect(updateGw).toHaveBeenCalledWith("n1", {
      sources: [
        { source: "factory", revision: "rf1", changes: [{ id: "claude-opus-4-6", enabled: false }] },
        { source: "cursor", revision: "rc1", changes: [{ id: "claude-opus-4-6", enabled: false }] },
        { source: "devin", revision: "rd1", changes: [{ id: "claude-opus-4-6", enabled: false }] },
      ],
    });
    expect(toastSuccess).toHaveBeenCalledWith("已关闭 Claude Opus 4.6 · 聚合渠道（Factory、Cursor、Devin）3 项");
    expect(opusToggle.getAttribute("aria-checked")).toBe("false");

    // Turning ON GPT-5.4 Codex enables ALL of its underlying gateway offers at once
    const codexToggle = host.querySelector<HTMLButtonElement>('[data-testid="switchboard-toggle-gateway::gpt-5-4-codex"]')!;
    expect(codexToggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => codexToggle.click());
    await flush();

    expect(updateGw).toHaveBeenCalledTimes(2);
    expect(updateGw).toHaveBeenLastCalledWith("n1", {
      sources: [
        { source: "factory", revision: "rf1", changes: [{ id: "gpt-5-4-codex", enabled: true }] },
        { source: "cursor", revision: "rc1", changes: [{ id: "gpt-5-4-codex", enabled: true }] },
      ],
    });
    expect(toastSuccess).toHaveBeenLastCalledWith("已开启 GPT-5.4 Codex · 聚合渠道（Factory、Cursor）2 项");
    expect(codexToggle.getAttribute("aria-checked")).toBe("true");
  });

  it("2. deduplicates source tags when a specific source tab is active and dynamically hides 0-match vendors in left sidebar", async () => {
    const routing = makeRoutingFixture();
    const providers = makeProviders();
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(routing);
    vi.spyOn(store, "invokeCapability").mockResolvedValue({ result: { providers }, idempotentReplay: false });

    await act(async () => root.render(h(ModelSwitchboardView, { nodeId: "n1" })));
    await flush();

    // Only ONE search input (no duplicate right-panel filter bar)
    expect(host.querySelectorAll('[data-testid="switchboard-search"]')).toHaveLength(1);

    // Source=全部 -> rows show quiet source tags & sidebar shows all present vendors + 限免推荐
    expect(host.querySelectorAll('[data-testid="switchboard-source-tag"]').length).toBe(5);
    const sidebar = host.querySelector('[data-testid="switchboard-vendor-sidebar"]')!;
    expect(sidebar.querySelector('[data-testid="switchboard-vendor-promo"]')).toBeTruthy();
    expect(sidebar.querySelector('[data-testid="switchboard-vendor-Anthropic"]')).toBeTruthy();
    expect(sidebar.querySelector('[data-testid="switchboard-vendor-OpenAI"]')).toBeTruthy();
    expect(sidebar.querySelector('[data-testid="switchboard-vendor-DeepSeek"]')).toBeTruthy();
    expect(sidebar.querySelector('[data-testid="switchboard-vendor-Meta"]')).toBeTruthy();
    expect(sidebar.querySelector('[data-testid="switchboard-vendor-Muse"]')).toBeNull();

    // Select Anthropic, then switch Source tab to DeepSeek -> 0-match vendors hide & active vendor resets to 全部厂商
    await act(async () => sidebar.querySelector<HTMLButtonElement>('[data-testid="switchboard-vendor-Anthropic"]')!.click());
    expect(host.querySelector('[data-testid="switchboard-panel-title"]')?.textContent).toBe("Anthropic");

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="switchboard-source-apikey:deepseek"]')!.click());
    await flush();

    // Source tags omitted when a specific source tab is active
    expect(host.querySelectorAll('[data-testid="switchboard-source-tag"]')).toHaveLength(0);
    // Sidebar dynamically hides Anthropic, OpenAI, Meta, and 限免推荐 (all 0-match under DeepSeek)
    expect(sidebar.querySelector('[data-testid="switchboard-vendor-Anthropic"]')).toBeNull();
    expect(sidebar.querySelector('[data-testid="switchboard-vendor-OpenAI"]')).toBeNull();
    expect(sidebar.querySelector('[data-testid="switchboard-vendor-Meta"]')).toBeNull();
    expect(sidebar.querySelector('[data-testid="switchboard-vendor-promo"]')).toBeNull();
    expect(sidebar.querySelector('[data-testid="switchboard-vendor-DeepSeek"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="switchboard-panel-title"]')?.textContent).toBe("DeepSeek");
  });

  it("3. toggles pure API Key models, confirms bulk disable (>1 model), and supports demoted manual model add", async () => {
    const routing = makeRoutingFixture();
    let providers = makeProviders();
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(routing);
    const updateGw = vi.spyOn(store, "updateGatewayModels").mockResolvedValue(routing);
    const invokeSpy = vi.spyOn(store, "invokeCapability").mockImplementation(async (_nid, cap, input = {}) => {
      if (cap === "gateway_apikey_providers_list") return { result: { providers }, idempotentReplay: false };
      if (cap === "gateway_apikey_provider_upsert") {
        const p = input as { providerId: string; models?: ApiKeyProviderPublic["models"] };
        providers = providers.map((row) => (row.providerId === p.providerId ? { ...row, models: p.models ?? row.models } : row));
        return { result: { provider: providers.find((r) => r.providerId === p.providerId) }, idempotentReplay: false };
      }
      throw new Error(`Unexpected capability: ${cap}`);
    });

    await act(async () => root.render(h(ModelSwitchboardView, { nodeId: "n1" })));
    await flush();

    // Toggle a single pure API Key model OFF
    const orToggle = host.querySelector<HTMLButtonElement>('[data-testid="switchboard-toggle-apikey:openrouter::openai/gpt-5.4"]')!;
    expect(orToggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => orToggle.click());
    await flush();

    expect(invokeSpy).toHaveBeenCalledWith(
      "n1",
      "gateway_apikey_provider_upsert",
      expect.objectContaining({
        providerId: "openrouter",
        models: expect.arrayContaining([expect.objectContaining({ id: "openai/gpt-5.4", enabled: false })]),
      }),
    );

    // Bulk disable (>1 model currently enabled: opus, muse-ember, deepseek-reasoner) -> opens confirmation modal
    const disableGroupBtn = host.querySelector<HTMLButtonElement>('[data-testid="switchboard-disable-group"]')!;
    await act(async () => disableGroupBtn.click());
    await flush();

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).toBeTruthy();
    expect(dialog?.textContent).toContain("确认关闭本组 3 个模型");

    const confirmBtn = [...dialog!.querySelectorAll("button")].find((b) => b.textContent?.includes("确认全部关闭"))!;
    await act(async () => confirmBtn.click());
    await flush();

    expect(updateGw).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Bottom demoted <details> manual add
    const details = host.querySelector<HTMLDetailsElement>('[data-testid="switchboard-manual-details"]')!;
    expect(details.textContent).toContain("高级：手动补充纯 API Key 模型 ID（保存 Key 后已自动全量拉取，常规无需填写）");
    const manualInput = host.querySelector<HTMLInputElement>('[data-testid="switchboard-manual-model-id"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(manualInput, "anthropic/claude-opus-5-preview");
      manualInput.dispatchEvent(new Event("input", { bubbles: true }));
      manualInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const submitBtn = host.querySelector<HTMLButtonElement>('[data-testid="switchboard-manual-submit"]')!;
    await act(async () => {
      submitBtn.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(invokeSpy).toHaveBeenCalledWith(
      "n1",
      "gateway_apikey_provider_upsert",
      expect.objectContaining({
        providerId: "openrouter",
        models: expect.arrayContaining([expect.objectContaining({ id: "anthropic/claude-opus-5-preview", enabled: true })]),
      }),
    );
  });

  it("4. removes misplaced PluginStatusCard from OpsView 机器与算力 tab and mounts Komari + Compute sections cleanly", async () => {
    const getPluginStatuses = vi.fn().mockResolvedValue({
      plugins: [
        { source: "factory", state: "running", pid: 4321, timeoutCount: 0, crashCount: 0 },
        { source: "cursor", state: "idle", pid: 4322, timeoutCount: 0, crashCount: 0 },
      ],
    });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      opsDevices: vi.fn().mockResolvedValue({ devices: [], missedJobs: [] }),
      getPluginStatuses,
    } as never);

    await act(async () => root.render(h(OpsView)));
    await flush();

    // Misplaced PluginStatusCard must NOT appear on OpsView home tab in v0.3.7.
    expect(host.querySelector('[data-testid="ops-plugin-status"]')).toBeNull();
    expect(getPluginStatuses).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="ops-vps-section"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="ops-compute-panels"]')).toBeTruthy();
  });

  it("5. renders switchboard-open-pure-labor only when onOpenPureLabor is supplied and fires independently of onOpenApiKey", async () => {
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(makeRoutingFixture());
    vi.spyOn(store, "invokeCapability").mockResolvedValue({ result: { providers: makeProviders() }, idempotentReplay: false });

    // Without onOpenPureLabor -> button must NOT render
    await act(async () => root.render(h(ModelSwitchboardView, { nodeId: "n1" })));
    await flush();
    expect(host.querySelector('[data-testid="switchboard-open-pure-labor"]')).toBeNull();

    // With both onOpenApiKey and onOpenPureLabor -> button renders and invokes only onOpenPureLabor
    const onOpenApiKey = vi.fn();
    const onOpenPureLabor = vi.fn();
    await act(async () => root.render(h(ModelSwitchboardView, { nodeId: "n1", onOpenApiKey, onOpenPureLabor })));
    await flush();

    const pureLaborBtn = host.querySelector<HTMLButtonElement>('[data-testid="switchboard-open-pure-labor"]')!;
    expect(pureLaborBtn).toBeTruthy();
    await act(async () => pureLaborBtn.click());
    expect(onOpenPureLabor).toHaveBeenCalledTimes(1);
    expect(onOpenApiKey).not.toHaveBeenCalled();
  });
});

import { VendorLightweightModelGrid } from "../src/renderer/features/usage/VendorLightweightModelGrid";

describe("0.3.7 node transitions", () => {
  it.each(["full", "vendor"])("keeps %s usable before the selected node publishes a snapshot", async (view) => {
    store.useWorkbench.setState({ nodes: { mac: {config: {...localConfig, nodeId: "mac"}, status:"online"} } });
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(makeRoutingFixture());
    vi.spyOn(store, "invokeCapability").mockResolvedValue({result:{}, idempotentReplay:false});
    await act(async () => root.render(view === "full" ? h(ModelSwitchboardView, {nodeId:"mac"}) :
      h(VendorLightweightModelGrid, {nodeId:"mac", vendorId:"agy", vendorLabel:"AGY"})));
    expect(host.textContent).toContain("等待");
    await act(async () => store.useWorkbench.setState({nodes:{mac:{config:{...localConfig,nodeId:"mac"},status:"online",snapshot:makeSnapshot()}}}));
    expect(host.textContent).not.toContain("等待");
  });

  it("ignores a visibility reply from the previous machine", async () => {
    const snapshot = makeSnapshot();
    snapshot.entries = [{id:"agy",label:"AGY",installed:true,models:[{modelId:"neon",name:"Neon"}]}] as KernelSnapshot["entries"];
    store.useWorkbench.setState({nodes:Object.fromEntries(["wsl","mac"].map(nodeId=>[nodeId,{config:{...localConfig,nodeId},status:"online" as const,snapshot}]))});
    let resolve!: () => void; const old = {promise:new Promise<void>(r=>{resolve=r}), resolve:()=>resolve()};
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(makeRoutingFixture());
    vi.spyOn(store, "invokeCapability").mockImplementation(async (id,cap)=>{
      if (cap==="entry_model_visibility_get" && id==="wsl") await old.promise;
      return {result:{entries:{agy:{overrides:{neon:id==="mac"}}}},idempotentReplay:false};
    });
    for (const nodeId of ["wsl","mac"]) await act(async()=>root.render(h(ModelSwitchboardView,{nodeId})));
    const toggle=()=>host.querySelector('[data-testid="switchboard-toggle-entry:agy::neon"]')?.getAttribute("aria-checked");
    expect(toggle()).toBe("true");
    await act(async()=>old.resolve());
    expect(toggle()).toBe("true");
  });
});

describe("0.3.7 model identity and scope", () => {
  const variants = [
    { modelId: "neon[high]", name: "Neon (High)", familyId: "neon", familyName: "Neon", variantEffort: "high", description: "支持分析长文本", enabled: true, contextWindow: 200_000 },
    { modelId: "neon[low]", name: "Neon (Low)", familyId: "neon", familyName: "Neon", variantEffort: "low", enabled: false, contextWindow: 200_000 },
  ];
  function prepare(models = variants as KernelSnapshot["entries"][number]["models"]) {
    const snapshot = makeSnapshot();
    snapshot.entries = [{ id: "agy", label: "AGY", installed: true, models }] as KernelSnapshot["entries"];
    store.useWorkbench.setState({ nodes: { n1: { config: localConfig, status: "online", snapshot } } });
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(makeRoutingFixture());
    return vi.spyOn(store, "invokeCapability").mockImplementation(async (_nodeId, cap, input = {}) => {
      if (cap === "gateway_apikey_providers_list") return { result: { providers: [] }, idempotentReplay: false };
      if (cap === "entry_model_visibility_get") return { result: { entries: {} }, idempotentReplay: false };
      const body = input as { entryId: string; updates?: { modelId: string; enabled: boolean }[] };
      return { result: { ok: true, entryId: body.entryId, overrides: Object.fromEntries((body.updates ?? []).map(x => [x.modelId, x.enabled])) }, idempotentReplay: false };
    });
  }
  const direct = () => host.querySelectorAll<HTMLElement>('[data-testid="switchboard-model-row"][data-source="entry:agy"]');
  const mountModels = () => act(async () => root.render(h(ModelSwitchboardView, { nodeId: "n1" })));
  const click = (s: string) => act(async () => {
    const el = host.querySelector<HTMLButtonElement>(s);
    expect(el, s).toBeTruthy();
    expect(el?.disabled).toBe(false);
    el!.click();
  });
  it.each(["full", "vendor"])("groups %s by actual variants, expands mixed rows, changes just one variant", async (view) => {
    const invoke = prepare();
    if (view === "full") await mountModels();
    else await act(async () => root.render(h(VendorLightweightModelGrid, { nodeId: "n1", vendorId: "agy", vendorLabel: "AGY" })));
    const rows = view === "full" ? direct() : host.querySelectorAll('[data-testid^="vendor-model-item-"]');
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.textContent).toContain("主力机");
    expect(row.textContent).toContain("该入口全部账号");
    expect(row.textContent).toContain("支持分析长文本");
    expect(row.querySelector('[aria-checked="mixed"]')).toBeTruthy();
    await act(async () => row.querySelector<HTMLButtonElement>('[data-testid="model-parts"]')!.click());
    const single = row.querySelector<HTMLButtonElement>('[data-member-id="neon[low]"] button');
    await act(async () => single!.click());
    expect(invoke).toHaveBeenCalledWith("n1", "entry_model_visibility_update", {
      entryId: "agy", updates: [{ modelId: "neon[low]", enabled: true }],
    });
    expect(row.querySelector('[aria-checked="mixed"]')).toBeNull();
  });
  it("keeps prices, capabilities, context and unknown suffixes separate", async () => {
    prepare([...variants,
      { ...variants[1], modelId: "neon[cost]", variantEffort: "medium", isFree: true },
      { ...variants[1], modelId: "neon[4k]", variantEffort: "xhigh", contextWindow: 4096 },
      { ...variants[1], modelId: "neon[image]", variantEffort: "max", supportsImages: true },
      { modelId: "neon[experimental-a]", name: "Neon A" },
      { modelId: "neon[experimental-b]", name: "Neon B" },
    ]);
    await mountModels();
    expect(direct()).toHaveLength(6);
  });
  it("resets just the matching ID when searching, preserving invisible siblings", async () => {
    const invoke = prepare();
    await mountModels();
    const search = host.querySelector<HTMLInputElement>('[data-testid="switchboard-search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "neon[low]");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click('[data-testid="switchboard-reset-curated"]');
    expect(invoke).toHaveBeenLastCalledWith("n1", "entry_model_visibility_update", { entryId: "agy", resetModelIds: ["neon[low]"] });
  });
  it("shows aggregate membership and lets just one supplier be adjusted", async () => {
    prepare();
    const update = vi.spyOn(store, "updateGatewayModels").mockResolvedValue(makeRoutingFixture());
    await mountModels();
    expect(host.textContent).toContain("聚合渠道");
    const row = host.querySelector('[data-model-key="gateway::claude-opus-4-6"]')!;
    expect(row.textContent).toContain("2 / 3 个来源");
    await act(async () => row.querySelector<HTMLButtonElement>('[data-testid="model-parts"]')!.click());
    await act(async () => row.querySelector<HTMLButtonElement>('[data-member-id="cursor"] button')!.click());
    expect(update).toHaveBeenCalledWith("n1", { sources: [{ source: "cursor", revision: "rc1", changes: [{ id: "claude-opus-4-6", enabled: false }] }] });
  });
});

describe("0.3.7 delayed read, write and refresh receipts", () => {
  const selector = '[data-testid="switchboard-toggle-entry:agy::neon"]';
  const toggle = () => host.querySelector<HTMLButtonElement>(selector);
  function catalog() {
    const s = makeSnapshot();
    s.entries = [{ id: "agy", label: "AGY", installed: true, models: [{ modelId: "neon", name: "Neon" }] }] as KernelSnapshot["entries"];
    return s;
  }
  function both() {
    const snapshot = catalog();
    store.useWorkbench.setState({ nodes: {
      n1: { config: localConfig, status: "online", snapshot },
      mac: { config: { ...localConfig, nodeId: "mac", label: "Mac", isLocal: false }, status: "online", snapshot },
    } });
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(makeRoutingFixture({ models: [] }));
  }
  const show = (nodeId: string, refreshKey = 0) =>
    act(async () => root.render(h(ModelSwitchboardView, { nodeId, refreshKey })));

  it("uses the original account node selector and keeps the chosen node through empty, offline, ready and remount", async () => {
    const { UsageView } = await import("../src/renderer/features/usage/UsageView");
    both();
    const { n1, mac } = store.useWorkbench.getState().nodes;
    const noSnapshot = { ...mac, snapshot: undefined };
    store.useWorkbench.setState({ nodes: { n1, mac: noSnapshot } });
    const invoke = vi.spyOn(store, "invokeCapability").mockImplementation(async id => ({
      result: { entries: { agy: { overrides: { neon: id === "mac" } } }, providers: [] }, idempotentReplay: false,
    }));
    const select = () => host.querySelector<HTMLButtonElement>('button[aria-label="查看节点账号"]')!;
    const render = () => act(async () => root.render(h(UsageView, { initialTab: "models" })));
    await render();
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    vi.spyOn(select(), "getBoundingClientRect").mockReturnValue(new DOMRect(20, 50, 150, 26));
    await act(async () => select().click());
    const target = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(x => x.textContent?.includes("Mac"));
    expect(target).toBeDefined();
    await act(async () => target!.click());
    expect(select().textContent).toContain("Mac");
    expect(host.textContent).toContain("等待");
    expect(toggle()).toBeNull();
    await act(async () => store.useWorkbench.setState({ nodes: { n1, mac: { ...noSnapshot, status: "offline" } } }));
    expect(host.textContent).toContain("离线");
    await act(async () => store.useWorkbench.setState({ nodes: { n1, mac: { ...mac, snapshot: makeSnapshot() } } }));
    expect(host.textContent).toContain("还没有可管理的模型");
    await act(async () => store.useWorkbench.setState({ nodes: { n1, mac } }));
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
    await act(async () => root.render(null));
    await render();
    expect(select().textContent).toContain("Mac");
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
    expect(invoke.mock.calls.some(([,cap]) => cap.endsWith("_update"))).toBe(false);
  });

  it.each(["read", "error", "save", "refresh", "replace"])("ignores a late %s, including A to B to A", async phase => {
    both();
    const notify = vi.spyOn(toast, "success");
    const error = vi.spyOn(toast, "error");
    let release!: () => void;
    const delayed = new Promise<void>(r => { release = r; });
    let first = true;
    const invoke = vi.spyOn(store, "invokeCapability").mockImplementation(async (id, cap) => {
      if (cap === "gateway_apikey_providers_list") return { result: { providers: [] }, idempotentReplay: false };
      if (cap === "entry_model_visibility_update") {
        await delayed;
        return { result: { entryId: "agy", overrides: { neon: false } }, idempotentReplay: false };
      }
      if (id === "n1" && first && phase !== "save") {
        first = false;
        await delayed;
        if (phase === "error") throw new Error("old n1 failure");
        return { result: { entries: { agy: { overrides: { neon: false } } } }, idempotentReplay: false };
      }
      return { result: { entries: { agy: { overrides: { neon: id === "n1" } } } }, idempotentReplay: false };
    });
    await show("n1");
    if (phase === "save") await act(async () => toggle()!.click());
    if (phase === "refresh") await show("n1", 1);
    else if (phase === "replace") {
      const nodes = store.useWorkbench.getState().nodes;
      await act(async () => store.useWorkbench.setState({ nodes: { ...nodes, n1: { ...nodes.n1, connectionGeneration: 2 } } }));
    } else {
      await show("mac");
      expect(toggle()?.getAttribute("aria-checked")).toBe("false");
      expect(toggle()?.disabled).toBe(false);
      await show("n1");
    }
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
    await act(async () => release());
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
    expect(toggle()?.disabled).toBe(false);
    expect(host.textContent).not.toContain("未读到直连开关");
    expect(notify).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(invoke.mock.calls.filter(([,cap]) => cap === "entry_model_visibility_update").map(([node]) => node))
      .toEqual(phase === "save" ? ["n1"] : []);
  });

  it("retains successful siblings and retries only the unconfirmed ID", async () => {
    both();
    const { n1 } = store.useWorkbench.getState().nodes;
    const snapshot = catalog();
    snapshot.entries[0].models = ["low", "high"].map(t => ({
      modelId: "neon[" + t + "]", name: "Neon", familyId: "neon", familyName: "Neon", variantEffort: t, enabled: false,
    }));
    store.useWorkbench.setState({ nodes: { n1: { ...n1, snapshot } } });
    let saves = 0;
    const success = vi.spyOn(toast, "success");
    const invoke = vi.spyOn(store, "invokeCapability").mockImplementation(async (_id, cap) => {
      if (cap === "entry_model_visibility_update") {
        saves++;
        return { result: { ok: true, entryId: "agy", overrides: { "neon[low]": true, "neon[high]": saves === 2 } }, idempotentReplay: false };
      }
      return { result: { providers: [], entries: {} }, idempotentReplay: false };
    });
    await show("n1");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="switchboard-enable-group"]')!.click());
    expect(success).not.toHaveBeenCalled();
    expect(host.textContent).toContain("2 项中有 1 项未确认保存");
    expect(host.querySelector('[aria-checked="mixed"]')).toBeTruthy();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="model-retry"]')!.click());
    expect(invoke).toHaveBeenLastCalledWith("n1", "entry_model_visibility_update", {
      entryId: "agy", updates: [{ modelId: "neon[high]", enabled: true }],
    });
    expect(success).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[aria-checked="mixed"]')).toBeNull();
    expect(host.querySelector('[data-testid="model-retry"]')).toBeNull();
  });
});


it("blocks a failed direct visibility read without freezing available suppliers, then recovers on retry", async () => {
  const snapshot = makeSnapshot();
  snapshot.entries = [{ id: "agy", label: "AGY", installed: true, models: [{ modelId: "neon", name: "Neon" }] }] as KernelSnapshot["entries"];
  store.useWorkbench.setState({ nodes: { n1: { config: localConfig, status: "online", snapshot } } });
  vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(makeRoutingFixture());
  let unavailable = true;
  vi.spyOn(store, "invokeCapability").mockImplementation(async (_id, cap) => {
    if (cap === "entry_model_visibility_get" && unavailable) throw new Error("offline");
    return { result: { entries: { agy: { overrides: { neon: false } } }, providers: [] }, idempotentReplay: false };
  });
  await act(async () => root.render(h(ModelSwitchboardView, { nodeId: "n1" })));
  const direct = host.querySelector<HTMLButtonElement>('[data-testid="switchboard-toggle-entry:agy::neon"]')!;
  expect(direct.disabled).toBe(true);
  expect(host.querySelector<HTMLButtonElement>('[data-testid="switchboard-toggle-gateway::claude-opus-4-6"]')!.disabled).toBe(false);
  unavailable = false;
  await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "重试")!.click());
  expect(direct.disabled).toBe(false);
  expect(direct.getAttribute("aria-checked")).toBe("false");
});

describe("第 10 项和 R6 独立渠道与全部模型使用同一份落盘记录", () => {
  const providerId = "openrouter";
  const model = "openai/gpt-5.4";
  const secondary = "openai/gpt-5";
  const base = {
    providerId, displayName: "同名测试", baseUrl: "https://example.test/v1", enabled: true,
    models: [{ id: model }, { id: secondary }],
  };
  const dirs = new Map<string, string>();
  const dir = (n = "n1") => dirs.get(n)!;
  const read = (n = "n1") => listApiKeyProviders(dir(n))[0];
  const find = (id: string) =>
    (host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`) ??
      document.body.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`))!;
  const standalone = (nodeId = "n1") => act(async () => root.render(<ApiKeyProvidersSection nodeId={nodeId} />));
  const combined = (nodeId = "n1") => act(async () => root.render(<ModelSwitchboardView nodeId={nodeId} />));
  const one = (id: string) => `apikey-model-toggle-openrouter-${id}`;
  const all = (id: string) => `switchboard-toggle-apikey:openrouter::${id}`;
  const click = (id: string) => act(async () => find(id).click());
  // 第三波第1批统一账号卡：模型管理从卡片平铺收进「更多 → 模型列表管理」弹窗，原断言不变
  const openModelsModal = async (pid = providerId) => {
    await click(`apikey-more-${pid}`);
    await click(`apikey-more-models-${pid}`);
  };
  const type = (id: string, value: string) => act(async () => {
    const input = find(id);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const submit = () => act(async () => {
    find("apikey-provider-form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  beforeEach(() => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    for (const n of ["n1", "mac"]) {
      const path = mkdtempSync(join(tmpdir(), "syn-v037-provider-"));
      dirs.set(n, path);
      upsertApiKeyProvider(path, base);
    }
    store.useWorkbench.setState({ nodes: Object.fromEntries(["n1", "mac"].map(nodeId => [nodeId, {
      config: { ...localConfig, nodeId }, status: "online" as const, snapshot: makeSnapshot(),
    }])) });
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(makeRoutingFixture());
    vi.spyOn(store, "invokeCapability").mockImplementation(async (n, cap, input) => {
      const result = cap === "gateway_apikey_providers_list" ? { providers: listApiKeyProviders(dir(n)) }
        : cap === "gateway_apikey_provider_upsert" ? { provider: upsertApiKeyProvider(dir(n), input) }
        : cap === "gateway_apikey_provider_fetch_models" ? { provider: listApiKeyProviders(dir(n)).find(p => p.providerId === input?.providerId), fetchedCount: 0 }
        : { entries: {} };
      return { result, idempotentReplay: false };
    });
    vi.spyOn(toast, "success");
    vi.spyOn(toast, "error");
  });
  afterEach(() => {
    for (const path of dirs.values()) rmSync(path, { recursive: true, force: true });
    dirs.clear();
    vi.unstubAllEnvs();
  });

  it.each(["单选", "批量", "手录"])("%s后重开原页，再到全部模型交叉回读", async action => {
    await standalone();
    // 第三波第1批统一账号卡：模型管理从卡片平铺收进「更多 → 模型列表管理」弹窗，原断言不变
    await openModelsModal();
    const target = action === "单选" ? model : action === "批量" ? secondary : "openai/extra-review";
    const value = action !== "单选";
    if (action === "单选") await click(one(model));
    if (action === "批量") await click("apikey-vendor-enable-all-openrouter-OpenAI");
    if (action === "手录") {
      await type("apikey-add-model-input-openrouter", target);
      await click("apikey-add-model-btn-openrouter");
    }
    expect(read().models.find(m => m.id === target)).toMatchObject({ userToggled: true, enabled: value });
    await act(async () => root.render(null));
    await standalone();
    await openModelsModal();
    expect(find(one(target)).getAttribute("aria-checked")).toBe(String(value));
    await combined();
    expect(find(all(target)).getAttribute("aria-checked")).toBe(String(value));
    await click(all(target));
    await standalone();
    await openModelsModal();
    expect(find(one(target)).getAttribute("aria-checked")).toBe(String(!value));
  });

  it("新增与现有渠道 ID 相同的预设不能覆盖原渠道", async () => {
    const before = read();
    await standalone();
    await click("apikey-add-toggle");
    await submit();
    expect(read()).toEqual(before);
    expect(find("apikey-provider-form")).toBeTruthy();
    expect(toast.error).toHaveBeenCalled();
    expect(store.invokeCapability).not.toHaveBeenCalledWith("n1", "gateway_apikey_provider_fetch_models", expect.anything());
  });

  it("旧编辑表单不能带回另一个窗口刚刚停用的模型", async () => {
    await standalone();
    await click("apikey-edit-openrouter");
    await type("apikey-input-display-name", "改显示名字");
    const other = upsertApiKeyProvider(dir(), { ...base, models: [{ id: model, enabled: false, userToggled: true }] });
    await submit();
    expect(read().models).toEqual(other.models);
    expect(toast.error).toHaveBeenCalled();
    expect(find("apikey-provider-form")).toBeTruthy();
  });

  it("模型开关也不覆盖另一窗口刚改的渠道名，保存失败不会提示成功", async () => {
    await standalone();
    // 第三波第1批统一账号卡：模型管理从卡片平铺收进「更多 → 模型列表管理」弹窗，原断言不变
    await openModelsModal();
    const changed = upsertApiKeyProvider(dir(), { ...base, displayName: "另一窗口" });
    await click(one(model));
    expect(read()).toEqual(changed);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
  });

  it.each(["独立渠道", "全部模型"])("%s切机同名渠道，旧机器迟到回包不能覆盖或改错目标", async label => {
    const mac = upsertApiKeyProvider(dir("mac"), { ...base, models: [{ id: model, userToggled: true, enabled: false }] });
    const origin = vi.mocked(store.invokeCapability).getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(store.invokeCapability).mockImplementation(async (n, cap, payload) => {
      const response = await origin(n, cap, payload);
      if (n === "n1" && cap === "gateway_apikey_providers_list") await held;
      return response;
    });
    const view = label === "独立渠道" ? standalone : combined;
    const toggle = label === "独立渠道" ? one(model) : all(model);
    await view("n1");
    await view("mac");
    // 第三波第1批统一账号卡：模型管理从卡片平铺收进「更多 → 模型列表管理」弹窗，原断言不变
    if (label === "独立渠道") await openModelsModal();
    expect(find(toggle).getAttribute("aria-checked")).toBe("false");
    await act(async () => release());
    expect(find(toggle).getAttribute("aria-checked")).toBe("false");
    const earlier = read("n1");
    await click(toggle);
    expect(read("mac").models[0]).toMatchObject({ enabled: true, userToggled: true });
    expect(read("mac").updatedAt).not.toBe(mac.updatedAt);
    expect(read("n1")).toEqual(earlier);
    await view("n1");
    if (label === "独立渠道") await openModelsModal();
    await click(toggle);
    expect(read("n1").models[0].enabled).toBe(false);
    expect(read("mac").models[0].enabled).toBe(true);
  });


  it("可用相同显示名与不同 ID 新增，原渠道可正常改名，模型清单保持不变", async () => {
    await standalone();
    const before = read();
    await click("apikey-add-toggle");
    await type("apikey-input-display-name", before.displayName);
    await type("apikey-input-provider-id", "second-route");
    await type("apikey-input-base-url", "https://second.example.test/v1");
    await submit();
    expect(listApiKeyProviders(dir()).map(p => p.providerId)).toEqual([providerId, "second-route"]);
    expect(read()).toEqual(before);
    await click("apikey-edit-openrouter");
    await type("apikey-input-display-name", "重命名成功");
    await submit();
    expect(read().displayName).toBe("重命名成功");
    expect(read().models).toEqual(before.models);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each(["独立渠道", "全部模型"])("%s切机后旧保存回执迟到，不改动另一台机器的显示或提示", async label => {
    const original = vi.mocked(store.invokeCapability).getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(store.invokeCapability).mockImplementation(async (n, cap, payload) => {
      const response = await original(n, cap, payload);
      if (n === "n1" && cap === "gateway_apikey_provider_upsert") await held;
      return response;
    });
    const view = label === "独立渠道" ? standalone : combined;
    const toggle = label === "独立渠道" ? one(model) : all(model);
    await view("n1");
    // 第三波第1批统一账号卡：模型管理从卡片平铺收进「更多 → 模型列表管理」弹窗，原断言不变
    if (label === "独立渠道") await openModelsModal();
    await click(toggle);
    await view("mac");
    if (label === "独立渠道") await openModelsModal();
    expect(find(toggle).getAttribute("aria-checked")).toBe("true");
    vi.mocked(toast.success).mockClear();
    await act(async () => release());
    expect(find(toggle).getAttribute("aria-checked")).toBe("true");
    expect(toast.success).not.toHaveBeenCalled();
    expect(read("n1").models[0].enabled).toBe(false);
    expect(read("mac").models[0].enabled).toBe(true);
    await view("n1");
    if (label === "独立渠道") await openModelsModal();
    expect(find(toggle).getAttribute("aria-checked")).toBe("false");
  });

  it("后台没保存所选值时独立渠道不谎报成功", async () => {
    await standalone();
    // 第三波第1批统一账号卡：模型管理从卡片平铺收进「更多 → 模型列表管理」弹窗，原断言不变
    await openModelsModal();
    vi.mocked(store.invokeCapability).mockResolvedValueOnce({ result: { provider: read() }, idempotentReplay: false });
    await click(one(model));
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
    expect(find(one(model)).getAttribute("aria-checked")).toBe("true");
  });

  it("两个窗口同时新增同一 ID，第二个只能收到冲突，不能替换先创建的记录", async () => {
    await standalone();
    await click("apikey-add-toggle");
    await type("apikey-input-provider-id", "same-id");
    const first = upsertApiKeyProvider(dir(), { ...base, providerId: "same-id" });
    await submit();
    expect(listApiKeyProviders(dir()).find(p => p.providerId === "same-id")).toEqual(first);
    expect(toast.error).toHaveBeenCalled();
  });

  it("跨分组纯苦力页签新增与常规组同名 providerId 仍被拒绝，且不破坏原落盘记录", async () => {
    const before = read();
    await act(async () => root.render(<ApiKeyProvidersSection nodeId="n1" groupFilter="pure_labor" />));
    // Standard provider is hidden in pure_labor view
    expect(host.querySelector(`[data-testid="apikey-provider-card-${providerId}"]`)).toBeNull();
    await click("apikey-add-toggle");
    await type("apikey-input-display-name", "跨组同名伪装");
    await type("apikey-input-provider-id", providerId);
    await type("apikey-input-base-url", "https://cross-group.example.test/v1");
    await submit();
    expect(read()).toEqual(before);
    expect(listApiKeyProviders(dir())).toHaveLength(1);
    expect(toast.error).toHaveBeenCalled();
    expect(find("apikey-provider-form")).toBeTruthy();
  });
});
