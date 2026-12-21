import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import { collectAllowedOpsHosts, resolveUserEnvConfig } from "../userEnvConfig";
import {
  run,
  runRemoteOpsCommand,
  safePath,
  validateServiceTarget,
  type DetailedRunner,
  type OpsMachineId,
  type Runner,
} from "./io";
import {
  assertSafeTarget,
  isProtectedTarget,
  maskKnownSecrets,
  redactLine,
  createRedactLineState,
  redactSecrets,
} from "./opsSanitizeGuard";
import type { ServiceLogTarget, ServiceLogTailResult } from "./types";

function formatLogReadError(stderr?: string, knownSecrets?: readonly string[]): Error {
  const firstLine = (stderr ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const safeDetail = firstLine ? maskKnownSecrets(stripVTControlCharacters(firstLine), knownSecrets) : "";
  const message = safeDetail ? `服务日志读取失败：${safeDetail}` : "服务日志读取失败";
  return Object.assign(Error(message), { statusCode: 422 });
}

export async function tailServiceLog(
  target: ServiceLogTarget,
  opts: {
    dataDir: string;
    lines?: number;
    runner?: Runner;
    detailedRunner?: DetailedRunner;
    preferTailscale?: boolean;
    knownSecrets?: readonly string[];
  },
): Promise<ServiceLogTailResult> {
  const { name } = target;
  assertSafeTarget(name);
  validateServiceTarget(name);
  const limit = Math.min(500, Math.max(1, Math.trunc(opts.lines ?? 100) || 100)),
    cap = 128 * 1024;
  const lines: string[] = [],
    state = createRedactLineState();
  let bytes = 0;
  let transport: "local" | "direct" | "tailscale" = "local";
  let resolvedHost = "local";
  function append(raw: string) {
    const value = redactSecrets(redactLine(stripVTControlCharacters(raw), state));
    const line = Buffer.byteLength(value) > cap ? "[行过长]" : value;
    lines.push(line);
    bytes += Buffer.byteLength(line) + 1;
    while (lines.length > limit || bytes > cap + 1) bytes -= Buffer.byteLength(lines.shift()!) + 1;
  }
  if (target.type === "syn-blackbox") {
    if (!name.endsWith(".log")) throw Object.assign(Error("仅可读取黑匣子日志"), { statusCode: 400 });
    const file = safePath(path.join(opts.dataDir, "logs", name));
    const handle = await fs.promises
      .open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
      .catch((error: NodeJS.ErrnoException) => {
        if (error?.code === "ENOENT") throw Object.assign(Error("日志文件不存在"), { statusCode: 404 });
        throw Object.assign(Error("日志文件读取失败"), { statusCode: 422 });
      });
    try {
      if (!(await handle.stat()).isFile())
        throw Object.assign(Error("仅支持普通日志文件"), { statusCode: 400 });
      // Keep redactor state even for lines preceding the requested tail.
      const reader = createInterface({
        input: handle.createReadStream({ autoClose: false }),
        crlfDelay: Infinity,
      });
      try {
        for await (const line of reader) append(line);
      } finally {
        reader.close();
      }
    } finally {
      await handle.close();
    }
  } else {
    const kind = target.type === "remote-ssh" ? target.kind : target.type;
    let file: string, args: string[];
    switch (kind) {
      case "docker":
        file = "docker";
        args = ["logs", "--tail", String(limit + 200), name];
        break;
      case "launchd":
        if (target.type === "remote-ssh")
          throw Object.assign(Error("远程日志类型无效"), { statusCode: 400 });
        file = "/usr/bin/log";
        args = ["show", "--style", "compact", "--last", "1h", "--predicate", 'process == "' + name + '"'];
        break;
      case "systemd-user":
      case "systemd-system":
        file = "journalctl";
        args = [
          ...(kind === "systemd-user" ? ["--user"] : []),
          "--no-pager",
          "-n",
          String(limit + 200),
          "-u",
          name,
        ];
        break;
      default:
        throw Object.assign(Error("日志类型无效"), { statusCode: 400 });
    }
    let output: string;
    if (target.type === "remote-ssh") {
      assertSafeTarget(target.host);
      if (!collectAllowedOpsHosts(opts.dataDir).has(target.host)) {
        throw Object.assign(Error("未知 SSH 主机"), { statusCode: 400 });
      }
      const remoteRes = await runRemoteOpsCommand(target.host as OpsMachineId, [file, ...args], {
        dataDir: opts.dataDir,
        runner: opts.runner,
        detailedRunner: opts.detailedRunner,
        preferTailscale: opts.preferTailscale,
        mutating: false,
        knownSecrets: opts.knownSecrets,
      }).catch((error: unknown) => {
        const err = error as { stderr?: unknown; message?: unknown };
        const detail =
          typeof err?.stderr === "string" && err.stderr.trim()
            ? err.stderr
            : typeof err?.message === "string"
              ? err.message
              : "";
        throw formatLogReadError(detail, opts.knownSecrets);
      });
      if (!remoteRes.ok) {
        throw formatLogReadError(remoteRes.stderr, opts.knownSecrets);
      }
      transport = remoteRes.transport;
      resolvedHost = remoteRes.resolvedHost;
      output =
        kind === "docker" && remoteRes.stderr
          ? remoteRes.stdout +
            (remoteRes.stdout.endsWith("\n") || !remoteRes.stdout ? "" : "\n") +
            remoteRes.stderr
          : remoteRes.stdout;
    } else {
      output = await (opts.runner ?? run)(file, args).catch((error: unknown) => {
        const err = error as { stderr?: unknown; message?: unknown };
        const detail =
          typeof err?.stderr === "string" && err.stderr.trim()
            ? err.stderr
            : typeof err?.message === "string"
              ? err.message
              : "";
        throw formatLogReadError(detail, opts.knownSecrets);
      });
    }
    for (const line of output.replace(/\r?\n$/, "").split(/\r?\n/)) append(line);
  }
  const ephemeral = isProtectedTarget(
    name,
    resolveUserEnvConfig(opts.dataDir).ops.businessContainerPatterns,
  );
  return { lines, ephemeral, doNotPersist: ephemeral, redacted: true, transport, resolvedHost };
}
