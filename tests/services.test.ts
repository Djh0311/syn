import { EventEmitter } from "node:events";
import type { NetworkInterfaceInfo } from "node:os";
import { afterEach, expect, test, vi } from "vitest";
import { createServices } from "../src/main/services";

afterEach(() => vi.useRealTimers());
function nic(address: string): NetworkInterfaceInfo {
  return { address, family: "IPv4", internal: false, netmask: "255.255.255.255", mac: "", cidr: address + "/32" };
}
function setup(platform: NodeJS.Platform, disableBridge = false) {
  vi.useFakeTimers();
  class Process extends EventEmitter { kill() { this.emit("exit"); } }
  const launch = vi.fn((_file: string, _args: string[]) => new Process());
  const health = vi.fn(async () => false);
  const services = createServices({
    platform, disableBridge, health, launch, port: "18940",
    nics: () => platform === "darwin" ? { utun5: [nic("198.18.0.1")], utun2: [nic("100.100.137.42")] }
      : { Tailscale: [nic("100.80.12.3")] },
  });
  return { services, health, launch };
}
test.each([["win32", false], ["darwin", true]] as const)(
  "%s with disableBridge=%s leaves resident services independent", async (platform, disabled) => {
    const { services, health, launch } = setup(platform, disabled);
    health.mockResolvedValue(true);
    await services.ensureServices();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(launch).not.toHaveBeenCalled();
    expect(services.shouldKeepAliveOnClose()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  },
);
test("macOS backs off after bridge exits", async () => {
  const { services, health, launch } = setup("darwin");
  health.mockResolvedValue(true);
  await services.ensureServices();
  for (const wait of [1000,2000,4000,8000,16000,20000,20000]) {
    const count = launch.mock.calls.length;
    launch.mock.results.at(-1)!.value.emit("exit", 1);
    expect(services.hasActiveBridge()).toBe(false);
    await vi.advanceTimersByTimeAsync(wait-1);
    expect(launch).toHaveBeenCalledTimes(count);
    await vi.advanceTimersByTimeAsync(1);
    expect(launch).toHaveBeenCalledTimes(count+1);
  }
  await services.stopAll();
  expect(services.shouldKeepAliveOnClose()).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});
test("macOS waits for the resident kernel before bridging the Tailscale utun address", async () => {
  const { services, health, launch } = setup("darwin");
  await services.ensureServices();
  expect(launch).not.toHaveBeenCalled();
  health.mockResolvedValue(true);
  await vi.advanceTimersByTimeAsync(10000);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(launch).toHaveBeenLastCalledWith("bridge.cjs", ["--listen-host","100.100.137.42","--listen-port","18940",
    "--target-host","127.0.0.1","--target-port","18940"]);
  launch.mock.results[0].value.emit("exit", 78);
  await vi.advanceTimersByTimeAsync(60_000);
  await services.ensureServices();
  expect(launch).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  await services.stopAll();
});
