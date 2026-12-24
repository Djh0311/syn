import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { Clipboard } from "electron";
import type { StageTempFileCopyOptions } from "../shared/contracts/desktopBridge";
import { isSystemOpenSafePath } from "../shared/fileLinkProtocol";

const execFileDefault = promisify(execFile);
export const MAX_STAGE_TEMP_COPY_BYTES = 64 * 1024 * 1024;
export const REMOTE_TEMP_COPY_DIR_NAME = "syn-remote-copies";
export const REMOTE_TEMP_COPY_TTL_MS = 24 * 60 * 60 * 1000;

export function cleanupStaleRemoteTempCopies(
  tmpDir = os.tmpdir(),
  opts?: { maxAgeMs?: number; nowMs?: number },
): number {
  const baseDir = path.join(tmpDir, REMOTE_TEMP_COPY_DIR_NAME);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      console.warn("[fileClipboard] failed to read remote temp copy dir:", baseDir, err);
    }
    return 0;
  }
  const maxAgeMs = opts?.maxAgeMs ?? REMOTE_TEMP_COPY_TTL_MS;
  const nowMs = opts?.nowMs ?? Date.now();
  let removed = 0;
  for (const entry of entries) {
    const full = path.join(baseDir, entry.name);
    try {
      const st = fs.lstatSync(full);
      if (maxAgeMs <= 0 || nowMs - st.mtimeMs >= maxAgeMs) {
        fs.rmSync(full, { recursive: true, force: true });
        removed += 1;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") {
        console.warn("[fileClipboard] failed to remove stale remote temp copy:", full, err);
      }
    }
  }
  return removed;
}

export type ClipboardExecFileFn = (
  file: string,
  args: readonly string[],
  options: { windowsHide?: boolean; timeout?: number; env?: NodeJS.ProcessEnv; encoding?: BufferEncoding },
) => Promise<{ stdout: string; stderr: string }>;

export interface FileClipboardDeps {
  platform?: NodeJS.Platform;
  execFileFn?: ClipboardExecFileFn;
  tmpDir?: string;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseFileUri(raw: string, platform: NodeJS.Platform): string | undefined {
  const trimmed = raw.replace(/\0+$/g, "").trim();
  if (!trimmed || trimmed.startsWith("#")) return undefined;
  if (!/^file:/i.test(trimmed)) return undefined;
  try {
    return fileURLToPath(trimmed, platform === "win32" ? { windows: true } : { windows: false });
  } catch (err) {
    void err;
    return undefined;
  }
}

function parseUriListBuffer(buf: Buffer, platform: NodeJS.Platform): string[] {
  if (!buf || buf.length === 0) return [];
  const text = buf.toString("utf8").replace(/\0+$/g, "");
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseFileUri(line, platform);
    if (parsed) out.push(parsed);
  }
  return out;
}

function parseMacFilenamesPlist(buf: Buffer): string[] {
  if (!buf || buf.length === 0) return [];
  const text = buf.toString("utf8").replace(/\0+$/g, "");
  if (!/<plist\b/i.test(text) || !/<array\b/i.test(text)) return [];
  const arrayMatch = /<array\b[^>]*>([\s\S]*?)<\/array>/i.exec(text);
  if (!arrayMatch) return [];
  const out: string[] = [];
  const stringRe = /<string>([\s\S]*?)<\/string>/gi;
  let match: RegExpExecArray | null;
  while ((match = stringRe.exec(arrayMatch[1]!)) !== null) {
    const decoded = decodeXmlEntities(match[1]!).trim();
    if (decoded) out.push(decoded);
  }
  return out;
}

function parseGnomeCopiedFiles(buf: Buffer, platform: NodeJS.Platform): string[] {
  if (!buf || buf.length === 0) return [];
  const text = buf.toString("utf8").replace(/\0+$/g, "");
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    if (i === 0 && /^(?:copy|cut)$/i.test(line)) continue;
    const parsed = parseFileUri(line, platform);
    if (parsed) out.push(parsed);
    else if (line.startsWith("/")) out.push(line);
  }
  return out;
}

function sanitizeTempFileName(suggestedName: string, openWithSystem?: boolean, sourceLabel?: string): string {
  const rawBase = suggestedName.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? "";
  let clean = rawBase.replace(/[\0\u0001-\u001f\u007f<>:"/\\|?*]/g, "_").trim();
  if (!clean || clean === "." || clean === "..") clean = "file";

  const ext = path.extname(clean);
  const rawStem = ext ? clean.slice(0, -ext.length) : clean;
  const stem = rawStem && rawStem !== "." && rawStem !== ".." ? rawStem : "file";

  if (openWithSystem && sourceLabel && sourceLabel.trim()) {
    const safeLabel = sourceLabel
      .replace(/[\0\u0001-\u001f\u007f<>:"/\\|?*]/g, "_")
      .trim()
      .slice(0, 32);
    if (safeLabel) {
      const maxStemLen = Math.max(8, 180 - ext.length - safeLabel.length - 8);
      return `${stem.slice(0, maxStemLen)} (${safeLabel} 副本)${ext}`;
    }
  }
  return `${stem.slice(0, Math.max(8, 200 - ext.length))}${ext}`;
}

export async function copyLocalFile(targetPath: string, clipboard: Clipboard, deps?: FileClipboardDeps) {
  const platform = deps?.platform ?? process.platform;
  const execFn = deps?.execFileFn ?? ((file, args, options) => execFileDefault(file, [...args], options));
  if (platform === "win32") {
    // Explorer expects a native FileDropList. Pass the path as data, including quotes/spaces.
    await execFn(
      "powershell.exe",
      [
        "-InputFormat",
        "None",
        "-NonInteractive",
        "-NoProfile",
        "-STA",
        "-Command",
        "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms; " +
          "$files=New-Object System.Collections.Specialized.StringCollection; [void]$files.Add($env:SYN_COPY_LOCAL_FILE); " +
          "[System.Windows.Forms.Clipboard]::SetFileDropList($files)",
      ],
      { windowsHide: true, timeout: 10_000, env: { ...process.env, SYN_COPY_LOCAL_FILE: targetPath } },
    );
    return;
  }
  const format = platform === "darwin" ? "public.file-url" : "text/uri-list";
  const data = Buffer.from(pathToFileURL(targetPath).href);
  clipboard.writeBuffer(format, data);
  if (!clipboard.readBuffer(format).equals(data)) throw new Error("没有写入文件剪贴板");
}

export async function readClipboardFiles(clipboard: Clipboard, deps?: FileClipboardDeps): Promise<string[]> {
  const platform = deps?.platform ?? process.platform;
  const execFn = deps?.execFileFn ?? ((file, args, options) => execFileDefault(file, [...args], options));

  if (platform === "win32") {
    const ps =
      "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; " +
      "Add-Type -AssemblyName System.Windows.Forms; " +
      "$list=[System.Windows.Forms.Clipboard]::GetFileDropList(); " +
      "if ($null -eq $list -or $list.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject @($list) -Compress }";
    try {
      const { stdout } = await execFn("powershell.exe", ["-InputFormat", "None", "-NonInteractive", "-NoProfile", "-STA", "-Command", ps], {
        windowsHide: true,
        timeout: 10_000,
        encoding: "utf8",
      });
      const text = stdout.trim();
      if (!text) return [];
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "string") return parsed ? [parsed] : [];
      if (Array.isArray(parsed)) {
        return Array.from(new Set(parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0)));
      }
      return [];
    } catch (err) {
      void err;
      return [];
    }
  }

  const collected: string[] = [];
  if (platform === "darwin") {
    try {
      collected.push(...parseMacFilenamesPlist(clipboard.readBuffer("NSFilenamesPboardType")));
    } catch (err) {
      void err;
    }
    try {
      collected.push(...parseUriListBuffer(clipboard.readBuffer("public.file-url"), platform));
    } catch (err) {
      void err;
    }
    try {
      collected.push(...parseUriListBuffer(clipboard.readBuffer("text/uri-list"), platform));
    } catch (err) {
      void err;
    }
  } else {
    try {
      collected.push(...parseUriListBuffer(clipboard.readBuffer("text/uri-list"), platform));
    } catch (err) {
      void err;
    }
    try {
      collected.push(...parseGnomeCopiedFiles(clipboard.readBuffer("x-special/gnome-copied-files"), platform));
    } catch (err) {
      void err;
    }
  }

  return Array.from(new Set(collected));
}

export async function stageTempFileCopy(
  opts: StageTempFileCopyOptions,
  clipboard: Clipboard,
  openPath: (targetPath: string) => Promise<string>,
  deps?: FileClipboardDeps,
): Promise<{ tempPath: string }> {
  if (!opts || typeof opts !== "object") throw new Error("无效的临时副本参数");
  if (typeof opts.suggestedName !== "string" || !opts.suggestedName.trim()) throw new Error("缺少文件名");
  if (!(opts.bytes instanceof Uint8Array)) throw new Error("缺少文件内容");
  if (opts.bytes.byteLength > MAX_STAGE_TEMP_COPY_BYTES) {
    throw new Error("远端临时副本超过 64 MiB 上限，请改用「保存到本机」");
  }

  const safeName = sanitizeTempFileName(opts.suggestedName, opts.openWithSystem, opts.sourceLabel);
  if (opts.openWithSystem && !isSystemOpenSafePath(safeName)) {
    throw new Error("出于安全考虑，不允许直接用系统应用打开该类型的远端文件副本");
  }
  const baseTmp = deps?.tmpDir ?? os.tmpdir();
  const stageDir = path.join(baseTmp, REMOTE_TEMP_COPY_DIR_NAME, randomUUID());
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(stageDir, safeName);
  if (path.dirname(tempPath) !== stageDir) throw new Error("文件名不合法");
  if (opts.openWithSystem && !isSystemOpenSafePath(tempPath)) {
    throw new Error("出于安全考虑，不允许直接用系统应用打开该类型的远端文件副本");
  }
  fs.writeFileSync(tempPath, opts.bytes, { mode: 0o600, flag: "wx" });

  if (opts.copyToClipboard) {
    await copyLocalFile(tempPath, clipboard, deps);
  }
  if (opts.openWithSystem) {
    const error = await openPath(tempPath);
    if (error) throw new Error(error);
  }
  return { tempPath };
}
