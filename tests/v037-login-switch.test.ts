// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { AccountManagerPanel } from "../src/renderer/features/usage/AccountManagerPanel";
import * as api from "../src/renderer/store/workbenchStore";
import { ensureTestStorage } from "./testStorage";

const nodeId = "mac-remote";
const running = { sessionId: "session-1", state: "running" as const };
const agent = "antigravity";
const sources = [{ id: "agy", name: "AGY" }];
const config = { nodeId, label: "Mac", baseUrl: "https://mac.example.test", isLocal: false, token: "" };
const cancel = vi.fn(async (_: string) => ({ ok: true }));
const status = vi.fn(async (sessionId: string, abort?: boolean) => ({ sessionId, state: abort ? "cancelled" : "running" }));
let finish: (res: { ok: boolean; status: number; error?: string }) => void;
let root: Root;

async function show(visible: boolean) {
  await act(async () => root.render(visible ? h(AccountManagerPanel, {
    nodeId, sources, recentTurns: [], renewals: [], hideEmbeddedRouting: true,
  }) : h("div", {}, "全部模型")));
}

async function click(label: string) {
  const btn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
  expect(btn, label).toBeDefined();
  await act(async () => btn!.click());
}

beforeEach(async () => {
  ensureTestStorage();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(toast, "success").mockImplementation(() => "local");
  cancel.mockClear();
  status.mockClear();
  const waiting = new Promise(resolve => { finish = resolve; });
  window.synDesktop = {
    oauthRelayStart: async () => ({ relayId: "relay-1", callbackUrl: "http://127.0.0.1:1/oauth2callback" }),
    oauthRelayBind: async () => ({ ok: true }),
    oauthRelayCancel: cancel,
    oauthRelayWait: () => waiting,
    openExternal: async () => {},
  } as unknown as typeof window.synDesktop;
  api.useWorkbench.setState({ nodes: { [nodeId]: { config, status: "online" } }, activeLoginSessions: {} });
  vi.spyOn(api, "governanceClient").mockReturnValue({
    gatewayAccounts: async () => ({
      accounts: [{ agent, email: "isolated@example.test", preferred: true, poolRemoved: false, needsReauth: true, canManage: true }],
    }),
    gatewayRouting: async () => ({ agy: { accounts: [] }, codex: { accounts: [] } }),
    gatewayAccountLogin: async () => running,
    gatewayLoginStatus: status,
  } as never);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await show(true);
  await click("重新登录");
  expect(api.useWorkbench.getState().activeLoginSessions[nodeId]?.sessionId).toBe(running.sessionId);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  delete window.synDesktop;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("切到全部模型不结束授权，返回后取消仍会关掉原来的窗口回调", async () => {
  await show(false);
  expect(cancel).not.toHaveBeenCalled();
  await show(true);
  await click("取消登录");
  expect(cancel).toHaveBeenCalledExactlyOnceWith("relay-1");
  expect(status).toHaveBeenCalledWith(running.sessionId, true);
  expect(api.useWorkbench.getState().activeLoginSessions[nodeId].state).toBe("cancelled");
});

it("授权期间切走再回来，回调失败仍看得见", async () => {
  await show(false);
  await act(async () => finish({ ok: false, status: 408, error: "等待回调已超时" }));
  await show(true);
  expect(document.body.textContent).toContain("等待回调已超时");
});

it("已主动取消，不会因迟到的结果弹登录成功", async () => {
  await click("取消登录");
  await act(async () => finish({ ok: true, status: 200 }));
  expect(toast.success).not.toHaveBeenCalled();
});

it("另一场登录接替后，旧结果不干扰新登录", async () => {
  await act(async () => api.saveGatewayLoginSession(nodeId, agent, { ...running, sessionId: "second" }));
  await act(async () => finish({ ok: false, status: 502, error: "过期的失败" }));
  expect(cancel).toHaveBeenCalledExactlyOnceWith("relay-1");
  expect(document.body.textContent).not.toContain("过期的失败");
  expect(api.useWorkbench.getState().activeLoginSessions[nodeId].sessionId).toBe("second");
});

it("回调没变，切页后仍可正常完成", async () => {
  await show(false);
  await show(true);
  await act(async () => finish({ ok: true, status: 200 }));
  expect(cancel).not.toHaveBeenCalled();
  expect(toast.success).toHaveBeenCalledExactlyOnceWith("跨机账号登录已完成");
});

it("取消旧登录的答复晚于下一场时，新会话不能被写回成取消", async () => {
  let reply!: () => void;
  status.mockImplementationOnce(sessionId => new Promise(resolve => {
    reply = () => resolve({ sessionId, state: "cancelled" });
  }));
  await click("取消登录");
  await act(async () => api.saveGatewayLoginSession(nodeId, agent, { ...running, sessionId: "next" }));
  await act(async () => reply());
  expect(api.useWorkbench.getState().activeLoginSessions[nodeId]).toMatchObject({ sessionId: "next", state: "running" });
});

it("移除机器时释放转接，迟到的回调不能重新挂回", async () => {
  await act(async () => api.clearGatewayLoginSession(nodeId, running.sessionId));
  expect(cancel).toHaveBeenCalledExactlyOnceWith("relay-1");
  await act(async () => finish({ ok: true, status: 200 }));
  expect(toast.success).not.toHaveBeenCalled();
  expect(api.useWorkbench.getState().activeLoginSessions[nodeId]).toBeUndefined();
});
