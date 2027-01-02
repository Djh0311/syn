import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { httpError } from "../db";

export const MAX_PENDING_CALLBACKS = 20;

export const PendingCallbackSchema = z.object({
  subagentThreadId: z.string(),
  runId: z.string().optional(),
  title: z.string(),
  statusLabel: z.string(),
  conclusion: z.string(),
  settledAt: z.string(),
});
export type PendingCallback = z.infer<typeof PendingCallbackSchema>;

const PendingCallbacksFileSchema = z.union([
  z.array(PendingCallbackSchema).transform((items) => ({ items, overflowCount: 0 })),
  z.object({ items: z.array(PendingCallbackSchema), overflowCount: z.number().int().nonnegative().default(0) }),
]);
export type PendingCallbacksState = { items: PendingCallback[]; overflowCount: number };

function safeBotCallbackId(id: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw httpError(400, "无效的文件标识");
  return id;
}

function pendingCallbacksFile(root: string, botId: string): string {
  return path.join(root, "memory", safeBotCallbackId(botId), "pending-callbacks.json");
}

function assertSafeCallbackPath(root: string, botDir: string, filePath: string, forWrite: boolean): fs.Stats | undefined {
  for (const dir of [root, path.join(root, "memory"), botDir]) {
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || !st.isDirectory())) {
      throw httpError(400, "路径安全校验失败：禁止软链接或非目录项");
    }
  }
  if (forWrite) fs.mkdirSync(botDir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(botDir)) {
    const rel = path.relative(fs.realpathSync(root), fs.realpathSync(botDir));
    if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
      throw httpError(400, "非法路径：检测到符号链接目录逃逸");
    }
  }
  const fileSt = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (fileSt && (fileSt.isSymbolicLink() || !fileSt.isFile() || fileSt.nlink !== 1)) {
    throw httpError(400, "路径安全校验失败：禁止软链接或硬链接文件");
  }
  return fileSt;
}

export function readPendingCallbacks(root: string, botId: string): PendingCallbacksState {
  try {
    const filePath = pendingCallbacksFile(root, botId);
    if (!assertSafeCallbackPath(root, path.dirname(filePath), filePath, false)) return { items: [], overflowCount: 0 };
    const parsed = PendingCallbacksFileSchema.safeParse(JSON.parse(fs.readFileSync(filePath, "utf8")));
    if (!parsed.success) return { items: [], overflowCount: 0 };
    const overflow = Math.max(0, parsed.data.items.length - MAX_PENDING_CALLBACKS);
    return { items: parsed.data.items.slice(-MAX_PENDING_CALLBACKS), overflowCount: parsed.data.overflowCount + overflow };
  } catch (error) {
    console.warn(`[BotManager] readPendingCallbacks failed for bot=${botId}:`, error);
    return { items: [], overflowCount: 0 };
  }
}

export function writePendingCallbacks(root: string, botId: string, state: PendingCallbacksState): void {
  const filePath = pendingCallbacksFile(root, botId);
  const botDir = path.dirname(filePath);
  if (!state.items.length && !state.overflowCount) {
    if (assertSafeCallbackPath(root, botDir, filePath, false)) fs.rmSync(filePath, { force: true });
    return;
  }
  assertSafeCallbackPath(root, botDir, filePath, true);
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  const overflow = Math.max(0, state.items.length - MAX_PENDING_CALLBACKS);
  const payload: PendingCallbacksState = {
    items: state.items.slice(-MAX_PENDING_CALLBACKS),
    overflowCount: state.overflowCount + overflow,
  };
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function enqueuePendingCallback(root: string, botId: string, entry: PendingCallback): void {
  try {
    const cur = readPendingCallbacks(root, botId);
    const entryIdentity = entry.runId ? `${entry.subagentThreadId}\0${entry.runId}` : `${entry.subagentThreadId}\0${entry.settledAt}`;
    const next = [
      ...cur.items.filter((c) => {
        const curIdentity = c.runId ? `${c.subagentThreadId}\0${c.runId}` : `${c.subagentThreadId}\0${c.settledAt}`;
        return curIdentity !== entryIdentity;
      }),
      entry,
    ];
    writePendingCallbacks(root, botId, { items: next, overflowCount: cur.overflowCount });
  } catch (error) {
    console.warn(`[BotManager] enqueuePendingCallback failed for bot=${botId}:`, error);
  }
}
