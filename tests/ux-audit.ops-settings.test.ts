// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import AuditView from "../src/renderer/features/audit/AuditView";
import { McpPanel } from "../src/renderer/features/capabilities/McpPanel";
import { MachineModal } from "../src/renderer/widgets/MachineModal";
import { NodeForm } from "../src/renderer/widgets/NodeForm";
import { SettingsView } from "../src/renderer/features/settings/SettingsView";
import { OpsView } from "../src/renderer/features/ops/OpsView";
import * as wb from "../src/renderer/store/workbenchStore";
import * as P from "../src/shared/protocol";
import { RemoteKernelClient, type RemoteSocketCoordinator } from "../src/shared/remoteClient";

type Handlers = ConstructorParameters<typeof RemoteSocketCoordinator>[1];
vi.mock("../src/shared/remoteClient", async load => ({
  ...await load<typeof import("../src/shared/remoteClient")>(),
  RemoteSocketCoordinator: class {
    constructor(_: unknown, _handlers: Handlers) {}
    start() {}
    dispose() {}
  },
}));

const config = { nodeId: "a", label: "测试机", baseUrl: "http://localhost:12345", token: "", isLocal: true };
const remoteConfig = { nodeId: "b", label: "远程机", baseUrl: "http://10.0.0.2:18940", token: "", isLocal: false };
const machine = { machineId: "a", displayName: "测试", hostname: "test", osKind: "linux" as const };
const snapshot = P.KernelSnapshot.parse({ epoch: "fixture", seq: 1, machine, entries: [], projects: [], threads: [], pendingApprovals: [], touchedFilesByThread: {} });
const remote = RemoteKernelClient.prototype;
let root: ReturnType<typeof createRoot>;

function storage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, String(v)),
    removeItem: (k: string) => void data.delete(k), clear: () => data.clear(),
  });
}
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  storage();
  window.synDesktop = { getBootstrap: async () => ({ nodes: [config] }) } as unknown as typeof window.synDesktop;
  await wb.bootstrap();
  delete window.synDesktop;
  wb.useWorkbench.setState({ nodes: { a: { config, status: "online", snapshot } }, focusedGavel: undefined });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const text = () => document.body.textContent ?? "";
const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent === label);
function fillInput(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(selector);
  expect(input).not.toBeNull();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input!.dispatchEvent(new Event("input", { bubbles: true }));
}
async function click(label: string) {
  const b = button(label);
  expect(b, label).toBeDefined();
  expect(b!.disabled, label).toBe(false);
  await act(async () => b!.click());
}
const render = (el: React.ReactElement) => act(async () => root.render(el));

it("历史与撤销 speaks plain words, hides the single-machine picker and never shows raw identifiers", async () => {
  vi.spyOn(remote, "listAudit").mockResolvedValue([{ auditId: crypto.randomUUID(), moduleId: "governance", caller: "cli",
    capabilityId: "frobnicate_widget", status: "error", undoable: false, summary: "frobnicate_widget", createdAt: new Date().toISOString() }]);
  await render(h(AuditView));
  expect(text()).toContain("历史与撤销");
  expect(text()).not.toMatch(/治理中心|拍板|落槌/);
  expect(document.querySelector('[aria-label="机器"]')).toBeNull();
  expect(text()).toContain("发起方：命令行");
  expect(text()).toContain("系统操作");
  expect(text()).toContain("没有成功");
  expect(text()).not.toContain("frobnicate_widget");
});

it("shows the machine picker only when more than one machine is online", async () => {
  vi.spyOn(remote, "listAudit").mockResolvedValue([]);
  wb.useWorkbench.setState({ nodes: { a: { config, status: "online", snapshot }, b: { config: remoteConfig, status: "online", snapshot } } });
  await render(h(AuditView));
  expect(document.querySelector('[aria-label="机器"]')).not.toBeNull();
  expect(text()).toContain("还没有操作记录");
});

it("deleting an external tool removes immediately without extra confirm modal", async () => {
  vi.spyOn(remote, "listMcpConnectionRecords").mockResolvedValue([{ id: "m", name: "浏览器", createdAt: 1, updatedAt: 1, transport: { type: "stdio", command: "x" } }]);
  vi.spyOn(remote, "getMcpHubUrl").mockResolvedValue({ url: null } as never);
  const remove = vi.spyOn(remote, "deleteMcpConnection").mockResolvedValue({ ok: true });
  await render(h(McpPanel, { nodeId: "a" }));
  await act(async () => document.querySelector<HTMLElement>('[data-mcp-id="m"]')!.click());
  expect(text()).toContain("本地命令（stdio）");
  await click("删除");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(remove).toHaveBeenCalledWith("m");
});

it("removing a machine runs without extra confirm modal, and the local machine has no remove button", async () => {
  const removeNode = vi.spyOn(wb, "removeNode").mockResolvedValue(undefined as never);
  wb.useWorkbench.setState({ nodes: { a: { config, status: "online", snapshot }, b: { config: remoteConfig, status: "offline" } } });
  await render(h(MachineModal, { kind: "machine", close: vi.fn() }));
  expect(text()).toContain("管理机器");
  expect(text()).not.toMatch(/节点名称|内核地址|配对 Token|调用方/);
  expect([...document.querySelectorAll("button")].filter(b => b.textContent === "移除")).toHaveLength(1);
  await click("移除");
  expect(removeNode).toHaveBeenCalledWith("b");
});

class ProbeWebSocket extends EventTarget {
  static fail = false;
  static instances: ProbeWebSocket[] = [];
  readyState = 0;
  closed = false;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly url: string;
  constructor(url: string | URL) {
    super();
    this.url = String(url);
    ProbeWebSocket.instances.push(this);
    setTimeout(() => {
      if (this.closed) return;
      if (ProbeWebSocket.fail) {
        this.dispatchEvent(new Event("error"));
      } else {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      }
    }, 0);
  }
  send(text: string) {
    this.dispatchEvent(new MessageEvent("message",{data: JSON.stringify({type:"pong",id:JSON.parse(text).id})}));
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.(new CloseEvent("close"));
  }
}

function mockProbeServer(failure?: { stage: "鉴权" | "快照" | "票据" | "实时通道"; status?: number }) {
  const requests: { path: string; method: string; authorization: string | null }[] = [];
  const health = {
    ok: true, machine, epoch: "fixture", seq: 1, uptimeMs: 1, protocolVersion: 1, activeVersion: null, version: "test",
  };
  ProbeWebSocket.fail = failure?.stage === "实时通道";
  ProbeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", ProbeWebSocket);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    const method = init?.method ?? "GET";
    requests.push({ path: url.pathname, method, authorization: new Headers(init?.headers).get("authorization") });
    const failingRequest =
      (failure?.stage === "鉴权" && url.pathname === "/api/snapshot") ||
      (failure?.stage === "快照" && url.pathname === "/api/snapshot") ||
      (failure?.stage === "票据" && url.pathname === "/api/ws-ticket");
    if (failingRequest) return Response.json({ error: "probe blocked" }, { status: failure?.status ?? 503 });
    if (url.pathname === "/api/health") return Response.json(health);
    if (url.pathname === "/api/snapshot") return Response.json(snapshot);
    if (url.pathname === "/api/ws-ticket") return Response.json({ ticket: "fixture-ticket" });
    return Response.json({ error: "unexpected probe path" }, { status: 404 });
  });
  return requests;
}

async function mountConnectionProbe(failure?: Parameters<typeof mockProbeServer>[0]) {
  const probeConfig = { ...remoteConfig, nodeId: "probe-node", label: "探测机", baseUrl: "http://probe.test", token: "probe-token" };
  const requests = mockProbeServer(failure);
  wb.connect(probeConfig, snapshot);
  wb.useWorkbench.setState({ nodes: { [probeConfig.nodeId]: { config: probeConfig, status: "online", snapshot } } });
  expect((await fetch(probeConfig.baseUrl+"/api/health",{headers:{authorization:"Bearer probe-token"}})).ok).toBe(true);
  await render(h(MachineModal, { kind: "machine", close: vi.fn() }));
  return { click, requests, probeConfig };
}

async function mountAddNodeForm(ticketFailure = false) {
  const saveNodes = vi.fn().mockResolvedValue(undefined);
  window.synDesktop = { saveNodes } as unknown as typeof window.synDesktop;
  const requests = mockProbeServer(ticketFailure ? { stage: "票据" } : undefined);
  await render(h(MachineModal, { kind: "machine", close: vi.fn() }));
  await act(async () => {
    fillInput('input[placeholder="例如：家里台式机"]', "探测机");
    fillInput('input[placeholder="http://100.64.0.10:18940"]', "http://probe.test:18940");
    fillInput('input[type="password"]', "probe-token");
  });
  return { get requests() { return requests.map(request => request.path); }, saveNodes };
}

it("adding a machine shows the ticket stage and does not save after ticket failure", async () => {
  const form = await mountAddNodeForm(true);
  await act(async () => document.querySelector<HTMLFormElement>("form")!.requestSubmit());
  await vi.waitFor(() => expect(text()).toContain("连接票据失败"));
  expect(form.saveNodes).not.toHaveBeenCalled();
  expect(form.requests).toEqual(["/api/health", "/api/snapshot", "/api/ws-ticket"]);
  expect(Object.keys(wb.useWorkbench.getState().nodes)).toHaveLength(1);
});

it("adding a machine fetches one snapshot before saving", async () => {
  const form = await mountAddNodeForm();
  await act(async () => document.querySelector<HTMLFormElement>("form")!.requestSubmit());
  await vi.waitFor(() => expect(form.saveNodes).toHaveBeenCalledOnce());
  expect(form.requests.filter(path => path === "/api/snapshot")).toHaveLength(1);
  expect(form.requests).toEqual(["/api/health", "/api/snapshot", "/api/ws-ticket"]);
});

it("MachineModal connection test authenticates, fetches a snapshot, opens the realtime socket, reports time, and releases it", async () => {
  const success = vi.spyOn(toast, "success");
  const failure = vi.spyOn(toast, "error");
  const { click, requests, probeConfig } = await mountConnectionProbe();
  try {
    await click("测试连接");
    await vi.waitFor(() => expect(success).toHaveBeenCalled());
    expect(failure).not.toHaveBeenCalled();
    expect(requests.map((request) => [request.path, request.method])).toEqual([
      ["/api/health", "GET"],
      ["/api/snapshot", "GET"],
      ["/api/ws-ticket", "POST"],
    ]);
    expect(requests.map((request) => request.authorization)).toEqual(Array(3).fill("Bearer probe-token"));
    expect(new URL(ProbeWebSocket.instances[0].url).pathname).toBe("/ws");
    expect(new URL(ProbeWebSocket.instances[0].url).searchParams.get("ticket")).toBe("fixture-ticket");
    expect(ProbeWebSocket.instances[0].closed).toBe(true);
    expect(String(success.mock.calls[0][0])).toMatch(/耗时.*(?:ms|秒)/);
  } finally {
    wb.disconnectNode(probeConfig.nodeId);
  }
});

it.each([
  { stage: "鉴权" as const, expectedPath: "/api/snapshot", status: 401 },
  { stage: "快照" as const, expectedPath: "/api/snapshot", status: 503 },
  { stage: "票据" as const, expectedPath: "/api/ws-ticket", status: 503 },
  { stage: "实时通道" as const, expectedPath: "/api/ws-ticket", status: undefined },
])("MachineModal does not call a healthy endpoint sufficient when the $stage stage fails", async ({ stage, expectedPath, status }) => {
  const success = vi.spyOn(toast, "success");
  const failure = vi.spyOn(toast, "error");
  const { click, requests, probeConfig } = await mountConnectionProbe({ stage, status });
  try {
    await click("测试连接");
    await vi.waitFor(() => expect(failure).toHaveBeenCalled());
    expect(success).not.toHaveBeenCalled();
    expect(String(failure.mock.calls[0][0])).toContain(stage);
    expect(String(failure.mock.calls[0][0])).toMatch(/耗时.*(?:ms|秒)/);
    expect(requests[0]).toMatchObject({ path: "/api/health", method: "GET", authorization: "Bearer probe-token" });
    expect(requests.some((request) => request.path === expectedPath)).toBe(true);
    if (stage === "实时通道") expect(ProbeWebSocket.instances[0].closed).toBe(true);
    else expect(ProbeWebSocket.instances).toHaveLength(0);
  } finally {
    wb.disconnectNode(probeConfig.nodeId);
  }
});

it("pressing 编辑 again cancels editing a machine", async () => {
  wb.useWorkbench.setState({ nodes: { b: { config: remoteConfig, status: "online", snapshot } } });
  await render(h(MachineModal, { kind: "machine", close: vi.fn() }));
  await click("编辑");
  expect(text()).toContain("编辑「远程机」");
  expect(button("编辑")?.getAttribute("aria-pressed")).toBe("true");
  await click("编辑");
  expect(text()).toContain("添加机器");
  expect(text()).not.toContain("编辑「远程机」");
});

it("NodeForm hides the machine picker for one machine and uses a loading 保存 button", async () => {
  let resolve!: () => void;
  const save = vi.fn(() => new Promise<void>(r => { resolve = r; }));
  await render(h(NodeForm, { title: "新建", save, close: vi.fn(), children: () => null }));
  expect(document.querySelector('[aria-label="机器"]')).toBeNull();
  const form = document.querySelector("form")!;
  const submit = [...document.querySelectorAll("button")].find(b => b.textContent === "保存")!;
  expect(submit.getAttribute("form")).toBe(form.id);
  expect(form.contains(submit)).toBe(false);
  await act(async () => form.requestSubmit());
  expect(save).toHaveBeenCalledWith("a", expect.anything(), expect.anything());
  expect(submit.getAttribute("aria-busy")).toBe("true");
  await act(async () => resolve());
  wb.useWorkbench.setState({ nodes: { a: { config, status: "online", snapshot }, b: { config: remoteConfig, status: "online", snapshot } } });
  await render(h(NodeForm, { key: "two", title: "新建", save, close: vi.fn(), children: () => null }));
  expect(document.querySelector('[aria-label="机器"]')).not.toBeNull();
});

it("settings hide the single-machine picker and the local mute switch takes effect immediately", async () => {
  vi.spyOn(remote, "getSettings").mockResolvedValue({});
  await render(h(SettingsView, { machines: vi.fn(), gateway: vi.fn(), trash: vi.fn() }));
  expect(document.querySelector('[aria-label="机器"]')).toBeNull();
  expect(text()).not.toMatch(/Agent 与默认项|默认 Agent/);
  await click("通知与飞书");
  const mute = document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="这台电脑暂时静音"]')!;
  expect(mute.getAttribute("aria-checked")).toBe("false");
  await act(async () => mute.click());
  expect(localStorage.getItem("syn-muted")).toBe("true");
  expect(mute.getAttribute("aria-checked")).toBe("true");
  await act(async () => mute.click());
  expect(localStorage.getItem("syn-muted")).toBe("false");
});

it("设备 names hosts 服务器 and explains an empty fleet instead of drawing an empty grid", async () => {
  vi.spyOn(remote, "opsDevices").mockResolvedValue({ devices: [], missedJobs: [] } as never);
  await render(h(OpsView, {}));
  expect(text()).toContain("设备");
  expect(text()).toContain("还没有服务器或 Komari 探针节点");
  expect(text()).not.toMatch(/机器与服务|设备与扫描|内核/);
  expect(document.querySelector('[role="status"].border-warn\\/40')).toBeNull();
});
