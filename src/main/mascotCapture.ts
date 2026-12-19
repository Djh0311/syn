import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import {
  DEFAULT_MASCOT_STATE,
  clipInboxRelPath,
  extractHttpUrl,
  parseClipTextOrUrl,
  sanitizeMascotState,
  type MascotActionResult,
  type MascotClipPayload,
  type MascotState,
} from "../shared/contracts/mascot";

export function readMascotState(dir: string): MascotState {
  try {
    const raw = JSON.parse(readFileSync(join(dir, "mascot-state.json"), "utf8"));
    return sanitizeMascotState(raw);
  } catch {
    return { ...DEFAULT_MASCOT_STATE };
  }
}

export function saveMascotState(dir: string, state: MascotState): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "mascot-state.json");
  const temp = `${file}.${randomUUID()}`;
  try {
    writeFileSync(temp, JSON.stringify(sanitizeMascotState(state), null, 2), { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

const execFileAsync = promisify(execFile);

const MAC_ACTIVE_TAB_SCRIPT = [
  'on readBrowser(appName)',
  '  if appName is "Safari" then',
  '    tell application "Safari"',
  '      if (count of windows) > 0 then',
  '        return (URL of front document) & "\n" & (name of front document)',
  '      end if',
  '    end tell',
  '  else',
  '    tell application appName',
  '      if (count of windows) > 0 then',
  '        return (URL of active tab of front window) & "\n" & (title of active tab of front window)',
  '      end if',
  '    end tell',
  '  end if',
  '  return ""',
  'end readBrowser',
  'set browsers to {"Google Chrome", "Arc", "Safari", "Microsoft Edge", "Brave Browser"}',
  'tell application "System Events"',
  '  set frontApp to name of first application process whose frontmost is true',
  '  set runningNames to name of every application process',
  'end tell',
  'if browsers contains frontApp then',
  '  return readBrowser(frontApp)',
  'end if',
  'repeat with b in browsers',
  '  if runningNames contains (contents of b) then',
  '    try',
  '      set out to readBrowser(contents of b)',
  '      if out is not "" then return out',
  '    end try',
  '  end if',
  'end repeat',
  'return ""',
].join("\n");

export function parseMacActiveTabOutput(stdout: string): MascotClipPayload | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return null;
  const url = extractHttpUrl(lines[0] ?? "");
  if (!url) return null;
  const title = (lines[1] ?? "").slice(0, 200);
  return {
    kind: "url",
    url,
    text: title || url,
    ...(title ? { title } : {}),
    source: "browser",
  };
}

export async function captureActiveBrowserUrl(
  platform: string = process.platform,
  runner?: (file: string, args: string[], opts: { timeout: number }) => Promise<{ stdout: string }>,
): Promise<MascotClipPayload | null> {
  if (platform !== "darwin") return null;
  try {
    const execFn =
      runner ??
      ((file: string, args: string[], opts: { timeout: number }) =>
        execFileAsync(file, args, { ...opts, maxBuffer: 64 * 1024 }));
    const { stdout } = await execFn("osascript", ["-e", MAC_ACTIVE_TAB_SCRIPT], { timeout: 1500 });
    return parseMacActiveTabOutput(stdout);
  } catch {
    return null;
  }
}

export function readClipboardClip(readText: () => string): MascotClipPayload | null {
  try {
    const raw = readText();
    return parseClipTextOrUrl(raw, "", "", "clipboard");
  } catch {
    return null;
  }
}

export interface SaveClipKbOptions {
  origin: string;
  fetchFn: typeof fetch;
  getToken: () => Promise<string | undefined>;
  payload: MascotClipPayload;
  now?: Date;
}

export async function saveClipToLocalKb(opts: SaveClipKbOptions): Promise<MascotActionResult> {
  const now = opts.now ?? new Date();
  const fallbackRelPath = clipInboxRelPath(now);
  const token = await opts.getToken().catch(() => undefined);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };

  try {
    const postRes = await opts.fetchFn(`${opts.origin}/api/kb/clip-append`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: opts.payload.kind,
        text: opts.payload.text,
        ...(opts.payload.url ? { url: opts.payload.url } : {}),
        ...(opts.payload.title ? { title: opts.payload.title } : {}),
        ...(opts.payload.source ? { source: opts.payload.source } : {}),
        date: now.toISOString(),
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!postRes.ok) {
      const text = await postRes.text().catch(() => "");
      return {
        ok: false,
        message: text ? `写入知识库失败：${text.slice(0, 120)}` : `写入知识库失败（HTTP ${postRes.status}）`,
      };
    }
    const body = (await postRes.json().catch(() => ({}))) as { relPath?: unknown };
    const savedRelPath = typeof body.relPath === "string" && body.relPath ? body.relPath : fallbackRelPath;
    return {
      ok: true,
      relPath: savedRelPath,
      clip: opts.payload,
      message: `已保存到 ${savedRelPath}`,
    };
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      message: isTimeout ? "保存知识库超时，请稍后重试" : "本地知识库服务暂不可达，请稍后重试",
    };
  }
}
