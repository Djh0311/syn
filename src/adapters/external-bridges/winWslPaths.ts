import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

export const SYN_WSL_BRIDGE_TASK_NAME = "SynV2Bridge";
export const DEFAULT_BRIDGE_PORT = 18940;
export const DEFAULT_WINDOWS_NODE_BIN = "C:\\Program Files\\nodejs\\node.exe";

export function isWslEnvironment(
  platform: NodeJS.Platform = process.platform,
  release: string = os.release(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform !== "linux") return false;
  return Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP || /microsoft/i.test(release));
}

export function resolveWindowsUserMount(winUser: string, winDrive = "c"): string {
  const drive = winDrive.trim().toLowerCase() || "c";
  return path.posix.join("/mnt", drive, "Users", winUser.trim());
}

export function resolveWindowsDataDir(winUser: string, winDrive = "c"): string {
  return path.posix.join(resolveWindowsUserMount(winUser, winDrive), ".syn-v2");
}

export function resolveWindowsPoracodeDir(winUser: string, winDrive = "c"): string {
  return path.posix.join(resolveWindowsUserMount(winUser, winDrive), ".poracode");
}

export function windowsToWslPath(winPath: string): string {
  const normalized = winPath.trim().replaceAll("\\", "/");
  const driveMatch = /^([A-Za-z]):\/(.*)$/.exec(normalized);
  if (!driveMatch) return normalized;
  return path.posix.join("/mnt", driveMatch[1].toLowerCase(), driveMatch[2]);
}

export function wslToWindowsPath(posixPath: string): string {
  const mntMatch = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(posixPath.trim());
  if (mntMatch) {
    const drive = mntMatch[1].toUpperCase();
    const rest = (mntMatch[2] ?? "").replaceAll("/", "\\");
    return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
  }
  return execFileSync("wslpath", ["-w", posixPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 3000,
  }).trim();
}
