import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  BOT_DONE_MAX_BYTES,
  BOT_DONE_MAX_ENTRIES,
  BOT_MEMORY_MAX_BYTES,
  BotDoneEntrySchema,
  BotDoneLogSchema,
  BotMemoryDocSchema,
  ReadBotDoneLogInputSchema,
  ReadBotMemoryInputSchema,
  UpdateBotMemoryInputSchema,
  type BotDoneEntry,
  type BotDoneLog,
  type BotMemoryDoc,
  type BotMemoryStoreApi,
} from "../../shared/contracts/botMemory";
import { ROOM_BOT_MEMORY_BLOCK_MAX_BYTES } from "../../shared/contracts/rooms";
import type { CapabilityDefinition } from "../capabilityRegistry";
import { httpError } from "../db";
import { localDay } from "../memory/ledger";
import type { ApprovedRoomConclusionWriteInput, RoomBotMemoryWriter } from "../rooms/roomSubchannelTypes";

const BOT_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const BACKUP_EXCLUDED_RE =
  /^(?:renewal-ownership\.json|agy-native-refresh\.json(?:\.lock)?|auth\.(?:json|seal)(?:\..*)?|mcp-seal(?:\..*)?|kernel\.lock|instance\.lock(?:-.*)?|usage\.jsonl|vault\.json|keystore|logs|versions|bin|backup|db-snapshots|\.env.*)$|\.env$|oauth|secret|credential|token|\.(?:pem|key)$|\.sqlite-(?:wal|shm|journal)$/i;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const DONE_ARCHIVE_RE = /^done-archive-\d{8}-\d{6}(?:-\d{2})?\.md$/;
const MAX_DONE_ARCHIVE_FILES = 10;
const MAX_SINGLE_ARCHIVE_BYTES = 256 * 1024;
const DONE_COMMENT_PREFIX = "<!-- done:";
const DONE_COMMENT_SUFFIX = " -->";

const PLAIN_DONE_LINE_RE =
  /^- \[([^\]]+)\] \[(ok|error|cancelled)\] \[(bot|subagent)\] thread=(\S+)(?: parent=(\S+))? files=(\d+) \| (.*)$/;

function sanitizeInline(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/<!--/g, "< !--")
    .replace(/-->/g, "—>")
    .trim();
}

function formatArchiveStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function matchesDay(timestamp: string, day: string): boolean {
  const parsed = new Date(timestamp);
  if (Number.isFinite(parsed.getTime())) {
    return localDay(parsed) === day;
  }
  return timestamp.slice(0, 10) === day;
}

function formatDoneLine(entry: BotDoneEntry): string {
  const parentPart = entry.parentThreadId ? ` parent=${sanitizeInline(entry.parentThreadId)}` : "";
  const titleText = sanitizeInline(entry.title) || sanitizeInline(entry.threadId);
  const conclusionText = sanitizeInline(entry.conclusion);
  const visible =
    `- [${sanitizeInline(entry.timestamp)}] [${entry.status}] [${entry.source}] ` +
    `thread=${sanitizeInline(entry.threadId)}${parentPart} files=${entry.touchedFilesCount} | ` +
    `${titleText} — ${conclusionText}`;
  const payload = JSON.stringify(entry).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
  return `${visible} ${DONE_COMMENT_PREFIX}${payload}${DONE_COMMENT_SUFFIX}`;
}

function renderDoneDoc(botId: string, entries: BotDoneEntry[]): string {
  if (!entries.length) return `# 完工单 (${botId})\n`;
  return `# 完工单 (${botId})\n\n${entries.map(formatDoneLine).join("\n")}\n`;
}

function parseDoneLines(botId: string, content: string): BotDoneEntry[] {
  const entries: BotDoneEntry[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("- [")) continue;

    const markerIdx = line.lastIndexOf(DONE_COMMENT_PREFIX);
    if (markerIdx >= 0 && line.endsWith(DONE_COMMENT_SUFFIX)) {
      const jsonRaw = line.slice(markerIdx + DONE_COMMENT_PREFIX.length, -DONE_COMMENT_SUFFIX.length);
      try {
        const parsed = BotDoneEntrySchema.safeParse(JSON.parse(jsonRaw));
        if (parsed.success) {
          entries.push({ ...parsed.data, botId });
          continue;
        }
      } catch {
        // Fall back to plain Markdown header parsing if comment JSON is malformed.
      }
    }

    const match = PLAIN_DONE_LINE_RE.exec(line);
    if (!match) continue;
    const [, timestamp, status, source, threadId, parentThreadId, filesRaw, tail] = match;
    const sepIdx = tail.indexOf(" — ");
    const title = sepIdx >= 0 ? tail.slice(0, sepIdx) : tail;
    const conclusion = sepIdx >= 0 ? tail.slice(sepIdx + 3) : "";
    const parsed = BotDoneEntrySchema.safeParse({
      timestamp,
      threadId,
      botId,
      title,
      touchedFilesCount: Number(filesRaw),
      status,
      conclusion,
      source,
      ...(parentThreadId ? { parentThreadId } : {}),
    });
    if (parsed.success) entries.push(parsed.data);
  }
  return entries;
}

function assertSafeDir(dirPath: string): void {
  const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isDirectory())) {
    throw httpError(400, "路径安全校验失败：禁止软链接或非目录项");
  }
}

function assertSafeFile(filePath: string): fs.Stats | undefined {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return undefined;
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    throw httpError(400, "路径安全校验失败：禁止软链接或非普通文件");
  }
  return st;
}

function writeAtomic(dirPath: string, filePath: string, content: string): void {
  assertSafeFile(filePath);
  const tempPath = path.join(dirPath, `.syn-mem-tmp-${randomUUID()}`);
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

function isSafeBotId(botId: string): boolean {
  return (
    typeof botId === "string" &&
    BOT_ID_RE.test(botId) &&
    !BACKUP_EXCLUDED_RE.test(botId) &&
    !WINDOWS_RESERVED_RE.test(botId)
  );
}

export function assertSafeBotId(botId: string): string {
  if (!isSafeBotId(botId)) {
    throw httpError(
      400,
      typeof botId === "string" && BOT_ID_RE.test(botId)
        ? "非法 botId：命中加密备份排除词或系统保留名"
        : "非法 botId：仅允许字母、数字、下划线与连字符",
    );
  }
  return botId;
}

function decodeUtf8WithinLimit(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (buf.length <= maxBytes) return buf.toString("utf8");
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  let text = buf.subarray(0, end).toString("utf8");
  while (Buffer.byteLength(text, "utf8") > maxBytes && text.length > 0) text = text.slice(0, -1);
  if (text.length > 0 && text.charCodeAt(text.length - 1) >= 0xd800 && text.charCodeAt(text.length - 1) <= 0xdbff) {
    text = text.slice(0, -1);
  }
  return text;
}

function truncateTextUtf8(text: string, maxBytes: number, withEllipsis = false): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  if (withEllipsis) {
    const ellipsisBytes = Buffer.byteLength("…", "utf8");
    if (maxBytes > ellipsisBytes) {
      return decodeUtf8WithinLimit(Buffer.from(text, "utf8"), maxBytes - ellipsisBytes).trimEnd() + "…";
    }
  }
  return decodeUtf8WithinLimit(Buffer.from(text, "utf8"), maxBytes);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cleanupMemorySpacing(text: string): string {
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

function readDayDoneEntries(botId: string, botDir: string, activeEntries: BotDoneEntry[], day: string): BotDoneEntry[] {
  const collected: BotDoneEntry[] = [];
  if (fs.existsSync(botDir)) {
    const names = fs.readdirSync(botDir, { withFileTypes: true }).filter((e) => e.isFile() && DONE_ARCHIVE_RE.test(e.name)).map((e) => e.name).sort();
    for (const name of names) {
      const archivePath = path.resolve(botDir, name);
      if (assertSafeFile(archivePath)) collected.push(...parseDoneLines(botId, fs.readFileSync(archivePath, "utf8")));
    }
  }
  collected.push(...activeEntries);
  const seen = new Set<string>();
  const result: BotDoneEntry[] = [];
  for (const e of collected) {
    if (!matchesDay(e.timestamp, day)) continue;
    const key = JSON.stringify([e.timestamp, e.threadId, e.source, e.status, e.title, e.conclusion, e.touchedFilesCount, e.parentThreadId ?? ""]);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(e);
  }
  return result.sort((a, b) => (Date.parse(a.timestamp) || 0) - (Date.parse(b.timestamp) || 0));
}

export class BotMemoryStore implements BotMemoryStoreApi, RoomBotMemoryWriter {
  readonly dataDir: string;
  readonly botsDir: string;
  readonly rootDir: string;
  private readonly writeQueues = new Map<string, Promise<unknown>>();

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.botsDir = path.join(this.dataDir, "bots");
    this.rootDir = path.join(this.botsDir, "memory");
  }

  private serializeBotWrite<T>(botId: string, fn: () => Promise<T> | T): Promise<T> {
    assertSafeBotId(botId);
    const prev = this.writeQueues.get(botId) ?? Promise.resolve();
    const result = prev.then(() => fn());
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.writeQueues.set(botId, tail);
    void tail.then(() => {
      if (this.writeQueues.get(botId) === tail) {
        this.writeQueues.delete(botId);
      }
    });
    return result;
  }

  private resolveBotDir(botId: string): string {
    assertSafeBotId(botId);
    assertSafeDir(this.dataDir);
    assertSafeDir(this.botsDir);
    assertSafeDir(this.rootDir);

    const botDir = path.resolve(this.rootDir, botId);
    const rel = path.relative(this.rootDir, botDir);
    if (!rel || rel === "." || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
      throw httpError(400, "非法路径：禁止目录逃逸");
    }
    assertSafeDir(botDir);

    if (fs.existsSync(this.rootDir) && fs.existsSync(botDir)) {
      const realRoot = fs.realpathSync(this.rootDir);
      const realBot = fs.realpathSync(botDir);
      const realRel = path.relative(realRoot, realBot);
      if (!realRel || realRel === ".." || realRel.startsWith(".." + path.sep) || path.isAbsolute(realRel)) {
        throw httpError(400, "非法路径：检测到符号链接目录逃逸");
      }
    }
    return botDir;
  }

  private resolveBotFile(botId: string, fileName: string): { botDir: string; filePath: string } {
    const botDir = this.resolveBotDir(botId);
    const filePath = path.resolve(botDir, fileName);
    const rel = path.relative(botDir, filePath);
    if (!rel || rel.includes(path.sep) || rel === ".." || path.isAbsolute(rel)) {
      throw httpError(400, "非法文件路径");
    }
    return { botDir, filePath };
  }

  private ensureBotDir(botId: string): string {
    const botDir = this.resolveBotDir(botId);
    fs.mkdirSync(botDir, { recursive: true, mode: 0o700 });
    return this.resolveBotDir(botId);
  }

  readMemory(botId: string): BotMemoryDoc {
    const { filePath } = this.resolveBotFile(botId, "memory.md");
    const st = assertSafeFile(filePath);
    if (!st) return BotMemoryDocSchema.parse({ botId, content: "", bytes: 0, maxBytes: BOT_MEMORY_MAX_BYTES, updatedAt: null });
    const fd = fs.openSync(filePath, "r");
    let offset = 0;
    const buf = Buffer.allocUnsafe(BOT_MEMORY_MAX_BYTES + 4);
    try {
      while (offset < buf.length) {
        const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
    } finally { fs.closeSync(fd); }
    const content = decodeUtf8WithinLimit(buf.subarray(0, offset), BOT_MEMORY_MAX_BYTES);
    return BotMemoryDocSchema.parse({
      botId, content, bytes: Buffer.byteLength(content, "utf8"), maxBytes: BOT_MEMORY_MAX_BYTES, updatedAt: st.mtime.toISOString(),
    });
  }

  writeMemory(botId: string, content: string): BotMemoryDoc {
    if (typeof content !== "string") throw httpError(400, "薄记忆本内容必须为字符串");
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > BOT_MEMORY_MAX_BYTES) throw httpError(400, "薄记忆本超出 8KB 上限，请精简后再保存");
    const botDir = this.ensureBotDir(botId);
    const { filePath } = this.resolveBotFile(botId, "memory.md");
    writeAtomic(botDir, filePath, content);
    const st = assertSafeFile(filePath);
    return BotMemoryDocSchema.parse({
      botId, content, bytes, maxBytes: BOT_MEMORY_MAX_BYTES, updatedAt: st ? st.mtime.toISOString() : new Date().toISOString(),
    });
  }

  async appendApprovedRoomConclusion(botId: string, input: ApprovedRoomConclusionWriteInput): Promise<void> {
    await this.serializeBotWrite(botId, () => {
      const existing = this.readMemory(botId).content;
      const safeRoomId = input.roomId.replace(/[^a-zA-Z0-9._:-]/g, "_") || "room";
      const safeRoundId = input.roundId.replace(/[^a-zA-Z0-9._:-]/g, "_") || "round";
      const blockKey = `${safeRoomId}:${safeRoundId}`;
      const startTag = `<!-- auto:room-conclusion:${blockKey} -->`;
      const endTag = `<!-- /auto:room-conclusion:${blockKey} -->`;
      const dateStr = sanitizeInline(input.approvedAt).slice(0, 10) || new Date().toISOString().slice(0, 10);
      const safeTitle = sanitizeInline(input.roomTitle) || safeRoomId;
      const header = `### [讨论组拍板 · ${dateStr}] ${safeTitle}`;
      const bodyRaw = input.conclusionMarkdown.replace(/<!--/g, "< !--").replace(/-->/g, "—>").trim() || "（无正文结论）";

      const buildBlock = (maxBytes: number): string | null => {
        const overhead = Buffer.byteLength(`${startTag}\n${header}\n\n${endTag}`, "utf8");
        if (maxBytes < overhead + 1) return null;
        const body = truncateTextUtf8(bodyRaw, maxBytes - overhead, true);
        if (!body) return null;
        return `${startTag}\n${header}\n${body}\n${endTag}`;
      };

      const initialBlock = buildBlock(ROOM_BOT_MEMORY_BLOCK_MAX_BYTES);
      if (!initialBlock) return;

      const exactBlockRe = new RegExp(`${escapeRegExp(startTag)}[\\s\\S]*?${escapeRegExp(endTag)}`);
      let nextContent = exactBlockRe.test(existing)
        ? existing.replace(exactBlockRe, initialBlock)
        : existing.trimEnd()
          ? `${existing.trimEnd()}\n\n${initialBlock}`
          : initialBlock;

      if (Buffer.byteLength(nextContent, "utf8") > BOT_MEMORY_MAX_BYTES) {
        const anyRoomBlockRe = /<!-- auto:room-conclusion:([^ >]+) -->[\s\S]*?<!-- \/auto:room-conclusion:\1 -->/g;
        const otherMatches: Array<{ index: number; length: number }> = [];
        for (const match of nextContent.matchAll(anyRoomBlockRe)) {
          if (match[1] !== blockKey && match.index !== undefined) {
            otherMatches.push({ index: match.index, length: match[0].length });
          }
        }
        // Evict oldest auto:room-conclusion blocks first while preserving manual notes.
        let working = nextContent;
        for (const target of otherMatches) {
          if (Buffer.byteLength(working, "utf8") <= BOT_MEMORY_MAX_BYTES) break;
          const idx = working.indexOf(nextContent.slice(target.index, target.index + target.length));
          if (idx >= 0) {
            working = cleanupMemorySpacing(working.slice(0, idx) + working.slice(idx + target.length));
          }
        }
        nextContent = working;
      }

      if (Buffer.byteLength(nextContent, "utf8") > BOT_MEMORY_MAX_BYTES) {
        const withoutNew = cleanupMemorySpacing(nextContent.replace(exactBlockRe, ""));
        const sep = withoutNew ? "\n\n" : "";
        const remaining = BOT_MEMORY_MAX_BYTES - Buffer.byteLength(withoutNew + sep, "utf8");
        const shrunkBlock = buildBlock(Math.min(ROOM_BOT_MEMORY_BLOCK_MAX_BYTES, remaining));
        if (shrunkBlock) {
          nextContent = `${withoutNew}${sep}${shrunkBlock}`;
        } else if (Buffer.byteLength(withoutNew, "utf8") <= BOT_MEMORY_MAX_BYTES) {
          nextContent = withoutNew;
        } else {
          return;
        }
      }

      this.writeMemory(botId, nextContent);
    });
  }

  readDoneLog(botId: string, opts?: { limit?: number; day?: string }): BotDoneLog {
    const parsedOpts = ReadBotDoneLogInputSchema.omit({ botId: true }).parse(opts ?? {});
    const { botDir, filePath } = this.resolveBotFile(botId, "done.md");
    const st = assertSafeFile(filePath);
    const content = st ? fs.readFileSync(filePath, "utf8") : "";
    const activeEntries = st ? parseDoneLines(botId, content) : [];
    let entries = parsedOpts.day ? readDayDoneEntries(botId, botDir, activeEntries, parsedOpts.day) : activeEntries;
    if (parsedOpts.limit !== undefined) entries = entries.slice(-parsedOpts.limit);
    return BotDoneLogSchema.parse({
      botId,
      content,
      entries,
      bytes: Buffer.byteLength(content, "utf8"),
      maxBytes: BOT_DONE_MAX_BYTES,
      updatedAt: st ? st.mtime.toISOString() : null,
    });
  }

  appendDoneEntry(
    botId: string,
    rawEntry: Omit<BotDoneEntry, "botId"> & { botId?: string },
  ): BotDoneEntry {
    const entry = BotDoneEntrySchema.parse({ ...rawEntry, botId });
    const botDir = this.ensureBotDir(botId);
    const { filePath } = this.resolveBotFile(botId, "done.md");
    const st = assertSafeFile(filePath);
    const existing = st ? parseDoneLines(botId, fs.readFileSync(filePath, "utf8")) : [];
    const active = [...existing, entry];
    const overflow: BotDoneEntry[] = [];

    while (
      active.length > BOT_DONE_MAX_ENTRIES ||
      (active.length > 1 && Buffer.byteLength(renderDoneDoc(botId, active), "utf8") > BOT_DONE_MAX_BYTES)
    ) {
      const oldest = active.shift();
      if (!oldest) break;
      overflow.push(oldest);
    }

    if (overflow.length > 0) {
      this.archiveOverflowEntries(botId, botDir, overflow);
    }

    writeAtomic(botDir, filePath, renderDoneDoc(botId, active));
    return entry;
  }

  private archiveOverflowEntries(botId: string, botDir: string, overflow: BotDoneEntry[]): void {
    const stamp = formatArchiveStamp(new Date());
    let targetName = `done-archive-${stamp}.md`;
    let targetPath = path.resolve(botDir, targetName);
    let existingSt = assertSafeFile(targetPath);

    if (existingSt && existingSt.size >= MAX_SINGLE_ARCHIVE_BYTES) {
      for (let idx = 1; idx <= 99; idx++) {
        const candidateName = `done-archive-${stamp}-${String(idx).padStart(2, "0")}.md`;
        const candidatePath = path.resolve(botDir, candidateName);
        const st = assertSafeFile(candidatePath);
        if (!st || st.size < MAX_SINGLE_ARCHIVE_BYTES) {
          targetName = candidateName;
          targetPath = candidatePath;
          existingSt = st;
          break;
        }
      }
    }

    const priorEntries = existingSt ? parseDoneLines(botId, fs.readFileSync(targetPath, "utf8")) : [];
    const merged = [...priorEntries, ...overflow];
    writeAtomic(botDir, targetPath, renderDoneDoc(botId, merged));

    const archives = fs
      .readdirSync(botDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && DONE_ARCHIVE_RE.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    while (archives.length > MAX_DONE_ARCHIVE_FILES) {
      const oldest = archives.shift();
      if (!oldest) break;
      const oldestPath = path.resolve(botDir, oldest);
      assertSafeFile(oldestPath);
      fs.rmSync(oldestPath, { force: true });
    }
  }

  listBotIds(): string[] {
    assertSafeDir(this.dataDir);
    assertSafeDir(this.botsDir);
    assertSafeDir(this.rootDir);
    if (!fs.existsSync(this.rootDir)) return [];
    return fs
      .readdirSync(this.rootDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isSafeBotId(entry.name))
      .map((entry) => entry.name)
      .sort();
  }
}

function upsertDefinition<S extends CapabilityDefinition["inputSchema"], R>(
  definitions: CapabilityDefinition[],
  definition: CapabilityDefinition<S, R>,
): void {
  const boxed = definition as unknown as CapabilityDefinition;
  const idx = definitions.findIndex((d) => d.id === boxed.id);
  if (idx >= 0) definitions[idx] = boxed;
  else definitions.push(boxed);
}

export function registerBotMemoryCapabilities(deps: {
  definitions: CapabilityDefinition[];
  store: BotMemoryStoreApi;
}): void {
  const { definitions, store } = deps;

  upsertDefinition(definitions, {
    id: "read_bot_memory",
    moduleId: "automation",
    title: "读取助手薄记忆本",
    description: "读取指定助手的本机薄记忆本 memory.md（上限 8KB）及更新时间戳",
    inputSchema: ReadBotMemoryInputSchema,
    permission: "normal",
    mutating: false,
    handler: (input) => store.readMemory(input.botId),
  });

  upsertDefinition(definitions, {
    id: "update_bot_memory",
    moduleId: "automation",
    title: "更新助手薄记忆本",
    description: "原子写入指定助手的本机薄记忆本 memory.md（严格限制 ≤ 8192 UTF-8 字节）",
    inputSchema: UpdateBotMemoryInputSchema,
    permission: "normal",
    mutating: true,
    handler: (input) => store.writeMemory(input.botId, input.content),
  });

  upsertDefinition(definitions, {
    id: "read_bot_done_log",
    moduleId: "automation",
    title: "读取助手完工单",
    description: "读取指定助手的本机完工单 done.md 结构化记录，支持按日期与条数过滤",
    inputSchema: ReadBotDoneLogInputSchema,
    permission: "normal",
    mutating: false,
    handler: (input) => store.readDoneLog(input.botId, { limit: input.limit, day: input.day }),
  });
}
