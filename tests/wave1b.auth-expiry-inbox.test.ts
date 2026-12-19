// @vitest-environment happy-dom
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { McpHub } from "../src/account-gateway/mcpHub";
import { McpVault } from "../src/account-gateway/mcpVault";
import type { Entry } from "../src/kernel/acpEntries";
import { createCliAuthWatcher, reportCliAuthExpiredSignal } from "../src/kernel/agent/cliAuthWatch";
import { setOmpDefault } from "../src/kernel/agent/officialAccountCli";
import { EventBus } from "../src/kernel/eventBus";
import { FeishuEvents } from "../src/kernel/feishuEvents";
import { updateOpsConfigWithSnapshot } from "../src/kernel/modules/settingsMcp";
import { NotificationOutbox } from "../src/kernel/notificationOutbox";
import { startKernel } from "../src/kernel/server";
import { TodoInboxView, UnifiedInboxPane } from "../src/renderer/features/todo/UnifiedInboxPane";
import { cancelAllMcpReloginFlows, startMcpReloginFlow } from "../src/renderer/store/mcpOAuthFlow";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import * as wb from "../src/renderer/store/workbenchStore";
import type * as P from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { ensureTestStorage } from "./testStorage";

function makeTempDir(prefix = "wave1b-auth-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  const happy = (window as unknown as { happyDOM?: { settings: { fetch: { disableSameOriginPolicy: boolean } } } }).happyDOM;
  if (happy) happy.settings.fetch.disableSameOriginPolicy = true;
  ensureTestStorage();
  localStorage.clear();
  clearResourceStore();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
  cancelAllMcpReloginFlows();
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  if (host) {
    host.remove();
    host = null;
  }
  document.body.replaceChildren();
  clearResourceStore();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function flushUi() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function mountDom(element: ReturnType<typeof h>) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  return act(async () => {
    root!.render(element);
  });
}

describe("Wave 1B: MCP OAuth & Direct CLI Login Expiry -> Syn Todo Inbox Only (Zero Feishu Spam)", () => {
  it("1. MCP OAuth: alerts only for previously-authorized expired OAuth services, ignores never-logged-in services, preserves alert on gateway timeout, and auto-resolves on reauth with 0 Feishu pushes", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    vi.stubEnv("SYN_V2_DISABLE_AUTO_PROBE", "1");
    const dataDir = makeTempDir("wave1b-mcp-data-");
    const kbDir = makeTempDir("wave1b-mcp-kb-");

    // Configure Feishu webhook as enabled so any accidental Feishu push would be caught
    updateOpsConfigWithSnapshot(dataDir, {
      feishuWebhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/wave1b-no-spam-hook",
      feishuEnabled: true,
    });

    let mcpConnections: P.GatewayMcpConnection[] = [
      {
        id: "notion",
        name: "Notion",
        transport: "http",
        enabled: true,
        authType: "oauth",
        status: "needs_auth",
        detail: "需要授权",
        hadAuthHistory: false,
        authExpired: false,
      },
      {
        id: "figma",
        name: "Figma",
        transport: "http",
        enabled: true,
        authType: "oauth",
        status: "needs_auth",
        detail: "需要授权",
      },
      {
        id: "linear",
        name: "Linear",
        transport: "http",
        enabled: true,
        authType: "oauth",
        status: "needs_auth",
        detail: "需要授权",
        lastError: "invalid_grant: refresh token expired",
        hadAuthHistory: true,
        authExpired: true,
      },
      {
        id: "disabled-svc",
        name: "DisabledSvc",
        transport: "http",
        enabled: false,
        authType: "oauth",
        status: "disabled",
        hadAuthHistory: true,
        authExpired: true,
      },
    ];
    let simulateHang = false;

    const kernel = await startKernel({
      port: 0,
      dataDir,
      kbDir,
      host: "127.0.0.1",
      authToken: "wave1b-test-token",
      disableAutoMagpie: true,
      entries: [],
      gatewayService: {
        getQuotas: async () => ({
          at: new Date().toISOString(),
          machine: { machineId: "node-local", displayName: "本机", osKind: "linux", hostname: "node-local" },
          sources: [],
        }),
        getRouting: async () => ({ strategy: "order", mcpConnections: [] } as never),
        setRoutingStrategy: async () => ({} as never),
        setAccountOrder: async () => ({} as never),
        updateModels: async () => ({} as never),
        listMcpConnections: async () => {
          if (simulateHang) {
            await new Promise((resolve) => setTimeout(resolve, 2500));
          }
          return mcpConnections;
        },
      },
    });
    onTestFinished(async () => {
      await kernel.dispose();
    });

    const client = new RemoteKernelClient(kernel.baseUrl, { token: "wave1b-test-token" });
    const inbox1 = await client.getInbox();

    // Only `linear` (which had auth history and expired) appears in /api/inbox
    const mcpItems = inbox1.items.filter(
      (i) => i.sourceKind === "unified_alert" && (i.payload?.alert as { source?: string } | undefined)?.source === "mcp_auth",
    );
    expect(mcpItems).toHaveLength(1);
    expect(mcpItems[0]).toMatchObject({
      group: "blocked",
      sourceKind: "unified_alert",
      sourceLabel: "MCP 授权",
      severity: "critical",
      title: "MCP 服务「Linear」授权已过期",
      alertId: "mcp_auth:linear",
      sharedScope: false,
    });
    expect(mcpItems[0]?.payload).toMatchObject({
      sharedScope: false,
      alert: {
        id: "mcp_auth:linear",
        source: "mcp_auth",
        status: "active",
        payload: {
          kind: "mcp_auth",
          serviceId: "linear",
          serviceName: "Linear",
        },
      },
    });

    // Never-logged-in `notion` & `figma` and disabled `disabled-svc` MUST NOT false-alarm
    expect(inbox1.items.some((i) => i.title.includes("Notion"))).toBe(false);
    expect(inbox1.items.some((i) => i.title.includes("Figma"))).toBe(false);
    expect(inbox1.items.some((i) => i.title.includes("DisabledSvc"))).toBe(false);

    // Gateway temporary hang (>1200ms) records sourceError without falsely resolving `mcp_auth:linear`
    simulateHang = true;
    const inboxDuringOutage = await client.getInbox();
    expect(inboxDuringOutage.sourceErrors.some((e) => e.source === "mcp_auth")).toBe(true);
    expect(inboxDuringOutage.items.some((i) => i.alertId === "mcp_auth:linear")).toBe(true);
    simulateHang = false;

    // Re-authorization completes -> status returns to `connected` -> alert automatically resolves!
    mcpConnections = mcpConnections.map((c) =>
      c.id === "linear"
        ? {
            ...c,
            status: "connected",
            authenticated: true,
            authExpired: false,
            hadAuthHistory: true,
            detail: "已连接",
            lastError: undefined,
          }
        : c,
    );
    const inboxAfterReauth = await client.getInbox();
    expect(inboxAfterReauth.items.some((i) => i.alertId === "mcp_auth:linear")).toBe(false);
    const alertsAfterReauth = await client.getAlerts();
    expect(alertsAfterReauth.alerts.find((a) => a.id === "mcp_auth:linear")).toBeUndefined();

    // Verify strictly 0 Feishu deliveries queued in NotificationOutbox
    const outbox = new NotificationOutbox(dataDir);
    const deliveries = outbox.replay({ afterCursor: 0, limit: 100 });
    expect(deliveries.entries.filter((e) => /MCP|Linear|授权/.test(`${e.title} ${e.body}`))).toHaveLength(0);
  });

  it("2. Direct CLI claude / opencode / omp: honors stopped flag, ignores timeouts & free/unconfigured state, and alerts only on genuine auth expiry", async () => {
    const dir = makeTempDir("wave1b-cli-watch-");
    const homeDir = makeTempDir("wave1b-cli-home-");
    const emittedEvents: P.WsEventPayload[] = [];
    const bus = new EventBus((frame) => {
      emittedEvents.push(frame.event);
    });

    let claudeStopped = true;
    let claudeProbeCalls = 0;
    let claudeProbeImpl: () => Promise<P.ClaudeStatus> = async () => ({
      installed: true,
      binaryPath: "/usr/local/bin/claude",
      loggedIn: false,
      mode: "structured",
    });

    let openCodeMode: "free_empty" | "valid_oauth" | "timeout" | "expired_oauth" = "free_empty";
    let ompMode: "ok" | "timeout" | "expired_401" = "ok";

    const catalog = new Map<string, Entry>([
      [
        "claude",
        {
          id: "claude",
          label: "Claude",
          command: "/usr/local/bin/claude",
          installed: true,
          capabilities: { nativeCompact: true, mcp: true, loadSession: true, cancel: true },
          models: [],
        },
      ],
      [
        "opencode",
        {
          id: "opencode",
          label: "OpenCode",
          command: "/usr/local/bin/opencode",
          installed: true,
          env: { HOME: homeDir },
          capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
          models: [],
        },
      ],
      [
        "omp",
        {
          id: "omp",
          label: "OMP",
          command: "/usr/local/bin/omp",
          installed: true,
          env: { HOME: homeDir },
          capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
          models: [],
        },
      ],
    ]);

    const watcher = createCliAuthWatcher({
      dir,
      nodeId: "node-local",
      bus,
      getCatalog: () => catalog,
      isClaudeOfficialStopped: () => claudeStopped,
      homeDir,
      env: { HOME: homeDir, PATH: "" },
      probeClaudeAuthFn: async () => {
        claudeProbeCalls++;
        return claudeProbeImpl();
      },
      execFileImpl: async (file, args) => {
        if (file.endsWith("opencode")) {
          if (openCodeMode === "timeout") {
            throw Object.assign(new Error("Command timed out"), { code: "ETIMEDOUT", killed: true });
          }
          if (openCodeMode === "free_empty") {
            return {
              stdout: JSON.stringify([
                {
                  id: "openrouter",
                  name: "OpenRouter",
                  connections: [{ type: "credential", id: "key_1", method: "key" }],
                },
              ]),
              stderr: "",
            };
          }
          if (openCodeMode === "valid_oauth") {
            return {
              stdout: JSON.stringify([
                {
                  id: "anthropic",
                  name: "Anthropic",
                  connections: [{ type: "credential", id: "oc_1", method: "oauth", status: "active" }],
                },
              ]),
              stderr: "",
            };
          }
          return {
            stdout: JSON.stringify([
              {
                id: "anthropic",
                name: "Anthropic",
                connections: [
                  {
                    type: "credential",
                    id: "oc_1",
                    method: "oauth",
                    status: "expired",
                    error: "invalid_grant",
                  },
                ],
              },
            ]),
            stderr: "",
          };
        }

        if (file.endsWith("omp") && args[0] === "usage" && args[1] === "accounts") {
          if (ompMode === "timeout") {
            throw Object.assign(new Error("OMP probe timed out"), { code: "ETIMEDOUT", killed: true });
          }
          if (ompMode === "ok") {
            return {
              stdout: JSON.stringify({ accounts: [{ provider: "google", identityKey: "acct-work-1" }] }),
              stderr: "",
            };
          }
          throw Object.assign(new Error("401 Unauthorized: invalid_grant token expired"), {
            stdout: "",
            stderr: "Error: 401 invalid_grant - session expired, please run omp login",
          });
        }
        return { stdout: "", stderr: "" };
      },
    });
    onTestFinished(() => watcher.dispose());

    // Before first probe: 0ms synchronous empty snapshot
    expect(watcher.getCachedCliAuthAlerts()).toEqual([]);

    // Case A: Claude stopped (`claudeOfficialStopped: true`), OpenCode free/API-key only, OMP no profiles yet -> 0 alerts, 0 claude probes!
    const snapA = await watcher.refreshNow();
    expect(snapA).toEqual([]);
    expect(claudeProbeCalls).toBe(0);
    // Even explicit signal is suppressed when Claude official subscription is stopped
    reportCliAuthExpiredSignal("claude", "401 login_expired", { dataDir: dir, triggerRecheck: false });
    expect(watcher.getCachedCliAuthAlerts()).toEqual([]);

    // Case B: Unstop Claude; never logged in yet (`loggedIn: false`, no history) -> 0 alerts!
    claudeStopped = false;
    expect(await watcher.refreshNow()).toEqual([]);
    expect(claudeProbeCalls).toBe(1);

    // Case C: Claude logs in (`loggedIn: true`), OpenCode has valid OAuth + auth.json, OMP creates profile `work` & binds account
    claudeProbeImpl = async () => ({
      installed: true,
      binaryPath: "/usr/local/bin/claude",
      loggedIn: true,
      mode: "structured",
    });
    const ocAuthFile = path.join(homeDir, ".local", "share", "opencode", "auth.json");
    fs.mkdirSync(path.dirname(ocAuthFile), { recursive: true });
    fs.writeFileSync(
      ocAuthFile,
      JSON.stringify({
        anthropic: { type: "oauth", access: "tok_ok", refresh: "ref_ok", expires: Date.now() + 3_600_000 },
      }),
    );
    openCodeMode = "valid_oauth";
    fs.mkdirSync(path.join(homeDir, ".omp", "profiles", "work", "agent"), { recursive: true });
    setOmpDefault(dir, "work");
    ompMode = "ok";

    expect(await watcher.refreshNow()).toEqual([]);

    // Case D: Network jitter / CLI subprocess timeouts on ALL 3 CLIs -> MUST NOT false-alarm!
    claudeProbeImpl = async () => ({
      installed: true,
      binaryPath: "/usr/local/bin/claude",
      loggedIn: false,
      error: "无法确认 Claude 官方 CLI 登录状态",
      mode: "structured",
    });
    openCodeMode = "timeout";
    ompMode = "timeout";
    expect(await watcher.refreshNow()).toEqual([]);

    // Case E: Genuine auth expiry on Claude, OpenCode OAuth, and OMP profile `work`!
    claudeProbeImpl = async () => ({
      installed: true,
      binaryPath: "/usr/local/bin/claude",
      loggedIn: false,
      error: null,
      mode: "structured",
    });
    fs.writeFileSync(
      ocAuthFile,
      JSON.stringify({
        anthropic: {
          type: "oauth",
          access: "tok_old",
          refresh: "",
          expires: Date.now() - 60_000,
          error: "invalid_grant",
        },
      }),
    );
    openCodeMode = "expired_oauth";
    ompMode = "expired_401";

    const alertsE = await watcher.refreshNow();
    expect(alertsE.map((a) => a.id).sort()).toEqual(["cli_auth:claude", "cli_auth:omp", "cli_auth:opencode"]);
    expect(alertsE.find((a) => a.id === "cli_auth:claude")?.payload).toMatchObject({
      kind: "cli_auth",
      entryId: "claude",
      loginCommand: "claude auth login",
    });
    expect(alertsE.find((a) => a.id === "cli_auth:opencode")?.payload).toMatchObject({
      kind: "cli_auth",
      entryId: "opencode",
      loginCommand: "opencode auth login",
    });
    expect(alertsE.find((a) => a.id === "cli_auth:omp")?.payload).toMatchObject({
      kind: "cli_auth",
      entryId: "omp",
      profile: "work",
      loginCommand: "omp --profile work login",
    });
    expect(emittedEvents.some((ev) => ev.type === "alerts-updated")).toBe(true);

    // Stopping Claude immediately hides `cli_auth:claude` in 0ms synchronous read!
    claudeStopped = true;
    expect(watcher.getCachedCliAuthAlerts().map((a) => a.id).sort()).toEqual(["cli_auth:omp", "cli_auth:opencode"]);
  });

  it("3. GET /api/inbox stays 0ms non-blocking while slow CLI probe runs in background, and sends 0 Feishu requests", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    vi.stubEnv("SYN_V2_DISABLE_AUTO_PROBE", "1");
    const dataDir = makeTempDir("wave1b-nonblock-data-");
    const kbDir = makeTempDir("wave1b-nonblock-kb-");

    const feishuCalls: string[] = [];
    const feishuFetch: typeof fetch = (async (url) => {
      feishuCalls.push(String(url));
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }) as typeof fetch;

    const outbox = new NotificationOutbox(dataDir);
    const feishuSvc = new FeishuEvents(dataDir, outbox, feishuFetch);
    feishuSvc.update({
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/wave1b-strict-zero",
      enabled: true,
      cooldownSec: 0,
    });

    const kernel = await startKernel({
      port: 0,
      dataDir,
      kbDir,
      host: "127.0.0.1",
      authToken: "wave1b-nonblock-token",
      disableAutoMagpie: true,
      entries: [],
      gatewayService: {
        getQuotas: async () => ({
          at: new Date().toISOString(),
          machine: { machineId: "node-fast", displayName: "主机 Fast", osKind: "linux", hostname: "node-fast" },
          sources: [],
        }),
        getRouting: async () => ({ strategy: "order", mcpConnections: [] } as never),
        setRoutingStrategy: async () => ({} as never),
        setAccountOrder: async () => ({} as never),
        updateModels: async () => ({} as never),
        listMcpConnections: async () => [],
      },
    });
    onTestFinished(async () => {
      await kernel.dispose();
    });

    // Launch a slow simulated CLI probe in parallel, and verify GET /api/inbox does NOT wait for it
    let releaseSlowProbe!: () => void;
    const slowWatcher = createCliAuthWatcher({
      dir: makeTempDir("wave1b-slow-probe-"),
      nodeId: "node-fast",
      detectClaudeBinaryFn: () => "/usr/local/bin/claude",
      detectOpenCodeBinaryFn: () => undefined,
      detectOmpBinaryFn: () => undefined,
      probeClaudeAuthFn: async () => {
        await new Promise<void>((resolve) => {
          releaseSlowProbe = resolve;
        });
        return { installed: true, binaryPath: "/usr/local/bin/claude", loggedIn: true, mode: "structured" };
      },
    });
    onTestFinished(() => slowWatcher.dispose());

    const backgroundRefresh = slowWatcher.refreshNow();
    const client = new RemoteKernelClient(kernel.baseUrl, { token: "wave1b-nonblock-token" });

    const t0 = performance.now();
    expect(slowWatcher.getCachedCliAuthAlerts()).toEqual([]);
    const fastReadElapsed = performance.now() - t0;
    expect(fastReadElapsed).toBeLessThan(5);

    // Report runtime CLI auth expiry signal into the running kernel's dataDir -> appears immediately in /api/inbox!
    reportCliAuthExpiredSignal("opencode", "401 invalid_grant: OpenCode OAuth refresh token expired", {
      dataDir,
      triggerRecheck: false,
    });
    reportCliAuthExpiredSignal("omp", "401 unauthorized: OMP profile session expired", {
      dataDir,
      profile: "team",
      triggerRecheck: false,
    });

    const tInbox0 = performance.now();
    const inbox = await client.getInbox();
    const inboxElapsedMs = performance.now() - tInbox0;
    // Fast non-blocking HTTP response while slowWatcher is still pending (never deadlocks on releaseSlowProbe)!
    expect(inboxElapsedMs).toBeLessThan(1000);
    releaseSlowProbe();
    await backgroundRefresh;

    const cliItems = inbox.items.filter(
      (i) => i.sourceKind === "unified_alert" && (i.payload?.alert as { source?: string } | undefined)?.source === "cli_auth",
    );
    expect(cliItems).toHaveLength(2);
    expect(cliItems.map((i) => i.alertId).sort()).toEqual(["cli_auth:omp", "cli_auth:opencode"]);
    expect(cliItems.every((i) => i.group === "blocked" && i.sourceLabel === "CLI 登录" && i.sharedScope === false)).toBe(
      true,
    );

    await feishuSvc.tick();
    expect(feishuCalls).toHaveLength(0);
  });

  it("4. Frontend InboxUnifiedAlertDetail: renders mcp_auth & cli_auth todo cards and triggers one-click MCP reauth (local + relay) and CLI terminal relogin", async () => {
    vi.useFakeTimers();
    const nodeId = "local";
    const projectId = "proj-1";
    const authUrl = "https://mcp.linear.example.com/oauth/authorize?client_id=syn_test&state=st_abc";

    const openExternal = vi.fn().mockResolvedValue(undefined);
    const oauthRelayStart = vi.fn().mockResolvedValue({
      relayId: "relay-1",
      callbackUrl: "http://127.0.0.1:43123/oauth/callback",
    });
    const oauthRelayBind = vi.fn().mockResolvedValue({
      ok: true as const,
      callbackUrl: "http://127.0.0.1:43123/oauth/callback",
    });
    const oauthRelayWait = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const oauthRelayCancel = vi.fn().mockResolvedValue({ ok: true as const });

    Object.defineProperty(window, "synDesktop", {
      configurable: true,
      writable: true,
      value: {
        openExternal,
        oauthRelayStart,
        oauthRelayBind,
        oauthRelayWait,
        oauthRelayCancel,
      },
    });

    const startMcpOAuth = vi.fn().mockResolvedValue({
      serviceId: "linear",
      authUrl,
      expiresAt: Date.now() + 60_000,
      state: "st_abc",
    });
    const getMcpOAuthStatus = vi
      .fn()
      .mockResolvedValueOnce({ id: "linear", authenticated: false, hasHeaders: false, hasEnv: false, pending: true })
      .mockResolvedValueOnce({ id: "linear", authenticated: true, hasHeaders: false, hasEnv: false, pending: false });
    const startClaudeLoginTerminal = vi.fn().mockResolvedValue({
      terminalId: "term-claude-1", projectId, cwd: "/tmp/proj", shell: "/bin/bash", title: "Claude Login",
      cols: 80, rows: 24, status: "running", createdAt: "2026-12-14T10:00:00.000Z", lastActivityAt: "2026-12-14T10:00:00.000Z",
    });

    vi.spyOn(wb, "governanceClient").mockReturnValue({
      startMcpOAuth, getMcpOAuthStatus, startClaudeLoginTerminal,
    } as unknown as ReturnType<typeof wb.governanceClient>);

    const createTerminalSpy = vi.spyOn(wb, "createTerminal").mockResolvedValue({
      terminalId: "term-cli-2", projectId, cwd: "/tmp/proj", shell: "/bin/bash", title: "Terminal",
      cols: 80, rows: 24, status: "running", createdAt: "2026-12-14T10:00:00.000Z", lastActivityAt: "2026-12-14T10:00:00.000Z",
    });
    const sendTerminalInputSpy = vi.spyOn(wb, "sendTerminalInput").mockResolvedValue({} as never);

    wb.useWorkbench.setState({
      nodes: {
        [nodeId]: {
          config: { nodeId, label: "主力本机", baseUrl: "http://127.0.0.1:4300", token: "tok", isLocal: true },
          status: "online",
          snapshot: {
            epoch: "e1", seq: 1,
            machine: { machineId: "m-local", hostname: "local", displayName: "主力本机", osKind: "linux" },
            entries: [],
            projects: [{
              projectId, name: "Demo", cwd: "/tmp/proj", machineId: "m-local", archived: false, isSystem: false,
              createdAt: "2026-12-14T10:00:00.000Z", updatedAt: "2026-12-14T10:00:00.000Z",
            }],
            threads: [], terminals: [], schedules: [], tools: [], bots: [],
            notifications: [], commands: [], pendingApprovals: [], touchedFilesByThread: {},
          },
        },
        remote: {
          config: { nodeId: "remote", label: "远端节点", baseUrl: "http://10.0.0.8:4300", token: "rtok", isLocal: false },
          status: "online",
        },
      } as never,
    });

    const nowTs = Date.parse("2026-12-14T12:00:00.000Z");
    const nowIso = "2026-12-14T12:00:00.000Z";
    const makeInbox = (alert: P.UnifiedAlertItem, sourceLabel: string): P.InboxResponse => ({
      revision: "inbox-0123456789abcdef",
      generatedAt: nowIso,
      nodeId,
      counts: { total: 1, blocked: 1, decisions: 0, reminders: 0, critical: 1, warn: 0, info: 0 },
      sourceErrors: [],
      items: [
        {
          id: `unified:${nodeId}:${alert.id}`,
          group: "blocked",
          sourceKind: "unified_alert",
          sourceLabel,
          severity: "critical",
          title: alert.title,
          summary: alert.summary,
          nodeId,
          timestamp: nowIso,
          alertId: alert.id,
          status: "active",
          sharedScope: false,
          payload: { kind: "unified_alert", alert, sharedScope: false },
        },
      ],
    });

    // (4a) Render MCP OAuth expired todo card inside TodoInboxView -> click "一键重新授权" & "前往 MCP 管理"
    const openedViews: string[] = [];
    const mcpAlert: P.UnifiedAlertItem = {
      id: "mcp_auth:linear",
      nodeId,
      source: "mcp_auth",
      severity: "critical",
      title: "MCP 服务「Linear」授权已过期",
      summary: "网页 OAuth 授权已失效，请点击一键重新授权。",
      status: "active",
      fingerprint: "fp-mcp-linear",
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      reopenCount: 0,
      payload: { kind: "mcp_auth", serviceId: "linear", serviceName: "Linear" },
    };

    await mountDom(
      h(TodoInboxView, {
        nodeId,
        now: nowTs,
        inbox: makeInbox(mcpAlert, "MCP 授权"),
        openView: (v) => openedViews.push(v),
      }),
    );
    await flushUi();

    const mcpReauthBtn = host!.querySelector<HTMLButtonElement>('[data-testid="alert-mcp-reauth-btn"]');
    const openMcpBtn = host!.querySelector<HTMLButtonElement>('[data-testid="alert-open-mcp-btn"]');
    expect(mcpReauthBtn?.textContent).toContain("一键重新授权");
    expect(openMcpBtn?.textContent).toContain("前往 MCP 管理");

    await act(async () => {
      openMcpBtn!.click();
    });
    expect(openedViews).toContain("mcp");

    await act(async () => {
      mcpReauthBtn!.click();
    });
    await flushUi();
    expect(startMcpOAuth).toHaveBeenCalledWith("linear", expect.any(AbortSignal));
    expect(openExternal).toHaveBeenCalledWith(authUrl);

    // Advance polling timer twice: pending -> authenticated
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(getMcpOAuthStatus).toHaveBeenCalledTimes(2);

    // Verify remote node OAuth relay via `startMcpReloginFlow("remote", "linear")`
    await act(async () => {
      await startMcpReloginFlow("remote", "linear");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(oauthRelayStart).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "mcp",
        completePath: "/api/mcp/gateway/oauth-complete",
        nodeBaseUrl: "http://10.0.0.8:4300",
      }),
    );
    expect(oauthRelayBind).toHaveBeenCalledWith(
      expect.objectContaining({
        relayId: "relay-1",
        completePath: "/api/mcp/gateway/oauth-complete",
        expectedState: "st_abc",
      }),
    );

    // (4b) Render Claude CLI expired todo card -> click "启动终端重登" (local + remote fallback)
    const claudeAlert: P.UnifiedAlertItem = {
      id: "cli_auth:claude",
      nodeId,
      source: "cli_auth",
      severity: "critical",
      title: "Claude CLI 登录已过期",
      summary: "Claude 官方 CLI 登录凭证已失效，请重新登录。",
      status: "active",
      fingerprint: "fp-cli-claude",
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      reopenCount: 0,
      payload: { kind: "cli_auth", entryId: "claude", cliName: "Claude CLI", loginCommand: "claude auth login" },
    };

    await act(async () => {
      root!.render(
        h(UnifiedInboxPane, {
          nodeId,
          now: nowTs,
          inbox: makeInbox(claudeAlert, "CLI 登录"),
        }),
      );
    });
    await flushUi();

    const claudeBtn = host!.querySelector<HTMLButtonElement>('[data-testid="alert-cli-relogin-btn"]');
    expect(claudeBtn?.textContent).toContain("启动终端重登");
    await act(async () => {
      claudeBtn!.click();
    });
    await flushUi();
    expect(startClaudeLoginTerminal).toHaveBeenCalledWith({ projectId });
    expect(wb.useWorkbench.getState().pendingTerminalId).toMatchObject({
      nodeId,
      terminalId: "term-claude-1",
      projectId,
    });

    // Local fallback when startClaudeLoginTerminal fails uses `claude auth login` in embedded terminal
    startClaudeLoginTerminal.mockRejectedValueOnce(new Error("claude login-terminal unavailable"));
    await act(async () => {
      claudeBtn!.click();
    });
    await flushUi();
    expect(sendTerminalInputSpy).toHaveBeenCalledWith(nodeId, "term-cli-2", {
      data: "claude auth login\n",
    });

    // Remote Claude fallback copies `claude auth login` cleanly
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    await act(async () => {
      root!.render(
        h(UnifiedInboxPane, {
          nodeId: "remote",
          now: nowTs,
          inbox: { ...makeInbox({ ...claudeAlert, nodeId: "remote" }, "CLI 登录"), nodeId: "remote" },
        }),
      );
    });
    await flushUi();
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="alert-cli-relogin-btn"]')!.click();
    });
    await flushUi();
    expect(writeText).toHaveBeenCalledWith("claude auth login");

    // (4c) Render OpenCode CLI expired todo card -> click "一键在终端登录"
    const opencodeAlert: P.UnifiedAlertItem = {
      id: "cli_auth:opencode",
      nodeId,
      source: "cli_auth",
      severity: "critical",
      title: "OpenCode CLI 外部账号授权已过期",
      summary: "OpenCode 外部 OAuth 凭证已过期，请重新登录。",
      status: "active",
      fingerprint: "fp-cli-opencode",
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      reopenCount: 0,
      payload: {
        kind: "cli_auth",
        entryId: "opencode",
        cliName: "OpenCode CLI",
        loginCommand: "opencode auth login",
      },
    };
    await act(async () => {
      root!.render(
        h(UnifiedInboxPane, {
          nodeId,
          now: nowTs,
          inbox: makeInbox(opencodeAlert, "CLI 登录"),
        }),
      );
    });
    await flushUi();
    const ocBtn = host!.querySelector<HTMLButtonElement>('[data-testid="alert-cli-relogin-btn"]');
    expect(ocBtn?.textContent).toContain("一键在终端登录");
    await act(async () => {
      ocBtn!.click();
    });
    await flushUi();
    expect(sendTerminalInputSpy).toHaveBeenCalledWith(nodeId, "term-cli-2", {
      data: "opencode auth login\n",
    });

    // (4d) Render OMP CLI expired todo card (with profile `work`) -> click "一键在终端登录"
    const ompAlert: P.UnifiedAlertItem = {
      id: "cli_auth:omp",
      nodeId,
      source: "cli_auth",
      severity: "critical",
      title: "OMP CLI（work）登录已过期",
      summary: "OMP 账号鉴权已失效，请重新登录。",
      status: "active",
      fingerprint: "fp-cli-omp",
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      reopenCount: 0,
      payload: {
        kind: "cli_auth",
        entryId: "omp",
        cliName: "OMP CLI",
        profile: "work",
        loginCommand: "omp --profile work login",
      },
    };

    await act(async () => {
      root!.render(
        h(UnifiedInboxPane, {
          nodeId,
          now: nowTs,
          inbox: makeInbox(ompAlert, "CLI 登录"),
        }),
      );
    });
    await flushUi();

    const ompBtn = host!.querySelector<HTMLButtonElement>('[data-testid="alert-cli-relogin-btn"]');
    expect(ompBtn?.textContent).toContain("一键在终端登录");
    await act(async () => {
      ompBtn!.click();
    });
    await flushUi();
    expect(createTerminalSpy).toHaveBeenCalledWith(nodeId, { projectId });
    expect(sendTerminalInputSpy).toHaveBeenCalledWith(nodeId, "term-cli-2", {
      data: "omp --profile work login\n",
    });
  });

  it("5. P1-7 regression: never-authenticated OAuth MCP stays hadAuthHistory:false & authExpired:false after first 401 probe and OAuth discovery/DCR, then alerts on real invalid_grant", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    vi.stubEnv("SYN_V2_DISABLE_AUTO_PROBE", "1");
    const rootDir = makeTempDir("wave1b-p1-7-");
    const lennyDir = path.join(rootDir, "lenny");
    const stateDir = path.join(rootDir, "state");
    const dataDir = makeTempDir("wave1b-p1-7-kernel-");
    const kbDir = makeTempDir("wave1b-p1-7-kb-");

    let validAccessToken = "tok-live-1";
    let rejectRefreshWithInvalidGrant = false;
    let baseOrigin = "";

    const oauthMcpServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", baseOrigin);
      if (url.pathname === "/mcp") {
        if (req.headers.authorization !== `Bearer ${validAccessToken}`) {
          res.writeHead(401, {
            "www-authenticate": `Bearer resource_metadata="${baseOrigin}/.well-known/oauth-protected-resource"`,
            "content-type": "application/json",
          });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { id?: unknown; method?: string };
        if (body.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id ?? 0,
              result: { protocolVersion: "2025-03-26", serverInfo: { name: "oauth-mcp", version: "1" }, capabilities: { tools: {} } },
            }),
          );
          return;
        }
        if (body.method?.startsWith("notifications/")) {
          res.writeHead(202).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 0, result: { tools: [] } }));
        return;
      }
      if (url.pathname === "/.well-known/oauth-protected-resource") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ resource: `${baseOrigin}/mcp`, authorization_servers: [baseOrigin] }));
        return;
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: baseOrigin,
            authorization_endpoint: `${baseOrigin}/authorize`,
            token_endpoint: `${baseOrigin}/token`,
            registration_endpoint: `${baseOrigin}/register`,
          }),
        );
        return;
      }
      if (url.pathname === "/register") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ client_id: "dcr-client-001", token_endpoint_auth_method: "none" }));
        return;
      }
      if (url.pathname === "/token") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        if (form.get("grant_type") === "refresh_token" && rejectRefreshWithInvalidGrant) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant", error_description: "Refresh token revoked" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: validAccessToken,
            refresh_token: "ref-live-1",
            expires_in: 3600,
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    oauthMcpServer.listen(0, "127.0.0.1");
    await once(oauthMcpServer, "listening");
    onTestFinished(async () => {
      oauthMcpServer.closeAllConnections();
      await new Promise<void>((resolve) => oauthMcpServer.close(() => resolve()));
    });
    baseOrigin = `http://127.0.0.1:${(oauthMcpServer.address() as AddressInfo).port}`;

    const servicesDir = path.join(lennyDir, "mcp", "services");
    fs.mkdirSync(servicesDir, { recursive: true });
    fs.writeFileSync(
      path.join(servicesDir, "fresh-portal.json"),
      JSON.stringify({ id: "fresh-portal", name: "Fresh OAuth", transport: "http", url: `${baseOrigin}/mcp`, enabled: true }),
    );

    const hub = new McpHub(lennyDir, 5000, 5000, 5000, undefined, { stateDir, dataDir: rootDir });
    onTestFinished(() => hub.close());

    const kernel = await startKernel({
      port: 0,
      dataDir,
      kbDir,
      host: "127.0.0.1",
      authToken: "p1-7-token",
      disableAutoMagpie: true,
      entries: [],
      gatewayService: {
        getQuotas: async () => ({
          at: new Date().toISOString(),
          machine: { machineId: "node-local", displayName: "本机", osKind: "linux", hostname: "node-local" },
          sources: [],
        }),
        getRouting: async () => ({ strategy: "order", mcpConnections: [] } as never),
        setRoutingStrategy: async () => ({} as never),
        setAccountOrder: async () => ({} as never),
        updateModels: async () => ({} as never),
        listMcpConnections: async () => hub.connections(),
      },
    });
    onTestFinished(async () => kernel.dispose());
    const client = new RemoteKernelClient(kernel.baseUrl, { token: "p1-7-token" });

    // Step 1: First HTTP 401 probe on empty credentials -> needs_auth, but hadAuthHistory & authExpired MUST stay false!
    const probed401 = await hub.probeService("fresh-portal");
    expect(probed401).toMatchObject({ status: "needs_auth", hadAuthHistory: false, authExpired: false });

    // Step 2: OAuth discovery + dynamic client registration writes clientId/tokenEndpoint without user completing login
    const started = await hub.startOAuth("fresh-portal", "http://127.0.0.1:43999/oauth/callback");
    const vaultCheck = new McpVault(stateDir);
    expect(vaultCheck.get("fresh-portal")?.clientId).toBe("dcr-client-001");
    expect(vaultCheck.get("fresh-portal")?.everAuthenticated).toBeUndefined();
    const afterStart = hub.connections().find((c) => c.id === "fresh-portal")!;
    expect(afterStart).toMatchObject({ status: "needs_auth", hadAuthHistory: false, authExpired: false });
    expect((await client.getInbox()).items.some((i) => i.alertId === "mcp_auth:fresh-portal")).toBe(false);

    // Step 3: User completes OAuth callback -> everAuthenticated becomes true
    expect(await hub.handleOAuthCallback({ state: started.state, code: "auth-code-1" })).toMatchObject({ ok: true });
    expect(new McpVault(stateDir).hasAuthHistory("fresh-portal")).toBe(true);
    expect(await hub.probeService("fresh-portal")).toMatchObject({
      status: "connected",
      hadAuthHistory: true,
      authExpired: false,
    });

    // Step 4: Upstream revokes token + rejects refresh with HTTP 400 invalid_grant -> real expiry alert fires & persists across reopen!
    validAccessToken = "rotated-on-server";
    rejectRefreshWithInvalidGrant = true;
    expect(await hub.probeService("fresh-portal")).toMatchObject({
      status: "needs_auth",
      hadAuthHistory: true,
      authExpired: true,
    });
    expect((await client.getInbox()).items.some((i) => i.alertId === "mcp_auth:fresh-portal")).toBe(true);

    const reopenedVault = new McpVault(stateDir);
    expect(reopenedVault.get("fresh-portal")?.accessToken).toBeUndefined();
    expect(reopenedVault.get("fresh-portal")?.refreshToken).toBeUndefined();
    expect(reopenedVault.hasAuthHistory("fresh-portal")).toBe(true);
  });

  it("6. P1-8 regression: OMP exit-0 empty accounts with transient error and OpenCode bare 'failed' do not false-alarm", async () => {
    const dir = makeTempDir("wave1b-p1-8-dir-");
    const homeDir = makeTempDir("wave1b-p1-8-home-");
    fs.mkdirSync(path.join(homeDir, ".omp", "profiles", "work", "agent"), { recursive: true });
    setOmpDefault(dir, "work");
    const ocAuthFile = path.join(homeDir, ".local", "share", "opencode", "auth.json");
    fs.mkdirSync(path.dirname(ocAuthFile), { recursive: true });

    let ompOut = {
      stdout: JSON.stringify({ accounts: [{ provider: "google", identityKey: "acct-1" }] }),
      stderr: "",
    };
    let ocOut = {
      stdout: JSON.stringify([
        { id: "anthropic", name: "Anthropic", connections: [{ method: "oauth", status: "active" }] },
      ]),
      stderr: "",
    };

    const watcher = createCliAuthWatcher({
      dir,
      nodeId: "node-local",
      homeDir,
      env: { HOME: homeDir, PATH: "" },
      detectClaudeBinaryFn: () => undefined,
      detectOpenCodeBinaryFn: () => "/usr/local/bin/opencode",
      detectOmpBinaryFn: () => "/usr/local/bin/omp",
      execFileImpl: async (file) => (file.endsWith("opencode") ? ocOut : ompOut),
    });
    onTestFinished(() => watcher.dispose());

    // Seed healthy history for both OpenCode OAuth and OMP `work` profile
    fs.writeFileSync(
      ocAuthFile,
      JSON.stringify({ anthropic: { type: "oauth", access: "tok_1", refresh: "ref_1", expires: Date.now() + 60_000 } }),
    );
    expect(await watcher.refreshNow()).toEqual([]);

    // OMP exits 0 with empty accounts + transient timeout/network error; OpenCode returns bare `failed` + expired access token WITH valid refresh token
    ompOut = {
      stdout: JSON.stringify({ accounts: [], error: "request timed out (ETIMEDOUT)" }),
      stderr: "Warning: socket hang up",
    };
    fs.writeFileSync(
      ocAuthFile,
      JSON.stringify({ anthropic: { type: "oauth", access: "tok_1", refresh: "ref_1", expires: Date.now() - 30_000 } }),
    );
    ocOut = {
      stdout: JSON.stringify([
        { id: "anthropic", name: "Anthropic", connections: [{ method: "oauth", status: "failed" }] },
      ]),
      stderr: "",
    };
    expect(await watcher.refreshNow()).toEqual([]);

    // Explicit auth rejection (`401 unauthorized` / clean logged-out empty accounts) triggers real alerts
    ompOut = { stdout: JSON.stringify({ accounts: [] }), stderr: "" };
    ocOut = {
      stdout: JSON.stringify([
        { id: "anthropic", name: "Anthropic", connections: [{ method: "oauth", status: "401 unauthorized" }] },
      ]),
      stderr: "",
    };
    expect((await watcher.refreshNow()).map((a) => a.id).sort()).toEqual(["cli_auth:omp", "cli_auth:opencode"]);
  });
});
