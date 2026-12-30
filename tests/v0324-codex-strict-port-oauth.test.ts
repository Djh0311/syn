import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AccountLoginManager } from "../src/account-gateway/accountLogin";
import { AccountVault } from "../src/account-gateway/accountVault";
import { createOAuthRelayManager } from "../src/main/oauthRelay";
import { startAccountLoginWithRelay } from "../src/renderer/widgets/AccountCard/oauthRelay";

const { gatewayAccountLogin } = vi.hoisted(() => ({ gatewayAccountLogin: vi.fn() }));
vi.mock("../src/renderer/store/workbenchStore", () => ({
  governanceClient: () => ({ gatewayAccountLogin }),
  saveGatewayLoginSession: vi.fn(),
}));
vi.mock("../src/renderer/store/nodeConnectionStore", () => ({ getNodeActiveOrigin: () => undefined }));
afterEach(() => vi.unstubAllGlobals());

const relayOptions = {
  kind: "account", provider: "codex", nodeBaseUrl: "http://127.0.0.1",
  completePath: "/api/gateway/accounts/login/pending/complete",
} as const;

async function withPort<T>(run: (port: number) => Promise<T>): Promise<T> {
  const server = http.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw Error("未取得测试端口");
    return await run(address.port);
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

function loginManager(port?: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-login-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const paths = { dataDir: dir, stateDir: dir, configHome: dir, lennyHome: dir };
  return new AccountLoginManager({
    ...paths, vault: new AccountVault(paths),
    env: port === undefined ? {} : { SYN_CODEX_CALLBACK_PORT: String(port) },
  });
}

const busyMessage = (port: number) => new RegExp(`Codex.*${port}.*占用.*关闭.*重试`);

describe("V5 Codex 回调端口", () => {
  it.each(["动态指定", "默认 1455"])("%s 端口再次登录时，转接监听和本机登录各自取消旧会话并原端口重绑", async mode => {
    const preferredPort = mode === "动态指定" ? await withPort(async port => port) : undefined;
    const expected = `http://localhost:${preferredPort ?? 1455}/auth/callback`;
    const relay = createOAuthRelayManager();
    const opts = preferredPort ? { ...relayOptions, preferredPort, strictPort: true } : relayOptions;
    try {
      const first = await relay.start(opts);
      const second = await relay.start(opts);
      expect(first.callbackUrl).toBe(expected);
      expect(second.callbackUrl).toBe(expected);
      expect(second.relayId).not.toBe(first.relayId);
      await expect(relay.waitForResult(first.relayId)).resolves.toMatchObject({ ok: false, status: 499 });
      expect(() => relay.bind(first.relayId, {})).toThrow();
      expect(relay.bind(second.relayId, {}).callbackUrl).toBe(expected);
    } finally {
      relay.closeAll();
    }

    const manager = loginManager(preferredPort);
    try {
      const first = await manager.start({ agent: "codex" });
      const second = await manager.start({ agent: "codex" });
      for (const session of [first, second]) {
        expect(session.state).toBe("running");
        expect(new URL(session.url!).searchParams.get("redirect_uri")).toBe(expected);
      }
      expect(manager.status(first.sessionId).state).toBe("cancelled");
      const callback = new URL(expected);
      callback.hostname = "127.0.0.1";
      callback.searchParams.set("state", new URL(first.url!).searchParams.get("state")!);
      const stale = await fetch(callback, { headers: { connection: "close" } });
      expect(stale.status).toBe(400);
      expect(await stale.text()).toContain("state 校验未通过");
      expect(manager.status(second.sessionId).state).toBe("running");
    } finally {
      await manager.close();
    }
  });

  it("独立服务占用端口时，转接拒绝随机回退，本机登录返回 409 且不给出授权页", async () => {
    await withPort(async port => {
      const relay = createOAuthRelayManager();
      const manager = loginManager(port);
      try {
        await expect(relay.start({ ...relayOptions, preferredPort: port, strictPort: true }))
          .rejects.toThrow(busyMessage(port));
        const start = manager.start({ agent: "codex" });
        await expect(start).rejects.toMatchObject({ status: 409, message: expect.stringMatching(busyMessage(port)) });
        await expect(start).rejects.not.toHaveProperty("url");
      } finally {
        relay.closeAll();
        await manager.close();
      }
    });
  });

  it("非固定端口的厂商仍可在端口冲突时转用真实可达的随机端口", async () => {
    await withPort(async port => {
      const relay = createOAuthRelayManager();
      try {
        const second = await relay.start({ ...relayOptions, provider: "antigravity", preferredPort: port, strictPort: false });
        const url = new URL(second.callbackUrl);
        expect(url.pathname).toBe("/oauth2callback");
        expect(Number(url.port)).toBeGreaterThan(0);
        expect(Number(url.port)).not.toBe(port);
        const response = await fetch(url, { headers: { connection: "close" } });
        expect(response.status).toBe(409); // 尚未绑定账号，监听已生效
        await response.text();
      } finally {
        relay.closeAll();
      }
    });
  });

  it("桌面转接端口占用时直接报错，不请求远端登录或打开授权页", async () => {
    const failure = Error("Codex 回调端口 1455 已被占用，请关闭占用程序后重试");
    const oauthRelayStart = vi.fn().mockRejectedValue(failure);
    const openExternal = vi.fn();
    vi.stubGlobal("window", { synDesktop: { oauthRelayStart, oauthRelayBind: vi.fn(), oauthRelayWait: vi.fn(), openExternal } });
    await expect(startAccountLoginWithRelay({
      nodeId: "remote", nodeConfig: { isLocal: false, baseUrl: relayOptions.nodeBaseUrl },
      opts: { agent: "codex" }, onError: vi.fn(), onLoginError: vi.fn(), onRelayCompleted: vi.fn(),
    })).rejects.toBe(failure);
    expect(oauthRelayStart).toHaveBeenCalledWith(expect.objectContaining({
      provider: "codex", preferredPort: 1455, strictPort: true, hostLabel: "localhost", callbackPath: "/auth/callback",
    }));
    expect(gatewayAccountLogin).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });
});
