import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { httpError } from "../db";

export const DEFAULT_WAIT_IDLE_MS = 24 * 60 * 60_000;

// Only WSL and Mac run detached kernel updaters. The short-lived, private
// socket closes with either process. No persisted permission survives a crash.
export class SwitchGuard {
  private writes = 0;
  switching = false;
  roomBusy?: () => boolean;
  constructor(private readonly blockers: () => string[], private readonly pauseJobs?: (paused: boolean) => void) {}

  beginWrite() {
    if (this.switching) throw httpError(503, "正在切换版本，请稍后重试");
    this.writes++;
    return () => { this.writes--; };
  }

  check(ownWrites = 0) {
    const reasons = this.blockers();
    if (this.writes > ownWrites) reasons.push("写入尚未完成");
    if (this.roomBusy?.()) reasons.push("讨论组正在回答");
    if (this.switching) reasons.push("正在切换版本");
    if (reasons.length) throw httpError(409, "升级已延后，" + reasons.join("、") + "。工作保留，请空闲后重试。");
  }

  acquire(ownWrites = 0) {
    this.check(ownWrites);
    this.switching = true;
    this.pauseJobs?.(true);
    return () => {
      this.switching = false;
      this.pauseJobs?.(false);
    };
  }

  async prepare(waitIdleTimeoutMs = DEFAULT_WAIT_IDLE_MS, waitForIdle = false) {
    if (!waitForIdle) this.check();
    const dir = fs.mkdtempSync("/tmp/syn-upgrade-");
    const socketPath = path.join(dir, "switch");
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    };
    const server = net.createServer(socket => {
      socket.on("error", () => socket.destroy());
      if (closed) return socket.destroy();
      try {
        const release = this.acquire();
        socket.once("close", release);
        close();
        socket.write("ready\n");
      } catch (error) {
        const busy = (error as { status?: number }).status === 409;
        socket.end((busy ? "busy:" : "") + (error instanceof Error ? error.message : "升级前检查失败") + "\n");
      }
    });
    const deadline = Date.now() + waitIdleTimeoutMs + 5 * 60_000;
    const expire = () => {
      if (Date.now() >= deadline) close();
      else timer = setTimeout(expire, Math.min(deadline - Date.now(), 2_000_000_000)).unref();
    };
    let timer = setTimeout(expire, Math.min(waitIdleTimeoutMs + 5 * 60_000, 2_000_000_000)).unref();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
      server.unref();
      return { socketPath, close };
    } catch (error) {
      close();
      throw error;
    }
  }
}

export async function confirmSwitch(socketPath: string) {
  const socket = net.createConnection(socketPath);
  const timer = setTimeout(() => socket.destroy(Error("升级前检查超时")), 5000);
  try {
    await new Promise<void>((resolve, reject) => {
      let response = "";
      socket.on("error", reject);
      socket.once("close", () => reject(Error("原内核未确认，升级已延后")));
      socket.on("data", chunk => {
        response += chunk;
        if (!response.includes("\n")) return;
        if (response.trim() === "ready") resolve();
        else if (response.startsWith("busy:")) reject(httpError(409, response.slice(5).trim()));
        else reject(Error(response.trim()));
      });
    });
    return () => socket.destroy();
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function waitForIdleSwitch(socket: string, timeoutMs = DEFAULT_WAIT_IDLE_MS,
  onBusy?: (detail: string) => void, pollMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let waiting = false;
  for (;;) {
    try {
      return await confirmSwitch(socket);
    } catch (error) {
      if ((error as { status?: number }).status !== 409) throw error;
      if (!waiting) onBusy?.(error instanceof Error ? error.message : "等待内核空闲");
      waiting = true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw Error("等待内核空闲超时，未切换版本");
      await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, remaining)));
      if (Date.now() >= deadline) throw Error("等待内核空闲超时，未切换版本");
    }
  }
}
