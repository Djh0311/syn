// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelSnapshot, type FleetDeviceDetail } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { OpsView } from "../src/renderer/features/ops/OpsView";
import { OpsComputePanels } from "../src/renderer/features/ops/OpsComputePanels";
import { parseServiceEntry } from "../src/renderer/features/ops/OpsDeviceDrawer";
import {
  assignProbes,
  extractShortServiceLabel,
  isSynDesktopDevice,
  stripMarkdownText,
  summarizeDeviceServices,
} from "../src/renderer/features/ops/opsShared";
import AuditView, { buildAuditEntityLookup, formatAuditTarget } from "../src/renderer/features/audit/AuditView";
import { ensureTestStorage } from "./testStorage";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const at = "2026-12-12T08:00:00.000Z";
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };

function makeSnapshot(overrides?: Partial<KernelSnapshot>): KernelSnapshot {
  return KernelSnapshot.parse({
    epoch: "e1",
    seq: 1,
    machine: {
      machineId: "m-wsl",
      displayName: "主力台式机",
      hostname: "desktop-wsl.example.test",
      osKind: "wsl",
    },
    entries: [
      {
        id: "claude",
        label: "Claude Code",
        command: "claude",
        installed: true,
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        defaultModelId: "claude-sonnet-4-6",
        models: [{ modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
      },
    ],
    projects: [
      {
        projectId: "8169b3cd-b58b-4d3c-aec8-642123456789",
        machineId: "m-wsl",
        name: "workbench-core",
        cwd: "/tmp/workbench-core",
        archived: false,
        ...times,
      },
    ],
    threads: [
      {
        threadId: "f6d175c0-1111-4111-8111-aaaaaaaaaaaa",
        projectId: "8169b3cd-b58b-4d3c-aec8-642123456789",
        entryId: "claude",
        modelId: "claude-sonnet-4-6",
        title: "前端架构重构讨论",
        status: "idle",
        archived: false,
        ...times,
      },
    ],
    pendingApprovals: [],
    touchedFilesByThread: {},
    ...overrides,
  });
}

let root: Root;
let host: HTMLDivElement;
const initialWorkbench = store.useWorkbench.getState();

function clickElement(el: Element | null) {
  if (!el) throw new Error("Expected clickable element");
  el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

async function flushUi() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  localStorage.clear();
  store.useWorkbench.setState(initialWorkbench, true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("v0.3.7 Polish: Ops Hosts/Drawer/Compute & Audit Entity Resolution", () => {
  it("1. strips Markdown/backticks cleanly and excludes Syn desktop hosts from VPS grid while preserving Syn-card drawer drill-down", async () => {
    expect(stripMarkdownText("**media-worker** (`media-worker.service`) — 监听 `:8765` | [文档](https://example.test)")).toBe(
      "media-worker (media-worker.service) — 监听 :8765 · 文档",
    );
    expect(
      extractShortServiceLabel("**media-worker** (`media-worker.service`) — 运行在 `:8765`，每小时执行 `git sync` 同步"),
    ).toBe("media-worker");
    expect(
      summarizeDeviceServices({
        核心服务: [
          "**media-worker** (`media-worker.service`) — 长段落说明文字",
          "● caddy.service loaded active running Caddy web proxy",
          "| `queue-bot.service` | 队列消费者 | 运行中 |",
          "extra-ignored.service",
        ],
      }),
    ).toEqual(["media-worker", "caddy.service", "queue-bot.service"]);

    expect(
      parseServiceEntry("vps-cloud-a", "核心服务", "**media-worker** (`media-worker.service`) — 监听 `:8765`"),
    ).toEqual({ target: "media-worker.service", kind: "systemd-system" });

    const wslNode: store.NodeView = {
      config: { nodeId: "local-wsl", label: "家里台式机", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true },
      status: "online",
      snapshot: makeSnapshot(),
    };
    const macNode: store.NodeView = {
      config: { nodeId: "remote-mac", label: "随身 Mac", baseUrl: "http://10.0.0.21:18940", token: "tok", isLocal: false },
      status: "online",
      snapshot: makeSnapshot({
        machine: { machineId: "m-mac", displayName: "随身 Mac", hostname: "laptop.example.test", osKind: "mac" },
      }),
    };
    store.useWorkbench.setState({ ...initialWorkbench, nodes: { "local-wsl": wslNode, "remote-mac": macNode } }, true);

    const devices: FleetDeviceDetail[] = [
      {
        id: "mac",
        host: "laptop.example.test",
        name: "Mac",
        scanFile: "mac.txt",
        scannedAt: at,
        ageMs: 1000,
        freshness: "fresh",
        status: "ok",
        uptime: "up 3d",
        issues: [],
        services: { 本机服务: ["`com.example.sync.plist` — 同步守护"] },
        timers: [],
        crons: [],
        ports: [18940],
        unclaimedPorts: [],
        diff: { prevScanDate: null, added: [], removed: [] },
        source: "raw_scan",
        transport: "local",
      },
      {
        id: "win-wsl",
        name: "家里 Windows 台式机: WSL",
        scanFile: "win-wsl.txt",
        scannedAt: at,
        ageMs: 1000,
        freshness: "fresh",
        status: "ok",
        uptime: "up 5d",
        issues: [],
        services: { 核心: ["syn-kernel.service"] },
        timers: [],
        crons: [],
        ports: [18940],
        unclaimedPorts: [],
        diff: { prevScanDate: null, added: [], removed: [] },
        source: "raw_scan",
        transport: "local",
      },
      {
        id: "vps-cloud-a",
        name: "新加坡主力云",
        host: "sg-01.example.test",
        scanFile: "vps-cloud-a.txt",
        scannedAt: at,
        ageMs: 1000,
        freshness: "fresh",
        status: "ok",
        uptime: "up 20d",
        issues: [],
        services: {
          业务服务: [
            "**media-worker** (`media-worker.service`) — 运行在 `:8765`，接收外部回调并自动写入精华层目录，每小时执行一次全量归档与校验逻辑，长段说明绝不应直接铺满卡片表面。",
            "| `caddy.service` | 反向代理 `api.example.test` | 健康 |",
            "● queue-runner.service loaded active running Queue Runner",
          ],
        },
        timers: [],
        crons: [],
        ports: [80, 443, 8765],
        unclaimedPorts: Array.from({ length: 25 }, (_, i) => 9000 + i),
        diff: { prevScanDate: null, added: [], removed: [] },
        source: "raw_scan",
        transport: "direct",
        portCollector: "ss",
        cronStatus: "empty",
      },
      {
        id: "vps-cloud-b",
        name: "北京公网入口",
        host: "bj-01.example.test",
        scanFile: "vps-cloud-b.txt",
        scannedAt: at,
        ageMs: 1000,
        freshness: "fresh",
        status: "issue",
        uptime: "up 12d",
        issues: ["`legacy-tunnel.service` 连续重启"],
        services: { 入口: ["**edge-proxy** (`edge-proxy.service`) — 转发公网流量"] },
        timers: [],
        crons: [],
        ports: [443],
        unclaimedPorts: [9999],
        diff: { prevScanDate: null, added: [], removed: [] },
        source: "raw_scan",
        transport: "direct",
        portCollector: "ss",
        cronStatus: "empty",
      },
    ];

    expect(isSynDesktopDevice(devices[0], [wslNode, macNode])).toBe(true);
    expect(isSynDesktopDevice(devices[1], [wslNode, macNode])).toBe(true);
    expect(isSynDesktopDevice(devices[2], [wslNode, macNode])).toBe(false);
    expect(isSynDesktopDevice(devices[3], [wslNode, macNode])).toBe(false);
    const sameNameSshDevice: FleetDeviceDetail = {
      ...devices[2],
      id: "ssh-syn-name",
      host: "ssh-syn-name.example.test",
      name: "随身 Mac",
      scanFile: "ssh-syn-name.txt",
    };
    expect(isSynDesktopDevice(sameNameSshDevice, [wslNode, macNode])).toBe(false);

    const probeNodes = [
      {
        id: "win-wsl",
        name: "家里 Windows 台式机: WSL",
        online: true,
        cpuPct: 21,
        memUsedBytes: 12 * 1024 ** 3,
        memTotalBytes: 32 * 1024 ** 3,
        netInBps: 1024,
        netOutBps: 512,
        trafficUsedBytes: null,
        trafficLimitBytes: null,
        uptimeSec: 7200,
        updatedAt: at,
      },
      {
        id: "vps-cloud-a",
        name: "新加坡主力云",
        online: true,
        cpuPct: 14,
        memUsedBytes: 4 * 1024 ** 3,
        memTotalBytes: 16 * 1024 ** 3,
        netInBps: 4096,
        netOutBps: 2048,
        trafficUsedBytes: 820 * 1024 ** 3,
        trafficLimitBytes: 1000 * 1024 ** 3,
        uptimeSec: 864000,
        updatedAt: at,
      },
    ];
    const probeAssignments = assignProbes(
      [wslNode, macNode],
      [...devices, sameNameSshDevice],
      "local-wsl",
      [{ ...probeNodes[1], id: sameNameSshDevice.id, name: sameNameSshDevice.name }],
    );
    expect([...probeAssignments.keys()]).toEqual([sameNameSshDevice.id]);
    expect(probeAssignments.get(sameNameSshDevice.id)).toMatchObject({ id: sameNameSshDevice.id, cpuPct: 14 });

    const opsDeviceDetailMock = vi.fn(async (devId: string) => devices.find((d) => d.id === devId)!);
    const mockApi = {
      opsDevices: vi.fn(async () => ({ devices, missedJobs: [] })),
      opsDeviceDetail: opsDeviceDetailMock,
      request: vi.fn(async (url: string) => {
        if (url.startsWith("/api/ops/komari")) {
          return {
            configured: true,
            reachable: true,
            url: "https://probe.example.test",
            nodes: probeNodes,
            updatedAt: at,
          };
        }
        return {
          g4: { configured: false, reachable: false, balance: null, accountRate: null, pools: [], updatedAt: at },
          simularBox: { configured: false, reachable: false, boxes: [], updatedAt: at },
          instabox: { configured: false, reachable: false, instances: [], updatedAt: at },
          updatedAt: at,
        };
      }),
    };
    vi.spyOn(store, "governanceClient").mockReturnValue(mockApi as unknown as ReturnType<typeof store.governanceClient>);

    await act(async () => {
      root.render(h(OpsView));
    });
    await flushUi();

    // 1. Syn primary machines appear in top section, NOT duplicated in VPS section
    expect(host.querySelector('[data-syn-machine="local-wsl"]')).toBeTruthy();
    expect(host.querySelector('[data-syn-machine="remote-mac"]')).toBeTruthy();
    const vpsSection = host.querySelector('[data-testid="ops-vps-section"]')!;
    expect(vpsSection.querySelector('[data-ops-device="mac"]')).toBeNull();
    expect(vpsSection.querySelector('[data-ops-device="win-wsl"]')).toBeNull();

    // 2. VPS card face stays strictly 3-layer concise: zero backticks, zero long prose, zero chip walls
    const vpsA = vpsSection.querySelector('[data-ops-device="vps-cloud-a"]')!;
    expect(vpsA).toBeTruthy();
    const vpsAText = vpsA.textContent ?? "";
    expect(vpsAText).toContain("新加坡主力云");
    expect(vpsAText).toContain("14%");
    expect(vpsAText).toContain("82%");
    expect(vpsAText).toContain("3 个服务");
    expect(vpsAText).toContain("media-worker");
    expect(vpsAText).not.toContain("`");
    expect(vpsAText).not.toContain("**");
    expect(vpsAText).not.toContain("长段说明绝不应直接铺满卡片表面");
    expect(vpsAText).not.toContain("25 个无主端口");
    expect(vpsAText).not.toContain("端口已探测");
    expect(vpsAText).not.toContain("Crontab 为空");

    // Unprobed card has single-line placeholder + anomaly badge only on genuine anomaly
    const vpsB = vpsSection.querySelector('[data-ops-device="vps-cloud-b"]')!;
    expect(vpsB.querySelector('[data-testid="unprobed-vps-cloud-b"]')?.textContent).toBe("未接探针 · 点击查看服务详情");
    expect(vpsB.textContent).toContain("1 个异常");
    expect(vpsB.textContent).not.toContain("无主端口");

    // 3. Clicking VPS card opens OpsDeviceDrawer with inline <code> (zero literal backticks), ports & provenance inside drawer
    await act(async () => {
      clickElement(vpsA);
    });
    await flushUi();
    const drawer = document.body.querySelector('[data-testid="ops-device-drawer"]')!;
    expect(drawer).toBeTruthy();
    expect(drawer.textContent).not.toContain("`");
    expect(drawer.textContent).not.toContain("**");
    expect(drawer.querySelectorAll("code").length).toBeGreaterThanOrEqual(2);
    expect(drawer.textContent).toContain("端口已探测 (Linux)");
    expect(drawer.textContent).toContain("9000");

    // Close drawer, then click remote Mac Syn node card -> resolves to fleetDeviceId="mac"
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    await flushUi();
    opsDeviceDetailMock.mockClear();

    await act(async () => {
      clickElement(host.querySelector('[data-syn-machine="remote-mac"]'));
    });
    await flushUi();
    expect(opsDeviceDetailMock).toHaveBeenCalledWith("mac");
    const macDrawer = document.body.querySelector('[data-testid="ops-device-drawer"]')!;
    expect(macDrawer.textContent).toContain("com.example.sync.plist");
    expect(macDrawer.textContent).not.toContain("`");
  });

  it("2. renders real G4 balance/rate/pools and Simular Box rows cleanly without redundant VRAM alert banner", async () => {
    const mockApi = {
      request: vi.fn(async (url: string) => {
        if (url.startsWith("/api/ops/compute-status")) {
          return {
            g4: {
              configured: true,
              reachable: true,
              balance: 1430.11,
              accountRate: 12.35,
              currency: "$",
              pools: [
                {
                  id: "video",
                  name: "video",
                  gpuType: "G4",
                  status: "ready",
                  count: 1,
                  concurrencyLimit: 2,
                  vramTotalGb: null,
                  vramUsedGb: null,
                  activeJobs: 1,
                  queuedJobs: 0,
                },
                {
                  id: "image",
                  name: "image",
                  gpuType: "A100",
                  status: "off",
                  count: 1,
                  vramTotalGb: null,
                  vramUsedGb: null,
                  activeJobs: 0,
                  queuedJobs: 0,
                },
              ],
              updatedAt: at,
              accounts: [{
                id: "video-account", status: "ready", balance: 12.5, currency: "CU",
                activeGpus: 1, maxConcurrent: 2, allowedGpus: ["G4", "A100"],
              }],
              instances: [
                { endpoint: "gpu-video-1", account: "video-account", pool: "video", gpuType: "G4", status: "idle", managed: true, canStop: true, idleSeconds: 420 },
                { endpoint: "gpu-unclaimed", account: null, pool: null, gpuType: "A100", status: "running", managed: false, canStop: false, idleSeconds: null },
              ],
              unmanagedCount: 1,
            },
            simularBox: {
              configured: true,
              reachable: true,
              boxes: [{ id: "cb-2d7ddc1feb89", name: "main", status: "asleep", detail: "4 vCPU / 8 GiB" }],
              updatedAt: at,
            },
            instabox: {
              configured: false,
              reachable: false,
              instances: [],
              updatedAt: at,
            },
            updatedAt: at,
          };
        }
        return {};
      }),
      g4Call: vi.fn(async () => ({ ok: true, summary: "instance stopped" })),
    };
    vi.spyOn(store, "governanceClient").mockReturnValue(mockApi as unknown as ReturnType<typeof store.governanceClient>);

    await act(async () => {
      root.render(h(OpsComputePanels, { id: "local-wsl" }));
    });
    await flushUi();

    const g4Card = host.querySelector('[data-testid="compute-g4-card"]')!;
    expect(g4Card.textContent).toContain("$1,430.11");
    expect(g4Card.textContent).toContain("$12.35/hr");
    expect(g4Card.textContent).toContain("1/2 运行中");
    expect(g4Card.textContent).toContain("1 张（≥5 分钟）");
    expect(g4Card.textContent).toContain("1 张");
    expect(g4Card.textContent).toContain("video 上限 2");
    expect(g4Card.textContent).not.toContain("显存条仅在池返回真实 VRAM 用量时展示");

    const accountBalances = host.querySelector('[data-testid="g4-account-balances"]')!;
    expect(accountBalances.textContent).toContain("video-account");
    expect(accountBalances.textContent).toContain("CU12.50");
    expect(accountBalances.textContent).toContain("已占 1 卡 · 上限 2 卡 · 可用 G4, A100");

    const instances = host.querySelector('[data-testid="g4-instances"]')!;
    expect(instances.textContent).toContain("gpu-video-1");
    expect(instances.textContent).toContain("空转 ≥5 分钟");
    expect(instances.textContent).toContain("gpu-unclaimed");
    expect(instances.textContent).toContain("未归属");
    const instanceRow = (endpoint: string) => {
      const label = Array.from(instances.querySelectorAll("span")).find((span) => span.textContent === endpoint);
      let row: HTMLElement | null = label as HTMLElement | null;
      while (row && !Array.from(row.querySelectorAll("button")).some((button) => button.textContent?.trim() === "停止实例")) {
        row = row.parentElement;
      }
      return row;
    };
    const managedRow = instanceRow("gpu-video-1")!;
    const managedStop = Array.from(managedRow.querySelectorAll("button")).find((button) => button.textContent?.trim() === "停止实例")!;
    expect(managedStop.disabled).toBe(false);
    const unclaimedRow = instanceRow("gpu-unclaimed")!;
    expect(Array.from(unclaimedRow.querySelectorAll("button")).find((button) => button.textContent?.trim() === "停止实例")?.disabled).toBe(true);

    await act(async () => {
      clickElement(managedStop);
    });
    await flushUi();
    expect(document.body.textContent).toContain("确认停止实例 gpu-video-1？");
    const confirmDialog = document.body.querySelector('[role="dialog"]')!;
    const confirmStop = Array.from(confirmDialog.querySelectorAll("button")).find((button) => button.textContent?.trim() === "停止实例")!;
    await act(async () => {
      clickElement(confirmStop);
      await vi.waitFor(() => expect(mockApi.g4Call).toHaveBeenCalledWith({ action: "stop", endpoint: "gpu-video-1" }));
    });
    await flushUi();
    expect(mockApi.g4Call).toHaveBeenCalledTimes(1);

    const videoPool = host.querySelector('[data-g4-pool="video"]')!;
    expect(videoPool.textContent).toContain("video");
    expect(videoPool.textContent).toContain("G4");
    expect(videoPool.textContent).toContain("ready");
    const healthProbe = Array.from(videoPool.querySelectorAll("button")).find((button) => button.textContent?.trim() === "网关探活");
    if (!healthProbe) {
      throw new Error("Expected gateway health probe button");
    }
    await act(async () => {
      clickElement(healthProbe);
      await vi.waitFor(() => expect(mockApi.g4Call).toHaveBeenCalledWith({ action: "health" }));
    });
    await flushUi();
    expect(mockApi.g4Call).toHaveBeenCalledTimes(2);

    const imagePool = host.querySelector('[data-g4-pool="image"]')!;
    expect(imagePool.textContent).toContain("image");
    expect(imagePool.textContent).toContain("A100");
    expect(imagePool.textContent).toContain("off");

    const simularCard = host.querySelector('[data-testid="compute-simular-card"]')!;
    expect(simularCard.textContent).toContain("main");
    expect(simularCard.textContent).toContain("cb-2d7ddc1feb89");
    expect(simularCard.textContent).toContain("asleep");
    expect(simularCard.textContent).toContain("4 vCPU / 8 GiB");
  });

  it("3. resolves opaque thread/project IDs across online nodes in AuditView with full ID tooltip and searchable titles", async () => {
    const auditSrc = fs.readFileSync(path.join(REPO_ROOT, "src/renderer/features/audit/AuditView.tsx"), "utf8");
    expect(auditSrc).not.toMatch(/治理中心|拍板|落槌|内核/);

    const nodeA: store.NodeView = {
      config: { nodeId: "n1", label: "主力机", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true },
      status: "online",
      snapshot: makeSnapshot(),
    };
    const nodeB: store.NodeView = {
      config: { nodeId: "n2", label: "便携机", baseUrl: "http://10.0.0.22:18940", token: "tok", isLocal: false },
      status: "online",
      snapshot: makeSnapshot({
        machine: { machineId: "m-mac", displayName: "便携机", hostname: "laptop.example.test", osKind: "mac" },
        projects: [],
        threads: [
          {
            threadId: "3876b225-2222-4222-8222-bbbbbbbbbbbb",
            projectId: "p-remote",
            entryId: "claude",
            modelId: "claude-sonnet-4-6",
            title: "跨节点同步排查",
            status: "idle",
            archived: false,
            originKind: "user",
            queuedCount: 0,
            ...times,
          },
        ],
      }),
    };
    store.useWorkbench.setState({ ...initialWorkbench, nodes: { n1: nodeA, n2: nodeB }, pageNodeChoice: "n1" }, true);

    const lookup = buildAuditEntityLookup([nodeA, nodeB], "n1");
    expect(formatAuditTarget("thread:f6d175c0-1111-4111-8111-aaaaaaaaaaaa", lookup)?.label).toBe("对话 · 前端架构重构讨论");
    expect(formatAuditTarget("对话 · 3876b225", lookup)?.label).toBe("对话 · 跨节点同步排查");
    expect(formatAuditTarget("project:8169b3cd-b58b-4d3c-aec8-642123456789", lookup)?.label).toBe("项目 · workbench-core");
    expect(formatAuditTarget("project:99998888-7777-4666-8555-444433332222", lookup)).toEqual({
      label: "项目 · 99998888",
      tooltip: "project:99998888-7777-4666-8555-444433332222",
      resolvedName: undefined,
    });

    const r1 = "11111111-1111-4111-8111-111111111111";
    const r2 = "22222222-2222-4222-8222-222222222222";
    const r3 = "33333333-3333-4333-8333-333333333333";
    const r4 = "44444444-4444-4444-8444-444444444444";

    vi.spyOn(store, "listAudit").mockResolvedValue([
      {
        auditId: r1,
        capabilityId: "update_thread",
        moduleId: "threads",
        summary: "更新对话状态",
        caller: "desktop",
        status: "ok",
        undoable: true,
        target: "thread:f6d175c0-1111-4111-8111-aaaaaaaaaaaa",
        createdAt: at,
      },
      {
        auditId: r2,
        capabilityId: "update_thread",
        moduleId: "threads",
        summary: "更新对话状态",
        caller: "desktop",
        status: "ok",
        undoable: false,
        target: "对话 · 3876b225",
        createdAt: at,
      },
      {
        auditId: r3,
        capabilityId: "update_project",
        moduleId: "projects",
        summary: "修改项目设置",
        caller: "desktop",
        status: "ok",
        undoable: false,
        target: "project:8169b3cd-b58b-4d3c-aec8-642123456789",
        createdAt: at,
      },
      {
        auditId: r4,
        capabilityId: "archive_thread",
        moduleId: "threads",
        summary: "归档对话",
        caller: "desktop",
        status: "ok",
        undoable: true,
        target: "thread:deadbeef-9999-4999-8999-ffffffffffff",
        createdAt: at,
      },
    ]);
    vi.spyOn(store, "listTrash").mockResolvedValue([]);
    vi.spyOn(store, "listRedlines").mockResolvedValue([]);

    await act(async () => {
      root.render(h(AuditView, {}));
    });
    await flushUi();

    const pill1 = host.querySelector(`[data-audit-record="${r1}"] [data-audit-target-pill]`)!;
    expect(pill1.textContent).toBe("对话 · 前端架构重构讨论");
    expect(pill1.getAttribute("title")).toContain("f6d175c0-1111-4111-8111-aaaaaaaaaaaa");

    const pill2 = host.querySelector(`[data-audit-record="${r2}"] [data-audit-target-pill]`)!;
    expect(pill2.textContent).toBe("对话 · 跨节点同步排查");

    const pill3 = host.querySelector(`[data-audit-record="${r3}"] [data-audit-target-pill]`)!;
    expect(pill3.textContent).toBe("项目 · workbench-core");
    expect(pill3.getAttribute("title")).toContain("8169b3cd-b58b-4d3c-aec8-642123456789");

    const pill4 = host.querySelector(`[data-audit-record="${r4}"] [data-audit-target-pill]`)!;
    expect(pill4.textContent).toBe("对话 · deadbeef");
    expect(pill4.getAttribute("title")).toBe("thread:deadbeef-9999-4999-8999-ffffffffffff");

    // Searching by resolved project name finds the record even though raw target is a UUID
    const searchInput = host.querySelector('input[type="search"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(searchInput, "workbench-core");
    });
    expect(host.querySelector(`[data-audit-record="${r3}"]`)).toBeTruthy();
    expect(host.querySelector(`[data-audit-record="${r1}"]`)).toBeNull();
  });
});
