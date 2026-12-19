import type { networkInterfaces } from "node:os";

import { ALREADY_RUNNING_EXIT_CODE } from "../shared/serviceUnit";

type Interfaces = ReturnType<typeof networkInterfaces>;
export function findTailscaleIPv4(nics: Interfaces, platform: NodeJS.Platform) {
  for (const [name, addresses] of Object.entries(nics)) {
    if (!/tailscale/i.test(name) && !(platform === "darwin" && /^utun\d+$/i.test(name))) continue;
    for (const nic of addresses ?? []) {
      const [first, second] = nic.address.split(".").map(Number);
      if (!nic.internal && nic.family === "IPv4" && first === 100 && second >= 64 && second <= 127)
        return nic.address;
    }
  }
}

interface Child {
  once(event: "exit", listener: (code?: number | null) => void): unknown;
  kill(): unknown;
}
interface Options {
  platform: NodeJS.Platform;
  port: string;
  health(): Promise<boolean>;
  launch(file: string, args: string[]): Child;
  nics(): Interfaces;
  disableBridge?: boolean;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
}
export function createServices(options: Options) {
  const schedule = options.setTimeout ?? setTimeout;
  const clear = options.clearTimeout ?? clearTimeout;
  const { platform, port } = options;
  let bridge: Child | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopped = false, checking = false, backoff = 1000;
  function later(ms: number) {
    clear(timer);
    if (!stopped) timer = schedule(() => void ensureServices(), ms);
  }
  async function ensureServices() {
    if (stopped || checking || platform !== "darwin" || options.disableBridge) return;
    checking = true;

    try {
      const healthy = await options.health();
      if (stopped) return;
      if (bridge) backoff = 1000;
      if (healthy && !bridge && !retry) {
        const ip = findTailscaleIPv4(options.nics(), platform);
        if (ip) {
          bridge = options.launch("bridge.cjs", ["--listen-host", ip, "--listen-port", port,
            "--target-host", "127.0.0.1", "--target-port", port]);
          bridge.once("exit", code => {
            bridge = undefined;
            if (code === ALREADY_RUNNING_EXIT_CODE) { stopped = true; clear(timer); }
            if (!stopped) {
              retry = schedule(() => { retry = undefined; void ensureServices(); }, backoff);
              backoff = Math.min(20000, backoff * 2);
            }
          });
        }
      }
    } catch {
      // Retry health checks and synchronous launch failures on the next poll.
    } finally {
      checking = false;
      later(5000);
    }
  }
  return {
    ensureServices,
    hasActiveBridge: () => Boolean(bridge),
    shouldKeepAliveOnClose: () => false,
    async stopAll() {
      stopped = true;
      clear(timer);
      clear(retry);
      const child = bridge;
      if (child) await new Promise<void>(resolve => { child.once("exit", () => resolve()); child.kill(); });
    },
  };
}
