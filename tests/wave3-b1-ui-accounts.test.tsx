// @vitest-environment happy-dom
import { createElement as h } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as store from "../src/renderer/store/workbenchStore";
import { OfficialLoginModal } from "../src/renderer/widgets/AccountCard/OfficialLoginModal";
import { OmpAccountCard } from "../src/renderer/widgets/AccountCard/OmpAccountCard";
import { OpenCodeAccountCard } from "../src/renderer/widgets/AccountCard/OpenCodeAccountCard";
import { ThreadAccountSwitchRow } from "../src/renderer/widgets/AppShell/ThreadAccountSwitchRow";
import { ModelPicker } from "../src/renderer/widgets/ChatCore/ModelPicker";
import { PURE_LABOR_TAB_ID } from "../src/renderer/widgets/ChatCore/ModelPickerLennyToggles";
import { RouteMetadata } from "../src/renderer/widgets/ChatCore/RouteMetadata";
import { ApiKeyProvidersSection } from "../src/renderer/widgets/VendorModelList/ApiKeyProvidersSection";
import { PureLaborModelOrderBar } from "../src/renderer/widgets/VendorModelList/PureLaborModelOrderBar";
import type { ApiKeyProviderPublic } from "../src/shared/contracts/apiKeyProviders";
import type { OfficialTerminalLoginSessionView } from "../src/shared/contracts/officialTerminalLogin";
import type { AcpEntryDescriptor, AcpModelDescriptor } from "../src/shared/protocol";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush(rounds = 4) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makeProvider(overrides: Partial<ApiKeyProviderPublic> = {}): ApiKeyProviderPublic {
  return {
    providerId: "openrouter",
    displayName: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    group: "standard",
    autoRotate: false,
    enabled: true,
    hasApiKey: true,
    keyHint: "sk-o...1234",
    keyCount: 1,
    activeKeyCount: 1,
    models: [{ id: "openai/gpt-6", displayName: "GPT-6", vendor: "OpenAI", enabled: true }],
    createdAt: "2026-12-17T00:00:00.000Z",
    updatedAt: "2026-12-17T00:00:00.000Z",
    ...overrides,
  };
}

describe("Wave 3 Batch 1: Unified 4-Group Account Cards, Order Bar, Login Modal & Sensitive ModelPicker UI", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    store.useWorkbench.setState({
      nodes: {
        n1: {
          config: { id: "n1", label: "WSL 节点", baseUrl: "http://127.0.0.1:3461", token: "tok-1", isLocal: true },
          status: "connected",
          snapshot: {
            projects: [],
            threads: [],
            bots: [],
            entries: [
              {
                id: "omp",
                label: "OMP",
                command: "omp",
                installed: true,
                capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
                models: [{ modelId: "google-ai-ultra/gemini-4-neon", name: "Gemini 4 Neon", enabled: true }],
              },
            ],
            settings: {},
          } as never,
        },
        n2: {
          config: { id: "n2", label: "Mac 远端", baseUrl: "http://127.0.0.1:3462", token: "tok-2", isLocal: false },
          status: "connected",
          snapshot: { projects: [], threads: [], bots: [], entries: [], settings: {} } as never,
        },
      } as never,
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    delete (window as unknown as { synDesktop?: unknown }).synDesktop;
  });

  it("1. Four standalone groups render unified 3-column AccountPoolShell + AccountGridCard with zero fake quota percentages, and OpenCode shows honest verified/stored/expired dots", async () => {
    const ocItems = [
      {
        id: "oc-ver",
        provider: "openai",
        label: "OpenAI Verified · 11111",
        detail: "OAuth",
        active: true,
        selectable: true,
        authStatus: "active_verified" as const,
        statusMessage: "已验证可用",
      },
      {
        id: "oc-stored",
        provider: "anthropic",
        label: "Anthropic Stored · 22222",
        detail: "OAuth",
        active: false,
        selectable: true,
        authStatus: "stored" as const,
        statusMessage: "已保存 OAuth 凭证（未验活）",
      },
      {
        id: "oc-exp",
        provider: "google",
        label: "Google Expired · 33333",
        detail: "OAuth",
        active: false,
        selectable: true,
        authStatus: "expired" as const,
        statusMessage: "凭证已失效，请重新登录",
      },
    ];
    const ompItems = [
      {
        id: "omp-default",
        provider: "google-ai-ultra",
        label: "OMP 默认配置",
        detail: "google-ai-ultra · a1111",
        active: true,
        selectable: true,
        authStatus: "stored" as const,
        statusMessage: "已保存 OAuth 凭证（未验活）",
      },
    ];
    const apiProviders: ApiKeyProviderPublic[] = [
      makeProvider({ providerId: "openrouter", displayName: "OpenRouter", group: "standard" }),
      makeProvider({
        providerId: "pl-jarvis",
        displayName: "Jarvis 公益站",
        group: "pure_labor",
        autoRotate: true,
        urgencyTier: "24h_trial",
        models: [
          { id: "gpt-6-astra", displayName: "GPT-6 Astra", vendor: "OpenAI", enabled: true },
          { id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", vendor: "OpenAI", enabled: true },
        ],
      }),
    ];

    vi.spyOn(store, "invokeCapability").mockImplementation(async (_nodeId, capId, input = {}) => {
      if (capId === "opencode_auth_status") {
        return {
          result: {
            installed: true,
            binaryPath: "/usr/local/bin/opencode",
            version: "1.2.3",
            providers: [],
            authState: "ready",
            authStatus: "stored",
            message: "已保存",
            installCommand: "curl ...",
            loginCommand: "opencode auth login",
          },
          idempotentReplay: false,
        };
      }
      if (capId === "official_accounts") {
        const entryId = (input as { entryId?: string }).entryId;
        if (entryId === "opencode") {
          return { result: { entryId: "opencode", scope: "machine-provider", installed: true, items: ocItems }, idempotentReplay: false };
        }
        return { result: { entryId: "omp", scope: "new-chats", installed: true, items: ompItems }, idempotentReplay: false };
      }
      if (capId === "gateway_apikey_providers_list") {
        return {
          result: {
            providers: apiProviders,
            groupPolicies: {
              pure_labor: {
                cascadeEnabled: true,
                modelOrder: [
                  { modelId: "gpt-6-astra", effort: "xhigh" },
                  { modelId: "gpt-6.1-sol", effort: "xhigh" },
                ],
                updatedAt: "2026-12-17T00:00:00.000Z",
              },
            },
          },
          idempotentReplay: false,
        };
      }
      throw new Error(`Unexpected cap ${capId}`);
    });

    await act(async () => {
      root.render(
        h("div", null, [
          h(OpenCodeAccountCard, { key: "oc", nodeId: "n1" }),
          h(OmpAccountCard, { key: "omp", nodeId: "n1" }),
          h(ApiKeyProvidersSection, { key: "std", nodeId: "n1", groupFilter: "standard" }),
          h(ApiKeyProvidersSection, { key: "pl", nodeId: "n1", groupFilter: "pure_labor" }),
        ]),
      );
    });
    await flush(6);

    // All 4 shells use unified 3-column grid
    const grids = host.querySelectorAll(".\\@\\[1050px\\]\\:grid-cols-3");
    expect(grids.length).toBeGreaterThanOrEqual(4);

    // Zero fake quota percentages in all 4 account card containers
    expect(host.textContent).not.toMatch(/\b\d{1,3}%/);

    // OpenCode honest dots: verified -> bg-ok, stored -> NOT bg-ok (neutral), expired -> bg-destructive + 待重登
    const verCard = host.querySelector('[data-testid="opencode-account-item-oc-ver"]')!;
    const storedCard = host.querySelector('[data-testid="opencode-account-item-oc-stored"]')!;
    const expCard = host.querySelector('[data-testid="opencode-account-item-oc-exp"]')!;
    expect(verCard.innerHTML).toContain("bg-ok");
    expect(storedCard.innerHTML).not.toContain("bg-ok");
    expect(storedCard.textContent).toContain("未验活");
    expect(expCard.innerHTML).toContain("bg-destructive");
    expect(expCard.textContent).toContain("待重登");

    // OMP, Standard API Key, and Pure Labor cards rendered
    expect(host.querySelector('[data-testid="omp-profile-card-omp-default"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="apikey-provider-card-openrouter"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="apikey-provider-card-pl-jarvis"]')).toBeTruthy();
  });

  it("2. OMP removal shows interactive_required fallback modal with official command & copy/terminal buttons", async () => {
    const ompItems = [
      {
        id: "omp-multi",
        provider: "google-ai-ultra",
        label: "multi",
        detail: "google-ai-ultra · a1、google-ai-ultra · a2（配置内由 OMP 选号）",
        active: true,
        selectable: true,
        authStatus: "stored" as const,
        statusMessage: "已保存 OAuth 凭证（未验活）",
        identityFingerprint: "omp-fp-multi123456",
      },
    ];
    vi.spyOn(store, "invokeCapability").mockImplementation(async (_nodeId, capId) => {
      if (capId === "official_accounts") {
        return { result: { entryId: "omp", scope: "new-chats", installed: true, items: ompItems }, idempotentReplay: false };
      }
      throw new Error(`Unexpected cap ${capId}`);
    });
    const removeSpy = vi.fn().mockResolvedValue({
      entryId: "omp",
      removedAccount: "omp-multi",
      mode: "interactive_required",
      message: "该 OMP 配置在同一供应商下存在 2 个账号，请通过官方交互命令处理。",
      fallbackCommand: "omp --profile multi /login",
      affectedThreadIds: [],
      accounts: { entryId: "omp", scope: "new-chats", installed: true, items: ompItems },
    });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      removeOfficialAccount: removeSpy,
    } as never);

    await act(async () => {
      root.render(h(OmpAccountCard, { nodeId: "n1" }));
    });
    await flush();

    // Click remove -> confirm dialog -> calls removeOfficialAccount -> opens interactive fallback modal
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="omp-remove-omp-multi"]')!.click();
    });
    await flush();
    const confirmBtn = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("确认移除"),
    )!;
    expect(confirmBtn).toBeTruthy();
    await act(async () => {
      confirmBtn.click();
    });
    await flush();

    expect(removeSpy).toHaveBeenCalledWith({
      entryId: "omp",
      account: "omp-multi",
      targetProvider: "google-ai-ultra",
      expectedIdentityFingerprint: "omp-fp-multi123456",
    });
    const modal = document.body.querySelector('[data-testid="omp-interactive-fallback-modal"]')!;
    expect(modal).toBeTruthy();
    expect(modal.textContent).toContain("omp --profile multi /login");
    expect(document.body.querySelector('[data-testid="omp-interactive-copy-btn"]')).toBeTruthy();
    expect(document.body.querySelector('[data-testid="omp-interactive-launch-btn"]')).toBeTruthy();
  });

  it("3. PureLaborModelOrderBar has zero HTML5 draggable attributes, invokes gateway_apikey_group_policy_update on nudge, and displays fixed own-subscription fallbacks", async () => {
    const invokeSpy = vi.spyOn(store, "invokeCapability").mockResolvedValue({
      result: {
        groupId: "pure_labor",
        policy: {
          cascadeEnabled: true,
          modelOrder: [
            { modelId: "gpt-6.1-sol", effort: "xhigh" },
            { modelId: "gpt-6-astra", effort: "xhigh" },
          ],
          updatedAt: "2026-12-17T08:00:00.000Z",
        },
        groupPolicies: {},
      },
      idempotentReplay: false,
    });
    const onPolicyUpdated = vi.fn();
    // 旧夹具：pl-* 复用 makeProvider 默认的 openrouter.ai 商业计费域名；v0.3.22 线 1 将 PureLaborModelOrderBar 接入统一计费策略后正确过滤商业收费域名
    // 新夹具：非 OpenRouter 公益站夹具显式使用公益域名 welfare.example.test，OpenRouter 仍保持商业域名（依据：plan-v0322 线 1）
    const providers = [
      makeProvider({
        providerId: "pl-1",
        baseUrl: "https://welfare-1.example.test/v1",
        group: "pure_labor",
        autoRotate: true,
        models: [
          { id: "gpt-6-astra", displayName: "GPT-6 Astra", enabled: true },
          { id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", enabled: true },
          { id: "disabled-model", displayName: "Disabled Model", enabled: false },
        ],
      }),
      makeProvider({
        providerId: "pl-disabled-site",
        baseUrl: "https://welfare-disabled.example.test/v1",
        group: "pure_labor",
        enabled: false,
        autoRotate: true,
        models: [{ id: "offline-site-model", displayName: "Offline Site Model", enabled: true }],
      }),
      makeProvider({
        providerId: "pl-no-rotate",
        baseUrl: "https://welfare-norotate.example.test/v1",
        group: "pure_labor",
        enabled: true,
        autoRotate: false,
        models: [{ id: "no-rotate-model", displayName: "No Rotate Model", enabled: true }],
      }),
      makeProvider({
        providerId: "super-balance-fake",
        displayName: "Super Balance Fake",
        baseUrl: "https://welfare-fake.example.test/v1",
        group: "pure_labor",
        enabled: true,
        autoRotate: true,
        models: [{ id: "fake-free-model", displayName: "Fake Free Model", enabled: true }],
      }),
      makeProvider({
        providerId: "std-openrouter",
        group: "standard",
        enabled: true,
        autoRotate: false,
        models: [{ id: "standard-only-model", displayName: "Standard Only Model", enabled: true }],
      }),
    ];

    await act(async () => {
      root.render(
        h(PureLaborModelOrderBar, {
          nodeId: "n1",
          providers,
          policy: {
            cascadeEnabled: true,
            modelOrder: [
              { modelId: "gpt-6-astra", effort: "xhigh" },
              { modelId: "gpt-6.1-sol", effort: "xhigh" },
              { modelId: "offline-site-model", effort: "high" },
            ],
            updatedAt: "2026-12-17T00:00:00.000Z",
          },
          onPolicyUpdated,
        }),
      );
    });
    await flush();

    const bar = host.querySelector('[data-testid="pure-labor-model-order-bar"]')!;
    expect(bar).toBeTruthy();
    // Strictly NO HTML5 draggable="true"
    expect(bar.querySelector('[draggable="true"]')).toBeNull();
    // Lists ONLY currently eligible & enabled pure-labor models (excludes disabled, non-rotating, fake super-balance, standard)
    expect(bar.querySelector('[data-testid="pure-labor-order-chip-gpt-6-astra"]')).toBeTruthy();
    expect(bar.querySelector('[data-testid="pure-labor-order-chip-gpt-6.1-sol"]')).toBeTruthy();
    expect(bar.querySelector('[data-testid="pure-labor-order-chip-disabled-model"]')).toBeNull();
    expect(bar.querySelector('[data-testid="pure-labor-order-chip-offline-site-model"]')).toBeNull();
    expect(bar.querySelector('[data-testid="pure-labor-order-chip-no-rotate-model"]')).toBeNull();
    expect(bar.querySelector('[data-testid="pure-labor-order-chip-fake-free-model"]')).toBeNull();
    expect(bar.querySelector('[data-testid="pure-labor-order-chip-standard-only-model"]')).toBeNull();
    expect(bar.querySelector('[data-testid="pure-labor-order-unserved"]')?.textContent).toContain("offline-site-model");

    // Fixed own-subscription fallbacks shown
    const fallbacks = bar.querySelector('[data-testid="pure-labor-fixed-fallbacks"]')!;
    expect(fallbacks.textContent).toContain("固定在后");

    // Click right-nudge on gpt-6-astra -> moves after gpt-6.1-sol & invokes gateway_apikey_group_policy_update
    await act(async () => {
      bar.querySelector<HTMLButtonElement>('[data-testid="pure-labor-order-right-gpt-6-astra"]')!.click();
    });
    await flush();

    expect(invokeSpy).toHaveBeenCalledWith("n1", "gateway_apikey_group_policy_update", {
      groupId: "pure_labor",
      cascadeEnabled: true,
      modelOrder: [
        { modelId: "gpt-6.1-sol", effort: "xhigh" },
        { modelId: "gpt-6-astra", effort: "xhigh" },
      ],
    });
    expect(onPolicyUpdated).toHaveBeenCalledTimes(1);
  });

  it("4. ThreadAccountSwitchRow highlights needsReselect warning state", async () => {
    vi.spyOn(store, "invokeCapability").mockResolvedValue({
      result: {
        entryId: "omp",
        scope: "thread",
        installed: true,
        needsReselect: true,
        warning: "原 OMP 配置已移除，请重新选择配置",
        items: [],
      },
      idempotentReplay: false,
    });

    await act(async () => {
      root.render(
        h(ThreadAccountSwitchRow, {
          nodeId: "n1",
          threadId: "t-omp-1",
          entryId: "omp",
          modelId: "google-ai-ultra/gemini-4-neon",
          accountOverride: { needsReselect: true, reselectReason: "原 OMP 配置已移除，请重选" },
        }),
      );
    });
    await flush();

    const row = host.querySelector('[data-testid="thread-account-switch-row"]')!;
    expect(row.getAttribute("data-needs-reselect")).toBe("true");
    const alertBtn = host.querySelector('[data-testid="thread-account-needs-reselect"]')!;
    expect(alertBtn.textContent).toContain("原配置已移除，请重选");
    expect(host.querySelector('[data-testid="thread-account-switch-btn"]')?.textContent).toContain("重选配置");
  });

  it("5. OfficialLoginModal covers B5 explicit provider, auto-relay, B7 port-occupied no-openExternal, and B8 callbackDelivered polling until CLI completion", async () => {
    const startSession = {
      relayToken: "relay-tok-ui-test-123456",
      session: {
        sessionId: "sess-ui-1",
        machineId: "m-remote",
        entryId: "opencode" as const,
        profile: null,
        provider: "google-ai-plan",
        command: "opencode auth login google-ai-plan",
        status: "waiting_auth" as const,
        authUrl: "https://accounts.example.test/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A45123%2Fcb&state=s1",
        expectedCallback: { host: "127.0.0.1" as const, port: 45123, path: "/cb", hasState: true, expectedState: "s1" },
        createdAt: "2026-12-17T00:00:00.000Z",
        expiresAt: "2026-12-17T00:10:00.000Z",
        consumed: false,
      },
    };
    let polledSession: OfficialTerminalLoginSessionView = { ...startSession.session };
    const startSpy = vi.fn().mockResolvedValue(startSession);
    const getSpy = vi.fn().mockImplementation(async () => polledSession);
    const submitSpy = vi.fn().mockResolvedValue({
      ok: true,
      callbackDelivered: true,
      completed: false,
      status: 200,
      session: { ...startSession.session, status: "callback_forwarded" as const, consumed: true },
      message: "授权回调已送达目标机 CLI，正在等待登录收尾...",
    });
    const cancelSpy = vi.fn().mockResolvedValue({ ...startSession.session, status: "cancelled" });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      startOfficialTerminalLogin: startSpy,
      getOfficialTerminalLogin: getSpy,
      submitOfficialTerminalLoginCallback: submitSpy,
      cancelOfficialTerminalLogin: cancelSpy,
    } as never);

    // 5a) Auto relay waiting state with explicit provider
    const openExternal1 = vi.fn().mockResolvedValue(undefined);
    const relayStartSpy = vi.fn().mockResolvedValue({
      relayId: "rel-1",
      callbackUrl: "http://127.0.0.1:45123/cb",
      fallbackPasteOnly: false,
    });
    const relayWaitSpy = vi.fn().mockReturnValue(new Promise(() => {}));
    const relayCancelSpy = vi.fn().mockResolvedValue({ ok: true });
    (window as unknown as { synDesktop?: unknown }).synDesktop = {
      openExternal: openExternal1,
      oauthRelayStart: relayStartSpy,
      oauthRelayWait: relayWaitSpy,
      oauthRelayCancel: relayCancelSpy,
    };

    const onCompleted1 = vi.fn();
    await act(async () => {
      root.render(
        h(OfficialLoginModal, {
          open: true,
          nodeId: "n2",
          entryId: "opencode",
          provider: "google-ai-plan",
          onClose: vi.fn(),
          onCompleted: onCompleted1,
        }),
      );
    });
    await flush(6);

    expect(startSpy).toHaveBeenCalledWith(expect.objectContaining({ entryId: "opencode", provider: "google-ai-plan" }));
    expect(relayStartSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: "terminal", listenPort: 45123 }));
    expect(openExternal1).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[data-testid="official-login-status-box"]')?.textContent).toContain("已开启自动接回");
    expect(document.body.querySelector('[data-testid="official-login-fallback-form"]')).toBeTruthy();

    // Unmount first modal and test 5b) B7: EADDRINUSE fallbackPasteOnly MUST NOT auto-call openExternal + B8: callbackDelivered keeps polling until completed
    await act(async () => root.render(h("div")));
    await flush();

    vi.useFakeTimers();
    try {
      const openExternal2 = vi.fn().mockResolvedValue(undefined);
      (window as unknown as { synDesktop?: unknown }).synDesktop = {
        openExternal: openExternal2,
        oauthRelayStart: vi.fn().mockResolvedValue({
          relayId: "",
          callbackUrl: "",
          fallbackPasteOnly: true,
          reason: "本机回调端口 45123 被占用（EADDRINUSE）",
        }),
        oauthRelayCancel: relayCancelSpy,
      };

      const onCompleted2 = vi.fn();
      await act(async () => {
        root.render(
          h(OfficialLoginModal, {
            open: true,
            nodeId: "n2",
            entryId: "opencode",
            provider: "google-ai-plan",
            onClose: vi.fn(),
            onCompleted: onCompleted2,
          }),
        );
      });
      await flush(6);

      // B7: Never auto-open external browser when local callback port is occupied
      expect(openExternal2).toHaveBeenCalledTimes(0);
      expect(document.body.textContent).toContain("EADDRINUSE");

      // Submit pasted callback -> backend returns callbackDelivered:true, completed:false ("callback_forwarded")
      const cbInput = document.body.querySelector<HTMLInputElement>('[data-testid="official-login-callback-input"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          cbInput,
          "http://127.0.0.1:45123/cb?code=abc&state=s1",
        );
        cbInput.dispatchEvent(new Event("input", { bubbles: true }));
        cbInput.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await act(async () => {
        document.body
          .querySelector<HTMLFormElement>('[data-testid="official-login-fallback-form"]')!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      await flush(6);

      expect(submitSpy).toHaveBeenCalledWith("sess-ui-1", {
        machineId: "m-remote",
        relayToken: "relay-tok-ui-test-123456",
        callbackUrl: "http://127.0.0.1:45123/cb?code=abc&state=s1",
      });
      // B8: Must NOT report completed yet while CLI is still finishing
      expect(onCompleted2).toHaveBeenCalledTimes(0);

      // Poll #1 still callback_forwarded -> still not completed
      polledSession = { ...startSession.session, status: "callback_forwarded" as const, consumed: true };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1100);
      });
      await flush(4);
      expect(onCompleted2).toHaveBeenCalledTimes(0);

      // Poll #2 CLI exits 0 -> status becomes "completed" -> invokes onCompleted2
      polledSession = { ...startSession.session, status: "completed" as const, consumed: true };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1100);
      });
      await flush(4);
      expect(onCompleted2).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("6. ModelPicker on sensitive project disables & strikes through pure-labor (including auto) across rail/search/favorites (mouse & keyboard) while allowing OMP", async () => {
    const entries: AcpEntryDescriptor[] = [
      {
        id: "lenny",
        label: "账号网关",
        command: "lenny",
        installed: true,
        managedCatalog: true,
        defaultModelId: "lenny/claude-opus-5-5",
        models: [
          { modelId: "lenny/claude-opus-5-5", name: "Claude Opus 5.5", enabled: true } as AcpModelDescriptor,
          {
            modelId: "lenny/apikey/pure-labor/auto",
            name: "苦力按序 (纯苦力池)",
            vendor: "Pure Labor",
            group: "纯苦力按序",
            familyName: "苦力按序 (纯苦力池)",
            isApiKeyModel: true,
            apiKeyGroup: "pure_labor",
            enabled: true,
          } as AcpModelDescriptor,
        ],
      } as AcpEntryDescriptor,
      {
        id: "omp",
        label: "OMP",
        command: "omp",
        installed: true,
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        models: [
          {
            modelId: "google-ai-ultra/gemini-4-neon",
            name: "Gemini 4 Neon",
            vendor: "Google",
            group: "Google",
            familyName: "Gemini 4 Neon",
            enabled: true,
          } as AcpModelDescriptor,
        ],
      } as AcpEntryDescriptor,
    ];

    localStorage.setItem(
      "syn-model-favorites-v1",
      JSON.stringify([`${PURE_LABOR_TAB_ID}::lenny::lenny/apikey/pure-labor/auto`]),
    );

    const onSelect = vi.fn();
    await act(async () => {
      root.render(
        h(ModelPicker, {
          entries,
          entryId: "lenny",
          modelId: "lenny/claude-opus-5-5",
          sensitiveProjectReason: "生产敏感项目禁止纯苦力",
          onSelect,
        }),
      );
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')!.click();
    });

    const plTab = document.body.querySelector<HTMLButtonElement>('[data-testid="model-picker-pure-labor-tab"]')!;
    expect(plTab.disabled).toBe(true);
    expect(plTab.className).toContain("line-through");
    await act(async () => plTab.click());
    expect(onSelect).toHaveBeenCalledTimes(0);

    // Search "苦力按序" -> option is aria-disabled + mouse click & keyboard ArrowDown/Enter blocked
    const search = document.body.querySelector<HTMLInputElement>('input[placeholder*="搜索"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "苦力按序");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const autoOpt = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.textContent?.includes("苦力按序"),
    )!;
    expect(autoOpt).toBeTruthy();
    expect(autoOpt.getAttribute("aria-disabled")).toBe("true");
    await act(async () => autoOpt.click());
    const popover = document.body.querySelector<HTMLElement>('[data-testid="unified-model-picker-popover"]')!;
    await act(async () => {
      popover.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      popover.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onSelect).toHaveBeenCalledTimes(0);

    // Clear search -> OMP tab remains fully selectable
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const ompTab = document.body.querySelector<HTMLButtonElement>('button[aria-label="OMP"]')!;
    expect(ompTab.disabled).toBe(false);
    await act(async () => ompTab.click());
    const ompOpt = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.textContent?.includes("Gemini 4 Neon"),
    )!;
    await act(async () => ompOpt.click());
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("omp", "google-ai-ultra/gemini-4-neon", undefined);
  });

  it("7. RouteMetadata surfaces resolvedModel, cascadedFrom, and cascadeReason in reply footer", async () => {
    await act(async () => {
      root.render(
        h(RouteMetadata, {
          status: "completed",
          createdAt: "2026-12-17T08:30:00.000Z",
          durationMs: 4200,
          route: {
            source: "apikey:pl-jarvis",
            account: null,
            alias: null,
            why: null,
            resolvedModel: "gpt-6.1-sol",
            cascadedFrom: "gpt-6-astra",
            cascadeReason: "gpt-6-astra:429",
          },
        }),
      );
    });
    const footer = host.querySelector<HTMLElement>('[data-testid="reply-footer-meta"]')!;
    expect(footer).toBeTruthy();
    expect(footer.getAttribute("data-cascaded-from")).toBe("gpt-6-astra");
    expect(footer.textContent).toContain("gpt-6.1-sol");
    expect(footer.textContent).toContain("顺延自 gpt-6-astra（gpt-6-astra:429）");
    expect(footer.getAttribute("title")).toContain("实际模型 gpt-6.1-sol");
  });

  it("8. R2-B5: OfficialLoginModal OMP presets exclude invalid google-gemini-cli, and OpenCode passes optional --method input to startOfficialTerminalLogin", async () => {
    const startSpy = vi.fn().mockResolvedValue({
      relayToken: "tok-b5",
      session: {
        sessionId: "sess-b5",
        machineId: "m-remote",
        entryId: "opencode" as const,
        profile: null,
        provider: "openai",
        method: "oauth",
        command: "opencode auth login openai --method oauth",
        status: "waiting_auth" as const,
        createdAt: "2026-12-17T00:00:00.000Z",
        expiresAt: "2026-12-17T00:10:00.000Z",
        consumed: false,
      },
    });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      startOfficialTerminalLogin: startSpy,
      getOfficialTerminalLogin: vi.fn(),
      cancelOfficialTerminalLogin: vi.fn().mockResolvedValue({}),
    } as never);

    // 8a) OMP presets: includes google-ai-ultra, excludes invalid google-gemini-cli, no --method input
    await act(async () => {
      root.render(
        h(OfficialLoginModal, {
          open: true,
          nodeId: "n2",
          entryId: "omp",
          onClose: vi.fn(),
          onCompleted: vi.fn(),
        }),
      );
    });
    await flush();
    expect(document.body.querySelector('[data-testid="official-login-provider-preset-google-ai-ultra"]')).toBeTruthy();
    expect(document.body.querySelector('[data-testid="official-login-provider-preset-google-gemini-cli"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="official-login-method-input"]')).toBeNull();

    // 8b) OpenCode: supports official-login-method-input and forwards method to startOfficialTerminalLogin
    await act(async () => root.render(h("div")));
    await flush();
    await act(async () => {
      root.render(
        h(OfficialLoginModal, {
          open: true,
          nodeId: "n2",
          entryId: "opencode",
          onClose: vi.fn(),
          onCompleted: vi.fn(),
        }),
      );
    });
    await flush();

    const providerInput = document.body.querySelector<HTMLInputElement>('[data-testid="official-login-provider-input"]')!;
    const methodInput = document.body.querySelector<HTMLInputElement>('[data-testid="official-login-method-input"]')!;
    expect(methodInput).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(providerInput, "openai");
      providerInput.dispatchEvent(new Event("input", { bubbles: true }));
      providerInput.dispatchEvent(new Event("change", { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(methodInput, "oauth");
      methodInput.dispatchEvent(new Event("input", { bubbles: true }));
      methodInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      document.body
        .querySelector<HTMLFormElement>('[data-testid="official-login-provider-form"]')!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush(6);

    expect(startSpy).toHaveBeenCalledWith({
      entryId: "opencode",
      provider: "openai",
      method: "oauth",
    });
  });

  it("9. R2-New-Blocker-2: OpenCodeAccountCard & OmpAccountCard unmount/remount OfficialLoginModal cleanly and cancel stale delayed sessions without opening stale authUrl", async () => {
    const runStaleRaceCheck = async (kind: "opencode" | "omp") => {
      const openExternalSpy = vi.fn().mockResolvedValue(undefined);
      const relayStartSpy = vi.fn().mockResolvedValue({
        relayId: "rel-b",
        callbackUrl: "http://127.0.0.1:45222/cb",
        fallbackPasteOnly: false,
      });
      const relayCancelSpy = vi.fn().mockResolvedValue({ ok: true });
      (window as unknown as { synDesktop?: unknown }).synDesktop = {
        openExternal: openExternalSpy,
        oauthRelayStart: relayStartSpy,
        oauthRelayWait: vi.fn().mockReturnValue(new Promise(() => {})),
        oauthRelayCancel: relayCancelSpy,
      };

      const staleUrl = `https://accounts.example.test/${kind}-stale-A?redirect_uri=http%3A%2F%2F127.0.0.1%3A45111%2Fcb&state=sa`;
      const freshUrl = `https://accounts.example.test/${kind}-fresh-B?redirect_uri=http%3A%2F%2F127.0.0.1%3A45222%2Fcb&state=sb`;

      let resolveFirst!: (val: unknown) => void;
      const firstDeferred = new Promise((resolve) => {
        resolveFirst = resolve;
      });
      const cancelSpy = vi.fn().mockResolvedValue({});
      const startSpy = vi
        .fn()
        .mockImplementationOnce(() => firstDeferred)
        .mockResolvedValueOnce({
          relayToken: `tok-${kind}-b`,
          session: {
            sessionId: `sess-${kind}-b`,
            machineId: "m-remote",
            entryId: kind,
            profile: null,
            provider: "anthropic",
            command: `${kind} login anthropic`,
            status: "waiting_auth" as const,
            authUrl: freshUrl,
            expectedCallback: { host: "127.0.0.1" as const, port: 45222, path: "/cb", hasState: true, expectedState: "sb" },
            createdAt: "2026-12-17T00:00:00.000Z",
            expiresAt: "2026-12-17T00:10:00.000Z",
            consumed: false,
          },
        });

      vi.spyOn(store, "governanceClient").mockReturnValue({
        startOfficialTerminalLogin: startSpy,
        getOfficialTerminalLogin: vi.fn().mockReturnValue(new Promise(() => {})),
        cancelOfficialTerminalLogin: cancelSpy,
      } as never);

      const items =
        kind === "opencode"
          ? [
              { id: "oc-a", provider: "google-ai-plan", label: "Plan A", detail: "OAuth", active: true, selectable: true, authStatus: "stored" as const },
              { id: "oc-b", provider: "anthropic", label: "Anthropic B", detail: "OAuth", active: false, selectable: true, authStatus: "stored" as const },
            ]
          : [
              { id: "omp-default", provider: "google-ai-ultra", label: "OMP 默认配置", detail: "google-ai-ultra · a1", active: true, selectable: true, authStatus: "stored" as const, identityFingerprint: "fp-a" },
              { id: "omp-work", provider: "anthropic", label: "work", detail: "anthropic · b1", active: false, selectable: true, authStatus: "stored" as const, identityFingerprint: "fp-b" },
            ];

      vi.spyOn(store, "invokeCapability").mockImplementation(async (_nodeId, capId) => {
        if (capId === "opencode_auth_status") {
          return {
            result: {
              installed: true,
              binaryPath: "/usr/local/bin/opencode",
              version: "1.2.3",
              providers: [],
              authState: "ready",
              authStatus: "stored",
              message: "已保存",
              installCommand: "curl ...",
              loginCommand: "opencode auth login",
            },
            idempotentReplay: false,
          };
        }
        if (capId === "official_accounts") {
          return {
            result: { entryId: kind, scope: kind === "opencode" ? "machine-provider" : "new-chats", installed: true, items },
            idempotentReplay: false,
          };
        }
        throw new Error(`Unexpected cap ${capId}`);
      });

      await act(async () => {
        root.render(kind === "opencode" ? h(OpenCodeAccountCard, { nodeId: "n2" }) : h(OmpAccountCard, { nodeId: "n2" }));
      });
      await flush(6);

      // 1) Open login for provider A (startOfficialTerminalLogin stays pending)
      const reloginA = host.querySelector<HTMLButtonElement>(
        kind === "opencode" ? '[data-testid="opencode-relogin-oc-a"]' : '[data-testid="omp-relogin-omp-default"]',
      )!;
      await act(async () => reloginA.click());
      await flush(4);
      expect(startSpy).toHaveBeenCalledTimes(1);

      // 2) Close modal -> unmounts OfficialLoginModal
      const cancelBtn = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        b.textContent?.includes("取消登录"),
      )!;
      expect(cancelBtn).toBeTruthy();
      await act(async () => cancelBtn.click());
      await flush(4);
      expect(document.body.querySelector('[data-testid="official-login-modal"]')).toBeNull();

      // 3) Immediately open login for provider B -> fresh OfficialLoginModal starts & opens B's authUrl
      const reloginB = host.querySelector<HTMLButtonElement>(
        kind === "opencode" ? '[data-testid="opencode-relogin-oc-b"]' : '[data-testid="omp-relogin-omp-work"]',
      )!;
      await act(async () => reloginB.click());
      await flush(6);
      expect(startSpy).toHaveBeenCalledTimes(2);
      expect(openExternalSpy).toHaveBeenCalledTimes(1);
      expect(openExternalSpy).toHaveBeenCalledWith(freshUrl);

      // 4) Stale Promise for A resolves late -> MUST NOT open staleUrl, MUST cancel orphan session A
      await act(async () => {
        resolveFirst({
          relayToken: `tok-${kind}-a`,
          session: {
            sessionId: `sess-${kind}-a`,
            machineId: "m-remote",
            entryId: kind,
            profile: null,
            provider: kind === "opencode" ? "google-ai-plan" : "google-ai-ultra",
            command: `${kind} login A`,
            status: "waiting_auth" as const,
            authUrl: staleUrl,
            expectedCallback: { host: "127.0.0.1" as const, port: 45111, path: "/cb", hasState: true, expectedState: "sa" },
            createdAt: "2026-12-17T00:00:00.000Z",
            expiresAt: "2026-12-17T00:10:00.000Z",
            consumed: false,
          },
        });
      });
      await flush(6);

      expect(openExternalSpy).toHaveBeenCalledTimes(1);
      expect(openExternalSpy).not.toHaveBeenCalledWith(staleUrl);
      expect(cancelSpy).toHaveBeenCalledWith(`sess-${kind}-a`);

      await act(async () => root.render(h("div")));
      await flush(4);
    };

    await runStaleRaceCheck("opencode");
    await runStaleRaceCheck("omp");
  });
});
