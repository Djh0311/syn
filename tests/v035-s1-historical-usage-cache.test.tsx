// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as P from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import {
  clearResourceStore,
  HISTORICAL_USAGE_TTL_MS,
  invalidateGatewayModules,
  readResource,
} from "../src/renderer/store/resourceStore";
import { clearQuotaStore, invalidateNodeQuotas } from "../src/renderer/store/quotaStore";
import { UsageView } from "../src/renderer/features/usage/UsageView";
import { OpenCodeAccountCard } from "../src/renderer/widgets/AccountCard/OpenCodeAccountCard";
import * as modelProbe from "../src/renderer/store/modelProbe";
import { ensureTestStorage } from "./testStorage";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

const nowIso = "2026-12-10T10:00:00.000Z";
type MachineInfo = ReturnType<typeof P.MachineDescriptor.parse>;
const wslMachine: MachineInfo = { machineId: "m-wsl", displayName: "WSL", hostname: "wsl.example.test", osKind: "wsl" };
const macMachine: MachineInfo = { machineId: "m-mac", displayName: "Mac", hostname: "mac.example.test", osKind: "mac" };

function makeSnapshot(machine: MachineInfo) {
  return P.KernelSnapshot.parse({
    epoch: "v035",
    seq: 1,
    machine,
    entries: [],
    projects: [{ projectId: "p1", machineId: machine.machineId, name: "Demo", cwd: "/tmp/demo", createdAt: nowIso, updatedAt: nowIso }],
    threads: [],
    pendingApprovals: [],
    touchedFilesByThread: {},
  });
}

function makeSummary(machine: MachineInfo, range: P.UsageRange, usd: number): P.UsageSummaryResponse {
  return {
    machine,
    range,
    generatedAt: nowIso,
    pricingNote: "",
    overview: {
      totals: {
        totalTokens: usd * 1000,
        cachedInputTokens: 0,
        uncachedInputTokens: usd * 700,
        cacheCreationTokens: 0,
        outputTokens: usd * 300,
        reasoningTokens: 0,
        cacheSavingsUsd: 0,
        estimatedUsd: usd,
        conversations: 1,
      },
      providers: [],
      series: [],
      byModel: [],
      byDate: [],
    },
    projects: [],
    scanMeta: { partial: false, filesScanned: 1, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 5 },
    ledger: { totalTurns: 1, measuredTurns: 1, unknownTurns: 0, estimatedUsd: usd, recentTurns: [] },
  } as unknown as P.UsageSummaryResponse;
}

function makeQuotas(machine: MachineInfo): P.GatewayQuotasResponse {
  return {
    at: nowIso,
    machine,
    sources: [
      {
        id: "agy",
        name: "AGY",
        kind: "agent",
        health: "ok",
        remainingPct: 80,
        bottleneckPct: 80,
        pools: [{ id: "5h", label: "5 小时", remainingPct: 80, resetsAt: null }],
        accounts: [{ id: "user@example.test", label: "Demo", state: "ready", available: true, windows: [{ id: "5h", label: "5 小时", remainingPct: 80, resetsAt: null }] }],
      },
    ],
  } as unknown as P.GatewayQuotasResponse;
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  clearResourceStore();
  clearQuotaStore();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-10T10:00:00.000Z"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  store.useWorkbench.setState({
    gatewayRevision: 1,
    nodes: {
      "n-wsl": {
        config: { nodeId: "n-wsl", label: "WSL", baseUrl: "http://100.64.0.1:4100", token: "tok", isLocal: true },
        status: "online",
        snapshot: makeSnapshot(wslMachine),
      },
      "n-mac": {
        config: { nodeId: "n-mac", label: "Mac", baseUrl: "http://100.64.0.2:4100", token: "tok", isLocal: false },
        status: "online",
        snapshot: makeSnapshot(macMachine),
      },
    },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  clearResourceStore();
  clearQuotaStore();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("v0.3.5 S1 historical usage 10m cache & OpenCodeAccountCard", () => {
  it("isolates usage-history by (nodeId, range), survives 9m + gateway/quota invalidation, respects focus TTL, and forces refresh on click", async () => {
    const summarySpy = vi.spyOn(store, "loadUsageSummary").mockImplementation(async (nodeId, range) =>
      makeSummary(nodeId === "n-wsl" ? wslMachine : macMachine, range ?? "7d", nodeId === "n-wsl" ? 12 : 8),
    );
    const quotaSpy = vi.spyOn(store, "loadGatewayQuotas").mockImplementation(async (nodeId) =>
      makeQuotas(nodeId === "n-wsl" ? wslMachine : macMachine),
    );
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({ accounts: [], error: null }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
    } as never);

    // Seed stale legacy "hermes" in localStorage -> must fall back safely to overview
    localStorage.setItem("syn-ui:usage-active-channel", "hermes");
    localStorage.setItem("syn-ui:usage-machine", "n-wsl");
    localStorage.setItem("syn-ui:usage-range", "7d");

    await act(async () => root.render(h(UsageView)));
    await flush();

    // Only n-wsl 7d fetched initially; activeChannel fell back from legacy "hermes" to "overview"
    expect(summarySpy).toHaveBeenCalledTimes(1);
    expect(summarySpy).toHaveBeenCalledWith("n-wsl", "7d", expect.any(AbortSignal));
    expect(host.querySelector('[data-testid="usage-slim-main"]')).toBeTruthy();

    // Switch machine to "all" (7d) -> n-wsl hits cache (0 req), only n-mac is fetched!
    summarySpy.mockClear();
    const allBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "全部机器")!;
    await act(async () => allBtn.click());
    await flush();
    expect(summarySpy).toHaveBeenCalledTimes(1);
    expect(summarySpy).toHaveBeenCalledWith("n-mac", "7d", expect.any(AbortSignal));

    // Switch back to n-wsl -> 0 requests!
    summarySpy.mockClear();
    const wslBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "WSL")!;
    await act(async () => wslBtn.click());
    await flush();
    expect(summarySpy).not.toHaveBeenCalled();

    // Switch range 7d -> 30d -> 7d -> only 30d fetches once; returning to 7d hits cache (0 req)!
    const r30Btn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "30 天")!;
    await act(async () => r30Btn.click());
    await flush();
    expect(summarySpy).toHaveBeenCalledTimes(1);
    expect(summarySpy).toHaveBeenCalledWith("n-wsl", "30d", expect.any(AbortSignal));
    summarySpy.mockClear();
    const r7Btn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "7 天")!;
    await act(async () => r7Btn.click());
    await flush();
    expect(summarySpy).not.toHaveBeenCalled();

    // Advance 5m: gateway-updated & quota invalidations MUST NOT refetch usage-history
    vi.advanceTimersByTime(5 * 60_000);
    await act(async () => {
      invalidateGatewayModules("n-wsl");
      invalidateNodeQuotas("n-wsl");
      store.useWorkbench.setState((s) => ({ gatewayRevision: s.gatewayRevision + 1 }));
    });
    await flush();
    expect(summarySpy).not.toHaveBeenCalled();

    // Advance +4m (total 9m > old 6m bug, < 10m TTL; quotas is 4m > 3m TTL):
    // window focus refreshes quotas (3m TTL) while usage-history (10m TTL) stays cached (0 req)!
    vi.advanceTimersByTime(4 * 60_000);
    expect(readResource("n-wsl", "usage-history", 1, "range:7d")).toBeTruthy();
    quotaSpy.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await flush();
    expect(quotaSpy).toHaveBeenCalled();
    expect(summarySpy).not.toHaveBeenCalled();

    // Advance +2 minutes (total 11m > HISTORICAL_USAGE_TTL_MS): focus refreshes usage-history
    expect(HISTORICAL_USAGE_TTL_MS).toBe(600_000);
    vi.advanceTimersByTime(2 * 60_000);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await flush();
    expect(summarySpy).toHaveBeenCalledTimes(1);
    expect(summarySpy).toHaveBeenCalledWith("n-wsl", "7d", expect.any(AbortSignal));

    // Manual Refresh button forces immediate invalidation & refetch of both usage-history and quotas
    summarySpy.mockClear();
    quotaSpy.mockClear();
    const refreshBtn = host.querySelector<HTMLButtonElement>('button[title*="读取最新数据"]')!;
    await act(async () => refreshBtn.click());
    await flush();
    expect(summarySpy).toHaveBeenCalledTimes(1);
    expect(quotaSpy).toHaveBeenCalled();

    // Focused account mode (24h turns) uses the same usage-history cache (fetches once, cached on revisit)
    summarySpy.mockClear();
    const agyChip = host.querySelector<HTMLButtonElement>('[data-testid="usage-slim-quota-item"][data-source="agy"]')!;
    await act(async () => agyChip.click());
    await flush();
    expect(summarySpy).toHaveBeenCalledTimes(1);
    expect(summarySpy).toHaveBeenCalledWith("n-wsl", "24h", expect.any(AbortSignal));
    summarySpy.mockClear();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="ribbon-chip-overview"]')!.click());
    await flush();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="usage-slim-quota-item"][data-source="agy"]')!.click());
    await flush();
    expect(summarySpy).not.toHaveBeenCalled();
  });

  it("renders OpenCodeAccountCard states: not_installed copy install, logged_out soft hint, ready providers, and terminal login", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    let authSnap = {
      installed: false,
      binaryPath: null as string | null,
      version: null as string | null,
      providers: [] as Array<{ name: string; kind: string; status: string }>,
      authState: "not_installed" as "ready" | "logged_out" | "not_installed",
      message: "not installed",
      installCommand: "curl -fsSL https://opencode.ai/install | bash",
      loginCommand: "opencode auth login",
    };

    const probeSpy = vi.spyOn(modelProbe, "probeEntryModels").mockResolvedValue(undefined);
    vi.spyOn(store, "invokeCapability").mockImplementation(async (_nid, cap) => {
      if (cap === "opencode_auth_status") return { result: authSnap, idempotentReplay: false };
      throw new Error(`Unexpected cap ${cap}`);
    });
    const createTermSpy = vi.spyOn(store, "createTerminal").mockResolvedValue({
      terminalId: "term-1",
      projectId: "p1",
      title: "OpenCode",
      cwd: "/tmp/demo",
      status: "running",
      createdAt: nowIso,
      updatedAt: nowIso,
    } as never);
    const sendTermSpy = vi.spyOn(store, "sendTerminalInput").mockResolvedValue({ ok: true } as never);

    await act(async () => root.render(h(OpenCodeAccountCard, { nodeId: "n-wsl" })));
    await flush();

    // Not installed state: gentle hint + copy install command
    expect(host.querySelector('[data-testid="opencode-not-installed-hint"]')).toBeTruthy();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="opencode-copy-install-btn"]')!.click());
    await flush();
    expect(writeText).toHaveBeenCalledWith("curl -fsSL https://opencode.ai/install | bash");

    // Switch to installed + logged_out -> shows soft hint explaining built-in free models work
    authSnap = {
      installed: true,
      binaryPath: "/home/user/.opencode/bin/opencode",
      version: "1.2.3",
      providers: [],
      authState: "logged_out",
      message: "no stored providers",
      installCommand: "curl -fsSL https://opencode.ai/install | bash",
      loginCommand: "opencode auth login",
    };
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="opencode-refresh-btn"]')!.click());
    await flush();
    expect(host.querySelector('[data-testid="opencode-logged-out-hint"]')).toBeTruthy();
    expect(host.textContent).toContain("opencode/*-free");
    expect(host.querySelector('[data-testid="opencode-binary-path"]')?.textContent).toContain("/home/user/.opencode/bin/opencode");

    // Local terminal login launches built-in terminal with opencode auth login
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="opencode-login-btn"]')!.click());
    await flush();
    expect(createTermSpy).toHaveBeenCalledWith("n-wsl", { projectId: "p1" });
    expect(sendTermSpy).toHaveBeenCalledWith("n-wsl", "term-1", { data: "opencode auth login\n" });

    // Ready state with stored providers
    authSnap = {
      ...authSnap,
      authState: "ready",
      providers: [{ name: "OpenRouter", kind: "API key", status: "stored" }],
    };
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="opencode-refresh-btn"]')!.click());
    await flush();
    expect(probeSpy).toHaveBeenCalledWith("n-wsl", "opencode", true);
    expect(host.querySelector('[data-testid="opencode-provider-OpenRouter"]')?.textContent).toContain("stored");
  });
});
