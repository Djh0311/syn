import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { homedir } from "node:os";

// @ts-expect-error Node also imports this source directly and requires the .ts extension.
import { createRedactLineState, redactLine, redactSecrets, redactValue, scanOversizedPrefix } from "./redaction.ts";
export { redactSecrets, redactLine, redactValue };

type Options = { name: string; logsDir?: string; dataDir?: string; maxBytes?: number; maxFiles?: number };
export function createBlackboxLogger({
  name, logsDir, dataDir = process.env.SYN_V2_DATA_DIR || path.join(homedir(), ".syn-v2"),
  maxBytes = 5 * 1024 * 1024, maxFiles = 5,
}: Options) {
  if (!/^[\w.-]+$/.test(name) || !Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
    !Number.isSafeInteger(maxFiles) || maxFiles < 1) throw Error("Invalid blackbox options");
  const dir = path.resolve(logsDir ?? path.join(dataDir, "logs"));
  const file = path.join(dir, name + ".log");
  function write(tag: string, message: string) {
    try {
      const record = Buffer.from(redactSecrets(`${new Date().toISOString()} [${name}] [${tag}] ${message}`) + "\n");
      const bytes = record.length <= maxBytes ? record : Buffer.concat([record.subarray(0, maxBytes - 1), Buffer.from("\n")]);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
      const current = fs.statSync(file, { throwIfNoEntry: false });
      if (current && current.size + bytes.length > maxBytes) {
        if (maxFiles === 1) {
          try { fs.unlinkSync(file); } catch (err) { if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err; }
        }
        for (let i = maxFiles - 1; i > 0; i--) {
          const from = i === 1 ? file : file + "." + (i - 1);
          try {
            fs.renameSync(from, file + "." + i);
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
          }
        }
      }
      const fd = fs.openSync(file, "a", 0o600);
      try {
        if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
        fs.writeFileSync(fd, bytes);
      } finally { fs.closeSync(fd); }
    } catch { /* Diagnostics are best effort even on a full or read-only volume. */ }
  }
  return { logsDir: dir, maxBytes, maxFiles, write };
}
export type BlackboxLogger = ReturnType<typeof createBlackboxLogger>;

let crashHandlersInstalled = false;
export function installCrashHandlers(logger: BlackboxLogger, {
  component, crashLogName = "crashes", exitOnUncaught = true, exitOnUnhandledRejection = exitOnUncaught,
}: { component: string; crashLogName?: string; exitOnUncaught?: boolean; exitOnUnhandledRejection?: boolean }) {
  if (crashHandlersInstalled) return;
  const crashes = createBlackboxLogger({ ...logger, name: crashLogName });
  crashHandlersInstalled = true;
  function record(kind: string, reason: unknown) {
    try {
      const detail = reason instanceof Error ? reason.stack ?? reason.message : String(reason);
      crashes.write(kind, `component=${component} pid=${process.pid} ${detail}`);
      logger.write("error", `${kind} pid=${process.pid} (see ${crashLogName}.log)`);
    } catch { /* Even errors with a throwing toString must not recurse. */ }
  }
  process.on("uncaughtException", reason => {
    record("uncaughtException", reason);
    if (exitOnUncaught) process.exit(1);
  });
  process.on("unhandledRejection", reason => {
    record("unhandledRejection", reason);
    if (exitOnUnhandledRejection) process.exit(1);
  });
}

export function pipeStreamToBlackbox(stream: NodeJS.ReadableStream, logger: Pick<BlackboxLogger, "write">, tag: string) {
  const limit = 64 * 1024;
  const state = createRedactLineState();
  let line = "", overflow = false, lastWasOmittedImage = false;
  function flush() {
    const wasInImage = state.inImagePayload;
    const safe = redactLine(line, state);
    if (overflow || line) {
      const trimmed = safe.trimEnd();
      if (wasInImage && trimmed === "[image omitted]" && lastWasOmittedImage) {
        // Suppress duplicate continuation placeholders across multi-line base64 dumps
      } else {
        logger.write(tag, overflow ? "[oversized line omitted]" : trimmed);
        lastWasOmittedImage = trimmed.endsWith("[image omitted]");
      }
    }
    line = "";
    overflow = false;
  }
  stream.setEncoding("utf8").on("data", (chunk: string) => {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf("\n", start);
      const stop = end < 0 ? chunk.length : end;
      while (start < stop) {
        const size = Math.min(limit - line.length, stop - start);
        line += chunk.slice(start, start + size);
        start += size;
        if (start < stop) {
          overflow = true;
          // Scan omitted text as well: a sensitive array can continue on the
          // next line. Keep lookahead so a key split across blocks is recognized.
          line = scanOversizedPrefix(line, state);
        }
      }
      if (end < 0) break;
      flush();
      start = end + 1;
    }
  });
  stream.once("end", flush);
  stream.once("close", flush);
  stream.on("error", err => logger.write(tag, redactSecrets(err.message)));
  return flush;
}

// Mirror bytes only at CLI/desktop entry points. Protocol writers retain the
// original stream, callbacks, and backpressure return value.
export function mirrorProcessOutput(logger: BlackboxLogger) {
  for (const tag of ["stdout", "stderr"] as const) {
    const stream = process[tag];
    const original = stream.write.bind(stream);
    const copy = new PassThrough();
    const flush = pipeStreamToBlackbox(copy, logger, tag);
    stream.write = (chunk, encoding, callback?: (error?: Error | null) => void) => {
      const result = typeof encoding === "function" ? original(chunk, encoding) : original(chunk, encoding, callback);
      try {
        if (typeof chunk === "string" && typeof encoding === "string") copy.write(chunk, encoding);
        else copy.write(chunk);
      } catch { /* A diagnostic failure cannot change the original write. */ }
      return result;
    };
    process.once("exit", flush);
  }
}
