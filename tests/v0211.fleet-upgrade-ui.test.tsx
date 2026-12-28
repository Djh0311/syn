// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { UpgradesPanel } from "../src/renderer/features/ops/UpgradesPanel";
import * as api from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import {
  loadFleetUpgradeStatus,
  UPGRADE_RESUME_STORAGE_KEY,
  UPGRADE_RESUME_TTL_MS,
  clearUpgradeResume,
  readUpgradeResume,
  saveUpgradeResume,
  tryRestoreUpgradeResume,
  type FleetUpgradeJob,
  type FleetUpgradePlan,
} from "../src/renderer/store/upgradeResume";
import { ensureTestStorage } from "./testStorage";

const basePlan: FleetUpgradePlan = {
  planId: "plan-0211",
  planDigest: "sha256:plan-digest-0211",
  createdAt: "2026-12-09T01:00:00Z",
  currentVersion: "0.2.10",
  targetVersion: "0.2.11",
  requiresGavel: true,
  gavelCategory: "architecture_or_service_switch",
  gavelSummary: "将 WSL 后端与 Windows 桌面端统一切换至 0.2.11",
  targets: [
    {
      nodeId: "wsl-local",
      label: "WSL 主节点",
      platform: "wsl",
      strategy: "wsl-systemd-detached",
      currentVersion: "0.2.10",
      targetVersion: "0.2.11",
      ready: true,
    },
    {
      nodeId: "win-desktop",
      label: "Windows 桌面端",
      platform: "win32",
      strategy: "win-delta-handoff",
      currentVersion: "0.2.10",
      targetVersion: "0.2.11",
      ready: true,
    },
  ],
  warnings: [],
};

function makeJob(overrides: Partial<FleetUpgradeJob> = {}): FleetUpgradeJob {
  return {
    jobId: "job-0211",
    planDigest: "sha256:plan-digest-0211",
    targetVersion: "0.2.11",
    previousVersion: "0.2.10",
    status: "running",
    currentStage: "backend",
    startedAt: "2026-12-09T01:05:00Z",
    updatedAt: "2026-12-09T01:05:05Z",
    stages: [
      { stage: "prepare", status: "succeeded" },
      { stage: "authorize", status: "succeeded" },
      { stage: "backend", status: "running" },
      { stage: "desktop", status: "pending" },
      { stage: "verify", status: "pending" },
    ],
    targets: [
      {
        nodeId: "wsl-local",
        label: "WSL 主节点",
        platform: "wsl",
        strategy: "wsl-systemd-detached",
        status: "running",
        previousVersion: "0.2.10",
        activeVersion: null,
        rolledBack: false,
      },
      {
        nodeId: "win-desktop",
        label: "Windows 桌面端",
        platform: "win32",
        strategy: "win-delta-handoff",
        status: "pending",
        previousVersion: "0.2.10",
        activeVersion: null,
        rolledBack: false,
      },
    ],
    ...overrides,
  };
}

const machine = { machineId: "m1", displayName: "WSL", hostname: "wsl-host", osKind: "linux" as const };
const baseGatewayStatus = {
  machine,
  updatedAt: "2026-12-09T01:00:00Z",
  magpie: { installed: true, running: true, unobserved: false, ownership: "managed" as const, gatewayPort: 18941, webPort: 18942 },
  claude: { installed: false, loggedIn: false, mode: "structured" as const },
};
const baseUpgrades = { machine, at: "2026-12-09T01:00:00Z", components: [], history: [] };

describe("v0.2.11 W-A3 — FleetUpgradeCard, upgradeResume & Windows font clarity", () => {
  const initialState = api.useWorkbench.getState();
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    ensureTestStorage();
    clearResourceStore("upgrades:");
    clearUpgradeResume();
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    clearUpgradeResume();
    delete window.synDesktop;
    api.useWorkbench.setState(initialState, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("persists syn-ui:upgrade-resume beyond 5 minutes and cleans up expired/invalid records", () => {
    const t0 = 1_700_000_000_000;
    saveUpgradeResume(
      {
        jobId: "job-1",
        nodeId: "wsl-local",
        targetVersion: "0.2.11",
        selectedNodeId: "wsl-local",
        selectedThreadId: "thread-42",
        page: "usage",
      },
      t0,
    );

    expect(readUpgradeResume(t0 + 360_000)?.jobId).toBe("job-1");
    expect(readUpgradeResume(t0 + UPGRADE_RESUME_TTL_MS - 1000)).toMatchObject({
      jobId: "job-1",
      nodeId: "wsl-local",
      targetVersion: "0.2.11",
      selectedNodeId: "wsl-local",
      selectedThreadId: "thread-42",
      page: "usage",
    });

    expect(readUpgradeResume(t0 + UPGRADE_RESUME_TTL_MS + 1)).toBeNull();
    expect(sessionStorage.getItem(UPGRADE_RESUME_STORAGE_KEY)).toBeNull();

    sessionStorage.setItem(UPGRADE_RESUME_STORAGE_KEY, "{not-valid-json");
    expect(readUpgradeResume(t0)).toBeNull();
    expect(sessionStorage.getItem(UPGRADE_RESUME_STORAGE_KEY)).toBeNull();
  });

  it("identifies only this Mac handoff from history if the desktop quit before receiving its job number", async () => {
    const handoffId = crypto.randomUUID();
    const resume = { jobId: "fleet-" + handoffId, nodeId: "m", targetVersion: "0.2.11" };
    saveUpgradeResume(resume);
    api.useWorkbench.setState({ nodes: { m: { status: "online" } as never } });
    const match = makeJob({ status: "failed", jobId: resume.jobId });
    const other = makeJob({ status: "succeeded", jobId: "job-other" });
    const invoke = vi.spyOn(api, "invokeCapability").mockResolvedValue({
      result: { activeJob: other, history: [other, match] }, idempotentReplay: false,
    });
    const success = vi.spyOn(toast, "success").mockImplementation(() => "");
    const error = vi.spyOn(toast, "error").mockImplementation(() => "");
    const result = await tryRestoreUpgradeResume({ maxPolls: 1, waitOnlineTimeoutMs: 0 });
    expect(result?.job).toEqual(match);
    expect(invoke).toHaveBeenCalledWith("m", "fleet_upgrade_status", { jobId: resume.jobId });
    expect(error).toHaveBeenCalledOnce();
    expect(success).not.toHaveBeenCalled();
    expect(readUpgradeResume()).toBeNull();
    saveUpgradeResume({ ...resume, jobId: "pending-plan-legacy" });
    expect((await tryRestoreUpgradeResume({ maxPolls: 1 }))?.job).toBeNull();
    expect(success).not.toHaveBeenCalled();
  });

  it("does not replay completion notices, or take over a later selection after the original view was restored", async () => {
    api.useWorkbench.setState({ nodes: { m: { status: "online" } as never } });
    const success = vi.spyOn(toast, "success").mockImplementation(() => "");
    const select = vi.spyOn(api, "selectThread").mockImplementation(async (nodeId, threadId) => {
      api.useWorkbench.setState({ selected: { nodeId, threadId }, loading: false, detailError: false, rebuildError: false });
    });
    const note = { jobId: "job-0211", nodeId: "m", targetVersion: "0.2.11", selectedNodeId: "m", selectedThreadId: "chat" };
    saveUpgradeResume(note);
    const running = makeJob();
    const done = makeJob({ status: "succeeded" });
    vi.spyOn(api, "invokeCapability")
      .mockResolvedValueOnce({ result: { activeJob: running, history: [] }, idempotentReplay: false })
      .mockResolvedValue({ result: { activeJob: done, history: [] }, idempotentReplay: false });
    const restore = () => tryRestoreUpgradeResume({ maxPolls: 1 });
    expect((await restore())?.restoredThread).toBe(true);
    api.useWorkbench.setState({ selected: { nodeId: "m", threadId: "other" } });
    expect((await restore())?.job?.status).toBe("succeeded");
    expect(select).toHaveBeenCalledOnce();
    expect(success).toHaveBeenCalledOnce();
    expect(readUpgradeResume()).toBeNull();

    saveUpgradeResume(note);
    select.mockImplementationOnce(async () => api.useWorkbench.setState({ detailError: true }));
    expect((await restore())?.restoredThread).toBe(false);
    expect(readUpgradeResume()?.selectedThreadId).toBe("chat");
    expect((await restore())?.restoredThread).toBe(true);
    expect(success).toHaveBeenCalledTimes(2);
    expect(readUpgradeResume()).toBeNull();
  });

  it.each([false, true])("distinguishes snapshot auto-selection from a manual jump while connecting (manual=%s)", async (manual) => {
    const config = { nodeId: "m", label: "m", baseUrl: "http://127.0.0.1:0", token: "test", isLocal: false };
    api.useWorkbench.setState({ nodes: { m: { status: "offline", config } as never }, selected: undefined });
    saveUpgradeResume({
      jobId: "restoring", nodeId: "m", targetVersion: "0.2.11", selectedNodeId: "m", selectedThreadId: "saved", statusNotified: true,
    });
    const restoring = tryRestoreUpgradeResume({ waitOnlineTimeoutMs: 1000 });
    const snap = {
      epoch: "test", seq: 1, terminals: [], pendingGavels: [], projects: [{ projectId: "p" }],
      threads: ["default", "saved", "another"].map(threadId => ({ threadId, projectId: "p" })),
    };
    api.handleNodeSnapshot("m", config, snap as never, {} as never);
    expect(api.useWorkbench.getState().selected?.threadId).toBe("default");
    if (manual) await api.selectThread("m", "another");
    const select = vi.spyOn(api, "selectThread").mockImplementation(async (nodeId, threadId) => {
      api.useWorkbench.setState({ selected: { nodeId, threadId }, loading: false, detailError: false, rebuildError: false });
    });
    api.patchNodeView("m", { status: "online" });
    expect((await restoring)?.restoredThread).toBe(!manual);
    expect(select).toHaveBeenCalledTimes(manual ? 0 : 1);
    expect(api.useWorkbench.getState().selected?.threadId).toBe(manual ? "another" : "saved");
    expect(readUpgradeResume()).toBeNull();
  });

  it.each([false, true])("finishes the current history read if a snapshot replaces the startup read (manual=%s)", async manual => {
    const nodeId = "boot-" + manual;
    const config = { nodeId, label: nodeId, baseUrl: "http://127.0.0.1:0", token: "test", isLocal: false };
    const snapshot = {
      epoch: "boot", seq: 1, terminals: [], pendingGavels: [], projects: [{ projectId: "p" }],
      threads: ["saved", "other"].map(threadId => ({ threadId, projectId: "p" })),
    };
    const reads: Array<() => void> = [];
    const remote = {
      getThreadDetail: () => new Promise(resolve => {
        reads.push(() => resolve({ epoch: "boot", seq: 1, items: [], userPrompts: [] }));
      }),
    };
    api.connections.set(nodeId, { client: remote, socket: {} } as never);
    try {
      api.useWorkbench.setState({ nodes: { [nodeId]: { config, snapshot, status: "online" } as never }, selected: undefined });
      saveUpgradeResume({ jobId: "boot", nodeId, targetVersion: "0.3.7", selectedNodeId: nodeId, selectedThreadId: "saved", statusNotified: true });
      const restoring = tryRestoreUpgradeResume({ waitOnlineTimeoutMs: 0 });
      await vi.waitFor(() => expect(reads).toHaveLength(1));
      api.handleNodeSnapshot(nodeId, config, snapshot as never, remote as never);
      expect(reads).toHaveLength(2);
      reads[0]();
      await new Promise(resolve => setTimeout(resolve, 0));
      if (manual) void api.selectThread(nodeId, "other");
      for (const resolve of reads.slice(1)) resolve();
      await api.waitForThreadReady();
      expect((await restoring)?.restoredThread).toBe(!manual);
      expect(api.useWorkbench.getState().selected?.threadId).toBe(manual ? "other" : "saved");
      expect(readUpgradeResume()).toBeNull();
    } finally {
      api.connections.delete(nodeId);
    }
  });

  it.each([true, false])("drops a pending view after a later explicit navigation without discarding its receipt (notified=%s)", async statusNotified => {
    const data = {
      jobId: "late", ...(statusNotified && { statusNotified }), nodeId: "away", targetVersion: "0.3.7",
      selectedNodeId: "away", selectedThreadId: "late-thread",
    };
    const savedAt = Date.now() - 6 * 60_000;
    saveUpgradeResume(data, savedAt);
    await tryRestoreUpgradeResume({ waitOnlineTimeoutMs: 0 });
    expect(readUpgradeResume()).toMatchObject(data);
    // Snapshot defaults must still leave a future restore possible.
    await api.selectThread("here", "first", "snapshot");
    expect(readUpgradeResume()).toMatchObject(data);
    await api.selectThread("here", "picked");
    const delayed = readUpgradeResume();
    if (statusNotified) expect(delayed).toBeNull();
    else {
      expect(delayed).toMatchObject({ jobId: "late", savedAt });
      expect(delayed?.selectedThreadId).toBeUndefined();
    }
  });

  it("lets the user leave after the receipt arrives while the saved chat machine is offline", async () => {
    saveUpgradeResume({
      jobId: "job-0211", nodeId: "m", targetVersion: "0.2.11", selectedNodeId: "away", selectedThreadId: "old-chat",
    });
    api.useWorkbench.setState({ nodes: { m: { status: "online" } as never } });
    vi.spyOn(api, "invokeCapability").mockResolvedValue({
      result: { activeJob: makeJob({ status: "succeeded" }), history: [] }, idempotentReplay: false,
    });
    const success = vi.spyOn(toast, "success").mockImplementation(() => "");
    await tryRestoreUpgradeResume({ waitOnlineTimeoutMs: 0, maxPolls: 1 });
    expect(readUpgradeResume()).toMatchObject({ statusNotified: true, selectedThreadId: "old-chat" });
    await api.selectThread("m", "new-chat");
    expect(success).toHaveBeenCalledOnce();
    expect(readUpgradeResume()).toBeNull();
  });

  it("keeps a disconnected restore, but a confirmed missing job and deleted thread do not repeat on every startup", async () => {
    const data = { jobId: "gone", nodeId: "m", targetVersion: "0.2.11", selectedNodeId: "m", selectedThreadId: "deleted" };
    saveUpgradeResume(data);
    const select = vi.spyOn(api, "selectThread").mockImplementation(async () => {});
    const warn = vi.spyOn(toast, "warning").mockImplementation(() => "");
    const run = () => tryRestoreUpgradeResume({ waitOnlineTimeoutMs: 0, maxPolls: 2, pollIntervalMs: 1 });
    await run();
    expect(readUpgradeResume()).toMatchObject(data);
    api.useWorkbench.setState({ nodes: { m: { status: "online", snapshot: { threads: [] } } as never } });
    const invoke = vi.spyOn(api, "invokeCapability").mockResolvedValue({ result: { activeJob: null, history: [] }, idempotentReplay: false });
    await run();
    await run();
    expect(select).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(readUpgradeResume()).toBeNull();
  });

  it("does not consume a receipt when even one lookup fails before the job is visible", async () => {
    const data = { jobId: "job-0211", nodeId: "m", targetVersion: "0.2.11" };
    saveUpgradeResume(data);
    api.useWorkbench.setState({ nodes: { m: { status: "online" } as never } });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(api, "invokeCapability")
      .mockRejectedValueOnce(new Error("disconnected"))
      .mockResolvedValueOnce({ result: { activeJob: null, history: [] }, idempotentReplay: false })
      .mockResolvedValue({ result: { activeJob: makeJob({ status: "succeeded" }), history: [] }, idempotentReplay: false });
    const success = vi.spyOn(toast, "success").mockImplementation(() => "");
    const run = () => tryRestoreUpgradeResume({ waitOnlineTimeoutMs: 0, maxPolls: 2, pollIntervalMs: 1 });
    await run();
    expect(readUpgradeResume()).toMatchObject(data);
    expect(success).not.toHaveBeenCalled();
    await run();
    expect(success).toHaveBeenCalledOnce();
    expect(readUpgradeResume()).toBeNull();
  });

  it("warns once after a restart error followed by repeated confirmed misses", async () => {
    saveUpgradeResume({ jobId: "no-job", nodeId: "m", targetVersion: "0.2.11" });
    api.useWorkbench.setState({ nodes: { m: { status: "online" } as never } });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(api, "invokeCapability")
      .mockRejectedValueOnce(new Error("restarting"))
      .mockResolvedValue({ result: { activeJob: null, history: [] }, idempotentReplay: false });
    const warn = vi.spyOn(toast, "warning").mockImplementation(() => "");
    await tryRestoreUpgradeResume({ waitOnlineTimeoutMs: 0, maxPolls: 4, pollIntervalMs: 1 });
    expect(warn).toHaveBeenCalledOnce();
    expect(readUpgradeResume()).toBeNull();
  });

  it("tryRestoreUpgradeResume restores thread after reconnect, shows doctor summary toast, and clears storage", async () => {
    saveUpgradeResume({
      jobId: "job-restore",
      nodeId: "wsl-local",
      targetVersion: "0.2.11",
      selectedNodeId: "wsl-local",
      selectedThreadId: "thread-99",
      page: "chat",
    });

    api.useWorkbench.setState({
      nodes: {
        "wsl-local": {
          config: { nodeId: "wsl-local", label: "WSL", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true },
          status: "offline",
        } as never,
      },
    });

    const selectSpy = vi.spyOn(api, "selectThread").mockImplementation(async (nodeId, threadId) => {
      api.useWorkbench.setState({selected:{nodeId,threadId}, loading:false,detailError:false,rebuildError:false});
    });
    const toastSuccessSpy = vi.spyOn(toast, "success").mockImplementation(() => "");
    const completedJob = makeJob({
      jobId: "job-restore",
      status: "succeeded",
      currentStage: "verify",
      stages: [
        { stage: "prepare", status: "succeeded" },
        { stage: "authorize", status: "succeeded" },
        { stage: "backend", status: "succeeded" },
        { stage: "desktop", status: "succeeded" },
        { stage: "verify", status: "succeeded" },
      ],
      targets: [
        {
          nodeId: "wsl-local",
          label: "WSL 主节点",
          platform: "wsl",
          status: "succeeded",
          previousVersion: "0.2.10",
          activeVersion: "0.2.11",
          rolledBack: false,
          doctorHealthy: true,
          doctorSummary: "16/16 healthy",
        },
      ],
    });

    vi.spyOn(api, "invokeCapability").mockResolvedValue({
      result: { activeJob: null, history: [completedJob] },
      idempotentReplay: false,
    });

    const restorePromise = tryRestoreUpgradeResume({ waitOnlineTimeoutMs: 2000, pollIntervalMs: 10, maxPolls: 2 });
    setTimeout(() => {
      api.useWorkbench.setState({
        nodes: {
          "wsl-local": {
            config: { nodeId: "wsl-local", label: "WSL", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true },
            status: "online",
          } as never,
        },
      });
    }, 20);

    const outcome = await restorePromise;
    expect(outcome?.restoredThread).toBe(true);
    expect(selectSpy).toHaveBeenCalledWith("wsl-local", "thread-99");
    expect(toastSuccessSpy).toHaveBeenCalledWith(expect.stringContaining("16/16 healthy"), expect.any(Object));
    expect(sessionStorage.getItem(UPGRADE_RESUME_STORAGE_KEY)).toBeNull();
  });

  it("renders 5 stages in UpgradesPanel, executes fleet upgrade, blocks handoff when precheck fails, and triggers handoff when precheck passes", async () => {
    const winUpdaterPrecheck = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        mode: "win-delta",
        targetVersion: "0.2.11",
        expectedElectronVersion: "43.1.0",
        currentElectronVersion: "42.0.0",
        fileCount: 10,
        installDir: "C:\\SynV2",
        errors: ["Electron ABI 不匹配"],
        warnings: [],
      })
      .mockResolvedValueOnce({
        ok: true,
        mode: "win-delta",
        targetVersion: "0.2.11",
        expectedElectronVersion: "43.1.0",
        currentElectronVersion: "43.1.0",
        fileCount: 10,
        installDir: "C:\\SynV2",
        errors: [],
        warnings: [],
      });
    const winUpdaterHandoff = vi.fn().mockResolvedValue({ ok: true, willQuit: true });

    window.synDesktop = {
      platform: "win32",
      winUpdaterPrecheck,
      winUpdaterHandoff,
    } as unknown as typeof window.synDesktop;

    api.useWorkbench.setState({
      selected: { nodeId: "wsl-local", threadId: "thread-abc" },
      nodes: {
        "wsl-local": {
          config: { nodeId: "wsl-local", label: "WSL", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true },
          status: "online",
        } as never,
      },
    });

    vi.spyOn(api, "loadGatewayStatus").mockResolvedValue(baseGatewayStatus as never);
    vi.spyOn(api, "loadGatewayUpgrades").mockResolvedValue(baseUpgrades as never);
    vi.spyOn(api, "loadDesktopUpgradeStatus").mockRejectedValue(new Error("not desktop"));

    const runningJob = makeJob();
    const succeededJob = makeJob({
      status: "succeeded",
      currentStage: "verify",
      stages: [
        { stage: "prepare", status: "succeeded" },
        { stage: "authorize", status: "succeeded" },
        { stage: "backend", status: "succeeded" },
        { stage: "desktop", status: "succeeded" },
        { stage: "verify", status: "succeeded" },
      ],
      targets: [
        {
          nodeId: "wsl-local",
          label: "WSL 主节点",
          platform: "wsl",
          strategy: "wsl-systemd-detached",
          status: "succeeded",
          previousVersion: "0.2.10",
          activeVersion: "0.2.11",
          rolledBack: false,
          doctorHealthy: true,
          doctorSummary: "16/16 healthy",
        },
        {
          nodeId: "win-desktop",
          label: "Windows 桌面端",
          platform: "win32",
          strategy: "win-delta-handoff",
          status: "succeeded",
          previousVersion: "0.2.10",
          activeVersion: "0.2.11",
          rolledBack: false,
          doctorHealthy: true,
          doctorSummary: "16/16 healthy",
        },
      ],
    });

    let statusCall = 0;
    const invokeSpy = vi.spyOn(api, "invokeCapability").mockImplementation(async (_nodeId, capId) => {
      if (capId === "fleet_upgrade_plan") return { result: basePlan, idempotentReplay: false };
      if (capId === "fleet_upgrade_execute") {
        return {
          result: {
            ok: true,
            job: runningJob,
            desktopHandoff: { required: true, packageDir: "C:\\stage\\win-delta", installDir: "C:\\SynV2", targetVersion: "0.2.11" },
          },
          idempotentReplay: false,
        };
      }
      if (capId === "fleet_upgrade_status") {
        statusCall++;
        return {
          result: { activeJob: statusCall <= 1 ? null : succeededJob, history: statusCall <= 1 ? [] : [succeededJob] },
          idempotentReplay: false,
        };
      }
      throw new Error(`unexpected capability: ${capId}`);
    });

    await act(async () => root.render(<UpgradesPanel nodeId="wsl-local" />));

    expect(host.querySelector('[data-testid="fleet-upgrade-card"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="fleet-stage-prepare"]')?.textContent).toContain("构建与预检");
    expect(host.querySelector('[data-testid="fleet-stage-authorize"]')?.textContent).toContain("确认授权");
    expect(host.querySelector('[data-testid="fleet-stage-backend"]')?.textContent).toContain("后端平滑切换");
    expect(host.querySelector('[data-testid="fleet-stage-desktop"]')?.textContent).toContain("桌面端换包重连");
    expect(host.querySelector('[data-testid="fleet-stage-verify"]')?.textContent).toContain("双机体检回执");
    expect(host.querySelector('[data-testid="fleet-target-wsl-local"]')?.textContent).toContain("WSL 后台平滑升级");
    expect(host.querySelector('[data-testid="fleet-target-win-desktop"]')?.textContent).toContain("Windows 快速替换");

    const executeBtn = host.querySelector<HTMLButtonElement>('[data-testid="fleet-upgrade-execute-btn"]')!;
    // 1st click: precheck fails -> must abort handoff and clear resume state
    await act(async () => { executeBtn.click(); });
    expect(invokeSpy).toHaveBeenCalledWith("wsl-local", "fleet_upgrade_execute", {
      targetVersion: "0.2.11",
      planDigest: "sha256:plan-digest-0211",
    }, undefined);
    expect(winUpdaterPrecheck).toHaveBeenCalledTimes(1);
    expect(winUpdaterHandoff).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="fleet-upgrade-error"]')?.textContent).toContain("Electron ABI 不匹配");
    expect(sessionStorage.getItem(UPGRADE_RESUME_STORAGE_KEY)).toBeNull();

    // Wait for status poll to finish runningJob -> succeededJob so button re-enables, then test passing precheck
    await act(async () => { await new Promise((r) => setTimeout(r, 1700)); });
    expect(host.querySelector('[data-testid="fleet-upgrade-job-status"]')?.textContent).toContain("已完成");
    expect(host.querySelector('[data-testid="fleet-target-wsl-local"]')?.textContent).toContain("16/16 healthy");

    await act(async () => { executeBtn.click(); });
    expect(winUpdaterPrecheck).toHaveBeenCalledTimes(2);
    expect(winUpdaterHandoff).toHaveBeenCalledWith({
      packageDir: "C:\\stage\\win-delta",
      installDir: "C:\\SynV2",
      targetVersion: "0.2.11",
      relaunchAfter: true,
    });
    expect(readUpgradeResume()).toMatchObject({
      jobId: "job-0211",
      nodeId: "wsl-local",
      targetVersion: "0.2.11",
      selectedNodeId: "wsl-local",
      selectedThreadId: "thread-abc",
    });
  });

  it.each(["refused", "denied", "applied", "unavailable", "writeFailure", "slowBackend", "failedBackend", "adopted", "rolledBack"] as const)("Windows 交接与安装记录单独确认 %s", async mode => {
    const job = makeJob({ jobId: "fleet-" + crypto.randomUUID() });
    const desktopHandoff = { required: true, receiptRequired: true, platform: "win32", packageDir: "C:\\stage\\win-delta", targetVersion: job.targetVersion };
    const trace: string[] = [];
    let backendChecks = 0;
    let receiptId = "";
    let backupId = "pre-delta-fleet-" + crypto.randomUUID();
    const handoff = vi.fn(async () => { trace.push("handoff"); return { ok: mode !== "refused", error: "交接拒绝" }; });
    window.synDesktop = {
      platform: "win32", winUpdaterPrecheck: async () => ({ ok: true }), winUpdaterHandoff: handoff,
      desktopUpgradeStatus: async () => ({
        ...(mode === "writeFailure" && { failedDeltaBackupId: "pre-delta-" + job.jobId }),
        state: {
        activeVersion: job.targetVersion, activeAsarSha256: "a".repeat(64),
        history: [
          { backupId, action: "apply", version: job.targetVersion, asarSha256: "a".repeat(64), ok: true },
          ...(mode === "adopted" || mode === "rolledBack" ? [{ action: mode === "adopted" ? "adopt" : "rollback", ok: true }] : []),
        ],
      } }),
    } as unknown as typeof window.synDesktop;
    const config = { nodeId: "wsl-local", label: "WSL", baseUrl: "http://127.0.0.1:0", token: "test", isLocal: true };
    api.useWorkbench.setState({ nodes: { "wsl-local": { config, status: "online" } as never } });
    vi.spyOn(api, "loadGatewayStatus").mockResolvedValue(baseGatewayStatus as never);
    vi.spyOn(api, "loadGatewayUpgrades").mockResolvedValue(baseUpgrades as never);
    vi.spyOn(api, "loadDesktopUpgradeStatus").mockRejectedValue(new Error("not desktop"));
    vi.spyOn(api, "invokeCapability").mockImplementation(async (_node, id, input) => {
      const result = (data: unknown) => ({ result: data, idempotentReplay: false });
      if (id === "fleet_upgrade_plan") return result({ ...basePlan, desktopHandoff });
      if (id === "fleet_upgrade_status") {
        if (receiptId && job.targets[0].status === "running") {
          backendChecks++;
          if (mode === "slowBackend" && backendChecks === 1) throw Object.assign(Error("restarting"), { status: 503 });
          job.targets[0].status = mode === "failedBackend" ? "failed" : "succeeded";
        }
        return result({ activeJob: receiptId ? job : null, history: [] });
      }
      if (id === "fleet_upgrade_execute") {
        receiptId = String(input?.desktopReceiptId || "");
        return result({ ok: true, job, desktopHandoff });
      }
      if (id !== "fleet_upgrade_desktop_receipt") throw Error("unexpected " + id);
      expect(input?.receiptId).toBe(receiptId);
      expect(input?.jobId).toBe(job.jobId);
      trace.push(String(input?.event));
      if (input?.event === "claim" && mode === "denied") throw Object.assign(Error("桌面请求已失效"), { status: 409 });
      if (input?.event === "failed" && mode === "unavailable" && trace.length === 2) throw Error("暂时离线");
      const desktop = job.targets[1];
      desktop.status = (input?.event === "claim" || input?.event === "updater_started" || input?.event === "reconnect_verify")
        ? "running"
        : input?.event === "failed"
          ? "failed"
          : "succeeded";
      return result({ ok: true });
    });
    if (mode === "unavailable") handoff.mockImplementationOnce(async () => ({ ok: false, error: "启动失败" }));
    await act(async () => root.render(<UpgradesPanel nodeId="wsl-local" />));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="fleet-upgrade-execute-btn"]')!.click());
    expect(receiptId).toMatch(/^[a-f0-9-]{36}$/);
    if (mode === "slowBackend") {
      expect(handoff).not.toHaveBeenCalled();
      await act(async () => {
        await vi.waitFor(() => expect(handoff).toHaveBeenCalledTimes(1), { timeout: 3500 });
      });
    }
    if (mode === "failedBackend") {
      expect(handoff).not.toHaveBeenCalled();
      expect(trace).toEqual(["failed"]);
    } else if (mode === "denied") {
      expect(handoff).not.toHaveBeenCalled();
      expect(trace).toEqual(["claim"]);
    } else if (mode === "writeFailure") {
      await loadFleetUpgradeStatus("wsl-local", job.jobId);
      expect(trace).toEqual(["claim", "handoff", "updater_started", "failed"]);
    } else if (mode === "refused") {
      expect(trace).toEqual(["claim", "handoff", "failed"]);
    } else if (mode === "unavailable") {
      expect(readUpgradeResume()?.jobId).toBe(job.jobId);
      await loadFleetUpgradeStatus("wsl-local", job.jobId);
      expect(trace).toEqual(["claim", "failed", "failed"]);
    } else {
      expect(backendChecks).toBe(mode === "slowBackend" ? 2 : 1);
      expect(handoff).toHaveBeenCalledWith(expect.objectContaining({ fleetJobId: job.jobId }));
      await loadFleetUpgradeStatus("wsl-local", job.jobId);
      expect(trace).toEqual(["claim", "handoff", "updater_started"]);
      backupId = "pre-delta-" + job.jobId;
      await loadFleetUpgradeStatus("wsl-local", job.jobId);
      await loadFleetUpgradeStatus("wsl-local", job.jobId);
      expect(trace).toEqual(["claim", "handoff", "updater_started", mode === "rolledBack" ? "failed" : "installed"]);
    }
  });

  it.each(["win32", "darwin"])("never restarts %s or persists a resume when the backend explicitly rejects dispatch", async platform => {
    const winUpdaterHandoff = vi.fn().mockResolvedValue({ ok: true });
    window.synDesktop = {
      platform, winUpdaterHandoff, winUpdaterPrecheck: async () => ({ ok: true }),
    } as unknown as typeof window.synDesktop;
    const config = { nodeId: "wsl-local", label: "WSL", baseUrl: "http://127.0.0.1:0", token: "test", isLocal: true };
    api.useWorkbench.setState({ nodes: { "wsl-local": { config, status: "online" } as never } });
    vi.spyOn(api, "loadGatewayStatus").mockResolvedValue(baseGatewayStatus as never);
    vi.spyOn(api, "loadGatewayUpgrades").mockResolvedValue(baseUpgrades as never);
    vi.spyOn(api, "loadDesktopUpgradeStatus").mockRejectedValue(new Error("not desktop"));
    const desktopHandoff = { required: true, platform: "win32", packageDir: "C:\\stage\\win-delta", targetVersion: basePlan.targetVersion };
    const job = makeJob({ status: "failed", error: "升级已延后" });
    const invoke = vi.spyOn(api, "invokeCapability").mockImplementation(async (_nodeId, capId) => {
      if (capId === "fleet_upgrade_plan") return { result: { ...basePlan, desktopHandoff }, idempotentReplay: false };
      if (capId === "fleet_upgrade_status") return { result: { activeJob: null, history: [] }, idempotentReplay: false };
      if (capId === "fleet_upgrade_execute") return { result: { ok: false, job, desktopHandoff }, idempotentReplay: false };
      throw new Error("unexpected " + capId);
    });
    await act(async () => root.render(<UpgradesPanel nodeId="wsl-local" />));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="fleet-upgrade-execute-btn"]')!.click());
    expect(invoke.mock.calls.some(call => call[1] === "fleet_upgrade_execute")).toBe(true);
    expect(winUpdaterHandoff).not.toHaveBeenCalled();
    expect(readUpgradeResume()).toBeNull();
    expect(host.textContent).toContain(job.error);
  });

  it("P1-2: runs winUpdaterPrecheck before fleet_upgrade_execute when plan.desktopHandoff is present and aborts without calling execute on failure", async () => {
    const winUpdaterPrecheck = vi.fn().mockResolvedValue({
      ok: false,
      mode: "win-delta",
      targetVersion: "0.2.11",
      expectedElectronVersion: "44.0.0",
      currentElectronVersion: "43.1.0",
      fileCount: 10,
      installDir: "C:\\SynV2",
      errors: ["Electron 主版本不匹配"],
      warnings: [],
    });
    const winUpdaterHandoff = vi.fn();
    window.synDesktop = {
      platform: "win32",
      winUpdaterPrecheck,
      winUpdaterHandoff,
    } as unknown as typeof window.synDesktop;

    api.useWorkbench.setState({
      nodes: {
        "wsl-local": {
          config: { nodeId: "wsl-local", label: "WSL", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true },
          status: "online",
        } as never,
      },
    });
    vi.spyOn(api, "loadGatewayStatus").mockResolvedValue(baseGatewayStatus as never);
    vi.spyOn(api, "loadGatewayUpgrades").mockResolvedValue(baseUpgrades as never);
    vi.spyOn(api, "loadDesktopUpgradeStatus").mockRejectedValue(new Error("not desktop"));

    const planWithHandoff = {
      ...basePlan,
      desktopHandoff: {
        required: true,
        platform: "win32" as const,
        strategy: "win-delta-handoff" as const,
        packageDir: "C:\\stage\\win-delta",
        targetVersion: "0.2.11",
      },
    };
    const executeCalls: string[] = [];
    vi.spyOn(api, "invokeCapability").mockImplementation(async (_nodeId, capId) => {
      if (capId === "fleet_upgrade_plan") return { result: planWithHandoff, idempotentReplay: false };
      if (capId === "fleet_upgrade_status") return { result: { activeJob: null, history: [] }, idempotentReplay: false };
      if (capId === "fleet_upgrade_execute") {
        executeCalls.push(capId);
        throw new Error("should not execute");
      }
      throw new Error(`unexpected capability: ${capId}`);
    });

    await act(async () => root.render(<UpgradesPanel nodeId="wsl-local" />));
    const executeBtn = host.querySelector<HTMLButtonElement>('[data-testid="fleet-upgrade-execute-btn"]')!;
    await act(async () => { executeBtn.click(); });

    expect(winUpdaterPrecheck).toHaveBeenCalledTimes(1);
    expect(executeCalls).toHaveLength(0);
    expect(winUpdaterHandoff).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="fleet-upgrade-error"]')?.textContent).toContain("Electron 主版本不匹配");
  });

  it("scopes Windows font clarity rules strictly to html[data-platform=\"win32\"] and preserves PingFang SC default", () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), "src/renderer/styles.css"), "utf8");
    const mainTsx = fs.readFileSync(path.resolve(process.cwd(), "src/renderer/main.tsx"), "utf8");

    expect(css).toContain("@theme inline");
    expect(css).toMatch(/--font-sans:\s*"PingFang SC"/);
    expect(css).toMatch(/html\[data-platform="win32"\]\s*\{[\s\S]*--font-sans:\s*"Segoe UI Variable Text",\s*"Segoe UI",\s*"Noto Sans SC",\s*"MiSans"/);
    expect(css).toMatch(/html\[data-platform="win32"\]\s*\{[\s\S]*font-synthesis-weight:\s*none;/);
    expect(css).toMatch(/html\[data-platform="win32"\]\s+body\s*\{[\s\S]*-webkit-font-smoothing:\s*subpixel-antialiased;/);
    expect(mainTsx).toContain("document.documentElement.dataset.platform");
    expect(mainTsx).toContain("tryRestoreUpgradeResume");
  });
});
