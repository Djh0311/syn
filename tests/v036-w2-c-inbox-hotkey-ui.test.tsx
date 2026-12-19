// @vitest-environment happy-dom
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { DiscussionRoom } from "../src/shared/contracts/rooms";
import { KernelSnapshot, type InboxItem, type InboxResponse } from "../src/shared/protocol";
import { AlertStateStore } from "../src/kernel/alerts/alertStateStore";
import { buildInboxReadModel } from "../src/kernel/alerts/inboxReadModel";
import { handle as handleNotifications } from "../src/kernel/modules/notifications";
import { startKernel } from "../src/kernel/server";
import {
  configureSpotlightWithPersistence,
  shortcutController,
} from "../src/main/spotlightWindow";
import { App } from "../src/renderer/App";
import { ActiveThreadView } from "../src/renderer/features/chat/ActiveThreadView";
import { BotDraftChatView } from "../src/renderer/features/chat/BotDraftChatView";
import {
  chatComposerWidthClass,
  chatTranscriptWidthClass,
} from "../src/renderer/widgets/ChatCore/chatLayoutWidth";
import { DraftChatView } from "../src/renderer/features/chat/DraftChatView";
import { DiscussionRoomView } from "../src/renderer/features/bots/rooms/DiscussionRoomView";
import { SpotlightSettings } from "../src/renderer/features/settings/SettingsView";
import { RightPanelContext } from "../src/renderer/ui";
import { clearDiscussionRoom, selectDiscussionRoom } from "../src/renderer/store/roomsClient";
import { applyRoomDetail, resetRoomsStoreForTests } from "../src/renderer/store/roomsStore";
import {
  mergeMultiNodeInbox,
  summarizeP0BlockersMultiNode,
} from "../src/renderer/store/unifiedInbox";
import {
  resetSharedInboxCacheForTest,
  useNodeInboxSlices,
  useP0BlockerSummary,
  useSiteAttentionCount,
} from "../src/renderer/store/useSiteAttentionCount";
import * as wb from "../src/renderer/store/workbenchStore";
import { ensureTestStorage } from "./testStorage";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const nodeHttpFetch: typeof fetch = (input, init) =>
  new Promise((resolve, reject) => {
    const target = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
    const headers: Record<string, string> = {};
    if (init?.headers) new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
    const req = http.request(target, { method: init?.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") respHeaders.set(k, v);
        }
        resolve(new Response(Buffer.concat(chunks).toString("utf8"), { status: res.statusCode ?? 500, headers: respHeaders }));
      });
    });
    req.on("error", reject);
    if (typeof init?.body === "string") req.write(init.body);
    req.end();
  });

function makeInbox(nodeId: string, items: InboxItem[], suppressedKeys?: InboxResponse["suppressedKeys"]): InboxResponse {
  return {
    revision: `rev-${nodeId}-${items.length}`,
    generatedAt: "2026-12-10T10:00:00.000Z",
    nodeId,
    items,
    counts: {
      total: items.length,
      blocked: items.filter((i) => i.group === "blocked").length,
      decisions: items.filter((i) => i.group === "decisions").length,
      reminders: items.filter((i) => i.group === "reminders").length,
      critical: items.filter((i) => i.severity === "critical").length,
      warn: items.filter((i) => i.severity === "warn").length,
      info: items.filter((i) => i.severity === "info").length,
    },
    sourceErrors: [],
    ...(suppressedKeys ? { suppressedKeys } : {}),
  };
}

describe("v0.3.6 W2-C: 验金石 #2 + 慢节点不阻塞 + 债 #5 热键回滚 + Windows 宽屏 + 讨论组单右栏", () => {
  const wbBackup = wb.useWorkbench.getState();

  afterEach(() => {
    resetSharedInboxCacheForTest();
    resetRoomsStoreForTests();
    clearDiscussionRoom();
    wb.useWorkbench.setState(wbBackup, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as { synDesktop?: unknown }).synDesktop;
  });

  it("1. 验金石 #2: Mac ack/snooze 共享待办同步抑制 WSL 后端，且 mergeMultiNodeInbox 与 summarizeP0BlockersMultiNode 绝不复活", async () => {
    const wslDir = makeTempDir("syn-w2c-wsl-");
    const macDir = makeTempDir("syn-w2c-mac-");
    const sharedRenewal = {
      id: "r1",
      name: "生产域名",
      category: "域名",
      costRaw: "¥99",
      cycle: "年",
      nextDueDate: "2026-12-11",
      alertLevel: "red" as const,
      daysUntil: 1,
      method: "自动续费",
      notes: "即将到期",
      anomalies: [],
    };
    const wslServer = await startKernel({
      dataDir: wslDir,
      host: "127.0.0.1",
      port: 0,
      authToken: "wsl-secret",
      disableAutoMagpie: true,
      entries: [],
    });
    onTestFinished(async () => { await wslServer.dispose(); });

    vi.stubGlobal("fetch", nodeHttpFetch);
    const macStore = new AlertStateStore(macDir);
    const macAlertSeed: InboxItem = {
      id: "renewal:r1",
      group: "decisions",
      sourceKind: "renewal",
      sourceLabel: "续费",
      severity: "critical",
      title: "「生产域名」明天到期",
      summary: "¥99 / 年",
      nodeId: "mac-node",
      alertId: "renewal:r1",
    };
    macStore.seedInboxItem(macAlertSeed, "renewal:r1");

    const emitted: unknown[] = [];
    const macCtx = {
      dir: macDir,
      closing: false,
      machine: { machineId: "mac-node", displayName: "Mac", hostname: "mac", osKind: "mac" as const },
      nodeConfigs: () => [
        { nodeId: "mac-node", label: "Mac", baseUrl: "http://127.0.0.1:18940", token: "m", isLocal: true },
        { nodeId: "wsl-node", label: "WSL", baseUrl: wslServer.baseUrl, token: "wsl-secret", isLocal: false },
      ],
      lastNodeStatus: [],
      db: { notifications: () => [], threads: () => [] },
      bus: { emit: (ev: unknown) => emitted.push(ev) },
      notify: vi.fn(),
      readRenewals: async () => ({ items: [sharedRenewal] }),
      healthy: () => false,
    } as never;

    // Mac acks shared renewal:r1 -> propagates to WSL backend automatically
    const ackRes = await handleNotifications(macCtx, {
      section: "alerts",
      id: "renewal:r1",
      action: "ack",
      method: "POST",
      data: {},
      url: new URL("http://127.0.0.1/api/alerts/renewal%3Ar1/ack"),
      headers: {},
    } as never);
    expect(ackRes.ok).toBe(true);
    expect(ackRes.alert.status).toBe("acked");

    await vi.waitFor(async () => {
      const wslStore = new AlertStateStore(wslDir);
      expect(wslStore.suppressedIds().has("renewal:r1")).toBe(true);
    });

    // Even if WSL evaluates its own inbox read model later with the same shared renewal, it stays suppressed!
    const wslInbox = await buildInboxReadModel({
      dir: wslDir,
      machine: { machineId: "wsl-node", displayName: "WSL", hostname: "wsl", osKind: "wsl" },
      db: { notifications: () => [], threads: () => [] },
      readRenewals: async () => ({ items: [sharedRenewal] }),
      healthy: (id: string) => id === "workflows",
    } as never);
    expect(wslInbox.items.some((i) => i.id.includes("renewal:r1"))).toBe(false);
    expect(wslInbox.suppressedKeys?.some((k) => k.key === "renewal:r1" && k.status === "acked")).toBe(true);

    // Snooze propagation for ops:backup:daily
    macStore.seedInboxItem(
      {
        id: "ops:backup:daily",
        group: "blocked",
        sourceKind: "unified_alert",
        sourceLabel: "运维",
        severity: "critical",
        title: "备份未完成",
        summary: "超过 24h",
        nodeId: "mac-node",
        alertId: "ops:backup:daily",
      },
      "ops:backup:daily",
    );
    const snoozeRes = await handleNotifications(macCtx, {
      section: "alerts",
      id: "ops:backup:daily",
      action: "snooze",
      method: "POST",
      data: { duration: "1d" },
      url: new URL("http://127.0.0.1/api/alerts/ops%3Abackup%3Adaily/snooze"),
      headers: {},
    } as never);
    expect(snoozeRes.ok).toBe(true);
    await vi.waitFor(() => {
      expect(new AlertStateStore(wslDir).suppressedIds().has("ops:backup:daily")).toBe(true);
    });

    // Frontend single-source verification:
    // 1) Even if WSL's slice had stale renewal:r1 before refresh, Mac's suppressedKeys blocks resurrection in merge + P0
    // 2) Even if snapshot still holds acked approval / gavel / thread_error, loaded inbox prevents snapshot resurrection
    const nowIso = "2026-12-10T10:00:00.000Z";
    const macSliceInbox = makeInbox("mac-node", [], [
      { key: "renewal:r1", status: "acked", updatedAt: nowIso },
      { key: "ops:backup:daily", status: "snoozed", until: "2099-01-01T00:00:00.000Z", updatedAt: nowIso },
    ]);
    const staleWslSliceInbox = makeInbox("wsl-node", [
      {
        id: "renewal:r1",
        group: "decisions",
        sourceKind: "renewal",
        sourceLabel: "续费",
        severity: "critical",
        title: "「生产域名」明天到期",
        summary: "¥99",
        nodeId: "wsl-node",
        sharedScope: true,
        alertId: "renewal:r1",
      },
      {
        id: "unified:wsl-node:ops:backup:daily",
        group: "blocked",
        sourceKind: "unified_alert",
        sourceLabel: "运维",
        severity: "critical",
        title: "备份异常",
        summary: "待处理",
        nodeId: "wsl-node",
        alertId: "ops:backup:daily",
        payload: {
          kind: "unified_alert",
          alert: {
            id: "ops:backup:daily",
            nodeId: "wsl-node",
            source: "ops",
            severity: "critical",
            title: "备份异常",
            summary: "待处理",
            status: "active",
            fingerprint: "f1",
            firstSeenAt: nowIso,
            lastSeenAt: nowIso,
            reopenCount: 0,
            payload: { sharedScope: true },
          },
        },
      },
    ]);
    const nodes = [
      {
        config: { nodeId: "mac-node", label: "Mac", isLocal: true },
        status: "online",
        snapshot: {
          pendingApprovals: [{ approvalId: "ap-1", threadId: "t-1", title: "已消审批" } as never],
          pendingGavels: [{ id: "gv-1", status: "pending", expiresAt: Date.now() + 60_000, summary: "已消落槌" } as never],
          threads: [{ threadId: "t-err", title: "已消报错", status: "error", archived: false } as never],
        },
      },
      { config: { nodeId: "wsl-node", label: "WSL", isLocal: false }, status: "online" },
    ];
    const input = {
      primaryNodeId: "mac-node",
      nodes,
      now: Date.parse(nowIso),
      slicesByNode: {
        "mac-node": { inbox: macSliceInbox },
        "wsl-node": { inbox: staleWslSliceInbox },
      },
    };
    expect(mergeMultiNodeInbox(input).items).toHaveLength(0);
    const p0 = summarizeP0BlockersMultiNode(input);
    expect(p0.total).toBe(0);
    expect(p0.approvals).toBe(0);
    expect(p0.gavels).toBe(0);
    expect(p0.threadErrors).toBe(0);
    expect(p0.redRenewals).toBe(0);
  });

  it("2. 慢节点阻塞防护: useSiteAttentionCount 快节点立即渲染回填，不被慢节点 Promise.all 拖死", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    let resolveSlow!: (v: InboxResponse) => void;
    const fastInbox = makeInbox("fast", [
      {
        id: "renewal:fast-1",
        group: "decisions",
        sourceKind: "renewal",
        sourceLabel: "续费",
        severity: "critical",
        title: "快节点续费",
        summary: "明天",
        nodeId: "fast",
        alertId: "renewal:fast-1",
      },
      {
        id: "approval:fast:ap-1",
        group: "blocked",
        sourceKind: "approval",
        sourceLabel: "审批",
        severity: "critical",
        title: "待审批",
        summary: "许可",
        nodeId: "fast",
        alertId: "approval:fast:ap-1",
        payload: { kind: "approval", threadId: "t-fast" },
      },
    ]);
    const slowInbox = makeInbox("slow", [
      {
        id: "notification:slow:n1",
        group: "reminders",
        sourceKind: "notification",
        sourceLabel: "通知",
        severity: "info",
        title: "慢节点通知",
        summary: "到达",
        nodeId: "slow",
      },
    ]);

    vi.spyOn(wb, "governanceClient").mockImplementation((nodeId: string) => {
      if (nodeId === "fast") {
        return { getInbox: async () => fastInbox } as never;
      }
      return {
        getInbox: () => new Promise<InboxResponse>((resolve) => { resolveSlow = resolve; }),
      } as never;
    });

    wb.useWorkbench.setState({
      nodes: {
        fast: { config: { nodeId: "fast", label: "Mac", baseUrl: "http://127.0.0.1:1", token: "t", isLocal: true }, status: "online" },
        slow: { config: { nodeId: "slow", label: "WSL", baseUrl: "http://127.0.0.1:2", token: "t", isLocal: false }, status: "online" },
      },
    });

    let count = 0;
    let p0Total = 0;
    let loading = true;
    let loadedKeys: string[] = [];

    function Probe() {
      const nodes = wb.useWorkbench((s) => s.nodes);
      const res = useNodeInboxSlices(nodes, "fast");
      count = useSiteAttentionCount(nodes, "fast");
      p0Total = useP0BlockerSummary(nodes, "fast").total;
      loading = res.loading;
      loadedKeys = Object.keys(res.slicesByNode);
      return null;
    }

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    onTestFinished(() => { act(() => root.unmount()); host.remove(); });

    await act(async () => root.render(h(Probe)));
    // Slow node has NOT resolved yet, yet fast node is already rendered in store!
    await vi.waitFor(() => expect(loadedKeys).toEqual(["fast"]));
    expect(count).toBe(1);
    expect(p0Total).toBe(2);
    expect(loading).toBe(true);

    // Resolve slow node -> loading transitions to false and slow slice appears
    await act(async () => {
      resolveSlow(slowInbox);
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(loading).toBe(false));
    expect(loadedKeys.sort()).toEqual(["fast", "slow"]);
    expect(count).toBe(2);
  });

  it("3. 债 #5: 快捷键单命令回执，注册冲突或内核持久化失败时自动回滚旧热键，SettingsView 不再二次调 updateSettings", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const registeredSet = new Set<string>();
    const api = {
      register: vi.fn((acc: string) => {
        if (acc === "Ctrl+Alt+Conflict") return false;
        registeredSet.add(acc);
        return true;
      }),
      unregister: vi.fn((acc: string) => {
        registeredSet.delete(acc);
      }),
    };
    const ctrl = shortcutController(api, "win32", () => {});
    const persistOk = vi.fn(async () => {});

    // 1) Initial success
    const initRes = await configureSpotlightWithPersistence(ctrl, true, "Ctrl+Alt+Space", persistOk);
    expect(initRes).toMatchObject({
      ok: true,
      persisted: true,
      rolledBack: false,
      registered: true,
      accelerator: "Ctrl+Alt+Space",
    });
    expect(registeredSet.has("Ctrl+Alt+Space")).toBe(true);

    // 2) Conflict -> rolls back to Ctrl+Alt+Space, does NOT persist, returns true rolled-back state
    const conflictRes = await configureSpotlightWithPersistence(ctrl, true, "Ctrl+Alt+Conflict", persistOk);
    expect(conflictRes).toMatchObject({
      ok: false,
      persisted: false,
      rolledBack: true,
      conflict: true,
      enabled: true,
      registered: true,
      accelerator: "Ctrl+Alt+Space",
      error: expect.stringContaining("Ctrl+Alt+Conflict"),
    });
    expect(persistOk).toHaveBeenCalledTimes(1);
    expect(ctrl.status()).toMatchObject({ enabled: true, registered: true, accelerator: "Ctrl+Alt+Space" });
    expect(registeredSet.has("Ctrl+Alt+Space")).toBe(true);

    // 2b) Disabled -> enable hits conflict -> receipt reports rolled-back enabled: false & rolledBack: true
    await configureSpotlightWithPersistence(ctrl, false, "Ctrl+Alt+Space", persistOk);
    expect(ctrl.status().enabled).toBe(false);
    const enableConflictRes = await configureSpotlightWithPersistence(ctrl, true, "Ctrl+Alt+Conflict", persistOk);
    expect(enableConflictRes).toMatchObject({
      ok: false,
      persisted: false,
      rolledBack: true,
      conflict: true,
      enabled: false,
      registered: false,
      accelerator: "Ctrl+Alt+Space",
      error: expect.stringContaining("Ctrl+Alt+Conflict"),
    });
    expect(ctrl.status()).toMatchObject({ enabled: false, registered: false, accelerator: "Ctrl+Alt+Space" });

    // 2c) Concurrent configure calls on the same controller serialize so call #2 never reads dirty prev
    let releaseFirstPersist!: () => void;
    const firstPersistGate = new Promise<void>((resolve) => { releaseFirstPersist = resolve; });
    const p1 = configureSpotlightWithPersistence(ctrl, true, "Ctrl+Alt+First", async () => {
      await firstPersistGate;
    });
    // Second call fails to persist -> must roll back to Ctrl+Alt+First (settled state of p1), NOT pre-p1 disabled state!
    const p2 = configureSpotlightWithPersistence(ctrl, true, "Ctrl+Alt+Second", async () => {
      throw new Error("second persist failed");
    });
    await vi.waitFor(() => {
      expect(registeredSet.has("Ctrl+Alt+First")).toBe(true);
    });
    expect(registeredSet.has("Ctrl+Alt+Second")).toBe(false);
    releaseFirstPersist();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toMatchObject({ ok: true, enabled: true, accelerator: "Ctrl+Alt+First" });
    expect(r2).toMatchObject({ ok: false, rolledBack: true, enabled: true, accelerator: "Ctrl+Alt+First" });
    expect(ctrl.status()).toMatchObject({ enabled: true, registered: true, accelerator: "Ctrl+Alt+First" });
    await configureSpotlightWithPersistence(ctrl, true, "Ctrl+Alt+Space", persistOk);

    // 3) Registration succeeds, kernel PATCH fails -> rolls back Electron shortcut to Ctrl+Alt+Space!
    const persistFail = vi.fn(async () => { throw new Error("HTTP 500 内核写入失败"); });
    const failRes = await configureSpotlightWithPersistence(ctrl, true, "Ctrl+Shift+K", persistFail);
    expect(failRes).toMatchObject({
      ok: false,
      persisted: false,
      rolledBack: true,
      registered: true,
      accelerator: "Ctrl+Alt+Space",
      error: "HTTP 500 内核写入失败",
    });
    expect(registeredSet.has("Ctrl+Shift+K")).toBe(false);
    expect(registeredSet.has("Ctrl+Alt+Space")).toBe(true);

    // 4) SettingsView calls configureSpotlight ONCE and never calls governanceClient.updateSettings
    const updateSettingsSpy = vi.fn(async () => ({}));
    vi.spyOn(wb, "governanceClient").mockReturnValue({ updateSettings: updateSettingsSpy } as never);
    const configureSpotlight = vi.fn(async () => ({
      enabled: true,
      registered: true,
      conflict: false,
      accelerator: "Ctrl+Alt+Space",
      ok: false,
      persisted: false,
      rolledBack: true,
      error: "内核保存失败，已恢复旧键",
    }));
    window.synDesktop = {
      platform: "win32",
      spotlightStatus: async () => ({ enabled: true, registered: true, conflict: false, accelerator: "Ctrl+Alt+Space" }),
      configureSpotlight,
    } as never;

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    onTestFinished(() => { act(() => root.unmount()); host.remove(); });
    await act(async () => root.render(h(SpotlightSettings, { nodeId: "n1" })));

    const saveBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "保存快捷键")!;
    await act(async () => saveBtn.click());
    expect(configureSpotlight).toHaveBeenCalledTimes(1);
    expect(updateSettingsSpy).not.toHaveBeenCalled();
    expect(host.textContent).toContain("内核保存失败，已恢复旧键");
    expect(host.textContent).not.toContain("快捷键已保存");

    // 5) SettingsView conflict while turning ON from disabled keeps Switch OFF and displays conflict error
    const hostConflict = document.body.appendChild(document.createElement("div"));
    const rootConflict = createRoot(hostConflict);
    onTestFinished(() => { act(() => rootConflict.unmount()); hostConflict.remove(); });
    const conflictConfigure = vi.fn(async () => ({
      enabled: false,
      registered: false,
      conflict: true,
      accelerator: "Ctrl+Alt+Space",
      ok: false,
      persisted: false,
      rolledBack: true,
      error: "快捷键 Ctrl+Alt+Conflict 已被系统或其他软件占用",
    }));
    window.synDesktop = {
      platform: "win32",
      spotlightStatus: async () => ({ enabled: false, registered: false, conflict: false, accelerator: "Ctrl+Alt+Space" }),
      configureSpotlight: conflictConfigure,
    } as never;
    await act(async () => rootConflict.render(h(SpotlightSettings, { nodeId: "n1" })));
    const toggleSwitch = hostConflict.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggleSwitch.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggleSwitch.click());
    expect(conflictConfigure).toHaveBeenCalledTimes(1);
    expect(toggleSwitch.getAttribute("aria-checked")).toBe("false");
    expect(hostConflict.textContent).toContain("快捷键冲突");
    expect(hostConflict.textContent).toContain("Ctrl+Alt+Conflict");
  });

  it("4. 老板界面硬需求 #1: Mac 维持 760/772 舒适比例，Windows 宽屏自适应放宽对话与输入区宽度", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    expect(chatTranscriptWidthClass(false)).toBe("max-w-[760px]");
    expect(chatComposerWidthClass(false)).toBe("max-w-[772px]");
    expect(chatTranscriptWidthClass(true)).toContain("@[1200px]:max-w-[1080px]");
    expect(chatComposerWidthClass(true)).toContain("@[1200px]:max-w-[1092px]");

    const now = "2026-12-10T10:00:00.000Z";
    const snapshot = KernelSnapshot.parse({
      machine: { machineId: "m1", displayName: "主机", hostname: "h", osKind: "win" },
      epoch: "e1",
      seq: 1,
      projects: [{ projectId: "p1", machineId: "m1", name: "项目", cwd: "/tmp/p", createdAt: now, updatedAt: now }],
      entries: [{ id: "claude", label: "Claude", command: "claude", installed: true, automationAllowed: true, defaultModelId: "m-1", models: [{ modelId: "m-1", name: "M1" }], capabilities: { mcp: false, loadSession: true, cancel: true, nativeCompact: false } }],
      threads: [{ threadId: "t1", projectId: "p1", entryId: "claude", title: "测试对话", status: "idle", archived: false, createdAt: now, updatedAt: now, lastActivityAt: now }],
      bots: [{ botId: "b1", name: "助理", entryId: "claude", modelId: "m-1", mode: "persistent", recipeFile: "/tmp/r.md", maxNativeCompacts: 1, compactTriggerRatio: 0.35, postCompactRolloverRatio: 0.35, fallbackRolloverRatio: 0.35, nativeCompactCount: 0, status: "idle", createdAt: now, updatedAt: now }],
      schedules: [],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    const nodeView: wb.NodeView = {
      config: { nodeId: "n1", label: "主机", baseUrl: "http://127.0.0.1:1", token: "t", isLocal: true },
      status: "online",
      snapshot,
    };
    const room: DiscussionRoom = {
      roomId: "room-w",
      title: "宽屏测试群",
      mode: "blind",
      members: [{ memberId: "m1", label: "成员1", entryId: "claude", modelId: "m-1", enabled: true }],
      archived: false,
      trimmedCount: 0,
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      request: async (p: string, s: { parse: (v: unknown) => unknown }) => s.parse(p.includes("/api/rooms/") ? room : {}),
      listWorkflows: async () => [],
      listMemory: async () => ({ files: [], dirs: [] }),
    } as never);
    applyRoomDetail("n1", room);

    wb.useWorkbench.setState({
      nodes: { n1: nodeView },
      selected: { nodeId: "n1", threadId: "t1" },
      draftChat: { draftId: "d1", nodeId: "n1", projectId: "p1", entryId: "claude", modelId: "m-1", text: "", referencedThreadIds: [], workflowIds: [] } as never,
      draftBotChat: { botId: "b1", nodeId: "n1", text: "", workflowIds: [] } as never,
    });

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    onTestFinished(() => { act(() => root.unmount()); host.remove(); });

    // Windows mode
    window.synDesktop = { platform: "win32" } as never;
    await act(async () => root.render(
      h(RightPanelContext.Provider, { value: { open: false, toggle: vi.fn() } },
        h("div", null,
          h(ActiveThreadView, { node: nodeView, thread: snapshot.threads[0], terminalOpen: false, toggleTerminal: vi.fn(), drawer: false, toggleDrawer: vi.fn() }),
          h(DraftChatView, { draft: wb.useWorkbench.getState().draftChat!, terminalOpen: false, toggleTerminal: vi.fn() }),
          h(BotDraftChatView, { draft: wb.useWorkbench.getState().draftBotChat!, terminalOpen: false, toggleTerminal: vi.fn() }),
          h(DiscussionRoomView, { nodeId: "n1", roomId: "room-w" }),
        ),
      ),
    ));
    const winMains = Array.from(host.querySelectorAll<HTMLElement>("[data-chat-width-mode]"));
    expect(winMains.length).toBe(4);
    expect(winMains.every((el) => el.getAttribute("data-chat-width-mode") === "win-wide")).toBe(true);
    expect(host.querySelector('[data-testid="chat-transcript-content"]')?.className).toContain("@[1200px]:max-w-[1080px]");
    expect(host.querySelector('[data-testid="chat-composer-dock"] > div')?.className).toContain("@[1200px]:max-w-[1092px]");

    // Mac mode
    window.synDesktop = { platform: "darwin" } as never;
    await act(async () => root.render(
      h(RightPanelContext.Provider, { value: { open: false, toggle: vi.fn() } },
        h("div", null,
          h(ActiveThreadView, { node: nodeView, thread: snapshot.threads[0], terminalOpen: false, toggleTerminal: vi.fn(), drawer: false, toggleDrawer: vi.fn() }),
          h(DraftChatView, { draft: wb.useWorkbench.getState().draftChat!, terminalOpen: false, toggleTerminal: vi.fn() }),
          h(BotDraftChatView, { draft: wb.useWorkbench.getState().draftBotChat!, terminalOpen: false, toggleTerminal: vi.fn() }),
          h(DiscussionRoomView, { nodeId: "n1", roomId: "room-w" }),
        ),
      ),
    ));
    const macMains = Array.from(host.querySelectorAll<HTMLElement>("[data-chat-width-mode]"));
    expect(macMains.length).toBe(4);
    expect(macMains.every((el) => el.getAttribute("data-chat-width-mode") === "mac-compact")).toBe(true);
    expect(host.querySelector('[data-testid="chat-transcript-content"]')?.className).not.toContain("@[1200px]:");
    expect(host.querySelector('[data-testid="chat-transcript-content"]')?.className).toContain("max-w-[760px]");
  });

  it("5. 老板界面硬需求 #2: App 宿主打开助手页讨论组时仅存在 1 根右侧列，RoomMemberDock 收编于 FloatingActionCard 正下方纵向单列", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();
    localStorage.setItem("syn-ui:active-view", JSON.stringify("bots"));

    const now = "2026-12-10T10:00:00.000Z";
    const room: DiscussionRoom = {
      roomId: "room-single-dock",
      title: "单右栏验收群",
      mode: "blind",
      members: [
        { memberId: "m1", label: "总控", entryId: "claude", modelId: "m-1", enabled: true },
        { memberId: "m2", label: "审查", entryId: "claude", modelId: "m-1", enabled: true },
      ],
      archived: false,
      trimmedCount: 0,
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
    const snapshot = KernelSnapshot.parse({
      machine: { machineId: "m1", displayName: "本机", hostname: "h", osKind: "linux" },
      epoch: "e1",
      seq: 1,
      projects: [{ projectId: "p1", machineId: "m1", name: "系统", cwd: "/tmp/p", isSystem: true, createdAt: now, updatedAt: now }],
      entries: [{ id: "claude", label: "Claude", command: "claude", installed: true, automationAllowed: true, defaultModelId: "m-1", models: [{ modelId: "m-1", name: "M1" }], capabilities: { mcp: false, loadSession: true, cancel: true, nativeCompact: false } }],
      threads: [],
      bots: [],
      schedules: [],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });

    vi.spyOn(wb, "bootstrap").mockResolvedValue();
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }) => {
        if (reqPath === "/api/rooms") return schema.parse({ rooms: [room] });
        if (reqPath === `/api/rooms/${room.roomId}`) return schema.parse(room);
        if (reqPath === "/api/inbox") return schema.parse(makeInbox("n1", []));
        if (reqPath.startsWith("/api/workflows")) return schema.parse({ items: [] });
        return schema.parse({});
      },
      getSettings: vi.fn().mockResolvedValue({}),
      getInbox: vi.fn().mockResolvedValue(makeInbox("n1", [])),
    } as never);

    wb.useWorkbench.setState({
      nodes: { n1: { config: { nodeId: "n1", label: "本机", baseUrl: "http://127.0.0.1:1", token: "t", isLocal: true }, status: "online", snapshot } },
    });
    applyRoomDetail("n1", room);
    selectDiscussionRoom({ nodeId: "n1", roomId: room.roomId });

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    onTestFinished(() => { act(() => root.unmount()); host.remove(); });

    await act(async () => root.render(h(App)));
    await vi.waitFor(() => {
      const dock = host.querySelector('[data-testid="room-member-dock"]');
      expect(dock).toBeTruthy();
      expect(dock?.getAttribute("data-dock-mode")).toBe("embedded");
    });

    // Only ONE right dock column exists, and DiscussionRoomView has NO inline <aside>
    const roomView = host.querySelector('[data-testid="discussion-room-view"]')!;
    expect(roomView).toBeTruthy();
    expect(roomView.querySelector('[data-testid="room-member-dock"]')).toBeNull();
    expect(roomView.querySelectorAll("aside")).toHaveLength(0);

    const rightDock = host.querySelector<HTMLElement>('[data-testid="chat-right-dock"]')!;
    expect(rightDock).toBeTruthy();
    expect(rightDock.hidden).toBe(false);
    expect(host.querySelectorAll('[data-testid="room-member-dock"]')).toHaveLength(1);

    const floatingCard = rightDock.querySelector<HTMLElement>('[data-testid="floating-action-card"]')!;
    const memberDock = rightDock.querySelector<HTMLElement>('[data-testid="room-member-dock"]')!;
    const slot = rightDock.querySelector<HTMLElement>('[data-testid="room-dock-slot"]')!;
    const rightPanelBody = rightDock.querySelector<HTMLElement>('[data-testid="right-panel-body"]')!;
    // 2026-12-16 #wave2-b 需求变更：旧预期向下箭头(floating-drawer-toggle)反映右侧抽屉展开态(aria-expanded=true) → 本人新定向下箭头改为“更多入口”开关(floating-more-entries-toggle)，默认收起(aria-expanded=false)且不再控制右侧抽屉开关（出处：syn-evolution-2026-12-13.md#wave2-b）
    const moreToggle = floatingCard.querySelector<HTMLButtonElement>('[data-testid="floating-more-entries-toggle"]')!;
    expect(floatingCard).toBeTruthy();
    expect(moreToggle).toBeTruthy();
    expect(moreToggle.getAttribute("aria-expanded")).toBe("false");
    expect(memberDock.getAttribute("aria-hidden")).toBe("false");
    expect(slot.hidden).toBe(false);
    expect(rightPanelBody.hidden).toBe(true);
    // FloatingActionCard comes BEFORE room-dock-slot / RoomMemberDock vertically inside the single right dock
    expect(floatingCard.compareDocumentPosition(memberDock) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Switching to another right mode (e.g. bot) via FloatingActionCard hides room-dock-slot & syncs aria-hidden!
    const botModeBtn = floatingCard.querySelector<HTMLButtonElement>('[data-testid="top-right-mode-bot"]')!;
    await act(async () => botModeBtn.click());
    expect(rightPanelBody.hidden).toBe(false);
    expect(slot.hidden).toBe(true);
    expect(memberDock.getAttribute("aria-hidden")).toBe("true");

    // Clicking 群成员 button restores RoomMemberDock and hides right-panel-body
    const toggleRoomDockBtn = roomView.querySelector<HTMLButtonElement>('[data-testid="toggle-room-dock-btn"]')!;
    await act(async () => toggleRoomDockBtn.click());
    expect(slot.hidden).toBe(false);
    expect(rightPanelBody.hidden).toBe(true);
    expect(memberDock.getAttribute("aria-hidden")).toBe("false");

    // Clicking FloatingActionCard collapse button synchronously collapses roomDock & rightDock (not stuck, no ghost collapse)
    const collapseCardBtn = floatingCard.querySelector<HTMLButtonElement>('[data-testid="floating-card-collapse-btn"]')!;
    await act(async () => collapseCardBtn.click());
    expect(rightDock.hidden).toBe(true);
    expect(JSON.parse(localStorage.getItem("syn-ui:rooms-dock-open") ?? "true")).toBe(false);
    const pillBtn = host.querySelector<HTMLButtonElement>('[data-testid="floating-action-card"][data-floating-state="collapsed"]')!;
    expect(pillBtn).toBeTruthy();

    // Expanding back from pill on Chat view leaves card expanded consistently
    const chatNavBtn = host.querySelector<HTMLButtonElement>('[data-rail-nav-id="chat"]')!;
    await act(async () => chatNavBtn.click());
    const chatPill = host.querySelector<HTMLButtonElement>('[data-testid="floating-action-card"][data-floating-state="collapsed"]')!;
    expect(chatPill).toBeTruthy();
    await act(async () => chatPill.click());
    expect(host.querySelector('[data-testid="floating-action-card"][data-floating-state="expanded"]')).toBeTruthy();
  });

  it("6. Windows 顶栏避让: useTitlebarInset 为真时 DiscussionRoomView 顶栏带 pr-[138px]（leftInset 时带 pl-7）", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const now = "2026-12-10T10:00:00.000Z";
    const room: DiscussionRoom = {
      roomId: "room-win-inset",
      title: "Windows 顶栏避让群",
      mode: "blind",
      members: [{ memberId: "m1", label: "成员1", entryId: "claude", modelId: "m-1", enabled: true }],
      archived: false,
      trimmedCount: 0,
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      request: async (p: string, s: { parse: (v: unknown) => unknown }) => s.parse(p.includes("/api/rooms/") ? room : {}),
    } as never);
    applyRoomDetail("n1", room);
    wb.useWorkbench.setState({
      nodes: { n1: { config: { nodeId: "n1", label: "主机", baseUrl: "http://127.0.0.1:1", token: "t", isLocal: true }, status: "online" } },
    });

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    onTestFinished(() => { act(() => root.unmount()); host.remove(); });

    window.synDesktop = { platform: "win32" } as never;
    await act(async () => root.render(
      h(RightPanelContext.Provider, { value: { open: false, toggle: vi.fn(), rightDockOpen: false, leftInset: true } },
        h(DiscussionRoomView, { nodeId: "n1", roomId: "room-win-inset" }),
      ),
    ));

    const header = host.querySelector<HTMLElement>('[data-testid="discussion-room-view"] header')!;
    expect(header.className).toContain("pr-[138px]");
    expect(header.className).toContain("pl-7");
  });
});
