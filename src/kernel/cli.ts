import { AlreadyRunningError, renderService, resolveAlreadyRunningExitCode, resolveRealHome, serviceOptions, validateServiceArgs } from "../shared/serviceUnit";
import path from "node:path";
import { createBlackboxLogger, installCrashHandlers, mirrorProcessOutput } from "../shared/blackbox";
import { isReadOnlyMachine, defaultDataDir } from "./config";
import { parseArgs } from "node:util";
import { startKernel } from "./server";
import {
  formatOfflineMaintenanceRecoverSummary,
  runOfflineMaintenanceRecover,
  type EmptyBotPruneMode,
} from "./bots/maintenanceRecover";
let logger: ReturnType<typeof createBlackboxLogger> | undefined;
async function main() {
  const { values } = parseArgs({
    options: {
      ...serviceOptions,
      port: { type: "string" },
      host: { type: "string" },
      "data-dir": { type: "string" },
      "maintenance-recover": { type: "boolean" },
      "dry-run": { type: "boolean" },
      apply: { type: "boolean" },
      "stale-lenny-days": { type: "string" },
      "prune-empty-bots": { type: "boolean" },
      "prune-empty-bots-mode": { type: "string" },
      "prune-bot-ids": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log("syn-v2 kernel [--host HOST] [--port PORT] [--data-dir DIR] [--print-service systemd|launchd] [--maintenance-recover --dry-run|--apply [--stale-lenny-days N] [--prune-empty-bots] [--prune-bot-ids ID1,ID2] [--json]] [--version VERSION] [--home DIR] [--path PATH] [--node-bin FILE] [--script-path FILE]");
    return;
  }
  if (values["maintenance-recover"]) {
    if (values.apply && values["dry-run"]) {
      throw new Error("--dry-run 与 --apply 不能同时指定");
    }
    const dataDir = path.resolve(values["data-dir"] ?? defaultDataDir());
    const staleLennyDays =
      values["stale-lenny-days"] !== undefined ? Number(values["stale-lenny-days"]) : 2;
    if (!Number.isFinite(staleLennyDays) || staleLennyDays < 0) {
      throw new Error("--stale-lenny-days 必须为非负数字");
    }
    const rawPruneMode = values["prune-empty-bots-mode"];
    const pruneEmptyBots: EmptyBotPruneMode =
      rawPruneMode === "all" || rawPruneMode === "obsolete" || rawPruneMode === "none"
        ? rawPruneMode
        : values["prune-empty-bots"]
          ? "obsolete"
          : "none";
    const pruneBotIds = values["prune-bot-ids"]
      ? values["prune-bot-ids"].split(",").map((s) => s.trim()).filter(Boolean)
      : [];
    const report = runOfflineMaintenanceRecover({
      dataDir,
      apply: Boolean(values.apply),
      staleLennyDays,
      pruneEmptyBots,
      pruneBotIds,
    });
    if (values.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatOfflineMaintenanceRecoverSummary(report));
    }
    return;
  }
  if (values["print-service"] !== undefined) {
    validateServiceArgs(values);
    const home = resolveRealHome(values.home);
    const dataDir = path.resolve(values["data-dir"] ?? path.join(home, ".syn-v2"));
    const args = ["--data-dir", dataDir];
    if (values.host !== undefined) args.push("--host", values.host);
    if (values.port !== undefined) args.push("--port", values.port);
    console.log(renderService("kernel", values, home, dataDir, args));
    return;
  }
  const dataDir = values["data-dir"] ?? defaultDataDir();
  if (!isReadOnlyMachine(dataDir)) {
    logger = createBlackboxLogger({ name: "kernel", dataDir });
    installCrashHandlers(logger, { component: "kernel" });
    mirrorProcessOutput(logger);
  }
  const kernel = await startKernel({
    port: values.port === undefined ? undefined : Number(values.port),
    host: values.host,
    dataDir,
  });
  if (kernel.authInitialized) console.log("auth stored at " + kernel.authFile);
  console.log("syn-v2 kernel " + kernel.baseUrl);
  const stop = () => {
    void kernel.dispose().then(() => logger?.write("info", "Kernel stopped")).catch(error => {
      logger?.write("error", "Kernel shutdown failed " + error);
      console.error("Kernel shutdown failed");
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
void main().catch(error => {
  const isMaintenance = process.argv.slice(2).includes("--maintenance-recover");
  if (error instanceof AlreadyRunningError) {
    if (isMaintenance) {
      console.error("检测到 Syn 内核正在运行，请先停止内核再执行 --apply 离线维护复原。");
      process.exitCode = 1;
      return;
    }
    logger?.write("info", "Kernel already running");
    process.exitCode = resolveAlreadyRunningExitCode();
    return;
  }
  if (error?.code === "EADDRINUSE") {
    console.error("端口被占用");
    process.exitCode = 1;
    return;
  }
  if (isMaintenance) {
    console.error("离线维护执行失败:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  if (!process.argv.slice(2).some(arg => arg === "--print-service" || arg.startsWith("--print-service=")))
    logger?.write("error", "Kernel startup failed " + error);
  console.error("Kernel startup failed");
  process.exitCode = 1;
});
