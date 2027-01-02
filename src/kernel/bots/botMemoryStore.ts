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
import { isBackupExcludedSegment } from "../backup";
import { httpError } from "../db";
import { localDay } from "../memory/ledger";
import type { ApprovedRoomConclusionWriteInput, RoomBotMemoryWriter } from "../rooms/roomSubchannelTypes";
import { isReboundBindingEpoch, matchesBindingEpoch } from "./botBindingEpoch";
import { BotBindings } from "./bindings";
import { extractReadableBotMemoryBody } from "./botMemoryValidation";
import type { IndexDb } from "../db";

const BOT_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const DONE_ARCHIVE_RE = /^done-archive-(?:\d{4}-\d{2}|\d{8}-\d{6}(?:-\d{2})?)\.md$/;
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
    !isBackupExcludedSegment(botId) &&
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

function readDayDoneEntries(botId: string, botDir: string, activeEntries: BotDoneEntry[], day: string): BotDoneEntry[] {
  const collected: BotDoneEntry[] = [];
  if (fs.existsSync(botDir)) {
    const names = fs.readdirSync(botDir, { withFileTypes: true })
      .filter((e) => e.isFile() && DONE_ARCHIVE_RE.test(e.name) &&
        (/^done-archive-\d{8}-/.test(e.name) || e.name === "done-archive-" + day.slice(0, 7) + ".md"))
      .map((e) => e.name).sort();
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
  private readonly lastSavedMtimeMs = new Map<string, number>();
  private bindingScopeResolver?: (botId: string) => { bindingEpoch?: string | null; projectId?: string | null } | undefined;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.botsDir = path.join(this.dataDir, "bots");
    this.rootDir = path.join(this.botsDir, "memory");
  }

  setBindingScopeResolver(
    resolver: (botId: string) => { bindingEpoch?: string | null; projectId?: string | null } | undefined,
  ): void {
    this.bindingScopeResolver = resolver;
  }

  setBindingEpochResolver(resolver: (botId: string) => string | null | undefined): void {
    this.bindingScopeResolver = (botId) => {
      const bindingEpoch = resolver(botId);
      return bindingEpoch !== undefined ? { bindingEpoch } : undefined;
    };
  }

  hasBindingScopeResolver(): boolean {
    return Boolean(this.bindingScopeResolver);
  }

  getBindingScope(botId: string): { bindingEpoch?: string | null; projectId?: string | null } | undefined {
    return this.bindingScopeResolver?.(botId);
  }

  private resolveActiveEpochSegment(botId: string): string | null {
    const epoch = this.bindingScopeResolver?.(botId)?.bindingEpoch?.trim();
    if (!epoch || !isReboundBindingEpoch(epoch)) return null;
    if (!BOT_ID_RE.test(epoch)) return null;
    return epoch;
  }

  private scopeVersionKey(botId: string): string {
    const epoch = this.resolveActiveEpochSegment(botId);
    return epoch ? `${botId}:${epoch}` : botId;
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
    const epochSeg = this.resolveActiveEpochSegment(botId);
    if (!epochSeg) return botDir;
    const epochsRoot = path.resolve(botDir, "epochs");
    assertSafeDir(epochsRoot);
    const scopedDir = path.resolve(epochsRoot, epochSeg);
    const scopedRel = path.relative(epochsRoot, scopedDir);
    if (!scopedRel || scopedRel === "." || scopedRel === ".." || scopedRel.includes(path.sep) || path.isAbsolute(scopedRel)) {
      throw httpError(400, "非法路径：禁止届次目录逃逸");
    }
    assertSafeDir(scopedDir);
    return scopedDir;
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
    if (st.size > BOT_MEMORY_MAX_BYTES) throw httpError(409, "现有记忆本超过 8KB，请先精简原文件，避免覆盖未读取的内容");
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

  private withMemoryLock<T>(botId: string, action: () => T): T {
    const lock = path.join(this.ensureBotDir(botId), ".memory.lock");
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const busy = () => httpError(409, "记忆本正在写入，请重新读取后再保存");
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs <= 30_000) throw busy();
        fs.rmdirSync(lock);
      } catch (cleanupError) {
        // 原持有者可能已在检查期间释放锁。
        if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") throw cleanupError;
      }
      try {
        fs.mkdirSync(lock, { mode: 0o700 });
      } catch (retryError) {
        if ((retryError as NodeJS.ErrnoException).code === "EEXIST") throw busy();
        throw retryError;
      }
    }
    try {
      return action();
    } finally {
      fs.rmdirSync(lock);
    }
  }

  writeMemory(
    botId: string,
    content: string,
    expectedUpdatedAt?: string | null,
    opts?: { desktopUiAuthorized?: boolean },
  ): BotMemoryDoc {
    if (typeof content !== "string") throw httpError(400, "薄记忆本内容必须为字符串");
    if (Buffer.byteLength(content, "utf8") > BOT_MEMORY_MAX_BYTES) throw httpError(400, "薄记忆本超出 8KB 上限，请精简后再保存");
    // 写前校验：非空更新必须按统一读取规则保留有效可读正文，防止误把全文包进旧自动标签导致读取变空。
    if (content.trim().length > 0 && extractReadableBotMemoryBody(content).length === 0) {
      throw httpError(
        400,
        "薄记忆本内容仅含将被忽略的旧自动交接标签，读取后有效正文为空，已拒绝写入以防吞空",
      );
    }
    return this.withMemoryLock(botId, () => {
      const current = this.readMemory(botId);
      if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== current.updatedAt) {
        throw Object.assign(httpError(409, "记忆本已更新，请重新读取后合并修改"), {
          code: "MEMORY_CONFLICT",
          currentUpdatedAt: current.updatedAt,
        });
      }
      if (content !== current.content) {
        this.assertMemoryContentAllowed(current.content, content, expectedUpdatedAt, opts?.desktopUiAuthorized);
      }
      return this.saveMemory(botId, content);
    });
  }

  private assertMemoryContentAllowed(
    currentContent: string,
    nextContent: string,
    expectedUpdatedAt?: string | null,
    desktopUiAuthorized = false,
  ): void {
    const room = /<!-- auto:room-conclusion:([^ >]+) -->[\s\S]*?<!-- \/auto:room-conclusion:\1 -->/g;
    const manual = extractReadableBotMemoryBody(nextContent.replace(room, ""));
    if (nextContent.match(room)?.some((block) => !currentContent.includes(block))) {
      throw httpError(400, "讨论组拍板只能从讨论组确认后写入");
    }
    // Automatic (non-desktop) writes MUST ALWAYS preserve existing room-conclusion blocks even when expectedUpdatedAt matches!
    // Desktop owner edits still preserve them when expectedUpdatedAt is omitted, while explicit owner clear/edit with current expectedUpdatedAt is allowed.
    const mustPreserveRooms = !desktopUiAuthorized || expectedUpdatedAt === undefined;
    if (mustPreserveRooms && currentContent.match(room)?.some((block) => !nextContent.includes(block))) {
      throw httpError(409, "记忆本包含讨论组拍板，请重新读取并保留拍板内容");
    }
    if (manual && (!/\b\d{4}-\d{2}-\d{2}\b/.test(manual) ||
      !/(?:来源|出处|参考|source|ref)\s*[:：]\s*\S|https?:\/\/\S+/i.test(manual))) {
      throw httpError(400, "记忆本仅记录长期事实，请注明日期（YYYY-MM-DD）和来源或出处");
    }
  }

  private saveMemory(botId: string, content: string): BotMemoryDoc {
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > BOT_MEMORY_MAX_BYTES) throw httpError(400, "薄记忆本超出 8KB 上限，请精简后再保存");
    const botDir = this.ensureBotDir(botId);
    const { filePath } = this.resolveBotFile(botId, "memory.md");
    const prevStat = assertSafeFile(filePath);
    const versionKey = this.scopeVersionKey(botId);
    const prevFileMs = prevStat ? Math.floor(prevStat.mtimeMs) : 0;
    const prevKnownMs = this.lastSavedMtimeMs.get(versionKey) ?? 0;
    const prevFloorMs = Math.max(prevFileMs, prevKnownMs);
    writeAtomic(botDir, filePath, content);
    const afterStat = assertSafeFile(filePath);
    const writtenMs = afterStat ? Math.floor(afterStat.mtimeMs) : Date.now();
    // Guarantee strictly monotonic millisecond updatedAt so two writes in the exact same ms
    // always produce distinct ISO8601 versions and reliably trigger 409 MEMORY_CONFLICT!
    if (prevFloorMs > 0 && writtenMs <= prevFloorMs) {
      const nextMs = prevFloorMs + 1;
      const nextDate = new Date(nextMs);
      fs.utimesSync(filePath, nextDate, nextDate);
      this.lastSavedMtimeMs.set(versionKey, nextMs);
    } else {
      this.lastSavedMtimeMs.set(versionKey, writtenMs);
    }
    // 写后立即回读复验，确认落盘字节、正文与可读区完全一致。
    const verified = this.readMemory(botId);
    if (verified.content !== content || verified.bytes !== bytes) {
      throw httpError(500, "薄记忆本写后回读校验不一致，请重试");
    }
    if (content.trim().length > 0 && extractReadableBotMemoryBody(verified.content).length === 0) {
      throw httpError(500, "薄记忆本写后回读有效正文为空，请检查原文件");
    }
    return verified;
  }

  async appendApprovedRoomConclusion(
    botId: string,
    input: ApprovedRoomConclusionWriteInput & {
      expectedBindingEpoch?: string | null;
      expectedProjectId?: string | null;
    },
  ): Promise<void> {
    const callScope = this.getBindingScope(botId);
    const expectedEpoch =
      input.expectedBindingEpoch !== undefined ? input.expectedBindingEpoch : callScope?.bindingEpoch;
    const expectedProjectId =
      input.expectedProjectId !== undefined ? input.expectedProjectId : callScope?.projectId;
    const assertScopeUnchanged = () => {
      const liveScope = this.getBindingScope(botId);
      if (
        expectedEpoch !== undefined &&
        liveScope?.bindingEpoch &&
        !matchesBindingEpoch(liveScope.bindingEpoch, expectedEpoch)
      ) {
        throw httpError(409, "助手已切换项目绑定届次，已阻断旧届次讨论组拍板写入当前记忆本", {
          code: "BOT_BINDING_EPOCH_MISMATCH",
        });
      }
      if (expectedProjectId && liveScope?.projectId && liveScope.projectId !== expectedProjectId) {
        throw httpError(409, "助手已改绑其他项目，已阻断旧项目讨论组拍板写入当前记忆本", {
          code: "BOT_BINDING_EPOCH_MISMATCH",
        });
      }
    };
    await this.serializeBotWrite(botId, () => {
      assertScopeUnchanged();
      return this.withMemoryLock(botId, () => {
        assertScopeUnchanged();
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
      if (!initialBlock) throw httpError(400, "讨论组拍板超出单条容量，请精简标题或正文");

      const exactBlockRe = new RegExp(`${escapeRegExp(startTag)}[\\s\\S]*?${escapeRegExp(endTag)}`);
      if (existing.includes(startTag) && (!exactBlockRe.test(existing) || existing.indexOf(startTag) !== existing.lastIndexOf(startTag))) {
        throw httpError(409, "讨论组拍板缺少结束标记，请修复后重试");
      }
      const nextContent = exactBlockRe.test(existing)
        ? existing.replace(exactBlockRe, () => initialBlock)
        : existing.trimEnd()
          ? `${existing.trimEnd()}\n\n${initialBlock}`
          : initialBlock;

      this.saveMemory(botId, nextContent);
      });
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
    const months = new Map<string, BotDoneEntry[]>();
    for (const entry of overflow) {
      const date = new Date(entry.timestamp);
      if (!Number.isFinite(date.getTime())) throw httpError(400, "完工记录时间无效，已保留原账");
      const month = localDay(date).slice(0, 7);
      const entries = months.get(month) ?? [];
      entries.push(entry);
      months.set(month, entries);
    }
    for (const [month, entries] of months) {
      const file = path.join(botDir, "done-archive-" + month + ".md");
      const prior = assertSafeFile(file) ? fs.readFileSync(file, "utf8") : "";
      // 先归档再缩短活跃账本。中途退出重试时保留旧文本并避免重复追加。
      const existing = new Set(prior.split("\n"));
      const additions = entries.map(formatDoneLine).filter((line) => !existing.has(line));
      if (!additions.length) continue;
      const prefix = prior || "# 完工单 (" + botId + ")\n\n";
      writeAtomic(botDir, file, prefix + (prefix.endsWith("\n") ? "" : "\n") + additions.join("\n") + "\n");
    }
  }

  listBotIds(): string[] {
    assertSafeDir(this.dataDir);
    assertSafeDir(this.botsDir);
    assertSafeDir(this.rootDir);
    if (!fs.existsSync(this.rootDir)) return [];
    return fs
      .readdirSync(this.rootDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isSafeBotId(entry.name) && !entry.name.includes("__rebind-"))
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
  db?: Pick<IndexDb, "bots" | "projects" | "threads">;
}): void {
  const { definitions, store, db } = deps;

  if (db && store instanceof BotMemoryStore && !store.hasBindingScopeResolver()) {
    const bindings = new BotBindings(store.botsDir);
    store.setBindingScopeResolver((botId) => {
      const bot = db.bots().find((b) => b.botId === botId);
      if (!bot) return undefined;
      const binding = bindings.read()[botId];
      const projectId =
        binding && binding.projectId !== undefined ? (binding.projectId ?? null) : (bot.projectId ?? null);
      return { bindingEpoch: bot.bindingEpoch ?? null, projectId };
    });
  }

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
    description: "仅明确写入长期事实，须含 YYYY-MM-DD 和来源或出处，保留讨论组拍板。须传绑定助手自身的 botId（严禁用 projectId 猜目录），memory.md 上限 8192 UTF-8 字节",
    inputSchema: UpdateBotMemoryInputSchema,
    permission: "normal",
    mutating: true,
    handler: (input, ctx) => {
      if (db) {
        const knownBot = db.bots().find((b) => b.botId === input.botId);
        if (!knownBot) {
          const isProject = db.projects().some((p) => p.projectId === input.botId);
          if (isProject) {
            throw httpError(
              400,
              `目标「${input.botId}」是项目编号（projectId）而非助手编号（botId），严禁用 projectId 猜记忆本目录`,
            );
          }
          if (!ctx.desktopUiAuthorized) {
            throw httpError(404, `未找到对应助手（botId=${input.botId}），禁止向未知目录写入记忆本`);
          }
        }
        if (!ctx.desktopUiAuthorized) {
          const originThreadId = ctx.originThreadId?.trim();
          if (!originThreadId) {
            throw httpError(403, "更新助手记忆本需要可信的助手活动会话来源（禁止无来源自动写入）");
          }
          const callerThread = db.threads().find((t) => t.threadId === originThreadId);
          if (!callerThread) {
            throw httpError(403, "未找到对应的来源会话，禁止写入助手记忆本");
          }
          if (callerThread.originKind === "sidechat") {
            throw httpError(
              403,
              "侧边对话无权直接写入或覆写主助手记忆本；请调用 sidechat_handoff_change（kind=memory_proposal）将长期记忆建议转交所属主助手审定后统一写入",
            );
          }
          if (callerThread.archived || callerThread.rolloverRetired) {
            throw httpError(403, "已归档或已退休的助手旧窗禁止写入记忆本");
          }
          if (callerThread.originKind !== "bot" || !callerThread.botId) {
            throw httpError(403, "普通对话禁止直接写入助手记忆本");
          }
          if (input.botId !== callerThread.botId) {
            throw httpError(
              403,
              `当前助手会话已绑定 botId=${callerThread.botId}，禁止写入其他目录（${input.botId}）`,
            );
          }
          if (knownBot?.archived) {
            throw httpError(403, "已归档助手禁止自动写入记忆本");
          }
          if (knownBot && !matchesBindingEpoch(knownBot.bindingEpoch, callerThread.bindingEpoch)) {
            throw httpError(403, "来源会话属于旧项目绑定届次，禁止写入当前记忆本");
          }
          if (knownBot?.mode === "persistent" && knownBot.activeThreadId !== callerThread.threadId) {
            throw httpError(403, "仅当前活动助手会话允许自动写入本助手记忆本");
          }
        }
      }
      const current = store.readMemory(input.botId);
      if (!ctx.desktopUiAuthorized) {
        if (input.content.trim().length === 0 && extractReadableBotMemoryBody(current.content).length > 0) {
          throw httpError(400, "禁止自动清空非空记忆本；如需清空请由用户在记忆本抽屉手动操作");
        }
        // B03: Automatic full-body overwrite of an existing non-empty memory MUST provide expectedUpdatedAt
        // so concurrent side-chat deltas can never be silently clobbered!
        if (current.updatedAt !== null && input.expectedUpdatedAt === undefined) {
          throw Object.assign(
            httpError(409, "更新已有记忆本须携带读取时的 expectedUpdatedAt 版本号，防止覆盖并发增量"),
            { code: "MEMORY_CONFLICT", currentUpdatedAt: current.updatedAt },
          );
        }
      }
      return (store as BotMemoryStore).writeMemory(input.botId, input.content, input.expectedUpdatedAt, {
        desktopUiAuthorized: ctx.desktopUiAuthorized === true,
      });
    },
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
