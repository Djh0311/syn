// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as api from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { useHistoricalUsageCache } from "../src/renderer/features/usage/useHistoricalUsageCache";
import { UsageProjectPanel } from "../src/renderer/features/usage/UsageProjectPanel";
import { providerName } from "../src/renderer/features/usage/UsageCharts";
import type { UsageSummaryResponse } from "../src/shared/protocol";
import { ensureTestStorage } from "./testStorage";

const nodes: api.NodeView[] = ["mac", "wsl"].map((nodeId, i) => ({
  config: { nodeId, label: nodeId, baseUrl: "http://127.0.0.1:1", token: "", isLocal: i === 1 },
  status: "online", connectionGeneration: i,
}));
function summary(machineId: string, partial = false): UsageSummaryResponse {
  const providers = ["codex", "agy", "lenny", "claude", "opencode", "factory"].map((provider, i) => ({
    provider, name: providerName(provider), totalTokens: (i + 1) * 10, estimatedUsd: 6 - i, conversations: 1, pct: 0,
  }));
  const overview = {
    totals: {
      conversations: 6, totalTokens: 210, uncachedInputTokens: 180, cachedInputTokens: 0, cacheCreationTokens: 0,
      outputTokens: 30, reasoningTokens: 0, estimatedUsd: 21, cacheSavingsUsd: 0,
    },
    providers, series: [], byModel: [], byDate: [],
  };
  return {
    machine: { machineId, displayName: machineId, hostname: machineId, osKind: machineId === "wsl" ? "wsl" : "mac" },
    generatedAt: new Date().toISOString(), range: "7d", pricingNote: "", overview,
    projects: [{ projectId: "p", name: "Demo", machineId, machineLabel: machineId, detail: overview, sparkline: [] }],
    scanMeta: { partial, pendingFiles: partial ? 1 : 0, filesScanned: 1, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 1 },
  };
}

let root: Root;
let latest: ReturnType<typeof useHistoricalUsageCache>;
function History({ enabled = true }) {
  latest = useHistoricalUsageCache({ enabled, nodes, range: "7d" });
  return <>{latest.summaries.length}</>;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  ensureTestStorage();
  localStorage.clear();
  clearResourceStore();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  clearResourceStore();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["unmount", "tab"] as const)("扫描未完成时离开，回来继续扫，只重读缺失的机器 %s", async mode => {
  let done = false;
  const read = vi.spyOn(api, "loadUsageSummary").mockImplementation(async id => summary(id, id === "mac" && !done));
  await act(async () => root.render(<History />));
  expect(latest.summaries.map(s => s.scanMeta.partial)).toEqual([true, false]);
  await act(async () => root.render(mode === "unmount" ? <div /> : <History enabled={false} />));
  done = true;
  await act(async () => root.render(<History />));
  expect(read.mock.calls.map(a => a[0])).toEqual(["mac", "wsl", "mac"]);
  expect(latest.summaries.map(s => s.scanMeta.partial)).toEqual([false, false]);
  await act(async () => root.render(<div />));
  await act(async () => root.render(<History />));
  expect(read).toHaveBeenCalledTimes(3);
});

it("部分结果有限次自动补读，重新聚焦允许继续，完整快照仍命中缓存", async () => {
  vi.useFakeTimers();
  let done = false;
  const read = vi.spyOn(api, "loadUsageSummary").mockImplementation(async id => summary(id, id === "mac" && !done));
  await act(async () => root.render(<History />));
  await act(async () => vi.advanceTimersByTimeAsync(30_000).then(() => {}));
  expect(latest.partialExhausted).toBe(true);
  expect(read).toHaveBeenCalledTimes(5);
  done = true;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(latest.partialExhausted).toBe(false);
  expect(read).toHaveBeenCalledTimes(6);
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(read).toHaveBeenCalledTimes(6);
});

it.each(["tokens", "usd"] as const)("项目卡图例与色条和详情都包含实际有量的渠道 %s", async metric => {
  const { projects, overview } = summary("mac");
  await act(async () => root.render(<UsageProjectPanel projects={projects} totalUsage={overview.totals}
    selectedKey={JSON.stringify(["mac", "p"])} metric={metric} onSelectKey={() => {}} />));
  const card = document.querySelector('[data-testid="usage-project-card"]')!;
  const details = document.querySelector('[data-testid="project-detail-panel"]')!;
  const labels = [...card.querySelectorAll("div[title]")].map(n => n.getAttribute("title")!.split(" · ")[0]);
  expect(labels).toHaveLength(overview.providers.length);
  for (const { name } of overview.providers) {
    expect(labels).toContain(name);
    expect(details.textContent).toContain(name);
    expect(card.textContent).toContain(name);
  }
});
