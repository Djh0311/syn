// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as store from "../src/renderer/store/workbenchStore";
import { OpsView } from "../src/renderer/features/ops/OpsView";
import type { RemoteKernelClient } from "../src/shared/remoteClient";

const node = {
  config: {
    nodeId: "local-node",
    label: "本机工作台",
    baseUrl: "http://127.0.0.1:18940",
    isLocal: true,
    token: "",
  },
  status: "online" as const,
};

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("设备页极简「+ 添加服务器」弹窗与空状态引导", () => {
  const initial = store.useWorkbench.getState();
  let root: ReturnType<typeof createRoot>;
  let container: HTMLDivElement;

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    store.useWorkbench.setState({ nodes: { "local-node": node }, opsVersion: 0 });
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    store.useWorkbench.setState(initial, true);
  });

  it("空状态提示可对 Syn 对话添加，且通过 3 项弹窗提交后调用同源接口并刷新", async () => {
    const upsertSpy = vi.fn(async (input) => ({
      created: true,
      machine: { id: "edge-hk", name: input.name, host: input.host, note: input.note },
      machines: [{ id: "edge-hk", name: input.name, host: input.host, note: input.note }],
    }));
    const api = {
      opsDevices: vi.fn(async () => ({ devices: [], missedJobs: [] })),
      opsRemoteMachinesList: vi.fn(async () => ({ machines: [] })),
      opsRemoteMachineUpsert: upsertSpy,
      opsRemoteMachineDelete: vi.fn(async () => ({ removedId: "edge-hk", machines: [] })),
      opsSchedules: vi.fn(async () => []),
      request: vi.fn(async (url: string) => {
        if (url.includes("/api/ops/komari")) {
          return { configured: false, reachable: false, url: null, nodes: [], updatedAt: new Date().toISOString() };
        }
        return {
          g4: { configured: false, reachable: false, balance: null, accountRate: null, pools: [], updatedAt: new Date().toISOString() },
          simularBox: { configured: false, reachable: false, boxes: [], updatedAt: new Date().toISOString() },
          instabox: { configured: false, reachable: false, instances: [], updatedAt: new Date().toISOString() },
          updatedAt: new Date().toISOString(),
        };
      }),
    };
    vi.spyOn(store, "governanceClient").mockReturnValue(api as unknown as RemoteKernelClient);

    await act(async () => {
      root.render(<OpsView />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 空状态同步提示“也可直接对 Syn 说：帮我把这台服务器加进设备页”
    expect(document.body.textContent).toContain("也可直接对 Syn 说：帮我把这台服务器加进设备页");

    // 右上角存在「添加服务器」按钮并打开 3 项弹窗
    const addButtons = [...document.querySelectorAll("button")].filter((btn) =>
      btn.textContent?.includes("添加服务器"),
    );
    expect(addButtons.length).toBeGreaterThanOrEqual(1);

    await act(async () => {
      addButtons[0]!.click();
    });

    const form = document.querySelector('[data-testid="remote-server-modal-form"]');
    expect(form).not.toBeNull();
    const nameInput = form!.querySelector('input[aria-label="显示名"]') as HTMLInputElement;
    const hostInput = form!.querySelector('input[aria-label="SSH 别名或 IP"]') as HTMLInputElement;
    const noteInput = form!.querySelector('input[aria-label="备注"]') as HTMLInputElement;
    expect(nameInput).not.toBeNull();
    expect(hostInput).not.toBeNull();
    expect(noteInput).not.toBeNull();

    await act(async () => {
      setInputValue(nameInput, "香港边缘节点");
      setInputValue(hostInput, "edge-hk");
      setInputValue(noteInput, "Web 反代与监控");
    });

    const submitBtn = [...document.querySelectorAll('[role="dialog"] button')].find(
      (btn) => btn.textContent?.trim() === "添加服务器",
    ) as HTMLButtonElement | undefined;
    expect(submitBtn).toBeDefined();
    expect(submitBtn!.disabled).toBe(false);

    const beforeOpsVersion = store.useWorkbench.getState().opsVersion;
    await act(async () => {
      submitBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(upsertSpy).toHaveBeenCalledTimes(1);
    expect(upsertSpy).toHaveBeenCalledWith({
      name: "香港边缘节点",
      host: "edge-hk",
      note: "Web 反代与监控",
    });
    expect(store.useWorkbench.getState().opsVersion).toBe(beforeOpsVersion + 1);
  });
});
