import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { createBlackboxLogger, redactSecrets } from "../shared/blackbox";
import { DEFAULT_TELEMETRY_CONFIG, eventAriaLabel, sanitizeFrictionNote, TelemetryConfigSchema,
  UxSensorEventSchema, type TelemetryConfig } from "../shared/uxSensorSchema";

import { stripUserPath } from "../shared/pathPrivacy";

const isAbsent = (err: unknown) => (err as NodeJS.ErrnoException)?.code === "ENOENT";

function safeChmod(filePath: string, mode: number): void {
  try {
    fs.chmodSync(filePath, mode);
  } catch (err) {
    if (!isAbsent(err)) throw err;
  }
}

function safeRename(fromPath: string, toPath: string): void {
  try {
    fs.renameSync(fromPath, toPath);
  } catch (err) {
    if (!isAbsent(err)) throw err;
  }
}

function safeUnlink(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (!isAbsent(err)) throw err;
  }
}

const fiveMiB = 5 * 1024 * 1024;
type Options = { dataDir?: string; maxBytes?: number; maxFiles?: number };
type Crash = { source: string; component: string; name: string; message: string; stack?: string; componentStack?: string };

export function createUxSensorStore({
  dataDir = process.env.SYN_V2_DATA_DIR || join(homedir(), ".syn-v2"), maxBytes = fiveMiB, maxFiles = 3,
}: Options = {}) {
  if (![maxBytes, maxFiles].every(n => Number.isSafeInteger(n) && n > 0)) throw Error("Invalid rotation limits");
  const dir = join(dataDir, "logs");
  const file = join(dir, "ux-friction.jsonl");
  const configFile = join(dataDir, "telemetry-config.json");
  const crashes = createBlackboxLogger({ name: "crashes", dataDir, maxBytes: fiveMiB, maxFiles: 3 });

  function appendBatch(events: unknown[]) {
    const lines: Buffer[] = [];
    let rejected = 0;
    for (const raw of events) {
      const result = UxSensorEventSchema.safeParse(raw);
      if (!result.success) { rejected++; continue; }
      const event = result.data;
      if ("ariaLabel" in event) event.ariaLabel = eventAriaLabel(event.ariaLabel);
      if (event.kind === "friction_mark") event.note = sanitizeFrictionNote(event.note);
      const bytes = Buffer.from(JSON.stringify(event) + "\n");
      if (bytes.length > maxBytes) { rejected++; continue; }
      lines.push(bytes);
    }
    return writeLines(lines, rejected);
  }
  function writeLines(lines: Buffer[], rejected: number) {
    if (!lines.length) return { written: 0, rejected };
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
    const current = fs.statSync(file, { throwIfNoEntry: false });
    let size = current?.size ?? 0;
    const groups: Buffer[][] = [[]];
    for (const line of lines) {
      if (size + line.length > maxBytes) { groups.push([]); size = 0; }
      groups[groups.length - 1].push(line);
      size += line.length;
    }
    const rotations = groups.length - 1;
    const volume = (index: number) => index ? file + "." + index : file;
    if (rotations) {
      if (current && process.platform !== "win32") safeChmod(file, 0o600);
      for (let i = maxFiles - 1; i >= 0; i--) {
        if (!fs.existsSync(volume(i))) continue;
        if (i + rotations < maxFiles) safeRename(volume(i), volume(i + rotations));
        else safeUnlink(volume(i));
      }
    }
    // Groups already outside the retention window would immediately be rotated away.
    for (let i = Math.max(0, groups.length - maxFiles); i < groups.length; i++) {
      if (!groups[i].length) continue;
      const fd = fs.openSync(volume(rotations - i), "a", 0o600);
      try {
        if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
        fs.writeFileSync(fd, Buffer.concat(groups[i]));
      } finally { fs.closeSync(fd); }
    }
    if (rotations && process.platform !== "win32") {
      for (let i = 0; i < maxFiles; i++) safeChmod(volume(i), 0o600);
    }
    return { written: lines.length, rejected };
  }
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
  function writeCrashRecord({ source, component, name, message, stack, componentStack }: Crash) {
    const clean = (s: string) => redactSecrets(stripUserPath(s));
    crashes.write(clean(source), JSON.stringify({ component: clean(component), name: clean(name), message: clean(message),
      stack: stack && clean(stack), componentStack: componentStack && clean(componentStack) }));
  }
  function recordAcpReplay() {
    const record = UxSensorEventSchema.parse({ ts_iso: new Date().toISOString(), kind: "acp_history_replay" });
    return writeLines([Buffer.from(JSON.stringify(record) + "\n")], 0);
  }
  return { maxBytes, maxFiles, recordAcpReplay, appendBatch, writeCrashRecord, loadTelemetryConfig, saveTelemetryConfig };
}
