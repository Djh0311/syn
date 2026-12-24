import { isIndexIncomplete } from "./dbRecovery";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { httpError } from "./db";
import { defaultDataDir } from "./config";
import { redactGovernanceJson } from "./auditStore";
import { createModuleStorage } from "../infra/gateway/moduleStorage";
import { withModuleFileLock } from "./moduleHost";

const schema = z.object({
  trashId: z.uuid(),
  kind: z.enum(["schedule", "tool", "bot", "project", "node", "workflow", "renewal", "generic", "mcp", "thread"]),
  resourceId: z.string(),
  title: z.string(),
  deletedBy: z.string(),
  deletedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  restoredAt: z.iso.datetime().optional(),
  auditId: z.string().optional(),
  payload: z.json(),
  attachments: z.record(z.string(), z.json()).optional(),
});
export type TrashItem = z.infer<typeof schema>;
const indexFile = "trash/index.json";
const active = new Set<string>();
function itemFile(id: string) {
  return "trash/" + z.uuid().parse(id) + ".json";
}
function safeThreadId(id: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw httpError(400, "无效的对话标识");
  return id;
}

export class TrashStore {
  private readonly storage;
  private readonly dataDir: string;
  private readonly liveThreadIds?: () => Set<string>;
  constructor(dataDir = defaultDataDir(), liveThreadIds?: () => Set<string>) {
    this.dataDir = dataDir;
    this.liveThreadIds = liveThreadIds;
    this.storage = createModuleStorage(dataDir, "governance");
  }
  private ids() {
    return this.storage.readJson(indexFile, z.array(z.uuid())) ?? [];
  }
  private parkedTranscriptPath(threadId: string, ext = ".jsonl"): string {
    return this.storage.resolve(`trash/transcripts/${safeThreadId(threadId)}${ext}`);
  }
  private liveTranscriptPath(threadId: string, ext = ".jsonl"): string {
    return path.join(this.dataDir, "threads", `${safeThreadId(threadId)}${ext}`);
  }
  private moveFileIfExists(src: string, dst: string): boolean {
    if (!fs.existsSync(src)) return false;
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
    try {
      fs.renameSync(src, dst);
    } catch {
      fs.copyFileSync(src, dst);
      fs.rmSync(src, { force: true });
    }
    return true;
  }
  parkTranscript(threadId: string): boolean {
    const mainMoved = this.moveFileIfExists(
      this.liveTranscriptPath(threadId),
      this.parkedTranscriptPath(threadId),
    );
    const recoveryMoved = this.moveFileIfExists(
      this.liveTranscriptPath(threadId, ".recovery.jsonl"),
      this.parkedTranscriptPath(threadId, ".recovery.jsonl"),
    );
    return mainMoved || recoveryMoved;
  }
  restoreTranscript(threadId: string): boolean {
    const mainRestored = this.moveFileIfExists(
      this.parkedTranscriptPath(threadId),
      this.liveTranscriptPath(threadId),
    );
    const recoveryRestored = this.moveFileIfExists(
      this.parkedTranscriptPath(threadId, ".recovery.jsonl"),
      this.liveTranscriptPath(threadId, ".recovery.jsonl"),
    );
    return mainRestored || recoveryRestored;
  }
  private itemThreadIds(item: TrashItem | undefined): string[] {
    if (!item) return [];
    const ids: string[] = [];
    if (item.kind === "thread") {
      ids.push(item.resourceId);
    } else if (item.kind === "project" && item.payload && typeof item.payload === "object") {
      const threads = (item.payload as { tables?: { threads?: Array<{ thread_id?: unknown }> } }).tables?.threads;
      if (Array.isArray(threads)) {
        for (const row of threads) {
          if (typeof row?.thread_id === "string" && row.thread_id) ids.push(row.thread_id);
        }
      }
    }
    return ids.filter((threadId) => /^[a-zA-Z0-9_-]+$/.test(threadId));
  }
  private deleteTranscriptFilesForItem(item: TrashItem | undefined) {
    if (!item || item.restoredAt) return;
    const liveIds = this.liveThreadIds?.();
    for (const threadId of this.itemThreadIds(item)) {
      if (liveIds?.has(threadId)) continue;
      fs.rmSync(this.parkedTranscriptPath(threadId), { force: true });
      fs.rmSync(this.liveTranscriptPath(threadId), { force: true });
      fs.rmSync(this.parkedTranscriptPath(threadId, ".recovery.jsonl"), { force: true });
      fs.rmSync(this.liveTranscriptPath(threadId, ".recovery.jsonl"), { force: true });
    }
  }
  private purgeOrphanedTranscripts(remainingIds: string[]) {
    if (!this.liveThreadIds) return;
    if (isIndexIncomplete(this.dataDir)) {
      console.warn("[trash] 索引恢复后尚未对账，跳过孤儿正文清扫");
      return;
    }
    const keep = new Set<string>(this.liveThreadIds());
    for (const id of remainingIds) {
      for (const threadId of this.itemThreadIds(this.get(id))) keep.add(threadId);
    }
    for (const dirPath of [path.join(this.dataDir, "threads"), this.storage.resolve("trash/transcripts")]) {
      if (!fs.existsSync(dirPath)) continue;
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        const threadId = entry.name.replace(/(?:\.recovery)?\.jsonl$/, "");
        if (!/^[a-zA-Z0-9_-]+$/.test(threadId) || keep.has(threadId)) continue;
        fs.rmSync(path.join(dirPath, entry.name), { force: true });
      }
    }
  }
  put(
    input: Pick<TrashItem, "kind" | "resourceId" | "title" | "deletedBy" | "auditId"> & {
      payload: unknown;
      attachments?: Record<string, unknown>;
    },
  ) {
    const now = Date.now();
    const item = schema.parse(
      redactGovernanceJson({
        ...input,
        trashId: randomUUID(),
        deletedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 30 * 86400000).toISOString(),
        restoredAt: undefined,
      }),
    );
    if (item.attachments && Buffer.byteLength(JSON.stringify(item.attachments, null, 2)) > 256 * 1024)
      throw Object.assign(httpError(413, "回收站附件超过 256 KiB"), { statusCode: 413 });
    return withModuleFileLock(this.storage, indexFile, () => {
      // Publish the index first. An interruption leaves at most a dangling ID, never an unindexed payload.
      this.storage.writeJson(indexFile, [item.trashId, ...this.ids()]);
      this.storage.writeJson(itemFile(item.trashId), item);
      return item;
    });
  }
  get(id: string) {
    return this.storage.readJson(itemFile(id), schema);
  }
  list({ includeRestored = false, includeExpired = false } = {}) {
    const now = Date.now();
    return this.ids()
      .map((id) => this.get(id))
      .filter(
        (i): i is TrashItem =>
          !!i && (includeRestored || !i.restoredAt) && (includeExpired || Date.parse(i.expiresAt) > now),
      );
  }
  async restore(id: string, restorer: (item: TrashItem) => unknown) {
    const item = this.get(id),
      key = this.storage.dir + "/" + id;
    if (!item || item.restoredAt || active.has(key)) throw Error("回收项不存在或不可重复恢复");
    if (Date.parse(item.expiresAt) <= Date.now()) throw Error("回收项已过期");
    active.add(key);
    try {
      await restorer(structuredClone(item));
      item.restoredAt = new Date().toISOString();
      this.storage.writeJson(itemFile(id), item);
      return item;
    } finally {
      active.delete(key);
    }
  }
  permanentlyDelete(id: string, opts?: { rollback?: boolean }) {
    if (active.has(this.storage.dir + "/" + id)) throw Error("回收项正在恢复");
    withModuleFileLock(this.storage, indexFile, () => {
      const item = this.get(id);
      if (!opts?.rollback) {
        this.deleteTranscriptFilesForItem(item);
      }
      fs.rmSync(this.storage.resolve(itemFile(id)), { force: true });
      fs.rmSync(this.storage.resolve(`trash/${z.uuid().parse(id)}.node-token.json`), { force: true });
      const remaining = this.ids().filter((i) => i !== id);
      this.storage.writeJson(indexFile, remaining);
      if (!opts?.rollback && (item?.kind === "project" || item?.kind === "thread")) {
        this.purgeOrphanedTranscripts(remaining);
      }
    });
  }
  purgeExpired(now: Date | number = Date.now()) {
    return withModuleFileLock(this.storage, indexFile, () => {
      const ids = this.ids(),
        keep: string[] = [];
      let count = 0;
      let purgedSessionItem = false;
      for (const id of ids) {
        const item = this.get(id);
        if (!item) continue;
        if (Date.parse(item.expiresAt) > Number(now) || active.has(this.storage.dir + "/" + id)) keep.push(id);
        else {
          if (!item.restoredAt && (item.kind === "project" || item.kind === "thread")) purgedSessionItem = true;
          this.deleteTranscriptFilesForItem(item);
          fs.unlinkSync(this.storage.resolve(itemFile(id)));
          fs.rmSync(this.storage.resolve(`trash/${z.uuid().parse(id)}.node-token.json`), { force: true });
          count++;
        }
      }
      if (keep.length !== ids.length) this.storage.writeJson(indexFile, keep);
      if (purgedSessionItem) this.purgeOrphanedTranscripts(keep);
      return count;
    });
  }
}
