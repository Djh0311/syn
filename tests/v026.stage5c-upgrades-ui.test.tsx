// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UpgradesPanel } from "../src/renderer/features/ops/UpgradesPanel";
import * as api from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { ensureTestStorage } from "./testStorage";

const machine = { machineId: "m1", displayName: "Machine", hostname: "host", osKind: "linux" as const };
const baseGatewayStatus = {
  machine,
  updatedAt: new Date().toISOString(),
  magpie: { installed: true, running: true, unobserved: false, ownership: "managed" as const, gatewayPort: 18941, webPort: 18942 },
  claude: { installed: false, loggedIn: false, mode: "structured" as const },
};
const baseUpgrades = { machine, at: new Date().toISOString(), components: [], history: [] };

describe("Stage 5c MF-3 — UpgradesPanel desktop self-upgrade wiring & node isolation", () => {
  const initialState = api.useWorkbench.getState();
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    ensureTestStorage();
    clearResourceStore("upgrades:");
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    delete window.synDesktop;
    api.useWorkbench.setState(initialState, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("never leaks local Electron desktopUpgradeStatus onto a remote (non-local) machine card", async () => {
    const localIpcSpy = vi.fn(async () => ({
      state: { activeVersion: "0.2.6", previousVersion: "0.2.5", installDir: "/local/syn", lastGoodBackupId: "b1", recoveryCommand: "node x" },
      lockReport: { locked: false, strategy: "ready" as const, blockers: [] },
      safeMode: null,
    }));
    window.synDesktop = { desktopUpgradeStatus: localIpcSpy } as unknown as typeof window.synDesktop;

    api.useWorkbench.setState({
      nodes: {
        remote1: {
          config: { nodeId: "remote1", label: "Oracle", baseUrl: "http://10.0.0.2:18940", token: "t", isLocal: false },
          status: "online",
        } as never,
      },
    });
    vi.spyOn(api, "loadGatewayStatus").mockResolvedValue(baseGatewayStatus as never);
    vi.spyOn(api, "loadGatewayUpgrades").mockResolvedValue(baseUpgrades as never);
    vi.spyOn(api, "loadDesktopUpgradeStatus").mockRejectedValue(new Error("404 not desktop"));

    await act(async () => root.render(<UpgradesPanel nodeId="remote1" />));
    expect(localIpcSpy).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="desktop-self-upgrade-card"]')).toBeNull();
  });

  it("wires one-click paired apply & rollback through kernel gavel/audit APIs and never calls safeModeRollback", async () => {
    const safeModeRollbackSpy = vi.fn();
    window.synDesktop = { safeModeRollback: safeModeRollbackSpy } as unknown as typeof window.synDesktop;

    api.useWorkbench.setState({
      nodes: {
        local1: {
          config: { nodeId: "local1", label: "WSL", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true },
          status: "online",
        } as never,
      },
    });
    vi.spyOn(api, "loadGatewayStatus").mockResolvedValue(baseGatewayStatus as never);
    vi.spyOn(api, "loadGatewayUpgrades").mockResolvedValue(baseUpgrades as never);
    vi.spyOn(api, "loadDesktopUpgradeStatus").mockResolvedValue({
      state: {
        activeVersion: "0.2.5",
        previousVersion: "0.2.4",
        installDir: "/opt/syn-desktop",
        lastGoodBackupId: "backup-024",
        recoveryCommand: "node recovery.mjs",
      },
      lockReport: { locked: false, strategy: "ready", blockers: [] },
    } as never);
    const applySpy = vi.spyOn(api, "applyDesktopUpgrade").mockResolvedValue({
      ok: true,
      version: "0.2.6",
      previousVersion: "0.2.5",
    } as never);
    const rollbackSpy = vi.spyOn(api, "rollbackDesktopUpgrade").mockResolvedValue({
      ok: true,
      restoredVersion: "0.2.4",
      previousVersion: "0.2.5",
    } as never);

    await act(async () => root.render(<UpgradesPanel nodeId="local1" />));
    expect(host.querySelector('[data-testid="desktop-self-upgrade-card"]')).toBeTruthy();

    const setInputValue = (el: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(el, val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };

    const verInput = host.querySelector<HTMLInputElement>('[data-testid="desktop-upgrade-version"]')!;
    const pkgInput = host.querySelector<HTMLInputElement>('[data-testid="desktop-upgrade-package-dir"]')!;
    const applyBtn = host.querySelector<HTMLButtonElement>('[data-testid="desktop-upgrade-apply-btn"]')!;
    const rollbackBtn = host.querySelector<HTMLButtonElement>('[data-testid="desktop-upgrade-rollback-btn"]')!;

    await act(async () => {
      setInputValue(verInput, "0.2.6");
      setInputValue(pkgInput, "/tmp/pkg-026");
    });

    await act(async () => { applyBtn.click(); });
    expect(applySpy).toHaveBeenCalledWith("local1", {
      version: "0.2.6",
      packageDir: "/tmp/pkg-026",
      installDir: "/opt/syn-desktop",
    });

    await act(async () => { rollbackBtn.click(); });
    expect(rollbackSpy).toHaveBeenCalledWith("local1", { installDir: "/opt/syn-desktop" });
    expect(safeModeRollbackSpy).not.toHaveBeenCalled();
  });
});
