// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sortModelsForDisplay } from "@/shared/modelSorting";
import { QuotaProvider } from "@/renderer/widgets/AppShell/SidebarQuotaStrip";
import { ThreadAccountSwitchRow } from "@/renderer/widgets/AppShell/ThreadAccountSwitchRow";
import { VendorLightweightModelGrid } from "@/renderer/features/usage/VendorLightweightModelGrid";
import { mergeMultiNodeInbox, summarizeP0BlockersMultiNode } from "@/renderer/store/unifiedInbox";
import * as wb from "@/renderer/store/workbenchStore";

const models = ["6.2", "6.3"].map(v => ({ modelId: "gpt-" + v + "-astra", name: "GPT-" + v + " Astra", vendor: "OpenAI" }));
const node = (id: string) => ({
  config: { nodeId: id, label: id, isLocal: id === "a" }, status: "online",
  snapshot: { threads: [], entries: [{ id: "codex", models }] },
});
const initial = wb.useWorkbench.getState();
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  wb.useWorkbench.setState({ nodes: { a: node("a"), b: node("b") } } as never);
  vi.spyOn(wb, "loadGatewayRouting").mockResolvedValue({ models: [] } as never);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  wb.useWorkbench.setState(initial, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("A1: failure on A must not expose B-only accounts as switch candidates on A", async () => {
  wb.useWorkbench.setState({ selected: { nodeId: "a", threadId: "t" } });
  const quota = vi.spyOn(wb, "loadGatewayQuotas").mockImplementation(async id => {
    if (id === "a") throw new Error("A unavailable");
    return {
      machine: { machineId: "b" },
      sources: [{ id: "codex", name: "Codex", kind: "codex", health: "ok",
        accounts: [{ id: "onlyB", label: "onlyB", available: true, state: "ready", servablePct: 75, windows: [] }] }],
    } as never;
  });
  const pick = vi.spyOn(wb, "switchThreadAccount").mockRejectedValue(new Error("fixture"));
  await act(async () => root.render(
    <QuotaProvider><ThreadAccountSwitchRow nodeId="a" threadId="t" entryId="codex" threadStatus="idle" /></QuotaProvider>,
  ));
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="thread-account-switch-btn"]')!.click());
  const menu = document.querySelector('[role="menu"]');
  expect(menu).toBeTruthy();
  expect(quota.mock.calls.map(c => c[0])).toContain("a");
  expect(pick).not.toHaveBeenCalled();
  expect(menu?.textContent).not.toContain("onlyB");
});

const grid = (nodeId: string) => act(async () => root.render(
  <VendorLightweightModelGrid nodeId={nodeId} vendorId="codex" vendorLabel="Codex" />,
));
const visibility = (enabled: boolean) => ({
  result: { entries: { codex: { overrides: { [models[0].modelId]: enabled } } } },
});

it("A2: a late reply from A must not change the visible model switch on B", async () => {
  let resolveA!: (reply: ReturnType<typeof visibility>) => void;
  const delayed = new Promise<ReturnType<typeof visibility>>(resolve => { resolveA = resolve; });
  vi.spyOn(wb, "invokeCapability").mockImplementation(async id =>
    (id === "a" ? await delayed : visibility(true)) as never);
  await grid("a");
  await grid("b");
  const checked = () => host.querySelector('[data-testid="vendor-model-item-gpt-6.2-astra"] [role="switch"]')
    ?.getAttribute("aria-checked");
  expect(checked()).toBe("true");
  await act(async () => resolveA(visibility(false)));
  expect(checked()).toBe("true");
});

it("A6: a retained pending decision is visible in the list, float and sidebar", async () => {
  const entry = { config: { nodeId: "n", label: "N", isLocal: true, baseUrl: "http://127.0.0.1:1", token: "fixture" }, status: "offline" as const };
  const slice = { offline: true, readOnly: true, inbox: { items: [{
    id: "gavel:n:1", title: "decision", sourceKind: "gavel", group: "decisions", severity: "warn",
    payload: { gavel: { status: "pending", expiresAt: Date.now() + 30000 } },
  }] } };
  const input = { nodes: [entry], slicesByNode: { n: slice } } as never;
  expect(mergeMultiNodeInbox(input).counts.decisions).toBe(1);
  expect(summarizeP0BlockersMultiNode(input).gavels).toBe(1);
  const hooks = await import("@/renderer/store/useSiteAttentionCount");
  const inbox = await import("@/renderer/store/unifiedInbox");
  vi.spyOn(hooks, "useP0BlockerSummary").mockReturnValue(summarizeP0BlockersMultiNode(input));
  vi.spyOn(hooks, "useSiteAttentionSummary").mockReturnValue(inbox.summarizeActionableSiteAttentionMultiNode(input));
  vi.spyOn(wb, "bootstrap").mockResolvedValue(undefined);
  wb.useWorkbench.setState({ nodes: { n: entry } });
  const { App } = await import("@/renderer/App");
  await act(async () => root.render(<App />));
  const button = host.querySelector('[data-rail-nav-id="todo"]');
  expect(button).toBeTruthy();
  expect(button?.getAttribute("aria-description")).toBe("1 项待处理");
});

it("A7: single-vendor model grid follows the shared sort order", async () => {
  vi.spyOn(wb, "invokeCapability").mockResolvedValue(visibility(true) as never);
  await grid("a");
  const expected = sortModelsForDisplay(models, m => ({ ...m, id: m.modelId })).map(m => m.modelId);
  const actual = Array.from(host.querySelectorAll<HTMLElement>('[data-testid^="vendor-model-item-"]'),
    el => el.dataset.testid!.slice("vendor-model-item-".length));
  expect(actual).toEqual(expected);
});
