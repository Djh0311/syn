import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import { redactSecrets } from "../shared/blackbox";
import { defaultDataDir } from "./config";
import { createModuleStorage } from "../infra/gateway/moduleStorage";
import { withModuleFileLock } from "./moduleHost";
import { flushActiveKbWriteTransaction, runKbWriteTransaction } from "./memory/kbWriteTx";
import { redactGovernanceJson } from "./governanceRedaction";

export { redactGovernanceJson };

const sha256 = z.string().regex(/^[0-9a-f]{64}$/i);
const configRestore = z.object({
  kind: z.literal("config-restore"), snapshotId: z.string(), afterHash: sha256.optional(),
  afterHashes: z.record(z.string().refine(key => redactSecrets(key) === key), sha256).optional(),
});
const undoSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("trash-restore"), trashId: z.string() }),
  z.object({ kind: z.literal("row-restore"), table: z.string(), key: z.string(), id: z.string(), row: z.record(z.string(), z.unknown()) }),
  z.object({ kind: z.literal("kb-revert"), changeId: z.string().optional(), changeIds: z.array(z.string()).nonempty().optional(),
    snapshotId: z.string().optional() }).refine(s => !!s.changeId || !!s.changeIds, "缺少知识库变更 ID"),
  configRestore,
  z.object({
    kind: z.literal("thread-unarchive"),
    threadId: z.string(),
    previousArchived: z.boolean(),
    childThreadIds: z.array(z.string()).optional(),
  }),
  z.looseObject({ kind: z.literal("custom") }),
]);
const schema = z.object({
  auditId: z.uuid(), capabilityId: z.string(), moduleId: z.string(), caller: z.string(), tokenId: z.string().optional(),
  summary: z.string(), status: z.enum(["ok","error","undone"]), createdAt: z.iso.datetime(),
  undoneAt: z.iso.datetime().optional(), undoNote: z.string().optional(), undoable: z.boolean(), undoSpec: undoSchema.optional(),
  trashId: z.string().optional(), snapshotId: z.string().optional(), gavelTicketId: z.string().optional(),
  beforeVersion: z.string().optional(), afterVersion: z.string().optional(), target: z.string().optional(),
  idempotencyKey: z.string().optional(), paramsPreview: z.unknown().optional(), error: z.unknown().optional(),
});
export type AuditRecord = z.infer<typeof schema>;
export type UndoSpec = z.infer<typeof undoSchema>;
export type UndoHandlers = { [K in UndoSpec["kind"]]?: (spec: Extract<UndoSpec, {kind: K}>, record: AuditRecord) => unknown };
export type ActionReceipt = Pick<AuditRecord, "auditId"|"summary"|"undoable"|"trashId"|"snapshotId"|"createdAt"> & { undoId?: string };
type Versions = Pick<AuditRecord, "target" | "beforeVersion" | "afterVersion">;
type UndoAuditContext = Pick<AuditRecord, "caller" | "tokenId" | "gavelTicketId" | "idempotencyKey"> & {
  versions: () => Versions | undefined;
};
type Input = Omit<AuditRecord, "auditId"|"createdAt"|"undoneAt"|"undoNote"|"status"|"undoable"> &
  { status?: "ok"|"error"; undoable?: boolean };
export const AUDIT_RETENTION_LIMIT = 2000;
const inProgress = new Set<string>();
function receipt({auditId, summary, undoable, trashId, snapshotId, createdAt}: AuditRecord): ActionReceipt {
  return { auditId, summary, undoable, createdAt, ...(undoable && {undoId: auditId}),
    ...(trashId && {trashId}), ...(snapshotId && {snapshotId}) };
}
export class AuditStore {
  private readonly storage;
  private readonly undoContext = new AsyncLocalStorage<UndoAuditContext>();
  withUndoAudit<T>(context: UndoAuditContext, run: () => T) { return this.undoContext.run(context, run); }
  get auditingUndo() { return this.undoContext.getStore() !== undefined; }
  constructor(dataDir = defaultDataDir()) { this.storage = createModuleStorage(dataDir, "governance"); }
  private rows() { return this.storage.readJson("audit.json", schema.array()) ?? []; }
  private save(rows: AuditRecord[]) {
    // A callback can yield while other operations append. Keep its row until completion.
    const reserved = new Set(rows.filter(r => inProgress.has(this.storage.dir + "/" + r.auditId)));
    let remaining = AUDIT_RETENTION_LIMIT - reserved.size;
    if (!remaining && !reserved.has(rows[0])) throw Error("正在撤销的记录已达上限");
    this.storage.writeJson("audit.json", rows.filter(r => reserved.has(r) || remaining-- > 0));
  }
  record(input: Input): ActionReceipt {
    const row = this.makeRecord(input);
    withModuleFileLock(this.storage, "audit.json", () => {
      this.save([row, ...this.rows()]);
    });
    return receipt(row);
  }
  /** A job owns one row, including when a failed job is explicitly retried. */
  recordJobCompletion(jobId: string, input: Input) {
    return withModuleFileLock(this.storage, "audit.json", () => {
      const rows = this.rows();
      const previous = rows.find(row => row.auditId === jobId);
      if (previous?.status === "undone") return { record: previous, changed: false };
      const record = this.makeRecord({...input, idempotencyKey:jobId}, jobId, previous?.createdAt);
      const changed = JSON.stringify(previous) !== JSON.stringify(record);
      if (changed) this.save([record, ...rows.filter(row => row.auditId !== jobId)]);
      return { record, changed };
    });
  }
  private makeRecord(input: Input, auditId = randomUUID() as string, createdAt = new Date().toISOString()) {
    const undoable = input.status !== "error" && (input.undoable ?? !!input.undoSpec);
    if (undoable && !input.undoSpec) throw Error("缺少撤销方式");
    const {tokenId, undoSpec, ...fields} = input;
    // Hashes are validated hex digests. Free-text redaction could change a numeric run inside one.
    const safeSpec = undoSpec?.kind === "config-restore"
      ? {...undoSpec, snapshotId:redactSecrets(undoSpec.snapshotId)}
      : undoSpec && redactGovernanceJson(undoSpec);
    return schema.parse({...redactGovernanceJson(fields) as Record<string, unknown>,
      ...(sha256.safeParse(input.beforeVersion).success && {beforeVersion:input.beforeVersion}),
      ...(sha256.safeParse(input.afterVersion).success && {afterVersion:input.afterVersion}),
      tokenId:tokenId && redactSecrets(tokenId), undoSpec:safeSpec, undoable, status:input.status ?? "ok",
      auditId, createdAt});
  }
  list({limit = 2000, caller, capabilityId, status}: Partial<Pick<AuditRecord,"caller"|"capabilityId"|"status">> & {limit?: number} = {}) {
    return this.rows().filter(r => (caller === undefined || r.caller === caller) &&
      (capabilityId === undefined || r.capabilityId === capabilityId) && (!status || r.status === status)).slice(0, Math.max(0,limit));
  }
  protectedChangeIds() {
    return new Set(this.rows().flatMap(row=>{
      const spec=row.undoSpec;
      return row.undoable && row.status==="ok" && spec?.kind==="kb-revert" ? spec.changeIds ?? [spec.changeId!] : [];
    }));
  }
  /**
   * Collect all snapshot IDs still referenced by active undoable audit records.
   * Returns `{ ok: false, ids }` fail-closed whenever the audit file is corrupt/unreadable
   * or missing while `requireAuditFile` is set.
   */
  protectedSnapshotIds(opts?: { requireAuditFile?: boolean }): { ok: boolean; ids: Set<string> } {
    const ids = new Set<string>();
    try {
      const auditPath = this.storage.resolve("audit.json");
      const stat = fs.lstatSync(auditPath, { throwIfNoEntry: false });
      if (!stat) {
        return { ok: !opts?.requireAuditFile, ids };
      }
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
        return { ok: false, ids };
      }
      const parsed = this.storage.readJson("audit.json", schema.array());
      if (!parsed) {
        return { ok: false, ids };
      }
      for (const row of parsed) {
        if (row.status !== "ok" || !row.undoable) continue;
        if (typeof row.snapshotId === "string" && row.snapshotId.trim()) {
          ids.add(row.snapshotId.trim());
        }
        const spec = row.undoSpec;
        if (spec && "snapshotId" in spec && typeof spec.snapshotId === "string" && spec.snapshotId.trim()) {
          ids.add(spec.snapshotId.trim());
        }
      }
      return { ok: true, ids };
    } catch (error) {
      console.warn("[AuditStore] 读取审计快照保护集失败，已 fail-closed 跳过快照清理:", error);
      return { ok: false, ids };
    }
  }
  get(auditId: string) { return this.rows().find(r => r.auditId === auditId); }
  private undoResponse(row: AuditRecord, written: boolean, event?: AuditRecord) {
    return {...row, written, ...(event && {receipt: {...receipt(event), target: event.target,
      beforeVersion: event.beforeVersion, afterVersion: event.afterVersion}})};
  }
  private finish(auditId: string, note?: string, event?: AuditRecord) {
    return withModuleFileLock(this.storage, "audit.json", () => {
      const rows = this.rows(), row = rows.find(r => r.auditId === auditId);
      if (!row?.undoable || row.status !== "ok") throw Error("记录不存在或不可重复撤销");
      row.status = "undone";
      row.undoable = false;
      row.undoneAt = new Date().toISOString();
      if (note) row.undoNote = redactSecrets(note);
      this.save(event ? [event, ...rows] : rows);
      return row;
    });
  }
  markUndone(auditId: string, note?: string) {
    if (inProgress.has(this.storage.dir + "/" + auditId)) throw Error("撤销执行中");
    return this.finish(auditId, note);
  }
  async undo(auditId: string, handlers: UndoHandlers, flushKbPending?: () => Promise<unknown>) {
    const row = this.get(auditId), key = this.storage.dir + "/" + auditId;
    if (row?.status === "undone") {
      const previous = this.rows().find(r => r.capabilityId === "governance.undo" &&
        (r.paramsPreview as {auditId?: string} | undefined)?.auditId === auditId);
      return this.undoResponse(row, false, previous);
    }
    if (!row?.undoable || row.status !== "ok" || !row.undoSpec || inProgress.has(key)) throw Error("记录不存在或不可重复撤销");
    const spec = row.undoSpec;
    // The discriminant selects exactly the handler for this spec.
    const handler = handlers[spec.kind] as ((s: UndoSpec, r: AuditRecord) => unknown) | undefined;
    if (!handler) throw Error("未注册撤销处理器");
    return runKbWriteTransaction(async () => {
      inProgress.add(key);
      try {
        await handler(spec, row);
        await (flushKbPending ? flushKbPending() : flushActiveKbWriteTransaction());
        const context = this.undoContext.getStore();
        const versions = context?.versions();
        const written = spec.kind !== "kb-revert" || !!versions;
        const event = written ? this.makeRecord({
          moduleId: row.moduleId, caller: context?.caller ?? row.caller, tokenId: context?.tokenId,
          gavelTicketId: context?.gavelTicketId, idempotencyKey: context?.idempotencyKey,
          capabilityId: "governance.undo", summary: "已撤销：" + row.summary, paramsPreview: {auditId}, ...versions,
        }) : undefined;
        return this.undoResponse(this.finish(auditId, written ? undefined : "未发生知识库写入", event), written, event);
      } finally { inProgress.delete(key); }
    });
  }
}
