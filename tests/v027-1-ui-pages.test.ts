// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as P from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));
import * as wb from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { summarizeP0BlockersMultiNode } from "../src/renderer/store/unifiedInbox";
import { AccountManagerPanel } from "../src/renderer/features/usage/AccountManagerPanel";
import { BotEditorForm } from "../src/renderer/features/bots/BotsView";
import { GatewayMcpLogin, McpPanel } from "../src/renderer/features/capabilities/McpPanel";
import { MemoryView } from "../src/renderer/features/memory/MemoryView";
import { MorningBriefingView } from "../src/renderer/features/memory/morning/MorningBriefingView";
import { localTodayDate } from "../src/renderer/features/memory/morning/morningAdapter";
import { OpsView, opsTabs } from "../src/renderer/features/ops/OpsView";
import { moduleNames, jobNames } from "../src/renderer/features/ops/ModulesJobsPanel";
import { UnifiedInboxPane, type UnifiedAlertLike } from "../src/renderer/features/todo/UnifiedInboxPane";
import { UsageView } from "../src/renderer/features/usage/UsageView";
import { StackedUsageChart } from "../src/renderer/features/usage/UsageCharts";
import { PluginStatusCard } from "../src/renderer/widgets/AccountCard/RoutingPanel";
import { RenewalsView } from "../src/renderer/features/capabilities/RenewalsView";
import WorkflowsView from "../src/renderer/features/capabilities/WorkflowsView";
import { ToolboxView } from "../src/renderer/features/capabilities/ToolboxView";
import { MachineModal } from "../src/renderer/widgets/MachineModal";
import { SettingsView } from "../src/renderer/features/settings/SettingsView";
import { ensureTestStorage } from "./testStorage";

const nowIso = "2026-12-07T06:00:00.000Z";
const machine: P.KernelSnapshot["machine"] = {
  machineId: "n1",
  hostname: "host-1",
  displayName: "主力 Mac",
  osKind: "mac",
};
const localConfig = {
  nodeId: "n1",
  label: "主力 Mac",
  baseUrl: "http://127.0.0.1:4100",
  token: "tok-local",
  isLocal: true,
};
const remoteConfig = {
  nodeId: "mac-remote",
  label: "远端 Mac",
  baseUrl: "https://remote-mac.test:18940",
  token: "tok-remote",
  isLocal: false,
};

function makeSnapshot(overrides: Partial<P.KernelSnapshot> = {}): P.KernelSnapshot {
  return P.KernelSnapshot.parse({
    epoch: "e1",
    seq: 1,
    machine,
    entries: [{ id: "codex", label: "Codex", command: "codex", installed: true, models: [], capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false } }],
    projects: [],
    threads: [],
    pendingApprovals: [],
    touchedFilesByThread: {},
    tools: [],
    ...overrides,
  });
}

let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  ensureTestStorage();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 180, 28));
  localStorage.clear();
  clearResourceStore();
  window.synDesktop = {
    getBootstrap: async () => ({ nodes: [localConfig, remoteConfig] }),
  } as unknown as typeof window.synDesktop;
  await wb.bootstrap();
  delete (window as { synDesktop?: unknown }).synDesktop;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  wb.useWorkbench.setState({
    nodes: {
      n1: { config: localConfig, status: "online", snapshot: makeSnapshot() },
    },
    activeLoginSessions: {},
    alertsVersion: 0,
    opsVersion: 0,
    gatewayRevision: 0,
    mcpRevision: 0,
  });
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  clearResourceStore();
  delete (window as { synDesktop?: unknown }).synDesktop;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function renderEl(el: React.ReactElement) {
  await act(async () => {
    root.render(el);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

async function clickBtn(label: string, scope: ParentNode = document) {
  const btn = [...scope.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label || b.textContent?.includes(label),
  ) as HTMLButtonElement | undefined;
  expect(btn, `button "${label}"`).toBeDefined();
  await act(async () => {
    btn!.click();
  });
  await act(async () => {
    await Promise.resolve();
  });
  return btn!;
}

async function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, val: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, val);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("v0.2.7 Wave 1 UI pages regressions & contracts", () => {
  it("1a. AccountManagerPanel wires cross-machine OAuth relay on remote nodes for AGY/Codex", async () => {
    const oauthRelayStart = vi.fn().mockResolvedValue({ relayId: "relay-1", callbackUrl: "http://127.0.0.1:41999/oauth2callback" });
    const oauthRelayBind = vi.fn().mockResolvedValue({ ok: true, callbackUrl: "http://127.0.0.1:41999/oauth2callback" });
    const oauthRelayWait = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const oauthRelayCancel = vi.fn().mockResolvedValue({ ok: true });
    const openExternal = vi.fn().mockResolvedValue(undefined);
    window.synDesktop = {
      oauthRelayStart,
      oauthRelayBind,
      oauthRelayWait,
      oauthRelayCancel,
      openExternal,
    } as unknown as typeof window.synDesktop;

    wb.useWorkbench.setState({
      nodes: {
        "mac-remote": { config: remoteConfig, status: "online", snapshot: makeSnapshot({ machine: { ...machine, machineId: "mac-remote" } }) },
      },
    });
    const loginSpy = vi.fn().mockResolvedValue({
      sessionId: "sess-1",
      state: "running",
      url: "https://accounts.google.com/o/oauth2/v2/auth?state=abc",
      callbackState: "st-1",
      relayToken: "rt-1",
    });
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({
        accounts: [{ agent: "antigravity", email: "agy@example.com", alias: null, preferred: true, poolRemoved: false, needsReauth: true, canManage: true }],
        error: null,
      }),
      gatewayQuotas: vi.fn().mockResolvedValue({ machine, at: nowIso, sources: [], error: null }),
      gatewayRouting: vi.fn().mockResolvedValue({ at: nowIso, machine, canChange: true, canArrangeAccounts: true, claudeNote: "", revision: "r1", agy: { strategy: "", accounts: [] }, codex: { strategy: "", accounts: [] }, lenny: { routing: "", affinity: "", groups: 0, multi: 0, mixed: false, sources: [] }, models: [], mcpConnections: [] }),
      gatewayAccountLogin: loginSpy,
      gatewayLoginStatus: vi.fn().mockResolvedValue({ sessionId: "sess-1", state: "running" }),
    } as never);

    await renderEl(h(AccountManagerPanel, { nodeId: "mac-remote", sources: [{ id: "agy", name: "AGY" }] }));
    await vi.waitFor(() => expect(document.querySelector('[data-testid="gateway-account-card"]')).toBeTruthy());
    await clickBtn("重新登录");

    expect(oauthRelayStart).toHaveBeenCalledWith(expect.objectContaining({
      kind: "account",
      provider: "antigravity",
      callbackPath: "/oauth2callback",
      nodeBaseUrl: remoteConfig.baseUrl,
      authToken: remoteConfig.token,
    }));
    expect(loginSpy).toHaveBeenCalledWith(expect.objectContaining({
      agent: "antigravity",
      email: "agy@example.com",
      callbackUrl: "http://127.0.0.1:41999/oauth2callback",
      relayCallback: true,
    }));
    // [旧预期 → 新预期 → 依据]
    // 旧预期：oauthRelayBind 不包含 nodeBaseUrl
    // 新预期：oauthRelayBind 显式透传 nodeBaseUrl: remoteConfig.baseUrl 以刷新 Electron relay 的 activeOrigin
    // 依据：Astra R2-B03（防 failover 后回写错节点）
    expect(oauthRelayBind).toHaveBeenCalledWith({
      relayId: "relay-1",
      completePath: "/api/gateway/accounts/login/sess-1/complete",
      expectedState: "st-1",
      relayToken: "rt-1",
      nodeBaseUrl: remoteConfig.baseUrl,
    });
    expect(openExternal).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/v2/auth?state=abc");
    expect(oauthRelayWait).toHaveBeenCalledWith("relay-1");
  });

  it("1b. McpPanel unlocks 网页登录 on remote nodes with desktop OAuth relay and disables it only without relay", async () => {
    wb.useWorkbench.setState({
      nodes: {
        "mac-remote": { config: remoteConfig, status: "online", snapshot: makeSnapshot({ machine: { ...machine, machineId: "mac-remote" } }) },
      },
    });
    // Pure browser remote (no synDesktop relay) -> disabled
    await renderEl(h(GatewayMcpLogin, { nodeId: "mac-remote", serviceId: "notion", authenticated: false, onAuthorized: vi.fn() }));
    const disabledBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("网页登录")) as HTMLButtonElement;
    expect(disabledBtn.disabled).toBe(true);

    // Desktop Electron remote with oauthRelay -> unlocked + full relay flow
    const oauthRelayStart = vi.fn().mockResolvedValue({ relayId: "mcp-r1", callbackUrl: "http://127.0.0.1:42001/oauth/callback" });
    const oauthRelayBind = vi.fn().mockResolvedValue({ ok: true, callbackUrl: "http://127.0.0.1:42001/oauth/callback" });
    const oauthRelayWait = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    window.synDesktop = {
      oauthRelayStart,
      oauthRelayBind,
      oauthRelayWait,
      openExternal: vi.fn().mockResolvedValue(undefined),
    } as unknown as typeof window.synDesktop;
    const startMcpOAuth = vi.fn().mockResolvedValue({
      authUrl: "https://mcp.example.test/authorize",
      state: "mcp-st-1",
      expiresAt: Date.now() + 60_000,
    });
    vi.spyOn(wb, "governanceClient").mockReturnValue({ startMcpOAuth } as never);
    const onAuthorized = vi.fn();

    await renderEl(h(GatewayMcpLogin, { nodeId: "mac-remote", serviceId: "notion", authenticated: false, onAuthorized }));
    const enabledBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("网页登录")) as HTMLButtonElement;
    expect(enabledBtn.disabled).toBe(false);
    await clickBtn("网页登录");

    expect(oauthRelayStart).toHaveBeenCalledWith(expect.objectContaining({
      kind: "mcp",
      callbackPath: "/oauth/callback",
      completePath: "/api/mcp/gateway/oauth-complete",
    }));
    expect(startMcpOAuth).toHaveBeenCalledWith("notion", { callbackUrl: "http://127.0.0.1:42001/oauth/callback" }, expect.any(AbortSignal));
    // [旧预期 → 新预期 → 依据]
    // 旧预期：oauthRelayBind 不包含 nodeBaseUrl
    // 新预期：oauthRelayBind 显式透传 nodeBaseUrl: remoteConfig.baseUrl 以刷新 Electron relay 的 activeOrigin
    // 依据：Astra R2-B03（防 failover 后回写错节点）
    expect(oauthRelayBind).toHaveBeenCalledWith({
      relayId: "mcp-r1",
      completePath: "/api/mcp/gateway/oauth-complete",
      expectedState: "mcp-st-1",
      nodeBaseUrl: remoteConfig.baseUrl,
    });
    expect(onAuthorized).toHaveBeenCalled();
  });

  it("2. MemoryView restores 晨报 tab, unlocks 我是谁 & KB doc 1-step edit/save with CAS, removes retired distill, and MorningReportCard uses 历史与撤销", async () => {
    const requestMock = vi.fn(async (path: string, _schema: unknown, init?: RequestInit) => {
      if (init?.method === "POST") {
        return {
          ok: true,
          doc: { relPath: path.includes("whoami") ? "我是谁.md" : "笔记.md", title: "文档", shelf: "默认", updatedAt: nowIso, sizeBytes: 12, content: "新内容", fileHash: "hash-2" },
          fileHash: "hash-2",
          kbSync: { status: "synced", at: nowIso, commitSha: "abc", paths: [], detail: null, usedTailscale: false },
        };
      }
      if (path.includes(encodeURIComponent("我是谁.md"))) {
        return { readOnly: false, relPath: "我是谁.md", title: "我是谁", shelf: "系统", updatedAt: nowIso, sizeBytes: 10, content: "原我是谁", fileHash: "hash-whoami-1" };
      }
      if (path.includes(encodeURIComponent("笔记.md"))) {
        return { readOnly: false, relPath: "笔记.md", title: "笔记", shelf: "项目", updatedAt: nowIso, sizeBytes: 10, content: "原笔记", fileHash: "hash-note-1" };
      }
      return { readOnly: true, relPath: "体检.md", title: "体检", shelf: "系统", updatedAt: nowIso, sizeBytes: 10, content: "只读体检", fileHash: "hash-health-1" };
    });
    vi.spyOn(wb, "governanceClient").mockReturnValue({ request: requestMock } as never);
    vi.spyOn(wb, "loadMemoryState").mockResolvedValue({
      startupContext: { docPath: "我是谁.md", label: "我是谁", charCount: 4, content: "原我是谁", fullContent: "原我是谁", verificationHint: "", promptBlock: "原我是谁", includesProjectCards: false, updatedAt: nowIso },
      kbSyncStatus: { healthy: true, state: "synced", mode: "oracle_primary", checkedAt: nowIso, oracleHost: "remote-kb", summary: "远端知识主本直写" },
      history: [],
      proposals: [],
      dailyState: null,
    } as never);
    vi.spyOn(wb, "listKbShelves").mockResolvedValue([
      {
        name: "项目",
        docs: [{ relPath: "笔记.md", title: "笔记", shelf: "项目", updatedAt: nowIso, sizeBytes: 10 }],
      },
      {
        name: "系统",
        docs: [{ relPath: "体检.md", title: "体检", shelf: "系统", updatedAt: nowIso, sizeBytes: 10 }],
      },
    ]);
    vi.spyOn(wb, "readKbDoc").mockImplementation(async (_nodeId, relPath) => ({
      relPath,
      title: relPath === "笔记.md" ? "笔记" : "体检",
      shelf: relPath === "笔记.md" ? "项目" : "系统",
      updatedAt: nowIso,
      sizeBytes: 10,
      content: relPath === "笔记.md" ? "原笔记" : "只读体检",
      stale: false,
    }));
    vi.spyOn(wb, "getMorningReport").mockResolvedValue({
      date: "2026-12-07",
      relPath: "晨报/2026-12-07.md",
      summaryLines: ["昨日总结：一切正常"],
      changes: [],
      pendingDecisions: [],
    });

    await renderEl(h(MemoryView, { askWithDoc: vi.fn() }));
    await clickBtn("长期记忆");

    // 2a. No readonly lock or retired distill block on 我是谁
    expect(document.body.textContent).not.toContain("只读展示");
    expect(document.body.textContent).not.toContain("待整理的本机归档素材");
    expect(document.body.textContent).toContain("远端知识主本直写");

    // 2b. Direct edit & 1-step CAS save on 我是谁 (0 confirm dialogs)
    const whoamiEditBtn = document.querySelector<HTMLButtonElement>('[data-testid="whoami-edit-btn"]')!;
    expect(whoamiEditBtn).toBeTruthy();
    await act(async () => { whoamiEditBtn.click(); });
    await vi.waitFor(() => expect(document.querySelector('[data-testid="whoami-editor"]')).toBeTruthy());
    const whoamiEditor = document.querySelector<HTMLTextAreaElement>('[data-testid="whoami-editor"]')!;
    await setInputValue(whoamiEditor, "更新后的我是谁");
    const whoamiSaveBtn = document.querySelector<HTMLButtonElement>('[data-testid="whoami-save-btn"]')!;
    await act(async () => { whoamiSaveBtn.click(); });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(requestMock).toHaveBeenCalledWith(
      "/api/kb/doc",
      expect.anything(),
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"expectedFileHash":"hash-whoami-1"'),
      }),
    );

    // 2c. Restored 晨报 tab mounts MorningBriefingView & supports inline predict annotator + 1-line receipt
    // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
    // 旧预期：点击「看明细」展原文，点击「直接拍板」提交 input[aria-label="你的决定"] 显示 morning-briefing-receipt（含「历史与撤销」）
    // 新预期：安静日点击「查看晨报原文摘要」展原文；待批项通过「批一句」行内预测输入框走 instructMorningItem 塌缩为 1 行回执（含「撤回」），报头显示「记忆变动 (1)」胶囊
    await clickBtn("晨报");
    await clickBtn("查看晨报原文摘要");
    expect(document.body.textContent).toContain("昨日总结：一切正常");
    const today = localTodayDate();
    vi.spyOn(wb, "instructMorningItem").mockResolvedValue({
      decisionId: "d1",
      changeId: "ch1",
      auditId: "aud-1",
      routedAction: "proceed",
      routedSummary: "已写入决定并同步更新《总览》",
      ownerVerbatim: "采用方案 A",
      receipt: { text: "已写入决定", auditId: "aud-1", undoable: true } as never,
      decisionReceipt: {
        decisionId: "d1",
        status: "decided",
        decisionText: "采用方案 A",
        ownerVerbatim: "采用方案 A",
        decidedAt: nowIso,
      },
    });
    await renderEl(
      h(MorningBriefingView, {
        nodeId: "n1",
        report: {
          date: today,
          relPath: null,
          summaryLines: ["摘要"],
          changes: [
            {
              entryId: "c1",
              relPath: "我是谁.md",
              category: "whoami",
              categoryLabel: "我是谁",
              section: "核心",
              kind: "modified",
              summary: "改动",
              beforeLines: [],
              afterLines: [],
              contextBefore: [],
              contextAfter: [],
              sourceType: "syn",
              sourceRef: "ref-1",
              timestamp: nowIso,
              currentFileHash: "hash-whoami-1",
              requiresGavel: false,
              reverted: false,
              canUndo: true,
            },
          ],
          pendingDecisions: [
            {
              source: "overview_md",
              decisionId: "d1",
              projectName: "核心项目",
              text: "是否切方案",
              relPath: "总览.md",
              projectCardPath: null,
              currentFileHash: "hash-ov-1",
            },
          ],
        },
        reload: vi.fn(),
      }),
    );
    expect(document.querySelector('[data-testid="morning-memory-changes-pill"]')?.textContent).toContain("记忆变动 (1)");
    await clickBtn("批一句");
    const decisionInput = document.querySelector<HTMLTextAreaElement>('[data-testid="morning-predict-textarea"]')!;
    await setInputValue(decisionInput, "采用方案 A");
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="morning-predict-submit-btn"]')!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    const resolvedBar = document.querySelector('[data-testid="morning-stage-item-resolved"][data-decision-id="d1"]');
    expect(resolvedBar?.textContent).toContain("采用方案 A");
    expect(resolvedBar?.querySelector('[data-testid="morning-item-revoke-btn"]')?.textContent).toContain("撤回");
    expect(document.body.textContent).not.toContain("安全中心 → 操作记录");

    // 2d. Knowledge Library direct edit for 笔记.md, protected read-only for 体检.md
    clearResourceStore();
    await renderEl(h(MemoryView, { askWithDoc: vi.fn() }));
    await clickBtn("知识库");
    await vi.waitFor(() => expect(document.body.textContent).toContain("笔记"));
    await clickBtn("笔记");
    await vi.waitFor(() => expect(document.querySelector('[data-testid="kb-doc-edit-btn"]')).toBeTruthy());
    const kbEditBtn = document.querySelector<HTMLButtonElement>('[data-testid="kb-doc-edit-btn"]')!;
    await act(async () => { kbEditBtn.click(); });
    await vi.waitFor(() => expect(document.querySelector('[data-testid="kb-doc-editor"]')).toBeTruthy());
    const kbEditor = document.querySelector<HTMLTextAreaElement>('[data-testid="kb-doc-editor"]')!;
    await setInputValue(kbEditor, "改写笔记内容");
    const kbSaveBtn = document.querySelector<HTMLButtonElement>('[data-testid="kb-doc-save-btn"]')!;
    await act(async () => { kbSaveBtn.click(); });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(requestMock).toHaveBeenCalledWith(
      "/api/kb/doc",
      expect.anything(),
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"expectedFileHash":"hash-note-1"'),
      }),
    );

    await clickBtn("体检");
    await vi.waitFor(() => expect(document.body.textContent).toContain("只读体检"));
    expect(document.querySelector('[data-testid="kb-doc-edit-btn"]')).toBeNull();
    expect(document.body.textContent).toContain("仅周日体检可写");
  });

  it("3. OpsView deletes lying buttons, shows memory/cert observedAt, hides windows-tasks card, and ModulesJobsPanel maps new modules", async () => {
    expect([...opsTabs]).toEqual(["机器与算力", "监控与告警", "备份与维护"]);
    expect(moduleNames.evolution).toBe("演进");
    expect(moduleNames.friction).toBe("摩擦反馈");
    expect(jobNames["ops.backup"]).toBe("数据备份");

    const requestMock = vi.fn(async (path: string) => {
      if (path === "/api/ops/memory") {
        return {
          kernel: { rssBytes: 1024, heapUsedBytes: 512 },
          agents: { rssBytes: 256, processCount: 1 },
          gateway: { rssBytes: 512, processCount: 1 },
          runningSessions: 0,
          idleSessions: 1,
          processMetricsAvailable: true,
          observedAt: nowIso,
        };
      }
      return {};
    });

    vi.spyOn(wb, "governanceClient").mockReturnValue({
      opsDevices: vi.fn().mockResolvedValue({
        devices: [
          {
            id: "srv-1",
            name: "Oracle 主力",
            host: "100.1.1.1",
            transport: "ssh",
            portCollector: "ss",
            cronStatus: "ok",
            status: "ok",
            issues: [],
            unclaimedPorts: [],
            ports: [],
            services: [],
            crons: [],
            errors: [],
            scannedAt: nowIso,
          },
          {
            id: "windows-tasks",
            name: "Windows Scheduled Tasks",
            host: "win",
            transport: "local",
            status: "issue",
            issues: ["Task X exited 2147942402"],
            unclaimedPorts: [],
            ports: [],
            services: [],
            crons: [],
            errors: ["Task X exited 2147942402"],
            scannedAt: nowIso,
          },
        ],
        missedJobs: [{ id: "job-1", name: "巡检", kind: "ops.scan", expectedAt: nowIso, lateMinutes: 15, detail: "延迟" }],
      }),
      opsDeviceDetail: vi.fn().mockResolvedValue({
        id: "srv-1",
        name: "Oracle 主力",
        host: "oracle-1",
        transport: "direct",
        portCollector: "ss",
        cronStatus: "ok",
        status: "ok",
        issues: [],
        unclaimedPorts: [],
        ports: [],
        services: [],
        crons: [],
        errors: [],
        scannedAt: nowIso,
        diff: { prevScanDate: null, addedServices: [], removedServices: [], newUnclaimedPorts: [], resolvedUnclaimedPorts: [] },
      }),
      opsAlerts: vi.fn().mockResolvedValue({ alerts: [], missedJobs: [] }),
      replayNotificationDeliveries: vi.fn().mockResolvedValue({ entries: [] }),
      opsConfigGet: vi.fn().mockResolvedValue({ feishu: { configured: false, enabled: false, signingConfigured: false }, sentry: { configured: false }, watchedDomains: ["example.com"] }),
      opsCertsCheck: vi.fn().mockResolvedValue({ results: [{ domain: "example.com", tls: { daysRemaining: 60, validTo: "2027-02-01" }, registration: { daysRemaining: 180, expiresAt: "2027-06-01" } }], observedAt: nowIso }),
      opsMemory: vi.fn().mockResolvedValue({ total: 100, used: 40, unit: "MB", items: [], kernel: { rssBytes: 1024 }, gateway: { rssBytes: 512 }, processMetricsAvailable: true, observedAt: nowIso }),
      opsMonitorChecks: vi.fn().mockResolvedValue({ checks: [] }),
      opsMonitors: vi.fn().mockResolvedValue({ summary: {} }),
      listModules: vi.fn().mockResolvedValue([]),
      listJobs: vi.fn().mockResolvedValue([]),
      opsBackups: vi.fn().mockResolvedValue({}),
      opsBackupInspect: vi.fn().mockResolvedValue({}),
      request: requestMock,
    } as never);

    await renderEl(h(OpsView));

    // windows-tasks is NOT rendered as a server card; header counts 1 server; provenance lives cleanly inside drawer
    expect(document.querySelector('[data-ops-device="windows-tasks"]')).toBeNull();
    const srvCard = document.querySelector<HTMLElement>('[data-ops-device="srv-1"]')!;
    expect(srvCard).toBeTruthy();
    expect(document.body.textContent).not.toContain("端口 ss");
    expect(document.body.textContent).toContain("1 台主机");
    await act(async () => { srvCard.click(); });
    const srvDrawer = document.querySelector('[role="dialog"]')!;
    expect(srvDrawer?.textContent).toContain("端口已探测 (Linux)");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });

    // Lying buttons completely removed from 监控与告警 tab
    await clickBtn("监控与告警");
    await clickBtn("立即复查");
    expect(document.body.textContent).not.toContain("同步到续费页");
    expect(document.body.textContent).toContain("观测于");

    // 备份与维护: no "存入知识库" lying button
    await clickBtn("备份与维护");
    expect(document.body.textContent).not.toContain("存入知识库");
  });

  it("4. UnifiedInboxPane localizes alerts, dedupes summary, adds relogin button, avoids 1Hz clock without gavels, never buries recurring alerts, and p0Summary matches active unifiedAlerts", async () => {
    const loadOverviewSpy = vi.spyOn(wb, "loadOverview");
    const getMorningSpy = vi.spyOn(wb, "getMorningReport");
    const loadMemorySpy = vi.spyOn(wb, "loadMemoryState");
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const ackAlert = vi.fn().mockResolvedValue({ ok: true });
    let currentAlerts: UnifiedAlertLike[] = [
      {
        id: "account:codex:acc-1",
        nodeId: "n1",
        source: "account",
        severity: "critical",
        title: "Codex 登录失效",
        summary: "windows-tasks 执行失败 2147942402",
        status: "active",
        fingerprint: "fp-v1",
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
        reopenCount: 0,
        payload: { agent: "codex", email: "user@example.com", state: "needsLogin" },
      },
    ];
    const alertsToInbox = (nodeId: string, alerts: UnifiedAlertLike[]): P.InboxResponse => ({
      revision: `rev-${nodeId}-${alerts.length}`,
      generatedAt: nowIso,
      nodeId,
      sourceErrors: [],
      counts: {
        total: alerts.filter((a) => a.status === "active").length,
        blocked: alerts.filter((a) => a.status === "active" && a.severity === "critical").length,
        decisions: alerts.filter((a) => a.status === "active" && a.severity !== "critical").length,
        reminders: 0,
        critical: alerts.filter((a) => a.status === "active" && a.severity === "critical").length,
        warn: alerts.filter((a) => a.status === "active" && a.severity === "warn").length,
        info: alerts.filter((a) => a.status === "active" && a.severity === "info").length,
      },
      items: alerts
        .filter((a) => a.status === "active")
        .map((a) => ({
          id: `alert:${a.id}`,
          group: a.severity === "critical" ? "blocked" : "decisions",
          sourceKind: "unified_alert",
          sourceLabel: a.source === "account" ? "账号" : "运维",
          severity: a.severity,
          title: a.title,
          summary: a.summary,
          nodeId,
          alertId: a.id,
          timestamp: a.lastSeenAt,
          payload: { kind: "unified_alert", alert: a as never },
        })),
    });
    const getInbox = vi.fn(async () => alertsToInbox("n1", currentAlerts));
    const gatewayAccountLogin = vi.fn().mockResolvedValue({ sessionId: "s-relogin", state: "running", url: "https://auth.openai.com/login" });
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      getInbox,
      ackAlert,
      snoozeAlert: vi.fn().mockResolvedValue({ ok: true }),
      opsMonitors: vi.fn().mockResolvedValue({ summary: {} }),
      gatewayAccountLogin,
    } as never);

    await renderEl(h(UnifiedInboxPane, { nodeId: "n1", onNavigate: vi.fn() }));
    await vi.waitFor(() => expect(document.querySelector('[data-testid="unified-alert-detail"]')).toBeTruthy());

    // 4a. When supportsUnifiedAlerts is true, legacy overview/morning/memory are NOT fetched
    expect(loadOverviewSpy).not.toHaveBeenCalled();
    expect(getMorningSpy).not.toHaveBeenCalled();
    expect(loadMemorySpy).not.toHaveBeenCalled();

    // 4b. No 1000ms gavel clock interval started when there are no pending gavels
    const interval1sCalls = setIntervalSpy.mock.calls.filter((c) => c[1] === 1000);
    expect(interval1sCalls).toHaveLength(0);

    // 4c. Localized tags, HRESULT, windows-tasks, deduped summary, and 1-step 重新登录 button
    const detail = document.querySelector('[data-testid="unified-alert-detail"]')!;
    expect(detail.textContent).toContain("账号");
    expect(detail.textContent).toContain("待处理");
    expect(detail.textContent).not.toContain("active");
    expect(document.body.textContent).toContain("Windows 本机");
    expect(document.body.textContent).toContain("找不到指定文件或可执行路径");
    // Summary appears once in DetailFrame header, NOT duplicated inside UnifiedAlertDetail card
    expect(detail.textContent).not.toContain("找不到指定文件或可执行路径");

    await clickBtn("重新登录", detail);
    expect(gatewayAccountLogin).toHaveBeenCalledWith({ agent: "codex", email: "user@example.com" });

    // 4d. Acking an alert does NOT write Number.MAX_SAFE_INTEGER to localStorage, and reopened alert immediately returns
    await clickBtn("知道了");
    expect(ackAlert).toHaveBeenCalledWith("account:codex:acc-1");
    expect(localStorage.getItem("syn-ui:todo-snoozed:v1")).toBeNull();

    currentAlerts = [
      {
        ...currentAlerts[0],
        status: "active",
        fingerprint: "fp-v2",
        reopenedAt: "2026-12-07T07:00:00.000Z",
        reopenCount: 1,
      },
    ];
    clearResourceStore();
    await act(async () => {
      wb.useWorkbench.setState((s) => ({ alertsVersion: s.alertsVersion + 1 }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.querySelector('[data-testid="unified-alert-detail"]')).toBeTruthy();

    // 4e. p0Summary counts active critical & renewal unifiedAlerts from /api/inbox
    const p0 = summarizeP0BlockersMultiNode({
      primaryNodeId: "n1",
      nodes: [{ config: localConfig, status: "online", snapshot: makeSnapshot() }],
      slicesByNode: {
        n1: {
          inbox: {
            revision: "rev-p0",
            generatedAt: nowIso,
            nodeId: "n1",
            counts: { total: 2, blocked: 1, decisions: 1, reminders: 0, critical: 2, warn: 0, info: 0 },
            sourceErrors: [],
            items: [
              {
                id: "unified:n1:ops:disk",
                group: "blocked",
                sourceKind: "unified_alert",
                sourceLabel: "运维",
                severity: "critical",
                title: "磁盘满",
                summary: "98%",
                nodeId: "n1",
                alertId: "ops:disk",
                status: "active",
                payload: {
                  kind: "unified_alert",
                  alert: { id: "ops:disk", nodeId: "n1", source: "ops", severity: "critical", title: "磁盘满", summary: "98%", status: "active", fingerprint: "d1", firstSeenAt: nowIso, lastSeenAt: nowIso, reopenCount: 0 },
                },
              },
              {
                id: "unified:n1:renewal:r1",
                group: "decisions",
                sourceKind: "unified_alert",
                sourceLabel: "续费",
                severity: "critical",
                title: "域名到期",
                summary: "明天",
                nodeId: "n1",
                alertId: "renewal:r1",
                status: "active",
                payload: {
                  kind: "unified_alert",
                  alert: { id: "renewal:r1", nodeId: "n1", source: "renewal", severity: "critical", title: "域名到期", summary: "明天", status: "active", fingerprint: "r1", firstSeenAt: nowIso, lastSeenAt: nowIso, reopenCount: 0 },
                },
              },
            ],
          },
        },
      },
    });
    expect(p0.total).toBe(2);
    expect(p0.redRenewals).toBe(1);
    expect(p0.unifiedAlerts).toBe(1);
  });

  it("5. UsageView & UsageCharts & AccountManagerPanel keep AGY % consistent, show stale age, filter bottom anomalies, link scope toggle, fix 0-usage Y axis & tooltip, and use Portal 更多 menu", async () => {
    const agyQuotaSource: P.QuotaSource = {
      id: "agy",
      name: "AGY",
      kind: "agent",
      health: "partial",
      remainingPct: 68,
      primaryRemainingPct: 78,
      readAt: nowIso,
      stale: true,
      pools: [{ id: "7d", label: "Monthly Claude/GPT", remainingPct: 68, resetsAt: "2026-12-10T00:00:00.000Z" }],
      accounts: [{ id: "a1", label: "a1@example.com", state: "ready", available: true, windows: [] }],
    };
    const codexCooldownSource = {
      id: "codex",
      name: "Codex",
      kind: "agent",
      health: "cooldown",
      remainingPct: 50,
      readAt: nowIso,
      pools: [{ id: "30d", label: "Monthly Quota", remainingPct: 40, resetsAt: null }],
      accounts: [{ id: "c1", label: "c1@example.com", state: "cooldown", available: true, windows: [] }],
    } as unknown as P.QuotaSource;
    const claudeDisabledAcc = {
      agent: "claude",
      email: "team@company.test",
      alias: "团队号",
      preferred: false,
      poolRemoved: true,
      canManage: false,
    };
    const agyAcc = {
      agent: "antigravity",
      email: "user1@example.com",
      alias: "主号 · user1@example.com",
      preferred: true,
      poolRemoved: false,
      canManage: true,
    };

    const zeroSeries = [
      { key: "2026-12-06", label: "12-06", totalUsd: 0, totalTokens: 0, agyUsd: 0, agyTokens: 0, claudeUsd: 0, claudeTokens: 0, codexUsd: 0, codexTokens: 0, lennyUsd: 0, lennyTokens: 0 },
      { key: "2026-12-07", label: "12-07", totalUsd: 0, totalTokens: 0, agyUsd: 0, agyTokens: 0, claudeUsd: 0, claudeTokens: 0, codexUsd: 0, codexTokens: 0, lennyUsd: 0, lennyTokens: 0 },
    ];
    vi.spyOn(RemoteKernelClient.prototype, "gatewayQuotas").mockResolvedValue({
      machine,
      at: nowIso,
      sources: [agyQuotaSource, codexCooldownSource],
      error: null,
    });
    vi.spyOn(RemoteKernelClient.prototype, "gatewayStatus").mockResolvedValue({ machine, updatedAt: nowIso } as never);
    vi.spyOn(RemoteKernelClient.prototype, "usage").mockResolvedValue({
      machine,
      range: "7d",
      generatedAt: nowIso,
      pricingNote: "",
      overview: {
        totals: { totalTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheSavingsUsd: 0, estimatedUsd: 0, conversations: 0 },
        providers: [],
        series: zeroSeries,
        byModel: [],
        byDate: [],
      },
      projects: [
        {
          machineId: "n1",
          machineLabel: "主力 Mac",
          projectId: "p1",
          name: "核心项目 Alpha",
          sparkline: [],
          detail: { totals: { totalTokens: 1200, cachedInputTokens: 0, uncachedInputTokens: 1000, cacheCreationTokens: 0, outputTokens: 200, reasoningTokens: 0, cacheSavingsUsd: 0, estimatedUsd: 1.5, conversations: 2 }, providers: [], series: [], byModel: [], byDate: [] },
        },
      ],
      scanMeta: { partial: false, filesScanned: 0, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 1 },
      ledger: { totalTurns: 0, measuredTurns: 0, unknownTurns: 0, estimatedUsd: 0, recentTurns: [] },
    } as never);
    vi.spyOn(RemoteKernelClient.prototype, "getRenewals").mockResolvedValue({ items: [] } as never);
    vi.spyOn(RemoteKernelClient.prototype, "gatewayAccounts").mockResolvedValue({ accounts: [agyAcc, claudeDisabledAcc], error: null } as never);
    vi.spyOn(RemoteKernelClient.prototype, "gatewayRouting").mockRejectedValue(new Error("routing offline"));

    await renderEl(h(UsageView));
    await vi.waitFor(() => expect(document.querySelector('[data-testid="usage-slim-quota-item"][data-source="agy"]')).toBeTruthy());

    // 5a. Top AGY pool percentage matches primaryRemainingPct (78%), shows 额度读于 on stale, localizes Monthly -> 月度, excludes cooldown/partial/stale from anomalies
    const agyItem = document.querySelector('[data-testid="usage-slim-quota-item"][data-source="agy"]')!;
    expect(agyItem.textContent).toContain("78%");
    expect(agyItem.textContent).toContain("读于");
    const codexItem = document.querySelector('[data-testid="usage-slim-quota-item"][data-source="codex"]')!;
    expect(codexItem.textContent).toContain("月度");
    expect(document.querySelector('[data-testid="usage-slim-anomalies"]')).toBeNull();

    // 5b. Clicking 按项目 updates visible middle section
    await clickBtn("按项目");
    expect(document.querySelector('[data-testid="usage-rank-projects"]')?.textContent).toContain("核心项目 Alpha");
    await clickBtn("全部项目", document.querySelector('[data-testid="usage-linked-ranking"]')!);
    expect(document.querySelector('[data-testid="usage-slim-projects-summary"]')?.textContent).toContain("核心项目 Alpha");

    // 5c. UsageCharts 0-usage Y axis renders single $0.00 tick & rightmost hover tooltip flips left
    await renderEl(h(StackedUsageChart, { data: zeroSeries, metric: "usd" }));
    const yTickTexts = [...document.querySelectorAll("svg text")].map((t) => t.textContent).filter((t) => t === "$0.00");
    expect(yTickTexts).toHaveLength(1);
    const hitRect = document.querySelectorAll('rect[fill="transparent"]')[1];
    await act(async () => {
      hitRect.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(document.querySelector('[role="tooltip"]')?.className).toContain("left-2");

    // 5d. AccountManagerPanel: routing failure error banner + retry, Portal 更多 menu, offline PluginStatusCard
    clearResourceStore();
    await renderEl(h(AccountManagerPanel, { nodeId: "n1", sources: [{ id: "agy", name: "AGY" }], showDiagnostics: true }));
    expect(document.querySelector('[data-testid="routing-load-error"]')).toBeTruthy();

    // Portal 更多 menu opens in document.body and closes on Escape
    await clickBtn("更多");
    const popover = document.body.querySelector('[data-testid="account-more-popover"]');
    expect(popover).toBeTruthy();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.body.querySelector('[data-testid="account-more-popover"]')).toBeNull();

    // PluginStatusCard offline state does not stay stuck loading
    await renderEl(h(PluginStatusCard, { nodeId: "n1", online: false, revision: 0 }));
    expect(document.body.textContent).toContain("机器离线");
    expect(document.body.textContent).not.toContain("正在读取插件状态");
  });

  it("6. Resource & settings polish: RenewalsView humanizes Zod/hides [gw:...], McpPanel puts action inside EmptyState, SettingsView jumps to MCP & labels 诊断与高级, zero confirm dialogs", async () => {
    // 6a. RenewalsView: humanized Zod error, stripped [gw:...], zero confirm delete
    vi.spyOn(wb, "getRenewals").mockResolvedValue({
      initialized: true,
      docPath: "续费与成本台账.md",
      updatedAt: nowIso,
      summary: { monthlyFixedCny: 0, monthlyFixedUsd: 10, activeCreditUsd: 0, activeCreditCny: 0, redCount: 0, yellowCount: 0, greenCount: 1, missingP0Count: 0, totalCount: 1 },
      redAlerts: [],
      yellowWindow: [],
      greenAudit: [],
      parseAnomalies: [{ line: 9, raw: "| x |", reason: "Invalid option: expected one of ...", hint: "请修改" }],
      items: [
        { id: "rn-1", category: "AI订阅额度", name: "Pro 订阅", purpose: "开发", cycle: "月付", costRaw: "USD 10", nextDueDate: "2027-01-01", method: "自动续费", risk: "P1", notes: "[gw:codex:u1] 团队账号", alertLevel: "green", daysUntil: 25, missingDate: false, lowBalance: false, canQuickRenew: true },
      ],
    } as never);
    const delRenewal = vi.spyOn(wb, "deleteRenewal").mockResolvedValue({ items: [] } as never);
    await renderEl(h(RenewalsView));
    expect(document.body.textContent).toContain("字段取值不在可选范围内");
    expect(document.body.textContent).not.toContain("Invalid option");
    expect(document.body.textContent).not.toContain("[gw:codex:u1]");
    await clickBtn("删除");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(delRenewal).toHaveBeenCalledWith("n1", "rn-1");

    // 6b. McpPanel empty state places 新增连接 inside EmptyState card
    vi.spyOn(RemoteKernelClient.prototype, "listMcpConnectionRecords").mockResolvedValue([]);
    vi.spyOn(RemoteKernelClient.prototype, "getMcpHubUrl").mockResolvedValue({ url: null } as never);
    await renderEl(h(McpPanel, { nodeId: "n1" }));
    await vi.waitFor(() =>
      expect([...document.querySelectorAll("button")].filter((b) => b.textContent?.includes("添加 MCP"))).toHaveLength(1),
    );

    // 6c. WorkflowsView（R1-B02 改为只读汇聚，无页面内删除/编辑/新建按钮）, ToolboxView & MachineModal remove have zero confirm modals
    vi.spyOn(wb, "getWorkflows").mockResolvedValue({ docPath: "工作流/", items: [{ id: "wf-1", title: "测试流程", source: "", body: "1. 步骤", scope: "global", readonly: false }] } as never);
    const delWf = vi.spyOn(wb, "deleteWorkflow").mockResolvedValue({ items: [] } as never);
    await renderEl(h(WorkflowsView, { onNewChat: vi.fn() }));
    expect([...document.querySelectorAll("button")].some((b) => ["新建工作流", "编辑", "删除"].includes(b.textContent?.trim() ?? ""))).toBe(false);
    expect(delWf).not.toHaveBeenCalled();

    wb.useWorkbench.setState({
      nodes: {
        n1: { config: localConfig, status: "online", snapshot: makeSnapshot({ tools: [{ toolId: "t1", name: "svc", kind: "daemon", status: "running", cwd: "/tmp", command: "node a.js", purpose: "", createdAt: nowIso, updatedAt: nowIso }] as never }) },
        "mac-remote": { config: remoteConfig, status: "offline" },
      },
    });
    const stopTool = vi.spyOn(wb, "stopTool").mockResolvedValue(undefined as never);
    const delTool = vi.spyOn(wb, "deleteTool").mockResolvedValue(undefined as never);
    await renderEl(h(ToolboxView, { openChat: vi.fn() }));
    await clickBtn("停止");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(stopTool).toHaveBeenCalledWith("n1", "t1");
    const moreToolBtn = document.querySelector<HTMLButtonElement>('button[aria-label="更多工具操作"]')!;
    expect(moreToolBtn).toBeDefined();
    await act(async () => { moreToolBtn.click(); });
    await clickBtn("删除工具");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(delTool).toHaveBeenCalledWith("n1", "t1");

    const removeNode = vi.spyOn(wb, "removeNode").mockResolvedValue(undefined as never);
    await renderEl(h(MachineModal, { kind: "machine", close: vi.fn() }));
    await clickBtn("移除");
    expect(removeNode).toHaveBeenCalledWith("mac-remote");

    // 6d. SettingsView uses 诊断与高级 and exposes the 5 clean sections without internal migration chatter
    const openMcp = vi.fn();
    await renderEl(h(SettingsView, { machines: vi.fn(), gateway: vi.fn(), trash: vi.fn(), openMcp }));
    expect(document.body.textContent).toContain("诊断与高级");
    expect(document.body.textContent).not.toContain("诊断与验收");
    expect(document.body.textContent).not.toContain("已收敛为 5 项");
    expect(document.body.textContent).toContain("通用与外观");
    expect(document.body.textContent).toContain("快捷键与唤起");
  });

  it("7. MF-1 BotEditorForm preserves & submits effort; SF-1/Defect 3 UnifiedInboxPane safeLoginUrl & dedup", async () => {
    // 7a. MF-1: BotEditorForm preserves effort on edit and submits effort on create
    const snap = makeSnapshot({
      entries: [
        {
          id: "agy",
          label: "AGY",
          command: "agy",
          installed: true,
          defaultModelId: "claude-opus-4-6",
          models: [{ modelId: "claude-opus-4-6", name: "Claude Opus 4.6", efforts: ["low", "medium", "high"] }],
          capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
        },
      ],
      bots: [
        {
          botId: "b-edit",
          name: "高档位助手",
          mode: "persistent",
          entryId: "agy",
          modelId: "claude-opus-4-6",
          effort: "high",
          allowedCommands: [],
          recipeFile: "b-edit.md",
          status: "idle",
          maxNativeCompacts: 1,
          compactTriggerRatio: 0.75,
          postCompactRolloverRatio: 0.85,
          fallbackRolloverRatio: 0.9,
          nativeCompactCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
    });
    wb.useWorkbench.setState({ nodes: { n1: { config: localConfig, status: "online", snapshot: snap } } });
    vi.spyOn(wb, "getBotRecipe").mockResolvedValue({ bot: snap.bots[0] as never, content: "# 配方", handoffContent: null } as never);
    const updateBotSpy = vi.spyOn(wb, "updateBot").mockResolvedValue(snap.bots[0] as never);
    const createBotSpy = vi.spyOn(wb, "createBot").mockResolvedValue({ ...snap.bots[0], botId: "b-new" } as never);

    await renderEl(h(BotEditorForm, { editor: { kind: "bot", nodeId: "n1", bot: snap.bots[0] }, close: vi.fn() }));
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>('input[name="effort"]')?.value).toBe("high"));
    const editForm = document.querySelector("form")!;
    await act(async () => {
      editForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(updateBotSpy).toHaveBeenCalledWith("n1", "b-edit", expect.objectContaining({ effort: "high", modelId: "claude-opus-4-6" })));

    await renderEl(h(BotEditorForm, { editor: { kind: "bot", nodeId: "n1" }, close: vi.fn() }));
    const nameInput = document.querySelector<HTMLInputElement>('input[name="name"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(nameInput, "新助手");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const triggerBtn = document.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')!;
    await act(async () => triggerBtn.click());
    const mediumRadio = [...document.querySelectorAll('[role="radio"]')].find((el) => el.textContent?.includes("中")) as HTMLElement;
    await act(async () => mediumRadio.click());
    expect(document.querySelector<HTMLInputElement>('input[name="effort"]')?.value).toBe("medium");
    await act(async () => {
      document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(createBotSpy).toHaveBeenCalledWith("n1", expect.objectContaining({ name: "新助手", effort: "medium" })));

    // 7c. SF-1 & Defect 3: UnifiedInboxPane blocks unsafe login URL, waits on oauthRelayWait to reload, dedups summary===title, and uses Windows 本机
    const openExternalSpy = vi.fn().mockResolvedValue(undefined);
    const windowOpenSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const relayWaitPromise = Promise.resolve({ ok: true, status: 200 });
    const reloadSpy = vi.fn();
    window.synDesktop = {
      openExternal: openExternalSpy,
      oauthRelayStart: async () => ({ relayId: "r-1", callbackUrl: "http://127.0.0.1:9999/cb" }),
      oauthRelayBind: async () => ({ ok: true as const, callbackUrl: "http://127.0.0.1:9999/cb" }),
      oauthRelayWait: async () => relayWaitPromise,
      oauthRelayCancel: async () => ({ ok: true as const }),
    } as unknown as typeof window.synDesktop;
    wb.useWorkbench.setState({ nodes: { "mac-remote": { config: remoteConfig, status: "online", snapshot: makeSnapshot() } } });

    let nextLoginUrl = "javascript:alert(1)";
    const alertsPayload = [
      {
        id: "account:codex:u1",
        nodeId: "mac-remote",
        source: "account",
        severity: "critical",
        title: "codex 账号需要重新登录",
        summary: "令牌已失效",
        status: "active",
        fingerprint: "fp-acc-1",
        reopenCount: 0,
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
        payload: { agent: "codex", email: "u1@example.com" },
      },
      {
        id: "ops:dup",
        nodeId: "mac-remote",
        source: "ops",
        severity: "warn",
        title: "windows-tasks 定时任务 NetworkHelperV1 异常",
        summary: "windows-tasks 定时任务 NetworkHelperV1 异常",
        status: "active",
        fingerprint: "fp-ops-1",
        reopenCount: 0,
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
      },
    ];
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      getInbox: async (): Promise<P.InboxResponse> => ({
        revision: "rev-mac-remote",
        generatedAt: nowIso,
        nodeId: "mac-remote",
        sourceErrors: [],
        counts: { total: 2, blocked: 1, decisions: 1, reminders: 0, critical: 1, warn: 1, info: 0 },
        items: alertsPayload.map((a) => ({
          id: `alert:${a.id}`,
          group: a.severity === "critical" ? "blocked" : "decisions",
          sourceKind: "unified_alert",
          sourceLabel: a.source === "account" ? "账号" : "运维",
          severity: a.severity as P.InboxSeverity,
          title: a.title,
          summary: a.summary,
          nodeId: "mac-remote",
          alertId: a.id,
          timestamp: a.lastSeenAt,
          payload: { kind: "unified_alert", alert: a as never },
        })),
      }),
      opsMonitors: async () => ({ summary: {} }),
      gatewayAccountLogin: async () => ({ sessionId: "sess-1", url: nextLoginUrl }),
    } as never);

    await renderEl(
      h(UnifiedInboxPane, {
        nodeId: "mac-remote",
        nodes: [{ config: remoteConfig, status: "online", snapshot: makeSnapshot() }] as never,
        onReload: reloadSpy,
      }),
    );

    await vi.waitFor(() => expect(document.querySelector('[data-inbox-row*="ops:dup"]')).toBeTruthy());
    const dupRow = document.querySelector('[data-inbox-row*="ops:dup"]')!;
    expect(dupRow.textContent).toContain("Windows 本机 定时任务 NetworkHelperV1 异常");
    expect(dupRow.textContent).not.toContain("Windows 定时任务 定时任务");
    // Title appears once in row (summary === title is suppressed)
    expect(dupRow.textContent!.split("Windows 本机 定时任务 NetworkHelperV1 异常").length - 1).toBe(1);

    // Unsafe URL is blocked by safeLoginUrl
    const alertDetail = document.querySelector('[data-testid="unified-alert-detail"]')!;
    await clickBtn("重新登录", alertDetail);
    await vi.waitFor(() => expect(document.body.textContent).toContain("授权链接未通过安全校验"));
    expect(openExternalSpy).not.toHaveBeenCalled();
    expect(windowOpenSpy).not.toHaveBeenCalled();

    // Official URL passes safeLoginUrl and oauthRelayWait triggers reload
    nextLoginUrl = "https://auth.openai.com/oauth/authorize?client_id=test";
    await clickBtn("重新登录", alertDetail);
    await vi.waitFor(() => expect(openExternalSpy).toHaveBeenCalledWith(nextLoginUrl));
    await vi.waitFor(() => expect(reloadSpy).toHaveBeenCalled());
  });
});
