// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MANAGED_AGENT_METADATA, type AgentUpdatesSnapshot } from "../../../shared/contracts/agentUpdates";
import * as store from "../../store/workbenchStore";
import { AgentAutoUpgradeCard } from "./AgentAutoUpgradeCard";

const at = "2026-12-09T04:00:00.000Z";
const machine = { machineId: "n1", hostname: "wsl", displayName: "WSL", osKind: "wsl" as const };
const config = { nodeId: "n1", label: "WSL", baseUrl: "http://127.0.0.1:4100", token: "tok", isLocal: true };
const initialState = store.useWorkbench.getState();

let root: Root;
let host: HTMLDivElement;

function makeSnapshot(overrides: Partial<AgentUpdatesSnapshot> = {}): AgentUpdatesSnapshot {
  return {
    checkedAt: at,
    busy: false,
    policy: {
      autoUpgradeEnabled: false,
      checkIntervalMinutes: 360,
      lockedIds: ["devin"],
      updatedAt: at,
    },
    items: MANAGED_AGENT_METADATA.map((meta) => ({
      id: meta.id,
      family: meta.family,
      name: meta.name,
      kind: meta.kind,
      installed: true,
      binaryPath: `/home/user/.local/bin/${meta.id}`,
      currentVersion: meta.id === "agy" ? "1.5.25" : meta.id === "codex" ? "0.164.0" : "1.0.0",
      latestVersion: meta.id === "codex" ? "0.172.0" : meta.id === "agy" ? "1.5.30" : "1.0.0",
      updateAvailable: meta.id === "codex" || meta.id === "agy",
      locked: meta.id === "devin",
      checkedAt: at,
      ...(meta.wrapperSafeNote ? { wrapperSafeNote: meta.wrapperSafeNote } : {}),
    })),
    history: [
      {
        at,
        agentId: "claude",
        fromVersion: "2.1.320",
        toVersion: "2.1.322",
        trigger: "idle-auto",
        ok: false,
        rolledBack: true,
        smokeOk: false,
        summary: "冒烟失败，已自动回退",
      },
    ],
    ...overrides,
  };
}

async function flushUi() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  store.useWorkbench.setState(
    {
      ...initialState,
      nodes: {
        n1: {
          config,
          status: "online",
          snapshot: {
            epoch: "e1",
            seq: 1,
            machine,
            settings: {},
            entries: [],
            projects: [],
            threads: [],
            pendingApprovals: [],
            pendingGavels: [],
            touchedFilesByThread: {},
            threadRuntimeByThread: {},
          } as never,
        },
      },
    },
    true,
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  store.useWorkbench.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("AgentAutoUpgradeCard", () => {
  it("renders all 6 families / 8 rows, AGY wrapper safety note, update badge, and handles toggles & upgrade actions", async () => {
    let snap = makeSnapshot();
    const invokeSpy = vi.spyOn(store, "invokeCapability").mockImplementation(async (_nodeId, capId, input) => {
      if (capId === "agent_updates_status") return { result: snap, idempotentReplay: false };
      if (capId === "agent_updates_check") {
        const targetId = snap.items.some((i) => (i.id as string) === "opencode") ? "opencode" : "claude";
        snap = makeSnapshot({
          items: snap.items.map((i) =>
            (i.id as string) === targetId ? { ...i, latestVersion: "1.1.0", updateAvailable: true } : i,
          ),
        });
        return { result: snap, idempotentReplay: false };
      }
      if (capId === "agent_updates_policy_set") {
        const patch = input as { autoUpgradeEnabled?: boolean; lockAgentId?: string; locked?: boolean };
        const nextLocked = new Set(snap.policy.lockedIds);
        if (patch.lockAgentId && patch.locked !== undefined) {
          if (patch.locked) nextLocked.add(patch.lockAgentId);
          else nextLocked.delete(patch.lockAgentId);
        }
        const nextPolicy = {
          ...snap.policy,
          ...(patch.autoUpgradeEnabled !== undefined ? { autoUpgradeEnabled: patch.autoUpgradeEnabled } : {}),
          lockedIds: [...nextLocked],
        };
        snap = makeSnapshot({ policy: nextPolicy });
        return { result: nextPolicy, idempotentReplay: false };
      }
      if (capId === "agent_updates_upgrade") {
        const agentId = (input as { agentId?: string }).agentId ?? "codex";
        snap = makeSnapshot({
          items: snap.items.map((i) =>
            i.id === agentId ? { ...i, currentVersion: i.latestVersion, updateAvailable: false } : i,
          ),
        });
        return {
          result: {
            snapshot: snap,
            upgraded: [
              {
                at,
                agentId,
                fromVersion: "0.164.0",
                toVersion: "0.172.0",
                trigger: "manual",
                ok: true,
                rolledBack: false,
                smokeOk: true,
                summary: "ok",
              },
            ],
            skipped: [],
          },
          idempotentReplay: false,
        };
      }
      throw new Error(`Unexpected cap ${capId}`);
    });

    await act(async () => {
      root.render(h(AgentAutoUpgradeCard, { nodeId: "n1" }));
    });
    await flushUi();

    expect(host.textContent).toContain("全家 Agent & ACP 版本与空闲自动升级");
    expect(host.textContent).toContain("本机空闲 · 允许自动升级");
    for (const meta of MANAGED_AGENT_METADATA) {
      expect(host.querySelector(`[data-testid="agent-update-row-${meta.id}"]`)).toBeTruthy();
    }
    expect(host.querySelector('[data-testid="agent-safe-note-agy"]')?.textContent).toContain(
      "仅升级 agy-bin 本体，保留选号包装壳",
    );
    expect(host.querySelector('[data-testid="agent-update-badge-codex"]')?.textContent).toContain("有新版本");
    expect(host.querySelector('[data-testid="agent-updates-history"]')?.textContent).toContain("已自动回退");

    // Lock switch on devin disables its upgrade button
    const devinUpgradeBtn = host.querySelector('[data-testid="agent-upgrade-btn-devin"]') as HTMLButtonElement;
    expect(devinUpgradeBtn.disabled).toBe(true);

    // Toggle global auto-upgrade switch
    const globalSwitch = host.querySelector('button[role="switch"][aria-label="空闲自动升级"]') as HTMLButtonElement;
    expect(globalSwitch.getAttribute("aria-checked")).toBe("false");
    await act(async () => {
      globalSwitch.click();
    });
    await flushUi();
    expect(invokeSpy).toHaveBeenCalledWith("n1", "agent_updates_policy_set", { autoUpgradeEnabled: true });

    // Click Check for Updates
    const checkBtn = host.querySelector('[data-testid="agent-updates-check-btn"]') as HTMLButtonElement;
    await act(async () => {
      checkBtn.click();
    });
    await flushUi();
    expect(invokeSpy).toHaveBeenCalledWith("n1", "agent_updates_check", {});
    const checkedId = snap.items.some((i) => (i.id as string) === "opencode") ? "opencode" : "claude";
    expect(host.querySelector(`[data-testid="agent-update-badge-${checkedId}"]`)).toBeTruthy();

    // Click upgrade on codex
    const codexUpgradeBtn = host.querySelector('[data-testid="agent-upgrade-btn-codex"]') as HTMLButtonElement;
    expect(codexUpgradeBtn.disabled).toBe(false);
    await act(async () => {
      codexUpgradeBtn.click();
    });
    await flushUi();
    expect(invokeSpy).toHaveBeenCalledWith("n1", "agent_updates_upgrade", { agentId: "codex" });
  });

  it("re-checks agent_updates_status on upgrade disconnect and blocks duplicate trigger while backend is busy", async () => {
    let statusCalls = 0;
    let upgradeCalls = 0;
    const initialSnap = makeSnapshot();
    const busySnap = makeSnapshot({ busy: true, activeReason: "正在执行 Agent 升级" });

    vi.spyOn(store, "invokeCapability").mockImplementation(async (_nodeId, capId) => {
      if (capId === "agent_updates_status") {
        statusCalls++;
        return { result: statusCalls === 1 ? initialSnap : busySnap, idempotentReplay: false };
      }
      if (capId === "agent_updates_upgrade") {
        upgradeCalls++;
        throw new Error("请求内核超时，请稍后重试");
      }
      throw new Error(`Unexpected cap ${capId}`);
    });

    await act(async () => {
      root.render(h(AgentAutoUpgradeCard, { nodeId: "n1" }));
    });
    await flushUi();

    const codexBtn = host.querySelector('[data-testid="agent-upgrade-btn-codex"]') as HTMLButtonElement;
    expect(codexBtn.disabled).toBe(false);

    await act(async () => {
      codexBtn.click();
    });
    await flushUi();

    expect(upgradeCalls).toBe(1);
    expect(statusCalls).toBe(2);
    expect(host.textContent).toContain("后台仍在运行");
    expect(host.textContent).toContain("正在执行 Agent 升级");
    const codexBtnAfter = host.querySelector('[data-testid="agent-upgrade-btn-codex"]') as HTMLButtonElement;
    const upgradeAllBtn = host.querySelector('[data-testid="agent-updates-upgrade-all-btn"]') as HTMLButtonElement;
    expect(codexBtnAfter.disabled).toBe(true);
    expect(upgradeAllBtn.disabled).toBe(true);

    // Attempting to click again while busy must NOT send another upgrade request
    await act(async () => {
      codexBtnAfter.click();
    });
    await flushUi();
    expect(upgradeCalls).toBe(1);
  });

  it("reconciles completed backend upgrade from history after disconnect without re-issuing install", async () => {
    let statusCalls = 0;
    let upgradeCalls = 0;
    const initialSnap = makeSnapshot();
    const completedSnap = makeSnapshot({
      busy: false,
      items: initialSnap.items.map((item) =>
        item.id === "codex" ? { ...item, currentVersion: "0.172.0", updateAvailable: false } : item,
      ),
      history: [
        {
          at: "2026-12-09T04:05:00.000Z",
          agentId: "codex",
          fromVersion: "0.164.0",
          toVersion: "0.172.0",
          trigger: "manual",
          ok: true,
          rolledBack: false,
          smokeOk: true,
          summary: "已升级至 0.172.0 并通过冒烟自检",
        },
        ...initialSnap.history,
      ],
    });

    vi.spyOn(store, "invokeCapability").mockImplementation(async (_nodeId, capId) => {
      if (capId === "agent_updates_status") {
        statusCalls++;
        return { result: statusCalls === 1 ? initialSnap : completedSnap, idempotentReplay: false };
      }
      if (capId === "agent_updates_upgrade") {
        upgradeCalls++;
        throw new Error("socket hang up");
      }
      throw new Error(`Unexpected cap ${capId}`);
    });

    await act(async () => {
      root.render(h(AgentAutoUpgradeCard, { nodeId: "n1" }));
    });
    await flushUi();

    const codexBtn = host.querySelector('[data-testid="agent-upgrade-btn-codex"]') as HTMLButtonElement;
    await act(async () => {
      codexBtn.click();
    });
    await flushUi();

    expect(upgradeCalls).toBe(1);
    expect(statusCalls).toBe(2);
    expect(host.querySelector('[data-testid="agent-update-row-codex"]')?.textContent).toContain("当前：0.172.0");
    expect((host.querySelector('[data-testid="agent-upgrade-btn-codex"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it("locks upgrade buttons when both upgrade and follow-up status check fail, unlocking only after status confirms idle", async () => {
    let statusAttempt = 0;
    let upgradeCalls = 0;
    const idleSnap = makeSnapshot({ busy: false });

    vi.spyOn(store, "invokeCapability").mockImplementation(async (_nodeId, capId) => {
      if (capId === "agent_updates_status") {
        statusAttempt++;
        if (statusAttempt === 2) throw new Error("network offline");
        return { result: idleSnap, idempotentReplay: false };
      }
      if (capId === "agent_updates_upgrade") {
        upgradeCalls++;
        throw new Error("connection reset");
      }
      throw new Error(`Unexpected cap ${capId}`);
    });

    await act(async () => {
      root.render(h(AgentAutoUpgradeCard, { nodeId: "n1" }));
    });
    await flushUi();

    const codexBtn = host.querySelector('[data-testid="agent-upgrade-btn-codex"]') as HTMLButtonElement;
    await act(async () => {
      codexBtn.click();
    });
    await flushUi();

    expect(upgradeCalls).toBe(1);
    expect(statusAttempt).toBe(2);
    expect(host.textContent).toContain("暂无法确认后台状态");
    expect((host.querySelector('[data-testid="agent-upgrade-btn-codex"]') as HTMLButtonElement).disabled).toBe(true);
    expect((host.querySelector('[data-testid="agent-updates-upgrade-all-btn"]') as HTMLButtonElement).disabled).toBe(true);

    // Clicking "重试读取" reconciles idle status and re-enables upgrade
    const retryBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("重试读取")) as HTMLButtonElement;
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn.click();
    });
    await flushUi();

    expect(statusAttempt).toBe(3);
    expect((host.querySelector('[data-testid="agent-upgrade-btn-codex"]') as HTMLButtonElement).disabled).toBe(false);
  });
});
