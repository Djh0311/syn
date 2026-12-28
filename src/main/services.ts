import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os, { type networkInterfaces } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { ALREADY_RUNNING_EXIT_CODE } from "../shared/serviceUnit";

const execFileAsync = promisify(execFile);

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

async function defaultIsBridgeManaged(): Promise<boolean> {
  if (process.env.VITEST) return false;
  const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", "syn.bridge.plist");
  if (!fs.existsSync(plistPath)) return false;
  try {
    await execFileAsync("launchctl", ["list", "syn.bridge"], { timeout: 800 });
    return true;
  } catch {
    return false;
  }
}

function defaultIsBridgeListening(host: string, port: number): Promise<boolean> {
  if (process.env.VITEST || !Number.isInteger(port) || port <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const done = (result: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(250, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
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
  isBridgeManaged?: () => boolean | Promise<boolean>;
  isBridgeListening?: (host: string, port: number) => Promise<boolean>;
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
      const managed = await (options.isBridgeManaged?.() ?? defaultIsBridgeManaged());
      if (stopped) return;
      if (managed) {
        stopped = true;
        clear(timer);
        return;
      }
      const healthy = await options.health();
      if (stopped) return;
      if (bridge) backoff = 1000;
      if (healthy && !bridge && !retry) {
        const ip = findTailscaleIPv4(options.nics(), platform);
        if (ip) {
          const portNum = Number(port);
          const listening = await (options.isBridgeListening?.(ip, portNum) ?? defaultIsBridgeListening(ip, portNum));
          if (stopped || listening) return;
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
