import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { httpError } from "../db";
import {
  CreateRoomRequestSchema, DiscussionRoomSchema, DiscussionRoomSummarySchema, RoomApprovalRecordSchema,
  RoomConclusionExportReceiptSchema, RoomDraftPayloadSchema, RoomMemberSchema, RoomMessageSchema,
  RoomModeSchema, RoomSubchannelBindingSchema, SafeRoomIdSchema, UpdateRoomRequestSchema,
  type CreateRoomRequest, type DiscussionRoom, type DiscussionRoomSummary, type RoomApprovalRecord,
  type RoomConclusionExportReceipt, type RoomDraftPayload, type RoomMember, type RoomMemberInput,
  type RoomMessage, type RoomSubchannelBinding, type UpdateRoomRequest,
} from "../../shared/contracts/rooms";

const BACKUP_EXCLUDED_RE =
  /^(?:renewal-ownership\.json|agy-native-refresh\.json(?:\.lock)?|auth\.(?:json|seal)(?:\..*)?|mcp-seal(?:\..*)?|kernel\.lock|instance\.lock(?:-.*)?|usage\.jsonl|vault\.json|keystore|logs|versions|bin|backup|db-snapshots|\.env.*)$|\.env$|oauth|secret|credential|token|\.(?:pem|key)$|\.sqlite-(?:wal|shm|journal)$/i;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const RoomIndexFileSchema = z.object({ version: z.literal(1).catch(1), rooms: z.array(DiscussionRoomSummarySchema) });

const ForwardCompatExportReceiptSchema = RoomConclusionExportReceiptSchema.extend({
  mode: RoomConclusionExportReceiptSchema.shape.mode.catch("save_followup"),
});

export const RoomJsonlEventSchema = z.object({
  seq: z.number().int().nonnegative(),
  op: z.union([z.enum(["append", "update", "reveal"]), z.string().trim().min(1).max(64)]),
  messages: z.array(RoomMessageSchema).optional(),
  message: RoomMessageSchema.optional(),
  roundId: z.string().min(1).optional(),
  at: z.string().min(1),
});
export type RoomJsonlEvent = z.infer<typeof RoomJsonlEventSchema>;

export const RoomMetaFileSchema = z.object({
  version: z.number().int().positive().default(1),
  roomId: SafeRoomIdSchema,
  title: z.string().trim().min(1).max(120),
  topic: z.string().trim().max(2000).optional(),
  mode: RoomModeSchema.catch("blind"),
  evalMode: z.boolean().optional(),
  stewardEnabled: z.boolean().optional(),
  stewardMemberId: z.string().trim().min(1).max(64).nullable().optional(),
  targetProjectId: z.string().trim().min(1).nullable().optional(),
  members: z.array(RoomMemberSchema),
  archived: z.boolean(),
  trimmedCount: z.number().int().nonnegative().default(0),
  messageCount: z.number().int().nonnegative().default(0),
  jsonlSize: z.number().int().nonnegative().optional(),
  lastSeq: z.number().int().nonnegative().default(0),
  lastSettledSeq: z.number().int().nonnegative().default(0),
  lastDistilledSeq: z.number().int().nonnegative().default(0),
  unrevealedRoundIds: z.array(z.string().min(1)).default([]),
  stagedBlindAnswers: z.record(z.string(), z.array(RoomMessageSchema)).default({}),
  subchannels: z.record(z.string(), RoomSubchannelBindingSchema).default({}),
  draft: RoomDraftPayloadSchema.optional(),
  approvals: z.array(RoomApprovalRecordSchema).default([]),
  exports: z.array(ForwardCompatExportReceiptSchema).optional(),
  roomMemoryUpdatedAt: z.string().nullable().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type RoomMetaFile = z.infer<typeof RoomMetaFileSchema>;

export const ROOM_MAX_COUNT = 200;

export interface RoomStoreOptions {
  maxRooms?: number;
}

export function assertSafeRoomId(roomId: string): string {
  const parsed = SafeRoomIdSchema.safeParse(roomId);
  if (!parsed.success) throw httpError(400, "非法的讨论组 ID");
  const clean = parsed.data;
  if (
    WINDOWS_RESERVED_RE.test(clean) ||
    BACKUP_EXCLUDED_RE.test(`room-${clean}.json`) ||
    BACKUP_EXCLUDED_RE.test(`room-${clean}.meta.json`)
  ) {
    throw httpError(400, "讨论组 ID 包含保留关键字");
  }
  return clean;
}

function pickRoomCommonFields(room: DiscussionRoom | RoomMetaFile) {
  return {
    roomId: room.roomId,
    title: room.title,
    ...(room.topic ? { topic: room.topic } : {}),
    mode: room.mode,
    ...(room.evalMode !== undefined ? { evalMode: room.evalMode } : {}),
    ...(room.stewardEnabled !== undefined ? { stewardEnabled: room.stewardEnabled } : {}),
    ...(room.stewardMemberId !== undefined ? { stewardMemberId: room.stewardMemberId } : {}),
    ...(room.targetProjectId !== undefined ? { targetProjectId: room.targetProjectId } : {}),
    members: room.members,
    archived: room.archived,
    trimmedCount: room.trimmedCount ?? 0,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
  };
}

export function toSummary(room: DiscussionRoom | RoomMetaFile): DiscussionRoomSummary {
  const messageCount = "messages" in room ? room.messages.length : room.messageCount;
  return {
    ...pickRoomCommonFields(room),
    messageCount,
    ...(room.lastSeq !== undefined ? { lastSeq: room.lastSeq } : {}),
  };
}

function normalizeMembers(
  inputs: RoomMemberInput[],
  existingMembers?: readonly RoomMember[],
  existingMessages?: readonly RoomMessage[],
  nowIso?: string,
): RoomMember[] {
  const existingById = new Map((existingMembers ?? []).map((m) => [m.memberId, m]));
  let maxNum = 0;
  const bump = (id?: string) => {
    const match = id ? /^m(\d+)$/.exec(id.trim()) : null;
    if (match) maxNum = Math.max(maxNum, Number(match[1]));
  };
  for (const m of existingMembers ?? []) bump(m.memberId);
  for (const m of existingMessages ?? []) bump(m.memberId);
  for (const item of inputs) bump(item.memberId);

  const seenIds = new Set<string>();
  const seenLabels = new Set<string>();
  const out: RoomMember[] = [];
  for (const item of inputs) {
    let memberId = item.memberId?.trim() ?? "";
    if (!memberId || seenIds.has(memberId)) {
      do {
        maxNum += 1;
        memberId = `m${maxNum}`;
      } while (seenIds.has(memberId));
    }
    seenIds.add(memberId);
    const labelKey = item.label.trim().toLowerCase();
    if (seenLabels.has(labelKey)) throw httpError(400, `成员名称不能重复：${item.label}`);
    seenLabels.add(labelKey);
    const prev = existingById.get(memberId);
    const accountOverride = item.accountOverride !== undefined ? item.accountOverride : prev?.accountOverride;
    const lastAccount = item.lastAccount !== undefined ? item.lastAccount : prev?.lastAccount;
    const nextBotId = item.botId?.trim() || undefined;
    const prevBotId = prev?.botId?.trim() || undefined;
    const botBoundAt =
      prev && prevBotId !== nextBotId
        ? (nowIso ?? new Date().toISOString())
        : (prev?.botBoundAt ?? item.botBoundAt);
    out.push({
      memberId,
      label: item.label.trim(),
      entryId: item.entryId.trim(),
      ...(item.modelId?.trim() ? { modelId: item.modelId.trim() } : {}),
      ...(item.effort?.trim() ? { effort: item.effort.trim() } : {}),
      ...(nextBotId ? { botId: nextBotId } : {}),
      ...(botBoundAt ? { botBoundAt } : {}),
      ...(item.roleHint?.trim() ? { roleHint: item.roleHint.trim() } : {}),
      ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
      ...(accountOverride !== undefined ? { accountOverride } : {}),
      ...(lastAccount !== undefined ? { lastAccount } : {}),
    });
  }
  return out;
}

function assertSafeDir(dirPath: string): fs.Stats | undefined {
  const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isDirectory())) {
    throw httpError(403, "讨论组目录路径安全校验失败：禁止软链接或非目录项");
  }
  return st;
}

function assertSafeRoomFile(filePath: string, realRoomsDir?: string): fs.Stats | undefined {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return undefined;
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    throw httpError(403, "讨论组存储安全校验失败：禁止软链接、硬链接或非普通文件");
  }
  if (realRoomsDir) {
    const rel = path.relative(realRoomsDir, fs.realpathSync(filePath));
    if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel) || rel.includes(path.sep)) {
      throw httpError(403, "讨论组存储安全校验失败：文件路径越界");
    }
  }
  return st;
}

function atomicWriteText(filePath: string, data: string, realRoomsDir: string): void {
  assertSafeRoomFile(filePath, realRoomsDir);
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, data, "utf8");
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (closeErr) { console.error("关闭讨论组临时文件句柄失败", closeErr); }
    }
    if (fs.lstatSync(tmpPath, { throwIfNoEntry: false })) {
      try { fs.unlinkSync(tmpPath); } catch (unlinkErr) { console.error("清理讨论组临时文件失败", unlinkErr); }
    }
    throw err;
  }
}

function atomicWriteJson(filePath: string, payload: unknown, realRoomsDir: string): void {
  atomicWriteText(filePath, JSON.stringify(payload, null, 2), realRoomsDir);
}

function readSliceFromFd(fd: number, offset: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  let got = 0;
  while (got < length) {
    const n = fs.readSync(fd, buf, got, length - got, offset + got);
    if (n <= 0) break;
    got += n;
  }
  return got === length ? buf : buf.subarray(0, got);
}

function repairTrailingJsonlTailIfNeeded(
  filePath: string,
  realRoomsDir: string,
  trustedSizeMatch = false,
): { repaired: boolean; finalSize: number; mtimeMs: number } {
  const st = assertSafeRoomFile(filePath, realRoomsDir);
  if (!st || st.size === 0) return { repaired: false, finalSize: st?.size ?? 0, mtimeMs: st?.mtimeMs ?? 0 };
  const fileSize = st.size;
  const fd = fs.openSync(filePath, "r+");
  try {
    if (trustedSizeMatch) {
      const lastByte = Buffer.allocUnsafe(1);
      if (fs.readSync(fd, lastByte, 0, 1, fileSize - 1) === 1 && lastByte[0] === 0x0a) {
        return { repaired: false, finalSize: fileSize, mtimeMs: st.mtimeMs };
      }
    }
    let scanEnd = fileSize;
    let chunkSize = 16 * 1024;
    let lastNonWsOffset = -1;
    let foundChunk: Buffer | null = null;
    let foundChunkStart = 0;
    let lastFileByte = -1;
    while (scanEnd > 0) {
      const chunkStart = Math.max(0, scanEnd - chunkSize);
      const slice = readSliceFromFd(fd, chunkStart, scanEnd - chunkStart);
      if (scanEnd === fileSize && slice.length > 0) lastFileByte = slice[slice.length - 1]!;
      for (let i = slice.length - 1; i >= 0; i--) {
        const b = slice[i]!;
        if (b !== 0x0a && b !== 0x0d && b !== 0x20 && b !== 0x09) {
          lastNonWsOffset = chunkStart + i;
          foundChunk = slice;
          foundChunkStart = chunkStart;
          break;
        }
      }
      if (lastNonWsOffset >= 0) break;
      scanEnd = chunkStart;
      chunkSize = Math.min(chunkSize * 4, 4 * 1024 * 1024);
    }
    if (lastNonWsOffset < 0) {
      fs.ftruncateSync(fd, 0);
      const after = fs.fstatSync(fd);
      return { repaired: true, finalSize: after.size, mtimeMs: after.mtimeMs };
    }
    const chunks: Buffer[] = [];
    let lineStart = 0;
    const relEnd = lastNonWsOffset - foundChunkStart;
    const prevNl = relEnd > 0 ? foundChunk!.lastIndexOf(0x0a, relEnd - 1) : -1;
    if (prevNl >= 0) {
      lineStart = foundChunkStart + prevNl + 1;
      chunks.push(foundChunk!.subarray(prevNl + 1, relEnd + 1));
    } else {
      chunks.push(foundChunk!.subarray(0, relEnd + 1));
      let cursor = foundChunkStart;
      let backChunkSize = Math.max(chunkSize * 4, 64 * 1024);
      while (cursor > 0) {
        const start = Math.max(0, cursor - backChunkSize);
        const slice = readSliceFromFd(fd, start, cursor - start);
        const nlIdx = slice.lastIndexOf(0x0a);
        if (nlIdx >= 0) {
          lineStart = start + nlIdx + 1;
          if (nlIdx + 1 < slice.length) chunks.push(slice.subarray(nlIdx + 1));
          break;
        }
        chunks.push(slice);
        cursor = start;
        backChunkSize = Math.min(backChunkSize * 4, 4 * 1024 * 1024);
      }
    }
    const lineBuf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks.reverse());
    let isTornSyntax = false;
    try {
      const parsed = JSON.parse(lineBuf.toString("utf8").trim());
      if (!parsed || typeof parsed !== "object") isTornSyntax = true;
    } catch (err) {
      isTornSyntax = true;
      console.warn(`[RoomStore] repairing torn trailing JSONL line in ${path.basename(filePath)}:`, err);
    }
    if (isTornSyntax) {
      fs.ftruncateSync(fd, lineStart);
      const after = fs.fstatSync(fd);
      return { repaired: true, finalSize: after.size, mtimeMs: after.mtimeMs };
    }
    if (lastFileByte !== 0x0a) {
      fs.writeSync(fd, Buffer.from("\n"), 0, 1, fileSize);
      const after = fs.fstatSync(fd);
      return { repaired: true, finalSize: after.size, mtimeMs: after.mtimeMs };
    }
    return { repaired: false, finalSize: fileSize, mtimeMs: st.mtimeMs };
  } finally {
    fs.closeSync(fd);
  }
}

function appendJsonlLinesDirect(filePath: string, lines: string[], realRoomsDir: string): { size: number; mtimeMs: number } {
  assertSafeRoomFile(filePath, realRoomsDir);
  if (!lines.length) {
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!st) { atomicWriteText(filePath, "", realRoomsDir); const c = fs.lstatSync(filePath); return { size: c.size, mtimeMs: c.mtimeMs }; }
    return { size: st.size, mtimeMs: st.mtimeMs };
  }
  const fd = fs.openSync(filePath, "a", 0o600);
  try {
    fs.writeFileSync(fd, lines.map((l) => `${l}\n`).join(""), "utf8");
    fs.chmodSync(filePath, 0o600);
    const st = fs.fstatSync(fd);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } finally {
    fs.closeSync(fd);
  }
}

function replayJsonlMessages(jsonlPath: string, realRoomsDir: string) {
  if (!assertSafeRoomFile(jsonlPath, realRoomsDir)) {
    return { messages: [] as RoomMessage[], maxSeq: 0, revealedRoundIds: new Set<string>(), hadTornTail: false, endedWithNewline: true };
  }
  const raw = fs.readFileSync(jsonlPath, "utf8");
  const messages: RoomMessage[] = [];
  const idxById = new Map<string, number>();
  let maxSeq = 0;
  const revealedRoundIds = new Set<string>();
  let hadTornTail = false;
  const endedWithNewline = raw.length === 0 || raw.endsWith("\n");
  const rawLines = raw.split(/\r?\n/);
  let lastNonEmptyIdx = -1;
  for (let i = rawLines.length - 1; i >= 0; i--) {
    if (rawLines[i].trim().length > 0) { lastNonEmptyIdx = i; break; }
  }
  for (let i = 0; i <= lastNonEmptyIdx; i++) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    let ev: RoomJsonlEvent;
    try {
      ev = RoomJsonlEventSchema.parse(JSON.parse(trimmed));
    } catch (err) {
      if (i === lastNonEmptyIdx && (err instanceof SyntaxError || !raw.endsWith("\n"))) {
        hadTornTail = true;
        console.warn(`[RoomStore] ignoring torn trailing JSONL line in ${path.basename(jsonlPath)}:`, err);
        break;
      }
      throw err;
    }
    maxSeq = Math.max(maxSeq, ev.seq);
    if (ev.op === "reveal" && ev.roundId) revealedRoundIds.add(ev.roundId);
    for (const rawMsg of ev.messages ?? (ev.message ? [ev.message] : [])) {
      const msg: RoomMessage = rawMsg.seq !== undefined ? rawMsg : { ...rawMsg, seq: ev.seq };
      maxSeq = Math.max(maxSeq, msg.seq ?? 0);
      const existingIdx = idxById.get(msg.messageId);
      if (existingIdx !== undefined) messages[existingIdx] = msg;
      else { idxById.set(msg.messageId, messages.length); messages.push(msg); }
    }
  }
  return { messages, maxSeq, revealedRoundIds, hadTornTail, endedWithNewline };
}

function metaAndMessagesToRoom(meta: RoomMetaFile, messages: RoomMessage[]): DiscussionRoom {
  return DiscussionRoomSchema.parse({
    ...pickRoomCommonFields(meta),
    lastSeq: meta.lastSeq,
    ...(meta.unrevealedRoundIds?.length ? { unrevealedRoundIds: meta.unrevealedRoundIds } : {}),
    ...(meta.draft ? { draft: meta.draft } : {}),
    ...(meta.approvals?.length ? { approvals: meta.approvals } : {}),
    ...(meta.exports?.length ? { exports: meta.exports } : {}),
    ...(meta.roomMemoryUpdatedAt !== undefined ? { roomMemoryUpdatedAt: meta.roomMemoryUpdatedAt } : {}),
    messages,
  });
}

function legacyRoomToMeta(room: DiscussionRoom): { meta: RoomMetaFile; sequencedMessages: RoomMessage[] } {
  let nextSeq = 0;
  const sequencedMessages = room.messages.map((m) => {
    if (m.seq !== undefined && m.seq > nextSeq) { nextSeq = m.seq; return m; }
    return { ...m, seq: ++nextSeq };
  });
  const lastSeq = Math.max(room.lastSeq ?? 0, nextSeq);
  const meta: RoomMetaFile = {
    version: 1,
    ...pickRoomCommonFields(room),
    messageCount: sequencedMessages.length,
    lastSeq, lastSettledSeq: lastSeq, lastDistilledSeq: 0,
    unrevealedRoundIds: room.unrevealedRoundIds ?? [], stagedBlindAnswers: {}, subchannels: {}, approvals: room.approvals ?? [],
    ...(room.draft ? { draft: room.draft } : {}),
    ...(room.exports?.length ? { exports: room.exports } : {}),
    ...(room.roomMemoryUpdatedAt !== undefined ? { roomMemoryUpdatedAt: room.roomMemoryUpdatedAt } : {}),
  };
  return { meta, sequencedMessages };
}

interface RoomJsonlCacheEntry {
  jsonlSize: number;
  jsonlMtimeMs: number;
  messages: RoomMessage[];
  maxSeq: number;
  revealedRoundIds: Set<string>;
  trustedTail: boolean;
}

export class RoomStore {
  readonly dataDir: string;
  readonly modulesDir: string;
  readonly roomsDir: string;
  readonly indexFile: string;
  readonly maxRooms: number;
  private readonly writeChainByRoom = new Map<string, Promise<void>>();
  private readonly jsonlCache = new Map<string, RoomJsonlCacheEntry>();

  constructor(dataDir: string, options: RoomStoreOptions = {}) {
    this.dataDir = path.resolve(dataDir);
    this.modulesDir = path.join(this.dataDir, "modules");
    this.roomsDir = path.join(this.modulesDir, "rooms");
    this.indexFile = path.join(this.roomsDir, "index.json");
    this.maxRooms = Math.max(1, options.maxRooms ?? ROOM_MAX_COUNT);
  }

  private assertSafeDirs(create = false): string | undefined {
    const checkAll = () => {
      assertSafeDir(this.dataDir);
      assertSafeDir(this.modulesDir);
      assertSafeDir(this.roomsDir);
    };
    checkAll();
    if (create) {
      fs.mkdirSync(this.roomsDir, { recursive: true, mode: 0o700 });
      checkAll();
    }
    if (!fs.lstatSync(this.roomsDir, { throwIfNoEntry: false })) return undefined;
    const realData = fs.realpathSync(this.dataDir);
    const realModules = fs.realpathSync(this.modulesDir);
    const realRooms = fs.realpathSync(this.roomsDir);
    if (realModules !== path.join(realData, "modules") || realRooms !== path.join(realModules, "rooms")) {
      throw httpError(403, "讨论组根目录存在软链接逃逸");
    }
    return realRooms;
  }

  private roomPaths(roomId: string) {
    const safeId = assertSafeRoomId(roomId);
    const check = (name: string) => {
      const resolved = path.resolve(this.roomsDir, name);
      if (!resolved.startsWith(this.roomsDir + path.sep)) throw httpError(400, "讨论组路径越界");
      return resolved;
    };
    return {
      safeId,
      metaFile: check(`room-${safeId}.meta.json`),
      jsonlFile: check(`room-${safeId}.jsonl`),
      memoryFile: check(`room-${safeId}.memory.md`),
      legacyFile: check(`room-${safeId}.json`),
    };
  }

  private boundIndexEntries(rooms: DiscussionRoomSummary[]): DiscussionRoomSummary[] {
    const sorted = [...rooms].sort((a, b) => Number(a.archived) - Number(b.archived) || b.updatedAt.localeCompare(a.updatedAt));
    if (sorted.length <= this.maxRooms) return sorted;
    console.warn(`[RoomStore] 讨论组数量(${sorted.length})超出 ${this.maxRooms} 索引上限，保留最近 ${this.maxRooms} 条（磁盘旧文件均完整保留）`);
    return sorted.slice(0, this.maxRooms);
  }

  private countRoomIdsOnDisk(realRooms?: string): number {
    if (!realRooms) return 0;
    const ids = new Set<string>();
    for (const name of fs.readdirSync(this.roomsDir)) {
      const m = /^room-(.+)\.meta\.json$/.exec(name) ?? (!name.endsWith(".meta.json") ? /^room-(.+)\.json$/.exec(name) : null);
      if (m) ids.add(m[1]);
    }
    return ids.size;
  }

  private assertRoomCapacity(): void {
    const realRooms = this.assertSafeDirs();
    if (this.readIndexEntries(false).length >= this.maxRooms || this.countRoomIdsOnDisk(realRooms) >= this.maxRooms) {
      throw httpError(400, `讨论组数量已达 ${this.maxRooms} 个上限，请先清理或删除不需要的讨论组`);
    }
  }

  private readIndexEntries(persistOnRebuild = false): DiscussionRoomSummary[] {
    const realRooms = this.assertSafeDirs();
    if (!realRooms) return [];
    if (!assertSafeRoomFile(this.indexFile, realRooms)) return this.rebuildIndexFromDisk(realRooms, persistOnRebuild);
    try {
      return this.boundIndexEntries(RoomIndexFileSchema.parse(JSON.parse(fs.readFileSync(this.indexFile, "utf8"))).rooms);
    } catch (err) {
      console.warn("讨论组索引文件损坏，正在从磁盘重建", err);
      return this.rebuildIndexFromDisk(realRooms, persistOnRebuild);
    }
  }

  private rebuildIndexFromDisk(existingRealRooms?: string, persist = false): DiscussionRoomSummary[] {
    const realRooms = existingRealRooms ?? this.assertSafeDirs();
    if (!realRooms) return [];
    const byId = new Map<string, DiscussionRoomSummary>();
    const entries = fs.readdirSync(this.roomsDir);
    for (const name of entries) {
      if (!/^room-(.+)\.meta\.json$/.test(name)) continue;
      const filePath = path.join(this.roomsDir, name);
      assertSafeRoomFile(filePath, realRooms);
      try { const meta = RoomMetaFileSchema.parse(JSON.parse(fs.readFileSync(filePath, "utf8"))); byId.set(meta.roomId, toSummary(meta)); }
      catch (err) { console.warn(`跳过损坏的讨论组元数据文件 ${name}`, err); }
    }
    for (const name of entries) {
      if (name.endsWith(".meta.json") || !/^room-(.+)\.json$/.test(name)) continue;
      const filePath = path.join(this.roomsDir, name);
      assertSafeRoomFile(filePath, realRooms);
      try { const legacy = DiscussionRoomSchema.parse(JSON.parse(fs.readFileSync(filePath, "utf8"))); if (!byId.has(legacy.roomId)) byId.set(legacy.roomId, toSummary(legacy)); }
      catch (err) { console.warn(`跳过损坏的旧版讨论组文件 ${name}`, err); }
    }
    const bounded = this.boundIndexEntries([...byId.values()]);
    if (persist && (bounded.length > 0 || assertSafeRoomFile(this.indexFile, realRooms))) atomicWriteJson(this.indexFile, { version: 1, rooms: bounded }, realRooms);
    return bounded;
  }

  private writeIndexEntries(rooms: DiscussionRoomSummary[], realRooms: string): void { atomicWriteJson(this.indexFile, { version: 1, rooms: this.boundIndexEntries(rooms) }, realRooms); }
  private upsertIndexSummary(summary: DiscussionRoomSummary, realRooms: string): void { this.writeIndexEntries([...this.readIndexEntries().filter((r) => r.roomId !== summary.roomId), summary], realRooms); }
  private setJsonlCache(safeId: string, jsonlSize: number, jsonlMtimeMs: number, messages: RoomMessage[], maxSeq: number, revealedRoundIds: Set<string>, trustedTail = true): void {
    this.jsonlCache.set(safeId, { jsonlSize, jsonlMtimeMs, messages, maxSeq, revealedRoundIds, trustedTail });
  }

  private materializeLegacy(roomId: string, meta: RoomMetaFile, messages: RoomMessage[], realRooms: string): RoomMetaFile {
    const paths = this.roomPaths(roomId);
    const content = messages.length
      ? `${JSON.stringify({ seq: meta.lastSeq, op: "append", messages, at: meta.updatedAt } satisfies RoomJsonlEvent)}\n`
      : "";
    atomicWriteText(paths.jsonlFile, content, realRooms);
    const st = fs.lstatSync(paths.jsonlFile);
    const metaWithSize: RoomMetaFile = { ...meta, jsonlSize: st.size };
    atomicWriteJson(paths.metaFile, metaWithSize, realRooms);
    this.setJsonlCache(paths.safeId, st.size, st.mtimeMs, messages, metaWithSize.lastSeq, new Set(), true);
    return metaWithSize;
  }

  private readMetaRawFromDisk(roomId: string): { meta: RoomMetaFile; messages?: RoomMessage[]; isLegacy: boolean; realRooms: string } {
    const realRooms = this.assertSafeDirs();
    const paths = this.roomPaths(roomId);
    if (!realRooms) throw httpError(404, "讨论组不存在");
    if (assertSafeRoomFile(paths.metaFile, realRooms)) {
      return { meta: RoomMetaFileSchema.parse(JSON.parse(fs.readFileSync(paths.metaFile, "utf8"))), isLegacy: false, realRooms };
    }
    if (assertSafeRoomFile(paths.legacyFile, realRooms)) {
      const { meta, sequencedMessages } = legacyRoomToMeta(DiscussionRoomSchema.parse(JSON.parse(fs.readFileSync(paths.legacyFile, "utf8"))));
      return { meta, messages: sequencedMessages, isLegacy: true, realRooms };
    }
    throw httpError(404, "讨论组不存在");
  }

  private getOrReplayJsonlReadOnly(safeId: string, jsonlFile: string, realRooms: string) {
    const st = assertSafeRoomFile(jsonlFile, realRooms);
    const actualSize = st?.size ?? 0;
    const actualMtimeMs = st?.mtimeMs ?? 0;
    const cached = this.jsonlCache.get(safeId);
    if (cached && cached.jsonlSize === actualSize && cached.jsonlMtimeMs === actualMtimeMs) {
      return { replayed: cached, actualSize, tailClean: cached.trustedTail };
    }
    const replayed = replayJsonlMessages(jsonlFile, realRooms);
    const tailClean = !replayed.hadTornTail && (actualSize === 0 || replayed.endedWithNewline);
    if (st) {
      this.setJsonlCache(safeId, actualSize, actualMtimeMs, replayed.messages, replayed.maxSeq, replayed.revealedRoundIds, tailClean);
    }
    return { replayed, actualSize, tailClean };
  }

  private readMetaOnly(roomId: string): { meta: RoomMetaFile; messages?: RoomMessage[]; isLegacy: boolean; realRooms: string } {
    const loaded = this.readMetaRawFromDisk(roomId);
    if (loaded.isLegacy) return loaded;
    const paths = this.roomPaths(roomId);
    const st = assertSafeRoomFile(paths.jsonlFile, loaded.realRooms);
    const actualSize = st?.size ?? 0;
    const sizeMismatch = loaded.meta.jsonlSize !== undefined ? loaded.meta.jsonlSize !== actualSize : actualSize > 0;
    if (actualSize > 0 && (sizeMismatch || loaded.meta.unrevealedRoundIds.length > 0)) {
      const { replayed } = this.getOrReplayJsonlReadOnly(paths.safeId, paths.jsonlFile, loaded.realRooms);
      return { ...loaded, meta: this.reconcileMetaWithReplay(loaded.meta, replayed) };
    }
    return loaded;
  }

  private ensureMaterializedMetaOnly(roomId: string): { meta: RoomMetaFile; realRooms: string } {
    const realRooms = this.assertSafeDirs(true)!;
    const loaded = this.readMetaOnly(roomId);
    if (!loaded.isLegacy) return { meta: loaded.meta, realRooms };
    return { meta: this.materializeLegacy(roomId, loaded.meta, loaded.messages ?? [], realRooms), realRooms };
  }

  private reconcileMetaWithReplay(
    meta: RoomMetaFile,
    replayed: { messages: RoomMessage[]; maxSeq: number; revealedRoundIds: Set<string> },
    jsonlSize?: number,
  ): RoomMetaFile {
    const lastSeq = Math.max(meta.lastSeq, replayed.maxSeq);
    const unrevealedRoundIds = meta.unrevealedRoundIds.filter((rid) => !replayed.revealedRoundIds.has(rid));
    let nextStaged = meta.stagedBlindAnswers;
    let stagedChanged = false;
    for (const rid of replayed.revealedRoundIds) {
      if (rid in nextStaged) {
        if (!stagedChanged) { nextStaged = { ...nextStaged }; stagedChanged = true; }
        delete nextStaged[rid];
      }
    }
    if (
      lastSeq === meta.lastSeq && replayed.messages.length === meta.messageCount &&
      unrevealedRoundIds.length === meta.unrevealedRoundIds.length && !stagedChanged &&
      (jsonlSize === undefined || meta.jsonlSize === jsonlSize)
    ) return meta;
    return {
      ...meta, lastSeq, messageCount: replayed.messages.length, unrevealedRoundIds, stagedBlindAnswers: nextStaged,
      ...(jsonlSize !== undefined ? { jsonlSize } : {}),
    };
  }

  private readMetaAndMessagesReadOnly(roomId: string) {
    const loaded = this.readMetaRawFromDisk(roomId);
    if (loaded.isLegacy) return { meta: loaded.meta, messages: loaded.messages ?? [], isLegacy: true, realRooms: loaded.realRooms };
    const paths = this.roomPaths(roomId);
    const { replayed } = this.getOrReplayJsonlReadOnly(paths.safeId, paths.jsonlFile, loaded.realRooms);
    return { meta: this.reconcileMetaWithReplay(loaded.meta, replayed), messages: [...replayed.messages], isLegacy: false, realRooms: loaded.realRooms };
  }

  async healStaleRevealMetaAtomic(roomId: string): Promise<string[]> {
    const probe = this.readMetaRawFromDisk(roomId);
    if (probe.isLegacy) return [];
    const candidateIds = [...new Set([...probe.meta.unrevealedRoundIds, ...Object.keys(probe.meta.stagedBlindAnswers)])];
    if (candidateIds.length === 0) return [];
    const paths = this.roomPaths(roomId);
    const pre = this.getOrReplayJsonlReadOnly(paths.safeId, paths.jsonlFile, probe.realRooms);
    if (!pre.tailClean || !candidateIds.some((rid) => pre.replayed.revealedRoundIds.has(rid))) return [];
    return this.withRoomWriteLock(roomId, () => {
      const fresh = this.readMetaRawFromDisk(roomId);
      if (fresh.isLegacy) return [];
      const { replayed, actualSize, tailClean } = this.getOrReplayJsonlReadOnly(paths.safeId, paths.jsonlFile, fresh.realRooms);
      if (!tailClean) return [];
      const staleIds = [...new Set([...fresh.meta.unrevealedRoundIds, ...Object.keys(fresh.meta.stagedBlindAnswers)])]
        .filter((rid) => replayed.revealedRoundIds.has(rid));
      if (staleIds.length === 0) return [];
      const staleSet = new Set(staleIds);
      let maxRevealSeq = fresh.meta.lastSettledSeq;
      for (const m of replayed.messages) {
        if (staleSet.has(m.roundId) && (m.seq ?? 0) > maxRevealSeq) maxRevealSeq = m.seq ?? 0;
      }
      const synced = this.reconcileMetaWithReplay(fresh.meta, replayed, actualSize);
      const healedMeta: RoomMetaFile = {
        ...synced,
        lastSettledSeq: Math.max(synced.lastSettledSeq, maxRevealSeq),
        updatedAt: new Date().toISOString(),
      };
      this.persistMetaAndIndex(healedMeta, fresh.realRooms);
      return staleIds;
    });
  }

  private ensureMaterialized(roomId: string) {
    const realRooms = this.assertSafeDirs(true)!;
    const loaded = this.readMetaAndMessagesReadOnly(roomId);
    if (!loaded.isLegacy) return { meta: loaded.meta, messages: loaded.messages, realRooms };
    return { meta: this.materializeLegacy(roomId, loaded.meta, loaded.messages, realRooms), messages: loaded.messages, realRooms };
  }

  private prepareJsonlForWrite(safeId: string, jsonlFile: string, meta: RoomMetaFile, realRooms: string) {
    const jsonlStat = assertSafeRoomFile(jsonlFile, realRooms);
    if (!jsonlStat) {
      atomicWriteText(jsonlFile, "", realRooms);
      const created = fs.lstatSync(jsonlFile);
      return { meta: { ...meta, jsonlSize: 0 }, messages: [] as RoomMessage[], revealedRoundIds: new Set<string>(), preSize: 0, preMtimeMs: created.mtimeMs };
    }
    const cached = this.jsonlCache.get(safeId);
    const cacheMatches = Boolean(cached && cached.jsonlSize === jsonlStat.size && cached.jsonlMtimeMs === jsonlStat.mtimeMs);
    const metaSizeMatches = meta.jsonlSize !== undefined ? meta.jsonlSize === jsonlStat.size : jsonlStat.size === 0;
    const repairRes = repairTrailingJsonlTailIfNeeded(jsonlFile, realRooms, cacheMatches && Boolean(cached?.trustedTail) && metaSizeMatches);
    if (cacheMatches && metaSizeMatches && !repairRes.repaired) {
      return { meta, messages: cached!.messages, revealedRoundIds: cached!.revealedRoundIds, preSize: repairRes.finalSize, preMtimeMs: repairRes.mtimeMs };
    }
    const replayed = replayJsonlMessages(jsonlFile, realRooms);
    return {
      meta: this.reconcileMetaWithReplay(meta, replayed, repairRes.finalSize),
      messages: replayed.messages,
      revealedRoundIds: replayed.revealedRoundIds,
      preSize: repairRes.finalSize,
      preMtimeMs: repairRes.mtimeMs,
    };
  }

  private writeLegacyRollbackStub(meta: RoomMetaFile, realRooms: string): void {
    const legacyPath = this.roomPaths(meta.roomId).legacyFile;
    const compatMembers = meta.members.slice(0, 4).map((m) => ({
      memberId: m.memberId, label: m.label, entryId: m.entryId,
      ...(m.modelId ? { modelId: m.modelId } : {}), ...(m.effort ? { effort: m.effort } : {}),
      ...(m.botId ? { botId: m.botId } : {}), ...(m.roleHint ? { roleHint: m.roleHint } : {}),
      ...(m.enabled !== undefined ? { enabled: m.enabled } : {}),
    }));
    atomicWriteJson(legacyPath, {
      roomId: meta.roomId, title: meta.title, ...(meta.topic ? { topic: meta.topic } : {}),
      mode: meta.mode, members: compatMembers, archived: meta.archived, trimmedCount: meta.trimmedCount ?? 0,
      messages: [], createdAt: meta.createdAt, updatedAt: meta.updatedAt,
    }, realRooms);
  }

  private persistMetaAndIndex(meta: RoomMetaFile, realRooms: string, syncRollbackStub = false): void {
    const metaPath = this.roomPaths(meta.roomId).metaFile;
    let payload: Record<string, unknown> = meta as unknown as Record<string, unknown>;
    if (assertSafeRoomFile(metaPath, realRooms)) {
      try {
        const prevRaw = JSON.parse(fs.readFileSync(metaPath, "utf8")) as unknown;
        if (prevRaw && typeof prevRaw === "object" && !Array.isArray(prevRaw)) {
          const extra: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(prevRaw as Record<string, unknown>)) {
            if (!Object.hasOwn(RoomMetaFileSchema.shape, k)) extra[k] = v;
          }
          if (Object.keys(extra).length > 0) payload = { ...extra, ...meta };
        }
      } catch (err) {
        console.warn(`[RoomStore] skipping extra-field preservation for unreadable ${path.basename(metaPath)}:`, err);
      }
    }
    atomicWriteJson(metaPath, payload, realRooms);
    if (syncRollbackStub) this.writeLegacyRollbackStub(meta, realRooms);
    this.upsertIndexSummary(toSummary(meta), realRooms);
  }

  list(includeArchived = false): DiscussionRoomSummary[] {
    return this.readIndexEntries()
      .filter((r) => includeArchived || !r.archived)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(roomId: string): DiscussionRoom {
    const { meta, messages } = this.readMetaAndMessagesReadOnly(roomId);
    return metaAndMessagesToRoom(meta, messages);
  }

  getMeta(roomId: string): RoomMetaFile {
    return this.readMetaOnly(roomId).meta;
  }

  getSubchannels(roomId: string): Record<string, RoomSubchannelBinding> {
    return { ...this.readMetaOnly(roomId).meta.subchannels };
  }

  getDraft(roomId: string): RoomDraftPayload {
    return this.readMetaOnly(roomId).meta.draft ?? {
      text: "", quotedRoundId: null, quotedRoundTargetMemberId: null, quotedMessageIds: [],
    };
  }

  getRoomMemory(roomId: string): string | null {
    const realRooms = this.assertSafeDirs();
    const paths = this.roomPaths(roomId);
    if (!realRooms || !assertSafeRoomFile(paths.memoryFile, realRooms)) return null;
    return fs.readFileSync(paths.memoryFile, "utf8");
  }

  getSnapshotForTrash(roomId: string): unknown {
    const { meta, messages } = this.readMetaAndMessagesReadOnly(roomId);
    const room = metaAndMessagesToRoom(meta, messages);
    const roomMemory = this.getRoomMemory(roomId);
    return {
      ...room, subchannels: meta.subchannels, stagedBlindAnswers: meta.stagedBlindAnswers,
      lastSettledSeq: meta.lastSettledSeq, lastDistilledSeq: meta.lastDistilledSeq,
      ...(roomMemory !== null ? { roomMemory } : {}),
    };
  }

  create(input: CreateRoomRequest): DiscussionRoom {
    const parsed = CreateRoomRequestSchema.parse(input);
    this.assertRoomCapacity();
    const realRooms = this.assertSafeDirs(true)!;
    const now = new Date().toISOString();
    const roomId = randomUUID();
    const meta: RoomMetaFile = {
      version: 1, roomId, title: parsed.title, mode: parsed.mode, members: normalizeMembers(parsed.members),
      ...(parsed.topic?.trim() ? { topic: parsed.topic.trim() } : {}),
      ...(parsed.evalMode !== undefined ? { evalMode: parsed.evalMode } : {}),
      stewardEnabled: parsed.stewardEnabled ?? false,
      ...(parsed.stewardMemberId !== undefined ? { stewardMemberId: parsed.stewardMemberId } : {}),
      ...(parsed.targetProjectId !== undefined ? { targetProjectId: parsed.targetProjectId } : {}),
      archived: false, trimmedCount: 0, messageCount: 0, jsonlSize: 0, lastSeq: 0, lastSettledSeq: 0, lastDistilledSeq: 0,
      unrevealedRoundIds: [], stagedBlindAnswers: {}, subchannels: {}, approvals: [], createdAt: now, updatedAt: now,
    };
    const paths = this.roomPaths(roomId);
    atomicWriteText(paths.jsonlFile, "", realRooms);
    const st = fs.lstatSync(paths.jsonlFile);
    this.setJsonlCache(paths.safeId, st.size, st.mtimeMs, [], 0, new Set(), true);
    this.persistMetaAndIndex(meta, realRooms, true);
    return metaAndMessagesToRoom(meta, []);
  }

  restoreRoomFromSnapshot(snapshot: unknown): DiscussionRoom {
    const parsed = DiscussionRoomSchema.safeParse(snapshot);
    if (!parsed.success) throw httpError(400, "无效的讨论组快照数据");
    const realRooms = this.assertSafeDirs(true)!;
    const paths = this.roomPaths(parsed.data.roomId);
    if (assertSafeRoomFile(paths.metaFile, realRooms) || assertSafeRoomFile(paths.legacyFile, realRooms)) {
      throw httpError(409, "讨论组已存在，无法重复恢复");
    }
    this.assertRoomCapacity();
    const extra = z.object({
      subchannels: z.record(z.string(), RoomSubchannelBindingSchema).optional(),
      stagedBlindAnswers: z.record(z.string(), z.array(RoomMessageSchema)).optional(),
      lastSettledSeq: z.number().int().nonnegative().optional(),
      lastDistilledSeq: z.number().int().nonnegative().optional(),
      roomMemory: z.string().nullable().optional(),
    }).safeParse(snapshot);
    const { meta: baseMeta, sequencedMessages } = legacyRoomToMeta(parsed.data);
    const jsonlContent = sequencedMessages.length
      ? `${JSON.stringify({ seq: baseMeta.lastSeq, op: "append", messages: sequencedMessages, at: baseMeta.updatedAt } satisfies RoomJsonlEvent)}\n`
      : "";
    atomicWriteText(paths.jsonlFile, jsonlContent, realRooms);
    const st = fs.lstatSync(paths.jsonlFile);
    const meta: RoomMetaFile = {
      ...baseMeta,
      jsonlSize: st.size,
      ...(extra.success && extra.data.subchannels ? { subchannels: extra.data.subchannels } : {}),
      ...(extra.success && extra.data.stagedBlindAnswers ? { stagedBlindAnswers: extra.data.stagedBlindAnswers } : {}),
      ...(extra.success && extra.data.lastSettledSeq !== undefined ? { lastSettledSeq: extra.data.lastSettledSeq } : {}),
      ...(extra.success && extra.data.lastDistilledSeq !== undefined ? { lastDistilledSeq: extra.data.lastDistilledSeq } : {}),
    };
    if (extra.success && typeof extra.data.roomMemory === "string") {
      atomicWriteText(paths.memoryFile, extra.data.roomMemory, realRooms);
    }
    this.setJsonlCache(paths.safeId, st.size, st.mtimeMs, sequencedMessages, meta.lastSeq, new Set(), true);
    this.persistMetaAndIndex(meta, realRooms, true);
    return metaAndMessagesToRoom(meta, sequencedMessages);
  }

  update(roomId: string, patch: UpdateRoomRequest): DiscussionRoom {
    const parsed = UpdateRoomRequestSchema.parse(patch);
    const { meta, messages, realRooms } = this.ensureMaterialized(roomId);
    const nextTopic = parsed.topic === null ? undefined : parsed.topic !== undefined ? parsed.topic.trim() || undefined : meta.topic;
    const nowIso = new Date().toISOString();
    const nextMeta: RoomMetaFile = {
      ...meta,
      title: parsed.title !== undefined ? parsed.title : meta.title,
      ...(nextTopic !== undefined ? { topic: nextTopic } : { topic: undefined }),
      mode: parsed.mode !== undefined ? parsed.mode : meta.mode,
      ...(parsed.evalMode !== undefined ? { evalMode: parsed.evalMode } : {}),
      stewardEnabled: parsed.stewardEnabled !== undefined ? parsed.stewardEnabled : (meta.stewardEnabled ?? false),
      ...(parsed.stewardMemberId !== undefined ? { stewardMemberId: parsed.stewardMemberId } : {}),
      ...(parsed.targetProjectId !== undefined ? { targetProjectId: parsed.targetProjectId } : {}),
      members: parsed.members !== undefined ? normalizeMembers(parsed.members, meta.members, messages, nowIso) : meta.members,
      archived: parsed.archived !== undefined ? parsed.archived : meta.archived,
      updatedAt: nowIso,
    };
    this.persistMetaAndIndex(nextMeta, realRooms, !assertSafeRoomFile(this.roomPaths(roomId).legacyFile, realRooms));
    return metaAndMessagesToRoom(nextMeta, messages);
  }

  archive(roomId: string, archived = true): DiscussionRoom {
    return this.update(roomId, { archived });
  }

  hasIntactRoom(roomId: string): boolean {
    try {
      this.get(roomId);
      return true;
    } catch (err) {
      const status = (err as { statusCode?: number; status?: number })?.statusCode ?? (err as { status?: number })?.status;
      if (status !== 404) console.warn(`[RoomStore] hasIntactRoom(${roomId}) failed:`, err);
      return false;
    }
  }

  delete(roomId: string): void {
    const realRooms = this.assertSafeDirs();
    const paths = this.roomPaths(roomId);
    if (!realRooms) throw httpError(404, "讨论组不存在");
    const hasMeta = Boolean(assertSafeRoomFile(paths.metaFile, realRooms));
    const hasLegacy = Boolean(assertSafeRoomFile(paths.legacyFile, realRooms));
    if (!hasMeta && !hasLegacy) throw httpError(404, "讨论组不存在");
    const prev = this.readIndexEntries(false);
    this.writeIndexEntries(prev.filter((r) => r.roomId !== roomId), realRooms);
    try {
      if (hasMeta) fs.unlinkSync(paths.metaFile);
      if (assertSafeRoomFile(paths.jsonlFile, realRooms)) fs.unlinkSync(paths.jsonlFile);
      if (assertSafeRoomFile(paths.memoryFile, realRooms)) fs.unlinkSync(paths.memoryFile);
      if (hasLegacy) fs.unlinkSync(paths.legacyFile);
      this.jsonlCache.delete(paths.safeId);
    } catch (error) {
      try { this.writeIndexEntries(prev, realRooms); } catch (restoreErr) { console.warn("[RoomStore] 删除回滚索引失败:", restoreErr); }
      throw error;
    }
  }

  toSummary(room: DiscussionRoom): DiscussionRoomSummary {
    return toSummary(room);
  }

  async withRoomWriteLock<T>(roomId: string, fn: () => Promise<T> | T): Promise<T> {
    const safeId = assertSafeRoomId(roomId);
    const prev = this.writeChainByRoom.get(safeId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = prev.then(() => gate);
    this.writeChainByRoom.set(safeId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.writeChainByRoom.get(safeId) === tail) this.writeChainByRoom.delete(safeId);
    }
  }

  async appendMessagesAtomic(roomId: string, msgs: RoomMessage[], opts?: { unrevealedRoundId?: string }) {
    return this.withRoomWriteLock(roomId, () => this.appendMessages(roomId, msgs, opts));
  }

  appendMessages(roomId: string, msgs: RoomMessage[], opts?: { unrevealedRoundId?: string }) {
    const { meta: baseMeta, realRooms } = this.ensureMaterializedMetaOnly(roomId);
    const paths = this.roomPaths(roomId);
    const prep = this.prepareJsonlForWrite(paths.safeId, paths.jsonlFile, baseMeta, realRooms);
    const now = new Date().toISOString();
    let lastSeq = prep.meta.lastSeq;
    const appended = msgs.map((m) => RoomMessageSchema.parse({ ...m, seq: ++lastSeq }));
    const unrevealed = new Set(prep.meta.unrevealedRoundIds);
    if (opts?.unrevealedRoundId) unrevealed.add(opts.unrevealedRoundId);
    let finalSize = prep.preSize;
    let finalMtimeMs = prep.preMtimeMs;
    if (appended.length > 0) {
      const stat = appendJsonlLinesDirect(
        paths.jsonlFile,
        [JSON.stringify({ seq: lastSeq, op: "append", messages: appended, at: now } satisfies RoomJsonlEvent)],
        realRooms,
      );
      finalSize = stat.size;
      finalMtimeMs = stat.mtimeMs;
    }
    const nextMessages = [...prep.messages, ...appended];
    const nextUnrevealed = [...unrevealed];
    const allSettled = appended.every((m) => !unrevealed.has(m.roundId));
    const nextMeta: RoomMetaFile = {
      ...prep.meta,
      jsonlSize: finalSize,
      lastSeq,
      lastSettledSeq: nextUnrevealed.length === 0 || allSettled ? Math.max(prep.meta.lastSettledSeq, lastSeq) : prep.meta.lastSettledSeq,
      messageCount: nextMessages.length,
      unrevealedRoundIds: nextUnrevealed,
      updatedAt: now,
    };
    this.setJsonlCache(paths.safeId, finalSize, finalMtimeMs, nextMessages, lastSeq, prep.revealedRoundIds, true);
    this.persistMetaAndIndex(nextMeta, realRooms);
    return { room: metaAndMessagesToRoom(nextMeta, nextMessages), appended };
  }

  async appendEventsAtomic(
    roomId: string,
    events: Array<{ op: "append" | "update" | "reveal"; messages?: RoomMessage[]; message?: RoomMessage; roundId?: string }>,
  ): Promise<DiscussionRoom> {
    return this.withRoomWriteLock(roomId, () => {
      const { meta: baseMeta, realRooms } = this.ensureMaterializedMetaOnly(roomId);
      const paths = this.roomPaths(roomId);
      const prep = this.prepareJsonlForWrite(paths.safeId, paths.jsonlFile, baseMeta, realRooms);
      const now = new Date().toISOString();
      let lastSeq = prep.meta.lastSeq;
      const nextMessages = [...prep.messages];
      const idxById = new Map(nextMessages.map((m, idx) => [m.messageId, idx]));
      const unrevealed = new Set(prep.meta.unrevealedRoundIds);
      const revealedRoundIds = new Set(prep.revealedRoundIds);
      const jsonlLines: string[] = [];

      for (const rawEv of events) {
        const items = rawEv.messages ?? (rawEv.message ? [rawEv.message] : []);
        const sequenced = items.map((m) => RoomMessageSchema.parse({ ...m, seq: ++lastSeq }));
        if (rawEv.op === "reveal" && rawEv.roundId) {
          unrevealed.delete(rawEv.roundId);
          revealedRoundIds.add(rawEv.roundId);
        }
        for (const msg of sequenced) {
          const idx = idxById.get(msg.messageId);
          if (idx !== undefined) nextMessages[idx] = msg;
          else { idxById.set(msg.messageId, nextMessages.length); nextMessages.push(msg); }
        }
        jsonlLines.push(JSON.stringify({ seq: lastSeq, op: rawEv.op, ...(sequenced.length ? { messages: sequenced } : {}), ...(rawEv.roundId ? { roundId: rawEv.roundId } : {}), at: now } satisfies RoomJsonlEvent));
      }

      const stat = appendJsonlLinesDirect(paths.jsonlFile, jsonlLines, realRooms);
      const nextUnrevealed = [...unrevealed];
      const nextMeta: RoomMetaFile = {
        ...prep.meta,
        jsonlSize: stat.size,
        lastSeq,
        lastSettledSeq: nextUnrevealed.length === 0 ? Math.max(prep.meta.lastSettledSeq, lastSeq) : prep.meta.lastSettledSeq,
        messageCount: nextMessages.length,
        unrevealedRoundIds: nextUnrevealed,
        updatedAt: now,
      };
      this.setJsonlCache(paths.safeId, stat.size, stat.mtimeMs, nextMessages, lastSeq, revealedRoundIds, true);
      this.persistMetaAndIndex(nextMeta, realRooms);
      return metaAndMessagesToRoom(nextMeta, nextMessages);
    });
  }

  async updateMessageAtomic(roomId: string, message: RoomMessage) {
    return this.withRoomWriteLock(roomId, () => {
      const { meta: baseMeta, realRooms } = this.ensureMaterializedMetaOnly(roomId);
      const paths = this.roomPaths(roomId);
      const prep = this.prepareJsonlForWrite(paths.safeId, paths.jsonlFile, baseMeta, realRooms);
      const now = new Date().toISOString();
      const lastSeq = prep.meta.lastSeq + 1;
      const updatedMsg = RoomMessageSchema.parse({ ...message, seq: lastSeq, updatedAt: now });
      const idx = prep.messages.findIndex((m) => m.messageId === updatedMsg.messageId);
      const nextMessages = [...prep.messages];
      if (idx >= 0) nextMessages[idx] = updatedMsg;
      else nextMessages.push(updatedMsg);

      const stat = appendJsonlLinesDirect(
        paths.jsonlFile,
        [JSON.stringify({ seq: lastSeq, op: "update", message: updatedMsg, at: now } satisfies RoomJsonlEvent)],
        realRooms,
      );
      const nextMeta: RoomMetaFile = {
        ...prep.meta,
        jsonlSize: stat.size,
        lastSeq,
        lastSettledSeq: !prep.meta.unrevealedRoundIds.includes(updatedMsg.roundId) ? Math.max(prep.meta.lastSettledSeq, lastSeq) : prep.meta.lastSettledSeq,
        messageCount: nextMessages.length,
        updatedAt: now,
      };
      this.setJsonlCache(paths.safeId, stat.size, stat.mtimeMs, nextMessages, lastSeq, prep.revealedRoundIds, true);
      this.persistMetaAndIndex(nextMeta, realRooms);
      return { room: metaAndMessagesToRoom(nextMeta, nextMessages), message: updatedMsg };
    });
  }

  async stageBlindAnswerAtomic(roomId: string, roundId: string, message: RoomMessage): Promise<RoomMetaFile> {
    return this.withRoomWriteLock(roomId, () => {
      const { meta, realRooms } = this.ensureMaterializedMetaOnly(roomId);
      const validMsg = RoomMessageSchema.parse(message);
      const unrevealed = new Set(meta.unrevealedRoundIds);
      unrevealed.add(roundId);
      const prevRoundStaged = meta.stagedBlindAnswers[roundId] ?? [];
      const existingIdx = prevRoundStaged.findIndex((m) => m.messageId === validMsg.messageId);
      const nextRoundStaged = [...prevRoundStaged];
      if (existingIdx >= 0) nextRoundStaged[existingIdx] = validMsg;
      else nextRoundStaged.push(validMsg);
      const nextMeta: RoomMetaFile = {
        ...meta,
        unrevealedRoundIds: [...unrevealed],
        stagedBlindAnswers: { ...meta.stagedBlindAnswers, [roundId]: nextRoundStaged },
        updatedAt: new Date().toISOString(),
      };
      this.persistMetaAndIndex(nextMeta, realRooms);
      return nextMeta;
    });
  }

  async revealBlindRoundAtomic(roomId: string, roundId: string, revealMessage: RoomMessage) {
    return this.withRoomWriteLock(roomId, () => {
      const { meta: baseMeta, realRooms } = this.ensureMaterializedMetaOnly(roomId);
      const paths = this.roomPaths(roomId);
      const prep = this.prepareJsonlForWrite(paths.safeId, paths.jsonlFile, baseMeta, realRooms);
      if (prep.revealedRoundIds.has(roundId)) {
        const existingReveal = prep.messages.findLast((m) => m.roundId === roundId && m.kind === "blind_reveal") ?? revealMessage;
        const existingRevealed = prep.messages.filter((m) => m.roundId === roundId && m.kind === "blind_answer");
        this.setJsonlCache(paths.safeId, prep.preSize, prep.preMtimeMs, prep.messages, prep.meta.lastSeq, prep.revealedRoundIds, true);
        this.persistMetaAndIndex(prep.meta, realRooms);
        return { room: metaAndMessagesToRoom(prep.meta, prep.messages), revealed: existingRevealed, revealMessage: existingReveal };
      }
      const now = new Date().toISOString();
      let lastSeq = prep.meta.lastSeq;
      const revealed = (prep.meta.stagedBlindAnswers[roundId] ?? []).map((m) => RoomMessageSchema.parse({ ...m, seq: ++lastSeq }));
      const finalRevealMsg = RoomMessageSchema.parse({
        ...revealMessage, kind: "blind_reveal", roundId, revealedMessageIds: revealed.map((m) => m.messageId), seq: ++lastSeq,
      });
      const allNew = [...revealed, finalRevealMsg];
      const stat = appendJsonlLinesDirect(
        paths.jsonlFile,
        [JSON.stringify({ seq: lastSeq, op: "reveal", roundId, messages: allNew, at: now } satisfies RoomJsonlEvent)],
        realRooms,
      );
      const nextStaged = { ...prep.meta.stagedBlindAnswers };
      delete nextStaged[roundId];
      const nextMessages = [...prep.messages, ...allNew];
      const nextRevealedRoundIds = new Set(prep.revealedRoundIds);
      nextRevealedRoundIds.add(roundId);
      const nextMeta: RoomMetaFile = {
        ...prep.meta,
        jsonlSize: stat.size,
        lastSeq,
        lastSettledSeq: Math.max(prep.meta.lastSettledSeq, lastSeq),
        messageCount: nextMessages.length,
        unrevealedRoundIds: prep.meta.unrevealedRoundIds.filter((id) => id !== roundId),
        stagedBlindAnswers: nextStaged,
        updatedAt: now,
      };
      this.setJsonlCache(paths.safeId, stat.size, stat.mtimeMs, nextMessages, lastSeq, nextRevealedRoundIds, true);
      this.persistMetaAndIndex(nextMeta, realRooms);
      return { room: metaAndMessagesToRoom(nextMeta, nextMessages), revealed, revealMessage: finalRevealMsg };
    });
  }

  async upsertSubchannelBinding(roomId: string, binding: RoomSubchannelBinding): Promise<RoomSubchannelBinding> {
    const valid = RoomSubchannelBindingSchema.parse(binding);
    return this.withRoomWriteLock(roomId, () => {
      const { meta, realRooms } = this.ensureMaterializedMetaOnly(roomId);
      const nextMeta: RoomMetaFile = { ...meta, subchannels: { ...meta.subchannels, [valid.memberId]: valid } };
      atomicWriteJson(this.roomPaths(roomId).metaFile, nextMeta, realRooms);
      return valid;
    });
  }

  async removeSubchannelBinding(roomId: string, memberId: string): Promise<void> {
    await this.withRoomWriteLock(roomId, () => {
      const { meta, realRooms } = this.ensureMaterializedMetaOnly(roomId);
      if (!(memberId in meta.subchannels)) return;
      const nextSubchannels = { ...meta.subchannels };
      delete nextSubchannels[memberId];
      atomicWriteJson(this.roomPaths(roomId).metaFile, { ...meta, subchannels: nextSubchannels }, realRooms);
    });
  }

  async saveDraft(roomId: string, draft: RoomDraftPayload): Promise<RoomDraftPayload> {
    const incomingUpdatedAt = draft.updatedAt?.trim() ? draft.updatedAt : new Date().toISOString();
    const valid = RoomDraftPayloadSchema.parse({ ...draft, updatedAt: incomingUpdatedAt });
    return this.withRoomWriteLock(roomId, () => {
      const { meta, realRooms } = this.ensureMaterializedMetaOnly(roomId);
      const prevMs = meta.draft?.updatedAt ? Date.parse(meta.draft.updatedAt) : NaN;
      const nextMs = valid.updatedAt ? Date.parse(valid.updatedAt) : NaN;
      if (meta.draft && Number.isFinite(prevMs) && Number.isFinite(nextMs) && nextMs < prevMs) {
        return meta.draft;
      }
      atomicWriteJson(this.roomPaths(roomId).metaFile, { ...meta, draft: valid }, realRooms);
      return valid;
    });
  }

  upsertApprovalRecordUnlocked(roomId: string, record: RoomApprovalRecord): RoomMetaFile {
    const valid = RoomApprovalRecordSchema.parse(record);
    const { meta, realRooms } = this.ensureMaterializedMetaOnly(roomId);
    const prev = meta.approvals ?? [];
    const idx = prev.findIndex((a) => a.approvalId === valid.approvalId);
    const nextApprovals = idx >= 0 ? prev.map((a, i) => (i === idx ? valid : a)) : [...prev, valid];
    const nextMeta: RoomMetaFile = { ...meta, approvals: nextApprovals, updatedAt: new Date().toISOString() };
    this.persistMetaAndIndex(nextMeta, realRooms);
    return nextMeta;
  }

  upsertConclusionExportUnlocked(roomId: string, receipt: RoomConclusionExportReceipt): RoomMetaFile {
    const valid = RoomConclusionExportReceiptSchema.parse(receipt);
    const { meta, realRooms } = this.ensureMaterializedMetaOnly(roomId);
    const prev = meta.exports ?? [];
    const idx = prev.findIndex((e) => e.exportId === valid.exportId);
    const nextExports = idx >= 0 ? prev.map((e, i) => (i === idx ? valid : e)) : [...prev, valid];
    const nextMeta: RoomMetaFile = { ...meta, exports: nextExports, updatedAt: new Date().toISOString() };
    this.persistMetaAndIndex(nextMeta, realRooms);
    return nextMeta;
  }

  async recordConclusionExport(roomId: string, receipt: RoomConclusionExportReceipt): Promise<RoomMetaFile> {
    return this.withRoomWriteLock(roomId, () => this.upsertConclusionExportUnlocked(roomId, receipt));
  }

  async writeRoomMemory(roomId: string, markdown: string): Promise<{ updatedAt: string }> {
    return this.withRoomWriteLock(roomId, () => {
      const { meta, realRooms } = this.ensureMaterializedMetaOnly(roomId);
      const updatedAt = new Date().toISOString();
      const paths = this.roomPaths(roomId);
      atomicWriteText(paths.memoryFile, markdown, realRooms);
      atomicWriteJson(paths.metaFile, { ...meta, roomMemoryUpdatedAt: updatedAt }, realRooms);
      return { updatedAt };
    });
  }

  async markRoomDistilled(roomId: string, seq: number): Promise<void> {
    await this.withRoomWriteLock(roomId, () => {
      const { meta, realRooms } = this.ensureMaterializedMetaOnly(roomId);
      atomicWriteJson(this.roomPaths(roomId).metaFile, { ...meta, lastDistilledSeq: Math.max(meta.lastDistilledSeq, seq) }, realRooms);
    });
  }
}
