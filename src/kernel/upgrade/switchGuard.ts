import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { httpError } from "../db";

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

  check() {
    const reasons = this.blockers();
    if (this.writes) reasons.push("写入尚未完成");
    if (this.roomBusy?.()) reasons.push("讨论组正在回答");
    if (this.switching) reasons.push("正在切换版本");
    if (reasons.length) throw httpError(409, "升级已延后，" + reasons.join("、") + "。工作保留，请空闲后重试。");
  }

  async prepare() {
    this.check();
    const dir = fs.mkdtempSync("/tmp/syn-upgrade-");
    const socketPath = path.join(dir, "switch");
    const close = () => {
      clearTimeout(timer);
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    };
    const server = net.createServer(socket => {
      close();
      socket.on("error", () => socket.destroy());
      try {
        this.check();
        this.switching = true;
        this.pauseJobs?.(true);
        socket.once("close", () => { this.switching = false; this.pauseJobs?.(false); });
        socket.write("ready\n");
      } catch (error) {
        socket.end((error instanceof Error ? error.message : "升级前检查失败") + "\n");
      }
    });
    const timer = setTimeout(close, 5 * 60_000).unref();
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
