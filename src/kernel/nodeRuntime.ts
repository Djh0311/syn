import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function unpackAsarPath(targetPath: string) {
  return targetPath.replace(/([/\\])app\.asar(?=[/\\]|$)/g, "$1app.asar.unpacked");
}

const nodeVersions = new Map<string, boolean>();

export function resolveNodeCommand(): { command: string; env: NodeJS.ProcessEnv } {
  if (!process.versions.electron) return { command: process.execPath, env: {} };
  const executable = process.platform === "win32" ? "node.exe" : "node";
  const dirs = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", ...(process.env.PATH ?? "").split(path.delimiter)];
  for (const dir of dirs.filter(Boolean)) {
    const command = path.resolve(dir, executable);
    try {
      fs.accessSync(command, fs.constants.X_OK);
      const real = fs.realpathSync(command);
      if (!fs.statSync(real).isFile() || real === fs.realpathSync(process.execPath)) continue;
      if (!nodeVersions.has(real)) {
        nodeVersions.set(real, false);
        const version = execFileSync(real, ["--version"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
        nodeVersions.set(real, Number(/^v(\d+)\./.exec(version)?.[1]) >= 22);
      }
      if (nodeVersions.get(real)) return { command, env: {} };
    } catch { /* Try the next installation. */ }
  }
  return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } };
}

export function resolveMainBundleFile(fileName: string) {
  const adjacent = typeof __dirname === "string" && unpackAsarPath(path.join(__dirname, fileName));
  return adjacent && fs.existsSync(adjacent) ? adjacent : unpackAsarPath(path.resolve("dist/main", fileName));
}

export function ensureSynCliShim(dataDir: string) {
  const binDir = path.join(dataDir, "bin");
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(binDir, 0o700);
  const { command, env } = resolveNodeCommand();
  const bundle = resolveMainBundleFile("syn.cjs");
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const windows = process.platform === "win32";
  const synBin = path.join(binDir, windows ? "syn.cmd" : "syn");
  const content = windows
    ? ['@echo off', 'setlocal DisableDelayedExpansion', ...(env.ELECTRON_RUN_AS_NODE ? ['set "ELECTRON_RUN_AS_NODE=1"'] : []),
      '"' + command.replaceAll("%", "%%") + '" "' + bundle.replaceAll("%", "%%") + '" %*'].join("\r\n")
    : ['#!/bin/sh', ...(env.ELECTRON_RUN_AS_NODE ? ['export ELECTRON_RUN_AS_NODE=1'] : []),
      'exec ' + quote(command) + ' ' + quote(bundle) + ' "$@"', ''].join("\n");
  fs.writeFileSync(synBin, content, { mode: 0o755 });
  fs.chmodSync(synBin, 0o755);
  return { binDir, synBin };
}
