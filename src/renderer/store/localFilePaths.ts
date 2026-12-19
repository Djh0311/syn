export interface LocalPathNodeLike {
  config?: { baseUrl?: string; isLocal?: boolean };
  snapshot?: { machine?: { osKind?: string; wslDistro?: string } };
}

export function getDesktopPlatform(): string | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as { synDesktop?: { platform?: string } }).synDesktop?.platform;
}

export function resolveLocalFilePath(file: File): string {
  if (typeof window !== "undefined") {
    const fn = (window as { synDesktop?: { getPathForFile?: (f: File) => string } }).synDesktop?.getPathForFile;
    if (typeof fn === "function") {
      try {
        const resolved = fn(file);
        if (typeof resolved === "string" && resolved.trim()) return resolved.trim();
      } catch {
        // Fall back to legacy File.path when webUtils cannot resolve an in-memory File.
      }
    }
  }
  const legacyPath = (file as File & { path?: unknown }).path;
  return typeof legacyPath === "string" && legacyPath.trim() ? legacyPath.trim() : "";
}

export function isSameHostNode(node?: LocalPathNodeLike, desktopPlatform = getDesktopPlatform()): boolean {
  // Strictly require trusted local-node identity; unknown nodes or loopback-forwarded remote nodes MUST upload.
  if (node?.config?.isLocal !== true) return false;
  const targetOs = node.snapshot?.machine?.osKind;
  if (!desktopPlatform || !targetOs) return true;
  if (desktopPlatform === "darwin") return targetOs === "mac" || targetOs === "darwin";
  if (desktopPlatform === "win32") return targetOs === "win" || targetOs === "win32" || targetOs === "wsl";
  if (desktopPlatform === "linux") return targetOs === "linux" || targetOs === "wsl";
  return desktopPlatform === targetOs;
}

export function normalizePathForTargetOs(
  rawPath: string,
  targetOsKind?: string,
  targetWslDistro?: string,
): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  const wslUnc = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i.exec(trimmed);
  const winDrive = /^([a-zA-Z]):[\\/](.*)$/.exec(trimmed);
  if (targetOsKind === "wsl") {
    if (wslUnc) {
      const distro = wslUnc[1].trim().toLowerCase();
      const expected = targetWslDistro?.trim().toLowerCase();
      if (!expected || distro !== expected) return "";
      const rest = (wslUnc[2] ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
      return "/" + rest;
    }
    if (winDrive) {
      const drive = winDrive[1].toLowerCase();
      const rest = winDrive[2].replace(/\\/g, "/").replace(/^\/+/, "");
      return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
    }
    return trimmed;
  }
  if (targetOsKind === "linux") {
    if (wslUnc || winDrive) return "";
    return trimmed;
  }
  return trimmed;
}

export function formatPathToken(filePath: string): string {
  if (!/[\s"'`]/.test(filePath)) return filePath;
  return `"${filePath.replace(/"/g, '\\"')}"`;
}

export function insertPathsIntoText(
  currentText: string,
  paths: readonly string[],
  cursor?: number,
): { text: string; cursor: number } {
  const tokens = paths.map(formatPathToken).filter(Boolean);
  if (!tokens.length) return { text: currentText, cursor: cursor ?? currentText.length };
  const insertion = tokens.join(" ");
  const pos = Math.max(0, Math.min(currentText.length, cursor ?? currentText.length));
  const before = currentText.slice(0, pos);
  const after = currentText.slice(pos);
  const needLeadSpace = before.length > 0 && !/\s$/.test(before);
  const needTrailSpace = after.length > 0 && !/^\s/.test(after);
  const injected = `${needLeadSpace ? " " : ""}${insertion}${needTrailSpace ? " " : ""}`;
  return {
    text: before + injected + after,
    cursor: before.length + injected.length,
  };
}

export function partitionLocalPathFiles(
  files: readonly File[],
  targetNode?: LocalPathNodeLike,
  desktopPlatform = getDesktopPlatform(),
): { localPaths: string[]; uploadFiles: File[] } {
  const localPaths: string[] = [];
  const uploadFiles: File[] = [];
  const canUseLocalPath = isSameHostNode(targetNode, desktopPlatform);
  const targetOs = targetNode?.snapshot?.machine?.osKind;
  const targetWslDistro = targetNode?.snapshot?.machine?.wslDistro;
  for (const file of files) {
    const rawPath = canUseLocalPath ? resolveLocalFilePath(file) : "";
    const normalized = rawPath ? normalizePathForTargetOs(rawPath, targetOs, targetWslDistro) : "";
    if (normalized) {
      localPaths.push(normalized);
    } else {
      uploadFiles.push(file);
    }
  }
  return { localPaths, uploadFiles };
}
