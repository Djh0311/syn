import { foldRecoveredImages } from "./imageReplay";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  AssistantImageRef, TranscriptItem, appendTextBlock, appendImageBlock, projectBlocksText,
  type AssistantContentBlock,
} from "../shared/protocol";
import { yieldToEventLoop } from "./eventLoopYield";
import {
  readTranscriptTailFastAsync,
  type ReadTranscriptTailFastOptions,
  type ReadTranscriptTailFastResult,
} from "./transcriptTailReader";

type RecoveryBatch = {
  schemaVersion: 1;
  beforeItemId?: string;
  items: TranscriptItem[];
};

function validRecoveryBatch(raw: unknown): RecoveryBatch | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const row = raw as { schemaVersion?: unknown; beforeItemId?: unknown; items?: unknown };
  if (row.schemaVersion !== 1 || !Array.isArray(row.items)) return undefined;
  if (row.beforeItemId !== undefined && (typeof row.beforeItemId !== "string" || !row.beforeItemId)) return undefined;
  const items: TranscriptItem[] = [];
  for (const candidate of row.items) {
    const parsed = TranscriptItem.safeParse(candidate);
    if (!parsed.success) return undefined;
    items.push(parsed.data);
  }
  return { schemaVersion: 1, ...(typeof row.beforeItemId === "string" ? { beforeItemId: row.beforeItemId } : {}), items };
}

export function isFirstTurnSentItem(item: TranscriptItem): boolean {
  return item.type === "user" || (item.type === "assistant" && !item.text.startsWith("[子代理完工回传]"));
}

function scanJsonlLinesSync(filePath: string, onLine: (line: string) => boolean): boolean {
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
  const chunk = Buffer.allocUnsafe(16384);
  const decoder = new StringDecoder("utf8");
  let carry = "";
  try {
    for (;;) {
      const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      carry += decoder.write(chunk.subarray(0, bytesRead));
      let start = 0;
      let nl = carry.indexOf("\n", start);
      while (nl !== -1) {
        const line = carry.slice(start, nl);
        if (line && onLine(line)) return true;
        start = nl + 1;
        nl = carry.indexOf("\n", start);
      }
      if (start > 0) carry = carry.slice(start);
    }
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Append-only JSONL transcript store.
 *
 * Historical bytes are immutable evidence. A torn trailing line is never truncated
 * away: appends first close it with a newline, and recovery insertion ordering is
 * kept in a separate append-only sidecar instead of rewriting the primary log.
 */
export class TranscriptStore {
  private dir: string;
  private repaired = new Set<string>();
  private streams = new Map<string, { itemId: string; fd?: number }>();
  private firstTurnSentCache = new Map<string, { mainStamp: string; recoveryStamp: string; value: boolean }>();
  private readCache = new Map<
    string,
    {
      mainStamp: string;
      recoveryStamp: string;
      result: { items: TranscriptItem[]; skippedLines: number };
      derived?: WeakMap<object, unknown>;
    }
  >();
  private readonly resolveCwd?: (id: string) => string;
  constructor(root: string, {readOnly=false, resolveCwd}: {readOnly?: boolean; resolveCwd?: (id: string) => string} = {}) {
    this.resolveCwd = resolveCwd;
    this.dir = path.join(root, "threads");
    if (!readOnly) fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }
  private static fileStamp(target: string): string {
    try {
      const st = fs.statSync(target, { throwIfNoEntry: false });
      return st?.isFile() ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
    } catch {
      return "missing";
    }
  }
  private file(id: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw Error("Invalid thread ID");
    return path.join(this.dir, id + ".jsonl");
  }
  private recoveryFile(id: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw Error("Invalid thread ID");
    return path.join(this.dir, id + ".recovery.jsonl");
  }
  fileStamps(id: string): { mainStamp: string; recoveryStamp: string } {
    return {
      mainStamp: TranscriptStore.fileStamp(this.file(id)),
      recoveryStamp: TranscriptStore.fileStamp(this.recoveryFile(id)),
    };
  }
  hasWarmReadCache(id: string): boolean {
    const cached = this.readCache.get(id);
    if (!cached) return false;
    const { mainStamp, recoveryStamp } = this.fileStamps(id);
    return cached.mainStamp === mainStamp && cached.recoveryStamp === recoveryStamp;
  }
  private setFirstTurnSentCache(id: string, mainStamp: string, recoveryStamp: string, value: boolean) {
    if (this.firstTurnSentCache.size >= 256 && !this.firstTurnSentCache.has(id)) {
      const oldest = this.firstTurnSentCache.keys().next().value;
      if (oldest !== undefined) this.firstTurnSentCache.delete(oldest);
    }
    this.firstTurnSentCache.set(id, { mainStamp, recoveryStamp, value });
  }
  hasFirstTurnSent(id: string): boolean {
    const file = this.file(id);
    const recovery = this.recoveryFile(id);
    const mainStamp = TranscriptStore.fileStamp(file);
    const recoveryStamp = TranscriptStore.fileStamp(recovery);
    const cachedFlag = this.firstTurnSentCache.get(id);
    if (cachedFlag && cachedFlag.mainStamp === mainStamp && cachedFlag.recoveryStamp === recoveryStamp) {
      return cachedFlag.value;
    }
    const readCached = this.readCache.get(id);
    if (readCached && readCached.mainStamp === mainStamp && readCached.recoveryStamp === recoveryStamp) {
      const value = readCached.result.items.some(isFirstTurnSentItem);
      this.setFirstTurnSentCache(id, mainStamp, recoveryStamp, value);
      return value;
    }
    let found = false;
    if (mainStamp !== "missing") {
      found = scanJsonlLinesSync(file, (line) => {
        let raw: unknown;
        try { raw = JSON.parse(line); } catch { return false; }
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
        const row = raw as { type?: unknown; text?: unknown };
        if (row.type !== "user" && row.type !== "assistant") return false;
        if (row.type === "assistant" && typeof row.text === "string" && row.text.startsWith("[子代理完工回传]")) {
          return false;
        }
        const parsed = TranscriptItem.safeParse(raw);
        return parsed.success && isFirstTurnSentItem(parsed.data);
      });
    }
    if (!found && recoveryStamp !== "missing") {
      found = scanJsonlLinesSync(recovery, (line) => {
        let batch: RecoveryBatch | undefined;
        try { batch = validRecoveryBatch(JSON.parse(line)); } catch { return false; }
        if (!batch) return false;
        return batch.items.some((item) => item.threadId === id && isFirstTurnSentItem(item));
      });
    }
    if (
      TranscriptStore.fileStamp(file) === mainStamp &&
      TranscriptStore.fileStamp(recovery) === recoveryStamp
    ) {
      this.setFirstTurnSentCache(id, mainStamp, recoveryStamp, found);
    }
    return found;
  }
  async readTailFastAsync(
    id: string,
    tail: number,
    opts?: ReadTranscriptTailFastOptions,
  ): Promise<ReadTranscriptTailFastResult> {
    return readTranscriptTailFastAsync(this.file(id), this.recoveryFile(id), tail, opts);
  }
  private ensureAppendBoundary(file: string) {
    if (this.repaired.has(file) || !fs.existsSync(file)) return;
    const fd = fs.openSync(file, fs.constants.O_RDONLY);
    let endsWithNewline = true;
    try {
      const st = fs.fstatSync(fd);
      if (st.size > 0) {
        const tail = Buffer.allocUnsafe(1);
        const bytesRead = fs.readSync(fd, tail, 0, 1, st.size - 1);
        endsWithNewline = bytesRead === 1 && tail[0] === 10;
      }
    } finally {
      fs.closeSync(fd);
    }
    // Preserve the torn bytes exactly. The newline makes the next append a new
    // record without pretending that the incomplete tail was valid JSON.
    if (!endsWithNewline) fs.appendFileSync(file, "\n", { mode: 0o600 });
    this.repaired.add(file);
  }
  // Only live, already sanitized deltas. Never rewrite a growing reply on every token
  // or expose it twice through history and the in-memory turn.
  checkpoint(item: Extract<TranscriptItem, { type: "assistant" | "thought" }>, delta: string | AssistantImageRef) {
    const { threadId, itemId, createdAt, type } = item;
    const file = `${this.file(threadId)}.${type}.part`;
    const current = this.streams.get(file);
    const first = current?.itemId !== itemId;
    try {
      const head = first ? JSON.stringify({ threadId, itemId, createdAt }) + "\n" : "";
      if (first) {
        this.closeStream(file);
        const flags = fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CREAT | fs.constants.O_TRUNC;
        const fd = fs.openSync(file, flags, 0o600);
        this.streams.set(file, { itemId, fd });
      }
      const fd = this.streams.get(file)?.fd;
      if (fd !== undefined) fs.writeFileSync(fd, head + JSON.stringify(delta) + "\n");
    } catch (error) {
      // A missing fd preserves the contiguous prefix. Never stitch across a lost chunk.
      this.closeStream(file);
      this.streams.set(file, { itemId });
      console.warn("[transcript] 临时保存失败，本段仍会在结束时写入", (error as NodeJS.ErrnoException).code);
    }
  }
  private closeStream(file: string) {
    const fd = this.streams.get(file)?.fd;
    this.streams.delete(file);
    if (fd === undefined) return;
    try { fs.closeSync(fd); }
    catch (error) { console.warn("[transcript] 临时文件关闭失败", (error as NodeJS.ErrnoException).code); }
  }
  closeStreams() {
    for (const file of this.streams.keys()) this.closeStream(file);
  }
  private clearStream(file: string) {
    this.closeStream(file);
    try { fs.rmSync(file, { force: true }); }
    catch (error) { console.warn("[transcript] 临时文件清理失败", (error as NodeJS.ErrnoException).code); }
  }
  private readStream(file: string, id: string, type: "thought" | "assistant") {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.pop(); // A final line without a newline may have been torn.
    let meta;
    try { meta = JSON.parse(lines.shift() ?? ""); } catch { return; }
    if (meta?.threadId !== id) return;
    let blocks: AssistantContentBlock[] = [];
    for (const line of lines) {
      let part;
      try { part = JSON.parse(line); } catch { break; }
      if (typeof part === "string") blocks = appendTextBlock(blocks, part);
      else {
        const image = AssistantImageRef.safeParse(part);
        if (!image.success || type !== "assistant") break;
        blocks = appendImageBlock(blocks, image.data);
      }
    }
    if (!blocks.length) return;
    const item = TranscriptItem.safeParse({
      type, threadId: id, itemId: meta.itemId, createdAt: meta.createdAt, text: projectBlocksText(blocks),
      ...(type === "assistant" && { status: "error" }),
      ...(blocks.some(b => b.type === "image") && { contentBlocks: blocks }),
    });
    return item.success ? item.data : undefined;
  }
  recoverInterrupted(id: string) {
    for (const type of ["thought", "assistant"] as const) {
      const file = `${this.file(id)}.${type}.part`;
      let item;
      try {
        if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
        item = this.readStream(file, id, type);
      } catch (error) {
        console.warn("[transcript] 无法读取临时文件，保留原件", (error as NodeJS.ErrnoException).code);
        continue;
      }
      if (item && !this.read(id).some(row => row.itemId === item.itemId)) this.append(item);
      this.clearStream(file);
    }
  }
  append(item: TranscriptItem) {
    const file = this.file(item.threadId);
    this.readCache.delete(item.threadId);
    this.firstTurnSentCache.delete(item.threadId);
    this.ensureAppendBoundary(file);
    fs.appendFileSync(file, JSON.stringify(item) + "\n", { mode: 0o600 });
    if (item.type === "assistant" || item.type === "thought") {
      const pending = `${file}.${item.type}.part`;
      if (this.streams.get(pending)?.itemId === item.itemId) this.clearStream(pending);
    }
  }
  insertRecoveryBatch(id: string, beforeItemId: string | undefined, items: TranscriptItem[]) {
    if (!items.length) return;
    if (beforeItemId !== undefined && !beforeItemId) throw Error("Invalid recovery anchor");
    const file = this.recoveryFile(id);
    this.readCache.delete(id);
    this.firstTurnSentCache.delete(id);
    this.ensureAppendBoundary(file);
    const batch: RecoveryBatch = { schemaVersion: 1, ...(beforeItemId ? { beforeItemId } : {}), items };
    fs.appendFileSync(file, JSON.stringify(batch) + "\n", { mode: 0o600 });
  }
  getCachedDerivation<T>(id: string, keyObj: object, compute: (items: TranscriptItem[]) => T): T {
    const file = this.file(id);
    const recovery = this.recoveryFile(id);
    const mainStamp = TranscriptStore.fileStamp(file);
    const recoveryStamp = TranscriptStore.fileStamp(recovery);
    let entry = this.readCache.get(id);
    if (!entry || entry.mainStamp !== mainStamp || entry.recoveryStamp !== recoveryStamp) {
      this.readWithMeta(id);
      entry = this.readCache.get(id);
    }
    if (!entry) return compute([]);
    let map = entry.derived;
    if (!map) {
      map = new WeakMap();
      entry.derived = map;
    }
    if (map.has(keyObj)) return map.get(keyObj) as T;
    const computed = compute(entry.result.items);
    map.set(keyObj, computed);
    return computed;
  }
  async getCachedDerivationAsync<T>(id: string, keyObj: object, compute: (items: TranscriptItem[]) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const file = this.file(id);
      const recovery = this.recoveryFile(id);
      let entry = this.readCache.get(id);
      if (
        !entry ||
        entry.mainStamp !== TranscriptStore.fileStamp(file) ||
        entry.recoveryStamp !== TranscriptStore.fileStamp(recovery)
      ) {
        await this.readWithMetaAsync(id);
        entry = this.readCache.get(id);
      }
      if (!entry) return compute([]);
      let map = entry.derived;
      if (!map) {
        map = new WeakMap();
        entry.derived = map;
      }
      if (map.has(keyObj)) return map.get(keyObj) as T;
      const computed = await compute(entry.result.items);
      if (
        this.readCache.get(id) !== entry &&
        (entry.mainStamp !== TranscriptStore.fileStamp(file) ||
          entry.recoveryStamp !== TranscriptStore.fileStamp(recovery))
      ) {
        continue;
      }
      map.set(keyObj, computed);
      return computed;
    }
    const latest = this.readWithMeta(id);
    return compute(latest.items);
  }
  read(id: string) { return this.readWithMeta(id).items; }
  remove(id: string) {
    this.readCache.delete(id);
    this.firstTurnSentCache.delete(id);
    fs.rmSync(this.file(id), { force: true });
    fs.rmSync(this.recoveryFile(id), { force: true });
    for (const type of ["thought", "assistant"]) this.clearStream(`${this.file(id)}.${type}.part`);
  }
  private static collapseOrdered(items: TranscriptItem[]) {
    const rows: TranscriptItem[] = [];
    const indexById = new Map<string, number>();
    for (const item of items) {
      const index = indexById.get(item.itemId);
      if (index !== undefined) rows[index] = item;
      else {
        indexById.set(item.itemId, rows.length);
        rows.push(item);
      }
    }
    return rows;
  }
  private mergeRecoveryBatch(rows: TranscriptItem[], batch: RecoveryBatch, items: TranscriptItem[]) {
    items = foldRecoveredImages(rows, items, batch.beforeItemId, this.resolveCwd);
    const byId = new Map(rows.map((row, index) => [row.itemId, index] as const));
    const moving = new Set(items.map((item) => item.itemId));
    // Recovery sidecar bytes are evidence for items the main log never saw. If
    // the main log did see the same item, its collapsed row is newer and wins;
    // only the position is re-anchored into the recovered sequence.
    const recovered = items.map((item) => {
      const index = byId.get(item.itemId);
      return index === undefined ? item : rows[index];
    });
    const remaining: TranscriptItem[] = [];
    let anchor = -1;
    for (const row of rows) {
      if (moving.has(row.itemId)) continue;
      if (batch.beforeItemId && row.itemId === batch.beforeItemId && anchor < 0) anchor = remaining.length;
      remaining.push(row);
    }
    if (!batch.beforeItemId || anchor < 0) anchor = remaining.length;
    return [...remaining.slice(0, anchor), ...recovered, ...remaining.slice(anchor)];
  }
  readWithMeta(id: string) {
    let skippedLines=0;
    const file = this.file(id);
    const recovery = this.recoveryFile(id);
    const mainStamp = TranscriptStore.fileStamp(file);
    const recoveryStamp = TranscriptStore.fileStamp(recovery);
    const cached = this.readCache.get(id);
    if (cached && cached.mainStamp === mainStamp && cached.recoveryStamp === recoveryStamp) {
      return { items: [...cached.result.items], skippedLines: cached.result.skippedLines };
    }
    const baseItems: TranscriptItem[] = [];
    if (mainStamp !== "missing") {
      const lines=fs.readFileSync(file,"utf8").split("\n");
      if(lines.pop()) skippedLines++;
      for (const line of lines) {
        try {
          baseItems.push(TranscriptItem.parse(JSON.parse(line)));
        } catch { skippedLines++; }
      }
    }
    const rows = TranscriptStore.collapseOrdered(baseItems);
    if (recoveryStamp !== "missing") {
      const lines = fs.readFileSync(recovery, "utf8").split("\n");
      if (lines.pop()) skippedLines++;
      for (const line of lines) {
        let batch: RecoveryBatch | undefined;
        try { batch = validRecoveryBatch(JSON.parse(line)); } catch { /* counted below */ }
        if (!batch) {
          skippedLines++;
          continue;
        }
        const items = TranscriptStore.collapseOrdered(batch.items).filter((item) => item.threadId === id);
        if (!items.length) continue;
        const merged = this.mergeRecoveryBatch(rows, batch, items);
        rows.length = 0;
        rows.push(...merged);
      }
    }
    const result = { items: rows, skippedLines };
    if (this.readCache.size >= 64 && !this.readCache.has(id)) {
      const oldest = this.readCache.keys().next().value;
      if (oldest !== undefined) this.readCache.delete(oldest);
    }
    this.readCache.set(id, {
      mainStamp: TranscriptStore.fileStamp(file),
      recoveryStamp: TranscriptStore.fileStamp(recovery),
      result,
    });
    return { items: [...result.items], skippedLines: result.skippedLines };
  }
  async readWithMetaAsync(id: string) {
    for (let attempt = 0; attempt < 4; attempt++) {
      let skippedLines = 0;
      const file = this.file(id);
      const recovery = this.recoveryFile(id);
      const mainStamp = TranscriptStore.fileStamp(file);
      const recoveryStamp = TranscriptStore.fileStamp(recovery);
      const cached = this.readCache.get(id);
      if (cached && cached.mainStamp === mainStamp && cached.recoveryStamp === recoveryStamp) {
        return { items: [...cached.result.items], skippedLines: cached.result.skippedLines };
      }
      const yieldToLoop = yieldToEventLoop;
      const baseItems: TranscriptItem[] = [];
      let sliceStart = performance.now();
      if (mainStamp !== "missing") {
        const content = await fs.promises.readFile(file, "utf8");
        const lines = content.split("\n");
        if (lines.pop()) skippedLines++;
        for (let i = 0; i < lines.length; i++) {
          if (i > 0 && (i & 7) === 0 && performance.now() - sliceStart >= 4) {
            await yieldToLoop();
            sliceStart = performance.now();
          }
          try {
            baseItems.push(TranscriptItem.parse(JSON.parse(lines[i]!)));
          } catch {
            skippedLines++;
          }
        }
      }
      await yieldToLoop();
      const rows = TranscriptStore.collapseOrdered(baseItems);
      sliceStart = performance.now();
      if (recoveryStamp !== "missing") {
        const content = await fs.promises.readFile(recovery, "utf8");
        const lines = content.split("\n");
        if (lines.pop()) skippedLines++;
        for (let i = 0; i < lines.length; i++) {
          if (i > 0 && (i & 7) === 0 && performance.now() - sliceStart >= 4) {
            await yieldToLoop();
            sliceStart = performance.now();
          }
          let batch: RecoveryBatch | undefined;
          try { batch = validRecoveryBatch(JSON.parse(lines[i]!)); } catch { /* counted below */ }
          if (!batch) {
            skippedLines++;
            continue;
          }
          const items = TranscriptStore.collapseOrdered(batch.items).filter((item) => item.threadId === id);
          if (!items.length) continue;
          const merged = this.mergeRecoveryBatch(rows, batch, items);
          rows.length = 0;
          rows.push(...merged);
        }
      }
      const mainStampAfter = TranscriptStore.fileStamp(file);
      const recoveryStampAfter = TranscriptStore.fileStamp(recovery);
      if (mainStampAfter !== mainStamp || recoveryStampAfter !== recoveryStamp) {
        continue;
      }
      const result = { items: rows, skippedLines };
      if (this.readCache.size >= 64 && !this.readCache.has(id)) {
        const oldest = this.readCache.keys().next().value;
        if (oldest !== undefined) this.readCache.delete(oldest);
      }
      this.readCache.set(id, {
        mainStamp,
        recoveryStamp,
        result,
      });
      return { items: [...result.items], skippedLines: result.skippedLines };
    }
    return this.readWithMeta(id);
  }
}
