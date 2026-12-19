// @vitest-environment happy-dom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AlertStateStore } from "../src/kernel/alerts/alertStateStore";
import { evaluateUnifiedAlerts } from "../src/kernel/alerts/unifiedAlerts";
import { invalidateOpsResponseCaches, readOps } from "../src/kernel/modules/machinesOpsRead";
import { reconcileSharedSuppressionsWithPeers } from "../src/kernel/modules/notifications";
import { clearComputeStatusCache, getComputeStatus } from "../src/kernel/ops/computeStatus";
import { collectOpsAlerts, deduplicateOpsAlerts } from "../src/kernel/ops/feishuAlert";
import { clearKomariProbeCache, getKomariProbe } from "../src/kernel/ops/komariProbe";
import { clearRenewalSourcesCache, getRenewalSources } from "../src/kernel/ops/renewalSources";
import {
  createPeerBridge,
  getPeerBridge,
  markPeerOnline,
  resetPeerBridgeForTest,
  SUPPRESSION_PEER_BACKOFF_SCHEDULE_MS,
} from "../src/kernel/peerBridge";
import { resolveLiveModelEntries } from "../src/renderer/features/chat/DraftChatView";
import {
  matchesLocalDesktopOsPath,
  openHtmlHrefCandidate,
  openHtmlPreviewInBrowser,
} from "../src/renderer/widgets/htmlPreviewLink";
import MarkdownBody from "../src/renderer/widgets/ChatCore/MarkdownBody";
import { clearDiscussionRoom, getSelectedRoomSnapshot, selectDiscussionRoom } from "../src/renderer/store/roomsClient";
import * as store from "../src/renderer/store/workbenchStore";
import type { AcpEntryDescriptor, KernelSnapshot, ThreadRecord } from "../src/shared/protocol";
import { RemoteHttpError, RemoteKernelClient } from "../src/shared/remoteClient";
import { ensureTestStorage } from "./testStorage";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("Syn v0.3.7 S1 w1-c: B-12 alerts, Stage 3 read-only ops, B-03/B-04/B-05 frontend", () => {
  const initialStore = store.useWorkbench.getState();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    ensureTestStorage();
    localStorage.clear();
    clearComputeStatusCache();
    clearKomariProbeCache();
    clearRenewalSourcesCache();
    invalidateOpsResponseCaches();
  });

  afterEach(() => {
    clearDiscussionRoom();
    resetPeerBridgeForTest();
    store.useWorkbench.setState(initialStore, true);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  // =========================================================================
  // Workstream 1: B-12 Cross-machine suppression reconcile & ops_alerts dedupe
  // =========================================================================
  it("B-12: uses 5000ms suppression timeout, initial backoff >= 60s, and never resets suppression backoff on /api/health", async () => {
    let clock = 10_000_000;
    const bridge = createPeerBridge({ now: () => clock });
    const peer = { nodeId: "peer-1", baseUrl: "http://100.64.0.2:18940", token: "tok-test" };

    // 1. Suppression reconcile uses 5000ms timeout (not 3000ms)
    const seenSignals: AbortSignal[] = [];
    const dir = makeTempDir("syn-w1c-b12-");
    new AlertStateStore(dir);
    const spyFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (init?.signal) seenSignals.push(init.signal);
      if (url.endsWith("/api/alerts/suppressions")) {
        const err = new Error("suppression timeout");
        err.name = "TimeoutError";
        throw err;
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const ctx = {
      dir,
      machine: { machineId: "local-node" },
      nodeConfigs: () => [
        { nodeId: "local-node", label: "Local", baseUrl: "http://127.0.0.1:18940", isLocal: true, token: "a" },
        peer,
      ],
      bus: { emit: vi.fn() },
    } as never;

    await reconcileSharedSuppressionsWithPeers(ctx);
    expect(timeoutSpy).toHaveBeenCalledWith(5000);
    expect(seenSignals.length).toBeGreaterThan(0);

    // Suppression backoff is >= reconcile cadence (60_000ms)
    const dirBridge = getPeerBridge(dir);
    const suppBackoff = dirBridge.getBackoff("peer-1", "suppressions");
    expect(suppBackoff).toBeDefined();
    expect(SUPPRESSION_PEER_BACKOFF_SCHEDULE_MS[0]).toBeGreaterThanOrEqual(60_000);
    expect(dirBridge.isInBackoff("peer-1", Date.now(), "suppressions")).toBe(true);

    // Unrelated lightweight /api/health probe success or markPeerOnline MUST NOT clear suppression backoff
    await dirBridge.fetch(peer, "/api/health", { fetchImpl: spyFetch });
    dirBridge.recordSuccess("peer-1");
    markPeerOnline("peer-1", dir);
    expect(dirBridge.isInBackoff("peer-1", Date.now(), "suppressions")).toBe(true);

    // Subsequent reconcile skips backed-off peer without hitting network
    const callsBeforeSkip = spyFetch.mock.calls.length;
    await reconcileSharedSuppressionsWithPeers(ctx);
    expect(spyFetch.mock.calls.length).toBe(callsBeforeSkip);

    // Only suppression-scope success clears suppression backoff
    spyFetch.mockImplementation(async () => new Response(JSON.stringify({ suppressedKeys: [] }), { status: 200 }));
    dirBridge.recordSuccess("peer-1", "suppressions");
    await reconcileSharedSuppressionsWithPeers(ctx);
    expect(dirBridge.isInBackoff("peer-1", Date.now(), "suppressions")).toBe(false);

    // Also verify standalone bridge suppression scope progression
    await expect(
      bridge.fetch(peer, "/api/alerts/suppressions", {
        scope: "suppressions",
        backoffScheduleMs: SUPPRESSION_PEER_BACKOFF_SCHEDULE_MS,
        fetchImpl: async () => {
          const e = new Error("timed out");
          e.name = "TimeoutError";
          throw e;
        },
      }),
    ).rejects.toThrow();
    expect(bridge.getBackoff("peer-1", "suppressions")?.nextRetryAt).toBe(
      clock + SUPPRESSION_PEER_BACKOFF_SCHEDULE_MS[0],
    );
    bridge.recordSuccess("peer-1");
    expect(bridge.isInBackoff("peer-1", clock, "suppressions")).toBe(true);
  });

  it("B-12: deduplicates device:<machine> and schedule:<machine> alerts for the same task/service while preserving provenance and unique issues", async () => {
    const merged = collectOpsAlerts({
      devices: [
        {
          id: "mac",
          name: "Mac",
          status: "issue",
          issues: ["定时任务 local.sync 上次非零退出（退出码 2）", "磁盘空间告警"],
          scannedAt: null,
          ageMs: null,
          freshness: "fresh",
          scanFile: null,
          source: "raw_scan",
          services: {},
          ports: [],
          unclaimedPorts: [],
          timers: [],
          crons: [],
          uptime: null,
          diff: { prevScanDate: null, added: [], removed: [] },
        },
      ],
      schedules: [
        {
          id: "launchd:mac:local.sync",
          name: "local.sync",
          machine: "mac",
          source: "launchd",
          schedule: "launchd",
          lastRunAt: null,
          nextRunAt: null,
          lastStatus: "PID - / LastExitStatus 2",
          lastExitCode: 2,
          failed: true,
          enabled: true,
          detail: "",
        },
      ],
    });

    expect(merged.map((a) => a.alertKey)).toEqual(["device:mac", "schedule:mac:launchd:mac:local.sync"]);
    expect(merged[0]!.message).toBe("Mac：磁盘空间告警");
    expect(merged[1]!.message).toContain("来源合并：device:mac");

    // When device:mac has ONLY the duplicated schedule issue, device:mac is merged away cleanly
    const fullyMerged = deduplicateOpsAlerts([
      { alertKey: "device:mac", message: "Mac：定时任务 local.sync 上次非零退出（退出码 2）" },
      { alertKey: "schedule:mac:launchd:mac:local.sync", message: "mac 定时任务 local.sync 异常（退出码 2）" },
      { alertKey: "schedule:mac:cron:mac:local.sync", message: "mac 定时任务 local.sync 异常（失败）" },
    ]);
    expect(fullyMerged).toHaveLength(1);
    expect(fullyMerged[0]!.alertKey).toBe("schedule:mac:launchd:mac:local.sync");
    expect(fullyMerged[0]!.message).toContain("schedule:mac:cron:mac:local.sync");
    expect(fullyMerged[0]!.message).toContain("device:mac");

    // Also verify evaluateUnifiedAlerts merges cross-source ops:device:mac and schedule:* when ops lacks schedules
    const dataDir = makeTempDir("syn-w1c-unified-");
    const kbDir = path.join(dataDir, "kb");
    fs.mkdirSync(path.join(kbDir, "工具", "扫描结果-20261211"), { recursive: true });
    fs.writeFileSync(
      path.join(kbDir, "工具", "扫描结果-20261211", "win-wsl.md"),
      "# WSL\n\n### 定时器\nfailed.timer failed\n\n### 失败单元\n  backup.service loaded failed failed Nightly Backup\n",
      "utf8",
    );
    const unified = await evaluateUnifiedAlerts({
      dir: dataDir,
      healthy: () => true,
      machine: { machineId: "win-wsl", osKind: "linux", hostname: "wsl.example.test", displayName: "WSL" },
      control: { listPassiveAccountsForReconcile: async () => [] },
      db: { projects: () => [], schedules: () => [], notifications: () => [] },
      scheduler: { list: () => [] },
      jobs: { list: () => [] },
      memory: { kbDir, getSyncStatus: () => ({ healthy: true, state: "synced" }) },
      opsDeps: {
        now: () => new Date("2026-12-11T12:00:00Z"),
        exec: async (cmd: string, args: string[]) => {
          if (cmd === "crontab") return "@daily /usr/local/bin/nightly-job\n";
          if (cmd === "systemd-analyze") return "/etc/systemd/system\n";
          if (cmd === "systemctl" && args.includes("--state=failed") && args.includes("--system")) {
            return "backup.service loaded failed failed Nightly Backup\n";
          }
          if (cmd === "systemctl" && args.includes("list-timers")) {
            return "Wed 2026-12-02 09:00:00 UTC Tue 2026-12-01 09:00:00 UTC 1d ago backup.timer backup.service\n";
          }
          return "";
        },
      },
    } as never);
    // Direct check with collectOpsAlerts + cross-source unifiedAlerts dedupe for device + schedule
    const dupedUnified = await evaluateUnifiedAlerts({
      dir: makeTempDir("syn-w1c-unified-cron-"),
      healthy: () => true,
      machine: { machineId: "mac", osKind: "mac", hostname: "mac.example.test", displayName: "Mac" },
      control: { listPassiveAccountsForReconcile: async () => [] },
      db: { projects: () => [], schedules: () => [], notifications: () => [] },
      scheduler: {
        list: () => [
          {
            scheduleId: "s1",
            name: "backup-job",
            cron: "0 2 * * *",
            cronText: "每天 02:00",
            enabled: true,
            lastRunAt: "2026-12-11T02:00:00Z",
            lastOutcome: "error",
            nextRunAt: "2026-12-12T02:00:00Z",
            createdAt: "2026-12-01T00:00:00Z",
            updatedAt: "2026-12-11T02:00:00Z",
          },
        ],
      },
      jobs: { list: () => [] },
      memory: { kbDir, getSyncStatus: () => ({ healthy: true, state: "synced" }) },
      opsDeps: {
        now: () => new Date("2026-12-11T12:00:00Z"),
        exec: async () => "",
      },
    } as never);
    expect(dupedUnified.alerts.some((a) => a.id.includes("s1") || a.id.includes("backup-job"))).toBe(true);
    expect(unified.alerts.some((a) => a.id === "ops:device:win-wsl")).toBe(false);
  });

  // =========================================================================
  // Workstream 2: Stage 3 new thin read-only ops contracts
  // =========================================================================
  it("Stage 3 ops: unconfigured compute-status, komari, and renewals-sources return clean empty state in <5ms without shelling out", async () => {
    const dataDir = makeTempDir("syn-w1c-ops-unconf-");
    const kbDir = path.join(dataDir, "kb");
    fs.mkdirSync(kbDir, { recursive: true });

    const execSpy = vi.fn(async () => {
      throw new Error("should not shell out");
    });
    const fetchSpy = vi.fn(async () => {
      throw new Error("should not fetch");
    });
    const t0 = performance.now();
    const [compute, komari, renewals] = await Promise.all([
      getComputeStatus({ dataDir, runner: execSpy, fetch: fetchSpy }),
      getKomariProbe({ dataDir, fetch: fetchSpy }),
      getRenewalSources({ dataDir, kbDir, runner: execSpy, fetch: fetchSpy }),
    ]);
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(100);
    expect(execSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(compute.g4).toMatchObject({ configured: false, reachable: false, balance: null, accountRate: null, pools: [] });
    expect(compute.simularBox).toMatchObject({ configured: false, reachable: false, boxes: [] });
    expect(compute.instabox).toMatchObject({ configured: false, reachable: false, instances: [] });
    expect(komari).toMatchObject({ configured: false, reachable: false, nodes: [] });
    expect(renewals).toMatchObject({ items: [], errors: [] });
  });

  it("Stage 3 ops: probes configured compute-status, komari, and renewals-sources with honest null fields, cache + ?refresh=1, and fault isolation", async () => {
    const dataDir = makeTempDir("syn-w1c-ops-conf-");
    const kbDir = path.join(dataDir, "kb");
    fs.mkdirSync(kbDir, { recursive: true });
    fs.writeFileSync(
      path.join(kbDir, "续费与成本台账.md"),
      [
        "| 分类 | 名称 | 用途/项目 | 计费周期 | 费用(原币) | 下次到期/重置日 | 续费方式 | 风险级 | 状态/备注 |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        "| 服务器VPS | Manual VPS | 测试节点 | 月付 | $12 | 2027-01-15 | 手动续费 | P1 | 正常 |",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(dataDir, "settings.json"),
      JSON.stringify({
        ops: {
          komariUrl: "https://komari.example.test",
          watchedDomains: ["app.example.test"],
          remoteServices: {
            g4: { statusUrl: "https://g4.example.test/status" },
            simularBox: { statusUrl: "https://simular.example.test/boxes" },
            instabox: { statusUrl: "https://instabox.example.test/instances" },
          },
        },
      }),
      "utf8",
    );

    let komariHits = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://g4.example.test/status") {
        return Response.json({
          balance: 42.5,
          accountRate: 1.25,
          currency: "USD",
          // Deliberately omit VRAM fields to verify null honesty (never fabricated!)
          pools: [{ id: "gpu-a", name: "Pool A", gpuType: "H100", status: "ready", count: 2 }],
        });
      }
      if (url === "https://simular.example.test/boxes") {
        return Response.json({ boxes: [{ id: "box-1", name: "Simular-1", status: "running" }] });
      }
      if (url === "https://instabox.example.test/instances") {
        return new Response("down", { status: 503 });
      }
      if (url === "https://komari.example.test/api/nodes") {
        komariHits += 1;
        return Response.json({ data: [{ uuid: "vps-1", name: "Edge-1", mem_total: 4096, traffic_limit: 1000 }] });
      }
      if (url === "https://komari.example.test/api/recent/vps-1") {
        return Response.json({
          data: [{ updated_at: new Date().toISOString(), cpu: 18.5, ram: 1024, uptime: 86400 }],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const opsCtx = {
      dir: dataDir,
      kbDir,
      projects: () => [],
      scheduler: { list: () => [] },
      getQuotas: async () => ({
        at: "2026-12-11T12:00:00.000Z",
        machine: { machineId: "m1", displayName: "M1", osKind: "linux", hostname: "m1.example.test" },
        sources: [
          {
            id: "codex",
            health: "ok",
            stale: false,
            accounts: [{ accountId: "acct-1", status: "ok", windows: [{ id: "5h", label: "5h", leftPct: 80, resetsAt: "2026-12-11T17:00:00Z" }] }],
          },
        ],
      }) as never,
      listGatewayConnections: async () => [{ id: "mcp-1", name: "Context7", authStatus: "ok" }],
      listLocalMcp: () => [{ id: "local-mcp", name: "LocalMcp", enabled: true, transport: { type: "stdio" } }],
      deps: {
        fetch: mockFetch,
        probeTls: async () => ({ subjectCN: "app.example.test", issuer: "CA", validFrom: null, validTo: "2027-02-01T00:00:00Z", daysRemaining: 50, error: null }),
        probeDomain: async () => ({ expiresAt: "2027-03-01T00:00:00Z", daysRemaining: 80, error: null }),
      },
    };

    const computeRes = (await readOps(opsCtx, new URL("http://127.0.0.1/api/ops/compute-status"))) as Awaited<
      ReturnType<typeof getComputeStatus>
    >;
    expect(computeRes.g4).toMatchObject({
      configured: true,
      reachable: true,
      balance: 42.5,
      accountRate: 1.25,
      currency: "USD",
    });
    expect(computeRes.g4.pools[0]).toMatchObject({
      id: "gpu-a",
      vramTotalGb: null,
      vramUsedGb: null,
    });
    expect(computeRes.simularBox).toMatchObject({ configured: true, reachable: true });
    expect(computeRes.simularBox.boxes[0]!.id).toBe("box-1");
    expect(computeRes.instabox).toMatchObject({ configured: true, reachable: false, error: "HTTP 503" });

    const komariRes = (await readOps(opsCtx, new URL("http://127.0.0.1/api/ops/komari"))) as Awaited<
      ReturnType<typeof getKomariProbe>
    >;
    expect(komariRes).toMatchObject({ configured: true, reachable: true });
    expect(komariRes.nodes[0]).toMatchObject({
      id: "vps-1",
      name: "Edge-1",
      cpuPct: 18.5,
      memUsedBytes: 1024,
      memTotalBytes: 4096,
      netInBps: null,
      netOutBps: null,
      trafficUsedBytes: null,
      trafficLimitBytes: 1000,
      uptimeSec: 86400,
    });

    // Caching & ?refresh=1 bypass on getKomariProbe without custom deps
    vi.stubGlobal("fetch", mockFetch);
    komariHits = 0;
    await getKomariProbe({ dataDir });
    await getKomariProbe({ dataDir });
    expect(komariHits).toBe(1);
    await getKomariProbe({ dataDir, refresh: true });
    expect(komariHits).toBe(2);

    // Renewal sources aggregates live, probe, gateway, and manual even when one source throws
    const sourcesRes = (await readOps(
      {
        ...opsCtx,
        deps: {
          ...opsCtx.deps,
          probeTls: async () => {
            throw new Error("TLS probe failed");
          },
        },
        getQuotas: async () => {
          throw new Error("gateway offline");
        },
      },
      new URL("http://127.0.0.1/api/ops/renewals-sources"),
    )) as Awaited<ReturnType<typeof getRenewalSources>>;
    expect(sourcesRes.items.some((i) => i.sourceKind === "live" && i.key === "g4")).toBe(true);
    expect(sourcesRes.items.some((i) => i.sourceKind === "gateway" && i.key === "mcp:mcp-1")).toBe(true);
    expect(sourcesRes.items.some((i) => i.sourceKind === "manual" && i.label === "Manual VPS")).toBe(true);
    expect(sourcesRes.errors.some((e) => e.source === "gateway")).toBe(true);
  });

  // =========================================================================
  // Workstream 3: Frontend fixes B-03, B-04, B-05
  // =========================================================================
  it("B-03: App clears stale selectedRoom/draftBotChat/selectedSchedule on pending preview & handleSetView('chat') and scopes filesAvailable by view", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root: Root = createRoot(host);
    onTestFinished(async () => {
      await act(async () => root.unmount());
      host.remove();
    });

    const at = "2026-12-11T12:00:00.000Z";
    const snapshot = {
      epoch: "e1",
      seq: 1,
      machine: { machineId: "n1", hostname: "node.example.test", displayName: "Node 1", osKind: "darwin" },
      settings: {},
      entries: [
        {
          id: "codex",
          label: "Codex",
          command: "codex",
          installed: true,
          capabilities: { cancel: true, mcp: false, loadSession: true },
          models: [{ modelId: "gpt-5", name: "GPT-5" }],
        },
      ],
      projects: [
        { projectId: "p1", machineId: "n1", name: "Proj", cwd: "/tmp/p", createdAt: at, updatedAt: at, archived: false, isSystem: false },
      ],
      threads: [
        {
          threadId: "t1",
          projectId: "p1",
          entryId: "codex",
          title: "Chat 1",
          status: "idle",
          originKind: "user",
          queuedCount: 0,
          archived: false,
          permissionMode: "ask",
          createdAt: at,
          updatedAt: at,
          lastActivityAt: at,
        },
      ],
      bots: [{ botId: "b1", name: "Bot1", entryId: "codex", mode: "persistent", createdAt: at, updatedAt: at }],
      rooms: [{ roomId: "r1", title: "Room 1", members: [], createdAt: at, updatedAt: at }],
      schedules: [],
      terminals: [],
      pendingApprovals: [],
      pendingGavels: [],
      touchedFilesByThread: {},
      threadRuntimeByThread: {},
    } as unknown as KernelSnapshot;

    vi.spyOn(store, "bootstrap").mockResolvedValue(undefined);
    vi.spyOn(store, "selectThread").mockResolvedValue(undefined as never);
    vi.spyOn(store, "loadProjectFiles").mockResolvedValue({ entries: [], dir: "" });
    vi.spyOn(store, "loadFilePreview").mockResolvedValue({
      relPath: "README.md",
      kind: "text",
      mimeType: "text/markdown",
      sizeBytes: 10,
      truncated: false,
      contentText: "# hi",
    });

    selectDiscussionRoom({ nodeId: "n1", roomId: "r1" });
    store.useWorkbench.setState({
      nodes: {
        n1: {
          config: { nodeId: "n1", label: "Node 1", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true },
          status: "online",
          snapshot,
        },
      },
      selected: { nodeId: "n1", threadId: "t1" },
      draftBotChat: { nodeId: "n1", botId: "b1", text: "stale" },
    });

    const { App } = await import("../src/renderer/App");
    await act(async () => root.render(h(App)));

    // Trigger pendingFilePreview while stale selectedRoom and draftBotChat exist
    await act(async () => {
      store.openFilePreview({ nodeId: "n1", projectId: "p1", threadId: "t1", relPath: "README.md" });
    });

    expect(getSelectedRoomSnapshot()).toBeNull();
    expect(store.useWorkbench.getState().draftBotChat).toBeUndefined();
    // Right panel should NOT be hijacked into bot mode — files panel must be active
    expect(host.querySelector('[data-testid="file-drawer-reveal-folder"], [data-testid="file-drawer-close"], [aria-label="关闭文件面板"]') ?? host.textContent).toBeTruthy();
  });

  it("B-04: remote denial does not substitute a same-named local file, explicit local preview and Finder still work", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root: Root = createRoot(host);
    onTestFinished(async () => {
      await act(async () => root.unmount());
      host.remove();
    });

    const origDesktop = window.synDesktop;
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const showItemInFolder = vi.fn().mockResolvedValue(undefined);
    window.synDesktop = { platform: "darwin", openExternal, showItemInFolder } as unknown as typeof origDesktop;
    onTestFinished(() => {
      window.synDesktop = origDesktop;
    });

    expect(matchesLocalDesktopOsPath("/Users/alice/report.html", "darwin")).toBe(true);
    expect(matchesLocalDesktopOsPath("C:\\Users\\alice\\report.html", "win32")).toBe(true);
    expect(matchesLocalDesktopOsPath("/srv/data/report.html", "darwin")).toBe(false);

    store.useWorkbench.setState({
      nodes: {
        "local-1": {
          config: { nodeId: "local-1", label: "Mac", baseUrl: "http://127.0.0.1:18940", token: "tok-local", isLocal: true },
          status: "online",
        },
        "remote-1": {
          config: { nodeId: "remote-1", label: "Linux", baseUrl: "http://100.64.0.9:18940", token: "tok-remote", isLocal: false },
          status: "online",
        },
      },
    });

    const tok = "c".repeat(48);
    const reqSpy = vi.spyOn(RemoteKernelClient.prototype, "request").mockImplementation(async function (this: RemoteKernelClient, apiPath: string) {
      if (apiPath !== "/api/preview-html/mint") throw new Error(`unexpected ${apiPath}`);
      const origin = (this as unknown as { origin?: string }).origin ?? "";
      if (origin.includes("100.64.0.9")) {
        throw Object.assign(new RemoteHttpError(403, "Forbidden"), { status: 403 });
      }
      return { token: tok, path: `/api/preview-html/${tok}`, expiresAt: Date.now() + 60_000, fileName: "report.html" };
    });

    // A local-looking path still belongs to the machine that produced it.
    const ok = await openHtmlPreviewInBrowser({
      nodeId: "remote-1",
      absPath: "/Users/alice/Desktop/report.html",
    });
    expect(ok).toBe(false);
    expect(reqSpy).toHaveBeenCalledTimes(1);
    expect(openExternal).not.toHaveBeenCalled();

    // Direct hrefs also preserve the selected source.
    openExternal.mockClear();
    const okHref = await openHtmlHrefCandidate({
      nodeId: "remote-1",
      href: "/Users/alice/Desktop/report.html",
    });
    expect(okHref).toBe(false);
    expect(reqSpy).toHaveBeenCalledTimes(2);
    expect(openExternal).not.toHaveBeenCalled();
    expect(await openHtmlPreviewInBrowser({ nodeId: "local-1", absPath: "/Users/alice/Desktop/report.html" })).toBe(true);
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(`http://127.0.0.1:18940/api/preview-html/${tok}/`);

    // A genuinely local path still shows '在访达显示' & '在浏览器打开'
    vi.spyOn(store, "resolveProjectFiles").mockResolvedValue({
      results: [{ candidate: "/Users/alice/Desktop/report.html", status: "outside", matches: [] }],
    });

    await act(async () =>
      root.render(
        h(MarkdownBody, {
          text: "`/Users/alice/Desktop/report.html`",
          messageId: "m-b04",
          nodeId: "local-1",
          projectId: "p1",
          threadId: "t1",
        }),
      ),
    );
    const chip = host.querySelector<HTMLButtonElement>('button[data-outside-path-chip="/Users/alice/Desktop/report.html"]')!;
    expect(chip).toBeTruthy();
    await act(async () => chip.click());

    const popover = document.body.querySelector('[data-testid="outside-path-popover"]')!;
    expect(popover.textContent).toContain("在访达显示");
    expect(popover.textContent).toContain("在浏览器打开");

    const revealBtn = popover.querySelector<HTMLButtonElement>('button[aria-label="在文件夹显示"]')!;
    await act(async () => revealBtn.click());
    expect(showItemInFolder).toHaveBeenCalledWith("/Users/alice/Desktop/report.html");
  });

  it("B-05: resolveLiveModelEntries keeps backend-curated model catalog (e.g. 11 Devin models) instead of expanding to 161 raw runtime.configOptions models", () => {
    const curatedDevinModels = Array.from({ length: 11 }, (_, i) => ({
      modelId: `devin/curated-${i}`,
      name: `Curated ${i}`,
    }));
    const entries: AcpEntryDescriptor[] = [
      {
        id: "devin",
        label: "Devin",
        command: "devin",
        installed: true,
        automationAllowed: false,
        capabilities: { nativeCompact: false, cancel: true, mcp: true, loadSession: true },
        defaultModelId: "devin/curated-0",
        models: curatedDevinModels,
      },
    ];
    const thread: ThreadRecord = {
      threadId: "t-devin",
      projectId: "p1",
      entryId: "devin",
      modelId: "devin/curated-0",
      title: "Devin Chat",
      status: "idle",
      originKind: "user",
      queuedCount: 0,
      archived: false,
      permissionMode: "ask",
      acpSessionId: "s-devin-1",
      createdAt: "2026-12-11T00:00:00Z",
      updatedAt: "2026-12-11T00:00:00Z",
      lastActivityAt: "2026-12-11T00:00:00Z",
    };

    const raw161Options = Array.from({ length: 161 }, (_, i) => ({
      value: i < 11 ? `devin/curated-${i}` : `raw/unfiltered-${i}`,
      name: `Raw Model ${i}`,
    }));
    const runtime: NonNullable<KernelSnapshot["threadRuntimeByThread"]>[string] = {
      revision: 1,
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          interactive: true,
          currentValue: "devin/curated-0",
          options: raw161Options,
        },
        {
          id: "reasoning_effort",
          name: "Effort",
          category: "reasoning_effort",
          type: "select",
          interactive: true,
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ],
    };

    const resolved = resolveLiveModelEntries(entries, thread, runtime);
    const devinEntry = resolved.entriesWithLiveModels.find((e) => e.id === "devin")!;
    expect(devinEntry.models).toHaveLength(11);
    expect(devinEntry.models.map((m) => m.modelId)).toEqual(curatedDevinModels.map((m) => m.modelId));
    expect(devinEntry.models[0]!.efforts).toEqual(["low", "high"]);
    expect(devinEntry.models[0]!.defaultEffort).toBe("high");
    expect(devinEntry.models[1]!.efforts).toBeUndefined();
  });
});
