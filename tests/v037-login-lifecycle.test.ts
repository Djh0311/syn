import { describe, expect, it } from "vitest";
import { createOAuthRelayManager } from "../src/main/oauthRelay";
import { proxyTimeoutMs } from "../src/main/proxyTimeout";
import { resolveRequestTimeoutMs } from "../src/shared/remoteClientTimeout";
import { RemoteKernelClient } from "../src/shared/remoteClient";

describe("跨机授权只结算一次", () => {
  it.each([499, 408, 200])("已收到回调但转交很慢，%i 的结果对晚来的等待者也生效", async (status) => {
    const manager = createOAuthRelayManager();
    let entered!: () => void, finish!: () => void;
    const forwarded = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const { relayId, callbackUrl } = await manager.start({
      kind: "account", provider: "antigravity", nodeBaseUrl: "http://127.0.0.1:1",
      completePath: "/api/gateway/accounts/login/local-test/complete", expectedState: "local",
      timeoutMs: status === 408 ? 400 : 4000,
      fetchImpl: async () => {
        entered();
        await gate;
        return Response.json({ ok: true });
      },
    });
    try {
      const first = manager.waitForResult(relayId);
      const browser = fetch(callbackUrl + "?state=local&code=local").catch(() => null);
      await forwarded;
      if (status === 499) manager.cancel(relayId);
      if (status === 200) finish();
      const outcome = await first;
      expect(outcome).toMatchObject({ status, ok: status === 200 });
      finish();
      await browser;
      await new Promise(resolve => setImmediate(resolve));
      expect(await manager.waitForResult(relayId)).toEqual(outcome);
    } finally {
      finish();
      manager.closeAll();
    }
  });
});

describe("额度刷新", () => {
  it.each([
    ["/api/gateway/quotas/refresh", undefined],
    ["/api/capabilities/gateway_quota_refresh/invoke", undefined],
    ["/api/commands/invoke", JSON.stringify({ id: "invoke_capability", input: { id: "gateway_quota_refresh" } })],
  ] as const)("界面需等到桌面的受理上限 %s", (path, body) => {
    expect(proxyTimeoutMs("POST", path, body)).toBe(120_000);
    expect(resolveRequestTimeoutMs(path, body)).toBe(120_000);
    expect(resolveRequestTimeoutMs(path, body, 180_000)).toBe(180_000);
  });

  it("普通读取不延长，慢任务仍能长等", () => {
    expect(resolveRequestTimeoutMs("/api/gateway/quotas", undefined)).toBe(30_000);
    expect(resolveRequestTimeoutMs("/api/gateway/plugins/collect", undefined)).toBe(660_000);
  });

  it("用户主动取消优先于等待时限", async () => {
    const ctrl = new AbortController();
    const client = new RemoteKernelClient("http://127.0.0.1:1", {
      fetch: (_, options) => new Promise((_, reject) => {
        options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason), { once: true });
      }),
    });
    const pending = client.gatewayQuotaRefresh({ provider: "codex" }, ctrl.signal);
    ctrl.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});
