import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DEFAULT_TELEMETRY_CONFIG, TelemetryConfigSchema,
  type TelemetryConfig } from "../shared/telemetrySchema";

export function createTelemetryStore({ dataDir }: { dataDir: string }) {
  const configFile = join(dataDir, "telemetry-config.json");
  function loadTelemetryConfig() {
    try { return TelemetryConfigSchema.parse(JSON.parse(fs.readFileSync(configFile, "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_TELEMETRY_CONFIG;
      throw error;
    }
  }
  function saveTelemetryConfig(full: TelemetryConfig) {
    const next = TelemetryConfigSchema.parse(full);
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const temp = configFile + "." + randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, configFile);
    } finally { fs.rmSync(temp, { force: true }); }
    return next;
  }
  return { loadTelemetryConfig, saveTelemetryConfig };
}
