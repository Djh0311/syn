import { afterEach, expect, it, vi } from "vitest";
import * as claude from "../src/kernel/claudeAdapter";
import { ModuleHost } from "../src/kernel/moduleHost";
import type { KernelContext } from "../src/kernel/modules/context";
import { OperationFailure } from "../src/kernel/modules/domain";
import gatewayModule from "../src/kernel/modules/gateway";

afterEach(() => vi.restoreAllMocks());

it.each([
  { provider: "claude", error: Object.assign(new Error("upstream unavailable"), { status: 502 }), status: 502 },
  { provider: "codex", error: new Error("fetch failed"), status: 504 },
])("keeps gateway healthy when $provider refresh succeeds but quota read fails", async ({ provider, error, status }) => {
  const refreshed = vi.fn().mockResolvedValue(true);
  vi.spyOn(claude, "probeClaudeUsageQuota").mockImplementation(refreshed);
  const accountAction = vi.fn().mockResolvedValue({});
  const getQuotas = vi.fn().mockRejectedValue(error);
  const host = new ModuleHost<KernelContext>();
  host.register(gatewayModule);
  await host.initAll({
    definitions: [],
    claudeStatus: async () => ({ loggedIn: true, binaryPath: "fixture-claude" }),
    control: { resolveAccountTarget: async () => "fixture", accountAdmin: { accountAction } },
    gateway: { getQuotas },
    bus: { emit: vi.fn() },
  } as unknown as KernelContext);

  const result = await host.dispatchRoute({
    method: "POST", path: "/api/gateway",
    body: {
      section: "gateway", id: "quotas", action: "refresh", method: "POST",
      data: { provider }, current: () => ({ options: {} }),
    },
  });
  const refresh = provider === "claude" ? refreshed : accountAction;
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(getQuotas.mock.calls).toEqual(provider === "claude" ? [[]] : [[true]]);
  expect(refresh.mock.invocationCallOrder[0]).toBeLessThan(getQuotas.mock.invocationCallOrder[0]);
  expect(result).toBeInstanceOf(OperationFailure);
  expect(result).toMatchObject({ error: { status, message: error.message } });
  expect(host.listModuleStates()).toMatchObject([{ id: "gateway", status: "healthy", faultCount: 0 }]);
});
