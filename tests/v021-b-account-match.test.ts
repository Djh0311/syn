// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as P from "../src/shared/protocol";
import * as wb from "../src/renderer/store/workbenchStore";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { publishNodeQuota, useQuotaStore } from "../src/renderer/store/quotaStore";
import { clearResourceStore, readResource, writeResource } from "../src/renderer/store/resourceStore";
import { accountMatchKey } from "../src/renderer/store/quotaDisplay";
import { UsageView } from "../src/renderer/features/usage/UsageView";

vi.mock("../src/shared/remoteClient", async load => ({ ...await load<typeof import("../src/shared/remoteClient")>(), RemoteSocketCoordinator: class { start() {} dispose() {} } }));
const config = { nodeId: "a", label: "测试", baseUrl: "http://fixture.test", token: "", isLocal: true };
const machine = { machineId: "a", displayName: "测试", hostname: "test", osKind: "linux" as const };
const snapshot = P.KernelSnapshot.parse({ epoch: "fixture", seq: 1, machine, entries: [], projects: [], threads: [], pendingApprovals: [], touchedFilesByThread: {} });
const base = { alias: null, preferred: false, poolRemoved: false, renewalOwner: null, canManage: true };
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 404 }));
  window.synDesktop = { getBootstrap: async () => ({ nodes: [config] }) } as unknown as typeof window.synDesktop;
  await wb.bootstrap();
  delete window.synDesktop;
  wb.useWorkbench.setState({ nodes: { a: { config, status: "online", snapshot } }, activeLoginSessions: {} });
  clearResourceStore();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const providers = ["devin", "antigravity", "codex", "cursor"];
it.each(providers)("normalizes case, organization and slot suffixes for %s", provider => {
  for (const alias of [provider, provider.toUpperCase(), provider === "antigravity" ? "AGY" : "PLUGIN:" + provider]) {
    for (const suffix of ["", " · 团队", "#slot", "#slot · 团队", " · 团队#slot"]) {
      expect(accountMatchKey(alias, "  User@Example.TEST" + suffix + " ")).toBe(provider + ":user@example.test");
    }
  }
});

it("matches every decorated quota row to the correct account card through the usage page", async () => {
  const sources: P.QuotaSource[] = providers.map((provider, i) => ({
    id: provider === "antigravity" ? "agy" : provider, name: provider, kind: "agent", health: "ok", remainingPct: 55, pools: [],
    accounts: [{ id: "USER@EXAMPLE.TEST · Team#x", label: "fixture", state: i === 0 ? "unknown" : "ready", available: true,
      windows: [], bottleneckPct: 41 + i }],
  }));
  vi.spyOn(RemoteKernelClient.prototype, "gatewayQuotas").mockResolvedValue({ at: new Date().toISOString(), machine, sources });
  vi.spyOn(RemoteKernelClient.prototype, "gatewayAccounts").mockResolvedValue({ accounts: providers.map(agent =>
    ({ ...base, agent, email: "user@example.test#slot" })), error: null });
  await act(async () => root.render(h(UsageView, { initialTab: "accounts" })));
  const cards = [...document.querySelectorAll('[data-testid="gateway-account-card"]')];
  expect(cards).toHaveLength(4);
  expect(cards.map(card => card.textContent).join(" ")).not.toContain("未读到额度");
  for (const [i, source] of sources.entries()) {
    const card = document.querySelector('[data-source="' + source.id + '"] [data-testid="gateway-account-card"]');
    expect(card?.textContent).toContain((41 + i) + "%");
    expect(card?.textContent).toContain(i === 0 ? "已读取额度" : "可用");
  }
});

it.each([
  ["#a", "#b", false], ["#a", "#b", true], [" · Team A", " · Team B", false], [" · Team A", " · Team B", true],
] as const)("requires an unambiguous match across both cards and readings (%s / %s, exact=%s)", async (a, b, exact) => {
  const ids = [a, b].map(suffix => "member@example.test" + suffix);
  const readings = exact ? ids.map(id => id.toUpperCase()) : ["member@example.test"];
  vi.spyOn(RemoteKernelClient.prototype, "gatewayQuotas").mockResolvedValue({ at: new Date().toISOString(), machine, sources: [{
    id: "devin", name: "Devin", kind: "agent", health: "ok", pools: [], remainingPct: 62,
    accounts: readings.map((id, i) => ({ id, label: id, state: "ready", available: true, windows: [], bottleneckPct: 62 + i })),
  }] });
  vi.spyOn(RemoteKernelClient.prototype, "gatewayAccounts").mockResolvedValue({ accounts: ids.map(email => ({ ...base, email, agent: "devin" })), error: null });
  await act(async () => root.render(h(UsageView, { initialTab: "accounts" })));
  const cards = [...document.querySelectorAll('[data-testid="gateway-account-card"]')];
  expect(cards).toHaveLength(2);
  for (const [i, id] of ids.entries()) {
    const text = cards.find(c => c.textContent?.includes(id))?.textContent;
    expect(text).toContain(exact ? (62 + i) + "%" : "未读到");
    if (!exact) expect(text).not.toContain("62%");
  }
});

it("matches only the official Claude CLI gateway marker with the corresponding quota record", () => {
  expect(accountMatchKey("claude", "Claude Team")).toBe(accountMatchKey("claude", "claude"));
  expect(accountMatchKey("claude", "team@example.test")).not.toBe(accountMatchKey("claude", "claude"));
  expect(accountMatchKey("codex", "Claude Team")).not.toBe(accountMatchKey("codex", "claude"));
});

it("evicts only the replaced connection, even if its node ID and kernel epoch are reused", () => {
  const nodeId = "same-id";
  const old = { ...config, nodeId };
  wb.connect(old, snapshot);
  const original = wb.useWorkbench.getState().nodes[nodeId];
  writeResource(nodeId, "routing", 1, "old");
  writeResource("a", "routing", 1, "unrelated");
  publishNodeQuota(nodeId, 1, { machine, at: new Date().toISOString(), sources: [] });
  wb.connect({ ...old, token: "different-local-test" }, snapshot);
  const replacement = wb.useWorkbench.getState().nodes[nodeId];
  expect(readResource(nodeId, "routing", 1)).toBeUndefined();
  expect(readResource("a", "routing", 1)?.data).toBe("unrelated");
  expect(useQuotaStore.getState().byNode[nodeId]).toBeUndefined();
  expect(replacement.connectionGeneration).not.toBe(original.connectionGeneration);
  wb.disconnectNode(nodeId);
});
