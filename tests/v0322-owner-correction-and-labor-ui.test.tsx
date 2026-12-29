// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi, onTestFinished } from "vitest";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import {
  resolveBillingPolicyHotConfig,
  resolvePureLaborDefaultsHotConfig,
} from "../src/shared/contracts/unifiedConfig";
import { MorningDecisionCard } from "../src/renderer/features/memory/morning/MorningDecisionCard";
import { InboxDetail } from "../src/renderer/features/todo/inbox/InboxDetailPanels";
import { PureLaborModelOrderBar } from "../src/renderer/widgets/VendorModelList/PureLaborModelOrderBar";
import { ApiKeyVendorModelList } from "../src/renderer/widgets/VendorModelList/ApiKeyVendorModelList";
import * as wb from "../src/renderer/store/workbenchStore";
import { ensureTestStorage } from "./testStorage";

function view() {
  ensureTestStorage();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const get = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
  return {
    host,
    get,
    render: (el: React.ReactNode) => act(async () => root.render(el)),
    click: (id: string) => act(async () => get(id).click()),
  };
}

const nodeId = "local",
  decisionId = "review",
  text = "字幕待核查";
function panel(kind: string) {
  if (kind === "card")
    return (
      <MorningDecisionCard
        reportNodeId={nodeId}
        reportDate="2026-12-28"
        decision={
          {
            decisionId,
            title: text,
            summary: text,
            category: "direction",
            options: [],
            locator: { threadId: "t", itemId: "i", projectName: "剪辑" },
          } as never
        }
        stripBriefMarkdown={(s) => s}
        draftValue=""
        onDraftChange={vi.fn()}
      />
    );
  const payload =
    kind === "morning_decision"
      ? { kind, morningItem: { decisionId, text, projectName: "剪辑" } }
      : {
          kind,
          ledgerItem: {
            itemId: decisionId,
            number: 1,
            projectName: "剪辑",
            title: text,
            detail: text,
            sources: [{ role: "user", threadId: "t", messageItemId: "i" }],
          },
        };
  const noop = vi.fn();
  return (
    <InboxDetail
      item={{ id: decisionId, nodeId, sourceKind: kind, group: "decisions", title: text, payload } as never}
      nodes={[]}
      now={Date.now()}
      run={noop}
      reload={noop}
      openThread={noop}
      openMemory={noop}
      openRenewals={noop}
      openOps={noop}
      openUsage={noop}
      openOverview={noop}
      onJump={noop}
      onAck={noop}
      onSnooze={noop}
      onHandled={noop}
    />
  );
}

for (const kind of ["card", "morning_decision", "overview_decision"]) {
  it.each([200, 403])(`V3 ${kind} 纠偏 HTTP %i`, async (status) => {
    const { host, render, get, click } = view();
    const correctionReason = "字幕仍遮挡价格",
      sourceRef = kind === "morning_decision" ? decisionId : "thread:t#i";
    const transport = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) =>
      Response.json(
        status === 403
          ? { error: "Forbidden" }
          : {
              sourceRef,
              reason: correctionReason,
              affectedEvolutionIds: ["a"],
              affectedFactIds: ["b", "c"],
              restoredNotificationIds: ["n1", "n2", "n3"],
              notificationIdsToRestore: [],
              recheckLines: [],
            },
        { status },
      ),
    );
    const client = new RemoteKernelClient("http://localhost:18940", { fetch: transport });
    const request = vi.spyOn(client, "evolutionOwnerCorrection");
    const governance = vi.spyOn(wb, "governanceClient").mockReturnValue(client);
    const sync = vi.fn();
    window.addEventListener("syn:inbox-sync", sync);
    onTestFinished(() => window.removeEventListener("syn:inbox-sync", sync));
    await render(panel(kind));
    expect(get("owner-correction-btn").textContent).toContain("纠偏 / 标为待重核");
    await click("owner-correction-btn");
    expect(get("owner-correction-submit-btn").hasAttribute("disabled")).toBe(true);
    await act(async () => {
      const input = get("owner-correction-reason-input");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        input,
        " " + correctionReason + " ",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("owner-correction-submit-btn");
    expect(governance).toHaveBeenCalledWith(nodeId);
    expect(request).toHaveBeenCalledWith({ sourceRef, correctionReason });
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/evolution\/owner-correction$/);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ sourceRef, correctionReason });
    if (status === 403) {
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("仅本人可在桌面端直连纠偏");
      expect(sync).not.toHaveBeenCalled();
      expect(get("owner-correction-result")).toBeNull();
    } else {
      expect(get("owner-correction-result").textContent).toContain(
        "已标为待重核。进化条目 1 条，项目进展 2 条，已自动恢复待决通知 3 条",
      );
      expect(sync).toHaveBeenCalledTimes(1);
    }
  });
}

const provider = {
  providerId: "demo",
  displayName: "Demo",
  baseUrl: "https://demo.test/v1",
  enabled: true,
  autoRotate: true,
  group: "pure_labor" as const,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  hasApiKey: true,
  models: ["alpha", "beta"].map((id) => ({ id, enabled: true })),
};
it("V2 同一顺位栏热替换默认模型与自有订阅", async () => {
  const { render, host, get } = view();
  for (const [ids, label] of [
    [["beta", "alpha"], "订阅甲"],
    [["alpha", "beta"], "订阅乙"],
  ] as const) {
    const defaults = {
      ...resolvePureLaborDefaultsHotConfig(),
      modelOrder: ids.map((modelId) => ({ modelId })),
      ownSubscriptionFallbacks: [{ entryId: "demo", label }],
    };
    await render(<PureLaborModelOrderBar nodeId={nodeId} providers={[provider]} pureLaborDefaults={defaults} />);
    expect(
      Array.from(host.querySelectorAll('[data-testid^="pure-labor-order-chip-"]'), (e) =>
        e.getAttribute("data-testid"),
      ),
    ).toEqual(ids.map((id) => "pure-labor-order-chip-" + id));
    expect(get("pure-labor-fixed-fallbacks").textContent?.match(/订阅[甲乙]/g)).toEqual([label]);
  }
});
it("V1 同一模型行随开关、黑名单和新增商业域名刷新计费标签", async () => {
  const { render, get } = view();
  for (const [patch, label] of [
    [{}, "免费"],
    [{ allowUnpricedPureLaborAuto: false }, "未知"],
    [{ blockedWelfareHosts: ["demo.test"] }, "按量"],
    [{}, "免费"],
    [{ extraMeteredHosts: ["demo.test"] }, "按量"],
  ] satisfies [import("../src/shared/contracts/unifiedConfig").BillingPolicyHotConfigInput, string][]) {
    await render(
      <ApiKeyVendorModelList
        provider={provider}
        models={provider.models}
        providerId="demo"
        providerDisplayName="Demo"
        billingPolicy={{ ...resolveBillingPolicyHotConfig(), ...patch }}
        onToggleModel={vi.fn()}
        onBulkToggleModels={vi.fn()}
      />,
    );
    expect(get("apikey-model-row-demo-alpha").textContent?.match(/免费|按量|未知/g)).toEqual([label]);
  }
});
