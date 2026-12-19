// @vitest-environment happy-dom
import { RemoteHttpError } from "@/shared/remoteClient";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UnifiedQuotaRibbon } from "@/renderer/features/usage/UnifiedQuotaRibbon";
import * as usageHelpers from "@/renderer/features/usage/usageHelpers";
import * as vendorOrderMod from "@/renderer/features/usage/vendorOrder";
import { saveVisibleVendorOrder, useVendorOrder, VENDOR_ORDER_KEY } from "@/renderer/features/usage/vendorOrder";
import { annotateQuotas } from "@/infra/gateway/ssot";
import { quotaSources } from "@/infra/gateway/quotas";
import { OfficialAccountChoices } from "@/renderer/widgets/AccountCard/OfficialAccountChoices";
import { ompLoginCommand, startOfficialLogin } from "@/renderer/widgets/AccountCard/officialLogin";
import { resetSharedInboxCacheForTest, useP0BlockerSummary, useSiteAttentionSummary } from "@/renderer/store/useSiteAttentionCount";
import * as wb from "@/renderer/store/workbenchStore";

let host: HTMLDivElement;
let root: Root;
const initial = wb.useWorkbench.getState();
const online = (id: string) => ({ config: { nodeId: id, label: id, isLocal: false }, status: "online" as const });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  wb.useWorkbench.setState({ nodes: { a: online("a"), b: online("b") } } as never);
  localStorage.removeItem(VENDOR_ORDER_KEY);
  resetSharedInboxCacheForTest();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  resetSharedInboxCacheForTest();
  localStorage.removeItem(VENDOR_ORDER_KEY);
  wb.useWorkbench.setState(initial, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Ribbon() {
  const [order, setOrder] = useVendorOrder();
  const [active, select] = useState("omp");
  return <UnifiedQuotaRibbon channelOrder={order} onChannelOrderChange={setOrder} sources={[]}
    activeChannel={active} onSelectChannel={select} hasQuotaPayload stale={false} busy={false} quotaErrors={[]} />;
}

it("fixes the overview, reorders vendors with the keyboard, persists across mounts and restores defaults", async () => {
  await act(async () => root.render(<Ribbon />));
  const tiles = () => Array.from(host.querySelectorAll<HTMLElement>("[data-sortable-id]"));
  const ids = () => tiles().map(tile => tile.dataset.sortableId!);
  const before = ids();
  expect(before[0]).toBe("overview");
  expect(before).toContain("omp");
  expect(host.querySelector('[data-testid="vendor-handle-overview"]')).toBeNull();
  // happy-dom gives the drag overlay a zero origin. Place the grabbed tile at that origin.
  tiles().forEach((el, i) => vi.spyOn(el, "getBoundingClientRect").mockReturnValue(new DOMRect((i - 1) * 105, 0, 100, 60)));
  const grip = tiles()[1].querySelector<HTMLElement>('[aria-roledescription="sortable"]')!;
  grip.focus();
  for (const code of ["Space", "ArrowRight", "Space"]) {
    await act(async () => {
      grip.dispatchEvent(new KeyboardEvent("keydown", { code, key: code === "Space" ? " " : code, bubbles: true }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  }
  const moved = ["overview", before[2], before[1], ...before.slice(3)];
  expect(ids()).toEqual(moved);
  expect(host.querySelector('[data-testid="ribbon-chip-omp"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(JSON.parse(localStorage.getItem(VENDOR_ORDER_KEY)!)).toEqual(moved.slice(1));
  await act(async () => root.render(null));
  await act(async () => root.render(<Ribbon />));
  expect(ids()).toEqual(moved);
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="vendor-order-reset"]')!.click());
  expect(ids()).toEqual(before);
  expect(JSON.parse(localStorage.getItem(VENDOR_ORDER_KEY)!)).toEqual([]);
});

it("keeps a temporarily hidden provider in its original slot across machine changes", () => {
  expect(saveVisibleVendorOrder(["opencode", "omp", "codex"], ["overview", "codex", "opencode", "codex"]))
    .toEqual(["codex", "omp", "opencode"]);
});

function accountList(label: string) {
  return { result: { entryId: "omp", scope: "thread", installed: true, items: [
    { id: label, provider: "example", label, detail: "Example profile", active: false, selectable: true },
    { id: "blank", provider: "omp", label: "Empty", detail: "Offline", active: false, selectable: false },
  ] } } as never;
}

it("ignores an earlier machine's late list and uses only the displayed conversation when switching", async () => {
  let finish!: (v: never) => void;
  const call = vi.spyOn(wb, "invokeCapability").mockImplementation(async id =>
    id === "a" ? new Promise<never>(resolve => { finish = resolve; }) : accountList("profile-B"));
  const switcher = vi.spyOn(wb, "switchThreadAccount").mockResolvedValue({} as never);
  const accepted = vi.fn();
  const render = (id: string) => act(async () => root.render(
    <OfficialAccountChoices nodeId={id} entryId="omp" threadId={"chat-" + id} onSwitched={accepted} />,
  ));
  await render("a");
  await render("b");
  await act(async () => finish(accountList("profile-A")));
  expect(call).toHaveBeenLastCalledWith("b", "official_accounts", { entryId: "omp", threadId: "chat-b" });
  expect(host.textContent).not.toContain("profile-A");
  expect(host.textContent).toContain("只切换此对话");
  expect(host.querySelector<HTMLButtonElement>('[data-account-id="blank"]')!.disabled).toBe(true);
  await act(async () => host.querySelector<HTMLButtonElement>('[data-account-id="profile-B"]')!.click());
  expect(switcher).toHaveBeenCalledExactlyOnceWith("b", "chat-b", "profile-B");
  expect(accepted).toHaveBeenCalledExactlyOnceWith("profile-B");
});

it("clears unconfirmed selections on failure, allows reloading and describes the scope of OpenCode", async () => {
  const rows = { result: { entryId: "opencode", scope: "machine-provider", installed: true, items: [
    { id: "one", label: "One", provider: "example", detail: "OAuth", active: true, selectable: true },
    { id: "two", label: "Two", provider: "example", detail: "OAuth", active: false, selectable: true },
  ] } };
  const invoke = vi.spyOn(wb, "invokeCapability").mockResolvedValue(rows as never);
  const select = vi.spyOn(wb, "switchThreadAccount").mockRejectedValueOnce(new RemoteHttpError(409, "请核实切换结果"))
    .mockRejectedValueOnce(new Error("internal information"));
  await act(async () => root.render(<OfficialAccountChoices nodeId="a" entryId="opencode" threadId="chat" />));
  expect(host.textContent).toContain("这台机器上使用同一供应商的所有 OpenCode 对话");
  await act(async () => host.querySelector<HTMLButtonElement>('[data-account-id="two"]')!.click());
  expect(select).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("请核实切换结果");
  expect(host.querySelector("[data-account-id]")).toBeNull();
  await act(async () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === "刷新")!.click());
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[data-account-id="one"]')?.getAttribute("aria-pressed")).toBe("true");
  await act(async () => host.querySelector<HTMLButtonElement>('[data-account-id="two"]')!.click());
  expect(host.textContent).toContain("请刷新账号核实当前选择");
  expect(host.textContent).not.toContain("internal information");
  expect(host.querySelector("[data-account-id]")).toBeNull();
});

it("sends only a valid OMP profile login command to a remote user's clipboard and rejects offline nodes", async () => {
  expect(ompLoginCommand(" ")).toBe("omp login");
  expect(ompLoginCommand("  team-1_2 ")).toBe("omp --profile team-1_2 login");
  for (const invalid of ["../hi", "--flag", "name with spaces", "a\nb", "a".repeat(65)]) expect(ompLoginCommand(invalid)).toBeNull();
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await expect(startOfficialLogin("b", "omp --profile team-1_2 login")).resolves.toContain("「b」");
  await expect(startOfficialLogin("b", "omp login more")).rejects.toThrow("登录命令无效");
  await expect(startOfficialLogin("unknown", "omp login")).rejects.toThrow("离线");
  expect(write).toHaveBeenCalledExactlyOnceWith("omp --profile team-1_2 login");
});

it("shares one read across badges, retains offline decisions until expiry and restores just one on reconnect", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const getInbox = vi.fn(async () => ({ items: [{
    id: "gavel:a:1", sourceKind: "gavel", title: "Example", group: "decisions", severity: "warn",
    attention: { target: "todo", blocker: "gavel", validUntil: Date.now() + 500 },
  }] }));
  vi.spyOn(wb, "governanceClient").mockReturnValue({ getInbox } as never);
  function Badges({ offline }: { offline: boolean }) {
    const nodes = { a: { ...online("a"), status: offline ? "offline" : "online" } } as never;
    const decisions = useP0BlockerSummary(nodes, "a");
    const site = useSiteAttentionSummary(nodes, "a");
    return <output>{decisions.gavels + site.extraDecisions}</output>;
  }
  await act(async () => root.render(<Badges offline={false} />));
  expect(host.textContent).toBe("1");
  expect(getInbox).toHaveBeenCalledTimes(1);
  await act(async () => root.render(<Badges offline />));
  await act(async () => { await vi.advanceTimersByTimeAsync(499); });
  expect(host.textContent).toBe("1");
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(host.textContent).toBe("0");
  await act(async () => root.render(<Badges offline={false} />));
  expect(host.textContent).toBe("1");
  expect(getInbox).toHaveBeenCalledTimes(2);
});

it("places pure-labor right after apikey in LOVABLE_VENDOR_ORDER (11 channels), resolves vendorLabel, and migrates legacy saved order via normalizeUsageVendorOrder", async () => {
  expect([...usageHelpers.LOVABLE_VENDOR_ORDER]).toEqual([
    "agy",
    "codex",
    "claude",
    "devin",
    "cursor",
    "factory",
    "warp",
    "opencode",
    "omp",
    "apikey",
    "pure-labor",
  ]);
  expect(usageHelpers.LOVABLE_VENDOR_ORDER).toHaveLength(11);
  expect(usageHelpers.vendorLabel("pure-labor")).toBe("纯苦力池");

  const normalizeUsageVendorOrder =
    (vendorOrderMod as Record<string, unknown>).normalizeUsageVendorOrder ??
    (usageHelpers as Record<string, unknown>).normalizeUsageVendorOrder;
  expect(typeof normalizeUsageVendorOrder).toBe("function");
  const normalize = normalizeUsageVendorOrder as (order: readonly string[]) => string[];

  // Legacy saved order containing "apikey" without "pure-labor" inserts "pure-labor" immediately after "apikey"
  expect(normalize(["agy", "apikey", "codex", "omp"])).toEqual(["agy", "apikey", "pure-labor", "codex", "omp"]);
  // Already containing "pure-labor" keeps its position without duplicating
  expect(normalize(["pure-labor", "agy", "apikey", "codex"])).toEqual(["pure-labor", "agy", "apikey", "codex"]);

  // End-to-end Ribbon migration from legacy localStorage order missing "pure-labor"
  localStorage.setItem(
    VENDOR_ORDER_KEY,
    JSON.stringify(["agy", "apikey", "codex", "claude", "devin", "cursor", "factory", "warp", "opencode", "omp"]),
  );
  await act(async () => root.render(<Ribbon />));
  const ids = Array.from(host.querySelectorAll<HTMLElement>("[data-sortable-id]")).map((el) => el.dataset.sortableId!);
  expect(ids[0]).toBe("overview");
  expect(ids.slice(1)).toHaveLength(11);
  expect(ids.indexOf("pure-labor")).toBe(ids.indexOf("apikey") + 1);
});

it("UnifiedQuotaRibbon shows 剩 <1% for tiny positive balance (1/7%) and 剩 71% + 部分可用 without misleading 5h 剩 0% for Codex 99/0/0", async () => {
  const now = new Date().toISOString();

  // 1. Tiny positive balance: (1*1 + 5*0 + 1*0) / 7 = 1/7% ≈ 0.142857% -> must show "剩 <1%", NOT "剩 0%"
  const tinyCodex = annotateQuotas(
    quotaSources(
      [
        { agent: "codex", user: "lite@example.test", plan: "prolite", on: true, readAt: now, windows: [{ name: "7 days", remainingPct: 0 }] },
        { agent: "codex", user: "plus-zero@example.test", plan: "Plus", on: true, readAt: now, windows: [{ name: "7 days", remainingPct: 0 }] },
        { agent: "codex", user: "plus-one@example.test", plan: "Plus", on: true, readAt: now, windows: [{ name: "7 days", remainingPct: 1 }] },
      ],
      [],
    ),
  ).find((s) => s.id === "codex")!;

  await act(async () =>
    root.render(
      <UnifiedQuotaRibbon
        sources={[tinyCodex]}
        activeChannel="overview"
        hasQuotaPayload
        stale={false}
        busy={false}
        quotaErrors={[]}
        onSelectChannel={vi.fn()}
      />,
    ),
  );
  const tinyChip = host.querySelector('[data-testid="usage-slim-quota-item"][data-source="codex"]')!;
  expect(tinyChip).toBeTruthy();
  expect(tinyChip.textContent).toContain("剩 <1%");
  expect(tinyChip.textContent).not.toContain("剩 0%");

  // 2. Codex 99/0/0: Pro Lite (5*99) + 2 Plus (5h=0%, 7d=53%/13%) -> 70.71% => "剩 71%" + "部分可用", subtext NOT "5h 剩 0%"
  const partialCodex = annotateQuotas(
    quotaSources(
      [
        { agent: "codex", user: "da***", plan: "prolite", on: true, readAt: now, windows: [{ name: "7 days", remainingPct: 99 }] },
        { agent: "codex", user: "ro***", plan: "Plus", on: true, readAt: now, windows: [{ name: "5 hours", remainingPct: 0 }, { name: "7 days", remainingPct: 53 }] },
        { agent: "codex", user: "29***", plan: "Plus", on: true, readAt: now, windows: [{ name: "5 hours", remainingPct: 0 }, { name: "7 days", remainingPct: 13 }] },
      ],
      [],
    ),
  ).find((s) => s.id === "codex")!;

  await act(async () =>
    root.render(
      <UnifiedQuotaRibbon
        sources={[partialCodex]}
        activeChannel="overview"
        hasQuotaPayload
        stale={false}
        busy={false}
        quotaErrors={[]}
        onSelectChannel={vi.fn()}
      />,
    ),
  );
  const partialChip = host.querySelector('[data-testid="usage-slim-quota-item"][data-source="codex"]')!;
  expect(partialChip).toBeTruthy();
  expect(partialChip.textContent).toContain("剩 71%");
  expect(partialChip.textContent).toContain("部分可用");
  expect(partialChip.textContent).not.toContain("5h 剩 0%");
});
