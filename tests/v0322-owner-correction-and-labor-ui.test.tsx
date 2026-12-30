// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi, onTestFinished } from "vitest";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import {
  resolveBillingPolicyHotConfig,
  resolvePureLaborDefaultsHotConfig,
} from "../src/shared/contracts/unifiedConfig";
import { MorningStageItem } from "../src/renderer/features/memory/morning/MorningStageItem";
import { InboxDetail } from "../src/renderer/features/todo/inbox/InboxDetailPanels";
import { correctionSourceRef } from "../src/renderer/widgets/OwnerCorrectionControl";
import { ApiKeyProvidersSection } from "../src/renderer/widgets/VendorModelList/ApiKeyProvidersSection";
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
    // [旧预期：MorningDecisionCard 直接挂载 OwnerCorrectionControl → 新预期：v0.3.25 升级为 MorningStageItem，将 OwnerCorrectionControl 完整保留在低调「···」更多操作菜单中，展开后纠偏链路完全不变 → 依据：v0.3.25 晨报重构]
    return (
      <MorningStageItem
        reportNodeId={nodeId}
        reportDate="2026-12-28"
        entry={{
          num: 1,
          decisionId,
          tier: "p1",
          source: "companion",
          projectName: "剪辑",
          projectCardPath: null,
          tagText: "剪辑 · 方向确认",
          title: text,
          body: text,
          advice: "建议核查字幕",
          predictedInstruction: "字幕待核查，请复核",
          extraLink: null,
          evidence: [],
          decision: {
            decisionId,
            title: text,
            summary: text,
            category: "direction",
            options: [],
            locator: { threadId: "t", itemId: "i", projectName: "剪辑" },
          } as never,
        }}
        isAnnotating={false}
        onToggleAnnotator={vi.fn()}
        onCloseAnnotator={vi.fn()}
        onSettled={vi.fn()}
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
    if (kind === "card") {
      await click("morning-item-more-btn");
    }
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
    const expectedBody =
      kind === "morning_decision"
        ? { sourceRef, correctionReason }
        : { sourceRef, decisionId, correctionReason };
    expect(request).toHaveBeenCalledWith(expectedBody);
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/evolution\/owner-correction$/);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual(expectedBody);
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

it("F4 correctionSourceRef 缺失 itemId 时回落 receipt.sourceItemId 且 NotificationDetail 优先精确 dedupKey", async () => {
  expect(
    correctionSourceRef("evo:caption", { threadId: "t1" }, { sourceThreadId: "t1", sourceItemId: "item-9" }),
  ).toBe("thread:t1#item-9");
  expect(
    correctionSourceRef("evo:caption", { threadId: "t1" }, { sourceItemId: "item-9" }),
  ).toBe("thread:t1#item-9");
  // Never cross-stitch an itemId from a different thread.
  expect(
    correctionSourceRef("evo:caption", { threadId: "t1" }, { sourceThreadId: "t2", sourceItemId: "item-9" }),
  ).toBe("thread:t1");

  const { render, get, click } = view();
  const client = new RemoteKernelClient("http://localhost:18940", {
    fetch: vi.fn(async () =>
      Response.json({
        sourceRef: "morning:2026-12-29:item-1",
        reason: "误核销",
        affectedEvolutionIds: [],
        affectedFactIds: ["f1"],
        restoredNotificationIds: ["n1"],
        notificationIdsToRestore: [],
        recheckLines: [],
      }),
    ),
  });
  const request = vi.spyOn(client, "evolutionOwnerCorrection");
  vi.spyOn(wb, "governanceClient").mockReturnValue(client);
  const noop = vi.fn();
  const makeNotificationItem = (dedupKey: string, threadId?: string) => (
    <InboxDetail
      item={{
        id: "notif-1",
        nodeId,
        sourceKind: "notification",
        group: "notifications",
        title: "通知",
        payload: {
          kind: "notification",
          notification: {
            notificationId: "n1",
            dedupKey,
            threadId,
            title: "通知",
            message: "需要核查",
            level: "warn",
            resolved: false,
            createdAt: "2026-12-29T00:00:00.000Z",
          },
        },
      } as never}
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

  // Even when threadId exists, exact dedupKey (`morning:...`) takes precedence over bare `thread:<id>`.
  await render(makeNotificationItem("morning:2026-12-29:item-1", "t-shared"));
  await click("owner-correction-btn");
  await act(async () => {
    const input = get("owner-correction-reason-input");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "误核销");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("owner-correction-submit-btn");
  expect(request).toHaveBeenCalledWith({
    sourceRef: "morning:2026-12-29:item-1",
    correctionReason: "误核销",
  });

  // Missing colon after `morning` (e.g. `morningXYZ`) must NOT match as exact morning dedupKey.
  await render(makeNotificationItem("morningXYZ", undefined));
  expect(get("owner-correction-btn")).toBeNull();
});

it("F7 PureLaborModelOrderBar 缺少 modelOrder 时安全回落且空顺序透传 pureLaborDefaults", async () => {
  const { render, host } = view();
  const defaults = {
    ...resolvePureLaborDefaultsHotConfig(),
    modelOrder: [{ modelId: "beta" }, { modelId: "alpha" }],
  };
  // Missing `modelOrder` field at runtime must not throw TypeError.
  await render(
    <PureLaborModelOrderBar
      nodeId={nodeId}
      providers={[provider]}
      policy={{ cascadeEnabled: true, updatedAt: "2026-12-29T00:00:00.000Z" } as never}
      pureLaborDefaults={defaults}
    />,
  );
  expect(
    Array.from(host.querySelectorAll('[data-testid^="pure-labor-order-chip-"]'), (e) =>
      e.getAttribute("data-testid"),
    ),
  ).toEqual(["pure-labor-order-chip-beta", "pure-labor-order-chip-alpha"]);

  // Explicit empty `modelOrder: []` passes `pureLaborDefaults` through to mergePureLaborModelOrder.
  await render(
    <PureLaborModelOrderBar
      nodeId={nodeId}
      providers={[provider]}
      policy={{ modelOrder: [], cascadeEnabled: true, updatedAt: "2026-12-29T00:00:00.000Z" }}
      pureLaborDefaults={defaults}
    />,
  );
  expect(
    Array.from(host.querySelectorAll('[data-testid^="pure-labor-order-chip-"]'), (e) =>
      e.getAttribute("data-testid"),
    ),
  ).toEqual(["pure-labor-order-chip-beta", "pure-labor-order-chip-alpha"]);
});

it("F7 ApiKeyProvidersSection 拉取统一配置失败或校验失败时保留已加载的 billingPolicy 与 pureLaborDefaults", async () => {
  const { render, host, get } = view();
  let configAttempt = 0;
  const getUnifiedConfig = vi.fn(async () => {
    configAttempt += 1;
    if (configAttempt === 1) {
      return {
        domains: {
          permissions: {
            billingPolicy: {
              allowUnpricedPureLaborAuto: true,
              extraMeteredHosts: ["other.test"],
            },
          },
          "roles-and-preferences": {
            pureLaborDefaults: {
              modelOrder: [{ modelId: "beta" }, { modelId: "alpha" }],
              ownSubscriptionFallbacks: [{ entryId: "demo", label: "定制兜底" }],
            },
          },
        },
      };
    }
    if (configAttempt === 2) {
      throw new Error("network down");
    }
    // 3rd attempt returns invalid domain schema payloads
    return {
      domains: {
        permissions: { billingPolicy: { knownMeteredHosts: ["https://bad-host.test/v1"] } },
        "roles-and-preferences": { pureLaborDefaults: { modelOrder: "not-an-array" } },
      },
    };
  });
  vi.spyOn(wb, "governanceClient").mockReturnValue({ getUnifiedConfig } as never);
  vi.spyOn(wb, "invokeCapability").mockResolvedValue({
    result: { providers: [provider], groupPolicies: {} },
    idempotentReplay: false,
  } as never);

  const flushMicrotasks = () =>
    act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

  await render(<ApiKeyProvidersSection nodeId={nodeId} groupFilter="pure_labor" />);
  await flushMicrotasks();
  expect(getUnifiedConfig).toHaveBeenCalledTimes(1);
  expect(
    Array.from(host.querySelectorAll('[data-testid^="pure-labor-order-chip-"]'), (e) =>
      e.getAttribute("data-testid"),
    ),
  ).toEqual(["pure-labor-order-chip-beta", "pure-labor-order-chip-alpha"]);
  expect(get("pure-labor-fixed-fallbacks").textContent).toContain("定制兜底");

  // Trigger 2nd reload via workbench settings reference change -> getUnifiedConfig rejects
  await act(async () => {
    wb.useWorkbench.setState((prev) => ({
      nodes: {
        ...prev.nodes,
        [nodeId]: {
          ...(prev.nodes[nodeId] ?? ({} as never)),
          snapshot: {
            ...(prev.nodes[nodeId]?.snapshot ?? ({} as never)),
            settings: { theme: "dark" } as never,
          },
        },
      },
    }));
  });
  await flushMicrotasks();
  expect(getUnifiedConfig).toHaveBeenCalledTimes(2);
  // Loaded custom order & fallback MUST survive config fetch error
  expect(
    Array.from(host.querySelectorAll('[data-testid^="pure-labor-order-chip-"]'), (e) =>
      e.getAttribute("data-testid"),
    ),
  ).toEqual(["pure-labor-order-chip-beta", "pure-labor-order-chip-alpha"]);
  expect(get("pure-labor-fixed-fallbacks").textContent).toContain("定制兜底");

  // Trigger 3rd reload -> invalid domain schema MUST NOT wipe loaded policies
  await act(async () => {
    wb.useWorkbench.setState((prev) => ({
      nodes: {
        ...prev.nodes,
        [nodeId]: {
          ...(prev.nodes[nodeId] ?? ({} as never)),
          snapshot: {
            ...(prev.nodes[nodeId]?.snapshot ?? ({} as never)),
            settings: { theme: "light" } as never,
          },
        },
      },
    }));
  });
  await flushMicrotasks();
  expect(getUnifiedConfig).toHaveBeenCalledTimes(3);
  expect(
    Array.from(host.querySelectorAll('[data-testid^="pure-labor-order-chip-"]'), (e) =>
      e.getAttribute("data-testid"),
    ),
  ).toEqual(["pure-labor-order-chip-beta", "pure-labor-order-chip-alpha"]);
  expect(get("pure-labor-fixed-fallbacks").textContent).toContain("定制兜底");
});
