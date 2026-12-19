// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AccountManagerPanel } from "../src/renderer/features/usage/AccountManagerPanel";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import * as P from "../src/shared/protocol";
import * as api from "../src/renderer/store/workbenchStore";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

function mount(element: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  mountedRoot = root;
  mountedContainer = container;
  return container;
}

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot!.unmount());
    mountedRoot = null;
  }
  if (mountedContainer) {
    mountedContainer.remove();
    mountedContainer = null;
  }
  vi.restoreAllMocks();
});

describe("v026 Stage 5b UI: AccountManagerPanel Lock Controls", () => {
  test("5b-3 UI: AccountManagerPanel renders Lock button + 已锁定 badge, invokes gatewayAccountLock, and shows AGY 0-failover warning tooltip", async () => {
    const config = { nodeId: "local", label: "本机", baseUrl: "http://fixture.test", token: "", isLocal: true };
    const snapshot = P.KernelSnapshot.parse({
      epoch: "fixture",
      seq: 1,
      machine: { machineId: "local", displayName: "本机", hostname: "test", osKind: "linux" },
      entries: [],
      projects: [],
      threads: [],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    window.synDesktop = { getBootstrap: async () => ({ nodes: [config] }) } as unknown as typeof window.synDesktop;
    await api.bootstrap();
    delete window.synDesktop;
    api.useWorkbench.setState({
      nodes: { local: { config, status: "online", snapshot } },
      gavelOutcomes: {},
      focusedGavel: undefined,
      activeLoginSessions: {},
    });

    vi.spyOn(RemoteKernelClient.prototype, "gatewayStatus").mockResolvedValue({
      backendMode: "own",
      magpie: { running: true },
      vault: { backend: "file", accountCount: 2, synOwnedCount: 2, activeLeaseCount: 0, quotaRevision: 1 },
    } as never);
    vi.spyOn(RemoteKernelClient.prototype, "gatewayAccounts").mockResolvedValue({
      error: null,
      accounts: [
        {
          agent: "antigravity",
          email: "agy-1@example.com",
          alias: "AGY 主号",
          canManage: true,
          poolRemoved: false,
          preferred: true,
          locked: true,
          storage: "vault",
          renewalOwner: "syn-gateway",
        },
        {
          agent: "devin",
          email: "devin-1@example.com",
          alias: "Devin 工作号",
          canManage: true,
          poolRemoved: false,
          preferred: false,
          locked: false,
          storage: "vault",
          renewalOwner: "syn-gateway",
        },
      ],
    });
    const lockMock = vi.spyOn(RemoteKernelClient.prototype, "gatewayAccountLock").mockResolvedValue({ ok: true });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    mountedRoot = root;
    mountedContainer = container;

    await act(async () => {
      root.render(
        <AccountManagerPanel
          nodeId="local"
          sources={[
            { id: "antigravity", name: "Antigravity" },
            { id: "devin", name: "Devin" },
          ]}
          recentTurns={[]}
          renewals={[]}
        />,
      );
    });

    const lockedBadges = container.querySelectorAll('[data-testid="account-locked-badge"]');
    expect(lockedBadges.length).toBe(1);
    expect(lockedBadges[0].textContent).toContain("已锁定");

    const lockBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="account-lock-btn"]'));
    expect(lockBtns.length).toBe(2);

    // First button is AGY (locked) — tooltip explicitly warns about AGY 0-failover
    expect(lockBtns[0].getAttribute("aria-pressed")).toBe("true");
    expect(lockBtns[0].title).toContain("绝不中途切换");

    // Second button is Devin (unlocked) — clicking invokes gatewayAccountLock with locked: true
    expect(lockBtns[1].getAttribute("aria-pressed")).toBe("false");
    await act(async () => {
      lockBtns[1].click();
      await Promise.resolve();
    });

    expect(lockMock).toHaveBeenCalledWith({
      agent: "devin",
      email: "devin-1@example.com",
      locked: true,
    });
  });
});
