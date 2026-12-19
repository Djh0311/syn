import { AlreadyRunningError, renderService, resolveAlreadyRunningExitCode, resolveRealHome, serviceOptions, validateServiceArgs } from "../shared/serviceUnit";
import path from "node:path";
import { createBlackboxLogger, installCrashHandlers, mirrorProcessOutput } from "../shared/blackbox";
import { isReadOnlyMachine, defaultDataDir } from "./config";
import { parseArgs } from "node:util";
import { startKernel } from "./server";
let logger: ReturnType<typeof createBlackboxLogger> | undefined;
async function main() {
  const { values } = parseArgs({
    options: {
      ...serviceOptions,
      port: { type: "string" },
      host: { type: "string" },
      "data-dir": { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log("syn-v2 kernel [--host HOST] [--port PORT] [--data-dir DIR] [--print-service systemd|launchd] [--version VERSION] [--home DIR] [--path PATH] [--node-bin FILE] [--script-path FILE]");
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
  if (error instanceof AlreadyRunningError) {
    logger?.write("info", "Kernel already running");
    process.exitCode = resolveAlreadyRunningExitCode();
    return;
  }
  if (error?.code === "EADDRINUSE") {
    console.error("端口被占用");
    process.exitCode = 1;
    return;
  }
  if (!process.argv.slice(2).some(arg => arg === "--print-service" || arg.startsWith("--print-service=")))
    logger?.write("error", "Kernel startup failed " + error);
  console.error("Kernel startup failed");
  process.exitCode = 1;
});
