import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { BotRecord, type CreateThreadRequest, NotificationRecord, ProjectRecord, ScheduleRecord, ThreadRecord, ToolRecord, TouchedFile } from "../shared/protocol";
import { splitLegacyModelEffort } from "../shared/modelIdentity";
import { randomUUID } from "node:crypto";
export const now = () => new Date().toISOString();
const camel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
const snake = (s: string) => s.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
const booleanColumns = new Set(["archived", "rollover_retired", "is_system", "enabled", "auto_archive_on_success", "resolved"]);
const jsonColumns = new Map<string, string>([
  ["allowed_commands_json", "allowedCommands"],
  ["aliases_json", "aliases"],
  ["action_schema_json", "actionSchema"],
]);
function record(row: Record<string, unknown>) {
  const entries = Object.entries(row).map(([key, value]) => {
    if (key === "max_native_compacts") return ["maxNativeCompacts", Math.min(2, Math.max(0, Number(value)))];
    const jsonField = jsonColumns.get(key);
    if (jsonField) {
      if (value == null || value === "") return [jsonField, undefined];
      return [jsonField, JSON.parse(String(value))];
    }
    if (booleanColumns.has(key)) return [camel(key), Boolean(value)];
    if ((key === "run_id" || (key === "model_id" && "thread_id" in row)) && value === null)
      return [camel(key), undefined];
    return [camel(key), value];
  });
  const out = Object.fromEntries(entries);
  if ("project_id" in row && "archive_state" in row && !("thread_id" in row) && !("schedule_id" in row) && !("tool_id" in row)) {
    out.archived = row.archive_state !== "active";
  }
  return out;
}

export type ThreadPatch = Partial<Omit<ThreadRecord, "modelId">> & {
  modelId?: string | null;
  rolloverRetired?: boolean;
};
type ModuleTable = "schedules" | "toolbox_items" | "bots" | "notifications";
const fieldToJsonColumn = new Map<string, string>([
  ["allowedCommands", "allowed_commands_json"],
  ["aliases", "aliases_json"],
  ["actionSchema", "action_schema_json"],
]);
const column = (key: string) => fieldToJsonColumn.get(key) ?? snake(key);
function sqlValue(value: unknown) {
  if (value == null) return null;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "string" || typeof value === "number") return value;
  if (Array.isArray(value) || typeof value === "object") return JSON.stringify(value);
  throw new TypeError("Unsupported index value");
}
export const CURRENT_DB_SCHEMA_VERSION = 1;

export class DatabaseDowngradeError extends Error {
  readonly code = "DB_VERSION_TOO_NEW";

  constructor(readonly dbVersion: number, readonly supportedVersion: number) {
    super(`数据库版本 v${dbVersion} 高于当前 Syn 支持的 v${supportedVersion}，请升级 Syn 或使用对应版本备份，已拒绝打开以保护数据`);
    this.name = "DatabaseDowngradeError";
  }
}

function schemaVersion(sql: DatabaseSync) {
  return Number(sql.prepare("PRAGMA user_version").get()!.user_version);
}

export function inspectDatabaseSchemaVersion(dir: string) {
  const file = path.join(dir, "kernel.sqlite");
  const exists = fs.statSync(file, { throwIfNoEntry: false }) !== undefined;
  function readVersion(source: string) {
    const reader = new DatabaseSync(source, { readOnly: true });
    try {
      return schemaVersion(reader);
    } finally {
      reader.close();
    }
  }

  let version = 0;
  if (exists) {
    // On a checkpointed WAL database even a read-only connection can create sidecars.
    const hasJournal = () => fs.existsSync(file + "-wal") || fs.existsSync(file + "-journal");
    function readJournaledVersion() {
      if (!fs.existsSync(file + "-wal") || fs.existsSync(file + "-shm")) return readVersion(file);
      // SQLite rebuilds a missing WAL index even for read-only opens. Rebuild it on a
      // private copy (e.g. when doctor inspects a recovered database and its WAL).
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "syn-db-inspect-"));
      try {
        const copy = path.join(scratch, "kernel.sqlite");
        const stamp = (source: string) => {
          const stat = fs.statSync(source, { bigint: true });
          return [stat.ino, stat.size, stat.ctimeNs].join(":");
        };
        const before = [stamp(file), stamp(file + "-wal")];
        fs.copyFileSync(file, copy);
        fs.copyFileSync(file + "-wal", copy + "-wal");
        if (before[0] !== stamp(file) || before[1] !== stamp(file + "-wal")) {
          throw new Error("检查期间数据库已更改，请重试");
        }
        return readVersion(copy);
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    }
    if (hasJournal()) {
      version = readJournaledVersion();
    } else {
      version = readVersion(pathToFileURL(file).href + "?immutable=1");
      if (hasJournal()) version = readJournaledVersion();
    }
  }
  const supportedVersion = CURRENT_DB_SCHEMA_VERSION;
  return { exists, version, supportedVersion, compatible: version <= supportedVersion,
    needsMigration: exists && version < supportedVersion };
}

const ADDITIVE_TABLE_COLUMNS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  projects: {
    workspace_group_id: "TEXT",
    is_system: "INTEGER NOT NULL DEFAULT 0",
    archive_state: "TEXT NOT NULL DEFAULT 'active'",
    archive_epoch: "INTEGER NOT NULL DEFAULT 0",
    archive_batch_id: "TEXT",
  },
  threads: {
    origin_kind: "TEXT NOT NULL DEFAULT 'user'",
    origin_id: "TEXT",
    bot_id: "TEXT",
    previous_thread_id: "TEXT",
    bootstrap_context: "TEXT",
    queued_count: "INTEGER NOT NULL DEFAULT 0",
    archive_batch_id: "TEXT",
    rollover_retired: "INTEGER NOT NULL DEFAULT 0",
    binding_epoch: "TEXT",
  },
  bots: {
    archived: "INTEGER NOT NULL DEFAULT 0",
    archive_batch_id: "TEXT",
    suspended_thread_id: "TEXT",
    parent_bot_id: "TEXT",
    binding_epoch: "TEXT",
  },
  schedules: {
    paused_by_batch: "TEXT",
    schedule_rev: "INTEGER NOT NULL DEFAULT 1",
  },
  toolbox_items: {
    origin_key: "TEXT",
    aliases_json: "TEXT",
    action_schema_json: "TEXT",
    shared_fact_id: "TEXT",
  },
  touched_files: { run_id: "TEXT" },
};

function missingAdditiveColumns(sql: DatabaseSync): Array<{ table: string; name: string; definition: string }> {
  const missing: Array<{ table: string; name: string; definition: string }> = [];
  for (const [table, columns] of Object.entries(ADDITIVE_TABLE_COLUMNS)) {
    const existing = new Set(sql.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name)));
    if (existing.size === 0) continue;
    for (const [name, definition] of Object.entries(columns)) {
      if (!existing.has(name)) missing.push({ table, name, definition });
    }
  }
  return missing;
}

function ensureAdditiveColumns(sql: DatabaseSync) {
  for (const { table, name, definition } of missingAdditiveColumns(sql)) {
    sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}

function migrateToV1(sql: DatabaseSync) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS projects(project_id TEXT PRIMARY KEY,machine_id TEXT NOT NULL,name TEXT NOT NULL,cwd TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS threads(thread_id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,title TEXT NOT NULL,entry_id TEXT NOT NULL,model_id TEXT,acp_session_id TEXT,status TEXT NOT NULL,archived INTEGER NOT NULL DEFAULT 0,load_error_code TEXT,load_error_message TEXT,error_message TEXT,usage_used INTEGER,usage_size INTEGER,last_activity_at TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS idempotency_requests(thread_id TEXT NOT NULL,request_id TEXT NOT NULL,run_id TEXT NOT NULL,response_json TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(thread_id,request_id));
    CREATE TABLE IF NOT EXISTS touched_files(thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,rel_path TEXT NOT NULL,action TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(thread_id,rel_path));`);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS schedules(
      schedule_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      name TEXT NOT NULL, cron TEXT NOT NULL, cron_text TEXT NOT NULL, prompt TEXT NOT NULL,
      entry_id TEXT NOT NULL, model_id TEXT, enabled INTEGER NOT NULL, auto_archive_on_success INTEGER NOT NULL,
      last_run_at TEXT, last_run_slot TEXT, last_thread_id TEXT, last_outcome TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS toolbox_items(
      tool_id TEXT PRIMARY KEY, name TEXT NOT NULL, purpose TEXT NOT NULL, kind TEXT NOT NULL,
      command TEXT NOT NULL, cwd TEXT NOT NULL, project_id TEXT, status TEXT NOT NULL,
      last_run_at TEXT, last_duration_ms INTEGER, last_exit_code INTEGER, error_message TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bots(
      bot_id TEXT PRIMARY KEY, name TEXT NOT NULL, mode TEXT NOT NULL, recipe_file TEXT NOT NULL,
      entry_id TEXT NOT NULL, model_id TEXT, allowed_commands_json TEXT NOT NULL, active_thread_id TEXT,
      previous_thread_id TEXT, native_compact_count INTEGER NOT NULL, max_native_compacts INTEGER NOT NULL,
      compact_trigger_ratio REAL NOT NULL, post_compact_rollover_ratio REAL NOT NULL, fallback_rollover_ratio REAL NOT NULL,
      last_ratio REAL, last_used INTEGER, last_size INTEGER, status TEXT NOT NULL, last_error TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notifications(
      notification_id TEXT PRIMARY KEY, title TEXT NOT NULL, message TEXT NOT NULL, level TEXT NOT NULL,
      dedup_key TEXT, project_id TEXT, thread_id TEXT, resolved INTEGER NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );`);
  ensureAdditiveColumns(sql);
}

type MigrationRegistry = Readonly<Record<number, (sql: DatabaseSync) => void>>;
export const DB_MIGRATIONS: MigrationRegistry = Object.freeze({ 1: migrateToV1 });

function snapshotDatabase(sql: DatabaseSync, dir: string, from: number, to: number) {
  const folder = path.resolve(dir, "db-snapshots");
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(folder).isDirectory()) throw new Error("快照目录无效");
  fs.chmodSync(folder, 0o700);
  const filename = `kernel-v${from}-to-v${to}-${Date.now()}-${randomUUID().slice(0, 8)}.sqlite`;
  const destination = path.join(folder, filename);
  const temporary = destination + ".tmp";
  fs.closeSync(fs.openSync(temporary, "wx", 0o600));
  try {
    sql.prepare("VACUUM INTO ?").run(temporary);
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }

  const snapshots = fs.readdirSync(folder, { withFileTypes: true })
    .filter(entry => entry.isFile() && /^kernel-v\d+-to-v\d+-.+\.sqlite$/.test(entry.name) && entry.name !== filename)
    .map(entry => ({ name: entry.name, modified: fs.statSync(path.join(folder, entry.name)).mtimeMs }))
    .sort((a, b) => b.modified - a.modified || b.name.localeCompare(a.name));
  for (const old of snapshots.slice(9)) fs.unlinkSync(path.join(folder, old.name));
}

export class IndexDb {
  readonly sql: DatabaseSync;
  constructor(dir: string, options: { targetVersion?: number; migrations?: MigrationRegistry } = {}) {
    const target = options.targetVersion ?? CURRENT_DB_SCHEMA_VERSION;
    if (!Number.isInteger(target) || target < 1 || target > 0x7fffffff) throw new Error("无效的迁移目标版本");
    const { version } = inspectDatabaseSchemaVersion(dir);
    if (version > target) throw new DatabaseDowngradeError(version, target);
    this.sql = new DatabaseSync(path.join(dir, "kernel.sqlite"));
    try {
      const from = schemaVersion(this.sql);
      if (from > target) throw new DatabaseDowngradeError(from, target);
      this.sql.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
      if (from < target) {
        // Concurrent commits between VACUUM and the write lock invalidate the snapshot.
        const dataVersion = () => this.sql.prepare("PRAGMA data_version").get()!.data_version;
        const before = dataVersion();
        if (this.sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' LIMIT 1").get()) {
          snapshotDatabase(this.sql, dir, from, target);
        }
        this.transaction(() => {
          if (schemaVersion(this.sql) !== from || dataVersion() !== before) throw new Error("迁移前数据库已更改，请重试");
          for (let next = from + 1; next <= target; next++) {
            const migrate = options.migrations?.[next] ?? DB_MIGRATIONS[next];
            if (!migrate) throw new Error(`缺少数据库 v${next} 迁移`);
            migrate(this.sql);
          }
          this.sql.exec(`PRAGMA user_version = ${target}`);
        });
      } else if (from >= 1 && missingAdditiveColumns(this.sql).length > 0) {
        this.transaction(() => ensureAdditiveColumns(this.sql));
      }
      this.sql.exec("PRAGMA journal_mode=WAL");
    } catch (error) {
      this.sql.close();
      throw error;
    }
  }
  transaction(action: () => void) {
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      action();
      this.sql.exec("COMMIT");
    } catch (error) {
      this.sql.exec("ROLLBACK");
      throw error;
    }
  }
  recoverInterruptedThreads(store: import("./transcriptStore").TranscriptStore) {
    const message = "执行机重启，本轮已中断，未自动重试。请先核对对话和已写入的文件。";
    this.transaction(() => {
      const at = now();
      this.sql.prepare("UPDATE threads SET queued_count=0, updated_at=? WHERE queued_count<>0").run(at);
      this.sql.prepare("UPDATE bots SET status='idle', updated_at=? WHERE status IN ('running','maintaining')").run(at);
      this.sql.prepare("UPDATE toolbox_items SET status='stopped', updated_at=? WHERE status='running'").run(at);
      this.sql.prepare(`UPDATE schedules SET last_outcome='error', updated_at=? WHERE last_thread_id IN
        (SELECT thread_id FROM threads WHERE status IN ('running','waiting_approval'))`).run(at);
      for (const row of this.sql.prepare("SELECT thread_id FROM threads WHERE status IN ('running','waiting_approval')").all()) {
        const id = String(row.thread_id);
        store.recoverInterrupted(id);
        this.update(id, { status: "error", errorMessage: message });
        store.append({ type: "system_error", threadId: id, itemId: randomUUID(), createdAt: now(), message });
      }
    });
  }
  projects() {
    return this.sql
      .prepare("SELECT * FROM projects")
      .all()
      .map((r) => ProjectRecord.parse(record(r)));
  }
  threads() {
    return this.sql
      .prepare("SELECT * FROM threads")
      .all()
      .map((r) => ThreadRecord.parse(record(r)));
  }
  // Usage only needs session ownership. Avoid parsing each thread's full state on page switches.
  sessionProjects() {
    const sessions = new Map<string, string>();
    for (const row of this.sql.prepare("SELECT acp_session_id, project_id FROM threads WHERE acp_session_id IS NOT NULL ORDER BY rowid").all()) {
      if (typeof row.acp_session_id === "string" && row.acp_session_id && typeof row.project_id === "string") {
        sessions.set(row.acp_session_id, row.project_id);
      }
    }
    return sessions;
  }
  project(id: string) {
    const row = this.sql.prepare("SELECT * FROM projects WHERE project_id=?").get(id);
    if (!row) throw httpError(404, "Project not found");
    return ProjectRecord.parse(record(row));
  }
  thread(id: string) {
    const row = this.sql.prepare("SELECT * FROM threads WHERE thread_id=?").get(id);
    if (!row) throw httpError(404, "Thread not found");
    return ThreadRecord.parse(record(row));
  }
  createProject(machine: string, name: string, cwd: string, isSystem = false, workspaceGroupId?: string | null) {
    const id = randomUUID(),
      at = now();
    this.sql.prepare("INSERT INTO projects(project_id,machine_id,name,cwd,created_at,updated_at,is_system,workspace_group_id) VALUES(?,?,?,?,?,?,?,?)").run(id, machine, name, cwd, at, at, Number(isSystem), workspaceGroupId ?? null);
    return this.project(id);
  }
  createThread(p: string, entry: string, title: string, model?: string | null,
    meta: Omit<CreateThreadRequest, "projectId" | "entryId" | "modelId" | "title"> & { bindingEpoch?: string | null } = {}) {
    const proj = this.project(p);
    if (proj.archiveState && proj.archiveState !== "active") {
      throw httpError(409, `项目「${proj.name}」已归档或正在归档中，无法新建对话`, { code: "PROJECT_ARCHIVED" });
    }
    const id = randomUUID(),
      at = now();
    this.sql
      .prepare(
        "INSERT INTO threads(thread_id,project_id,title,entry_id,model_id,status,last_activity_at,created_at,updated_at,origin_kind,origin_id,bot_id,previous_thread_id,bootstrap_context,binding_epoch) VALUES(?,?,?,?,?,'idle',?,?,?,?,?,?,?,?,?)",
      )
      .run(id, p, title, entry, model ?? null, at, at, at, meta.originKind ?? "user",
        meta.originId ?? null, meta.botId ?? null, meta.previousThreadId ?? null, meta.bootstrapContext ?? null, meta.bindingEpoch ?? null);
    return this.thread(id);
  }
  getThreadBootstrapContext(id: string) {
    const row = this.sql.prepare("SELECT bootstrap_context FROM threads WHERE thread_id=?").get(id);
    if (!row) throw httpError(404, "Thread not found");
    return row.bootstrap_context as string | null;
  }
  clearThreadBootstrapContext(id: string) {
    this.sql.prepare("UPDATE threads SET bootstrap_context=NULL WHERE thread_id=?").run(id);
  }
  update(id: string, values: ThreadPatch) {
    const fields = Object.entries({ ...values, updatedAt: now() }).filter(([, v]) => v !== undefined);
    this.sql
      .prepare(
        "UPDATE threads SET " + fields.map(([k]) => snake(k) + "=?").join(",") + " WHERE thread_id=?",
      )
      .run(...fields.map(([, v]) => (typeof v === "boolean" ? Number(v) : (v ?? null))), id);
    return this.thread(id);
  }

  private list<T>(table: ModuleTable, schema: z.ZodType<T>) {
    return this.sql.prepare(`SELECT * FROM ${table}`).all().map(row => schema.parse(record(row)));
  }
  private get<T>(table: ModuleTable, key: string, id: string, schema: z.ZodType<T>) {
    const row = this.sql.prepare(`SELECT * FROM ${table} WHERE ${key}=?`).get(id);
    if (!row) throw httpError(404, `${table} record not found`);
    return schema.parse(record(row));
  }
  private insert(table: ModuleTable, values: Record<string, unknown>) {
    const fields = Object.entries(values);
    const columns = fields.map(([key]) => column(key)).join(",");
    const placeholders = fields.map(() => "?").join(",");
    this.sql.prepare(`INSERT INTO ${table} (${columns}) VALUES (${placeholders})`)
      .run(...fields.map(([, value]) => sqlValue(value)));
  }
  private patch(table: ModuleTable, key: string, id: string, values: Record<string, unknown>) {
    const fields = Object.entries(values).filter(([, v]) => v !== undefined);
    const assignments = fields.map(([field]) => column(field) + "=?").join(",");
    this.sql.prepare(`UPDATE ${table} SET ${assignments} WHERE ${key}=?`)
      .run(...fields.map(([, value]) => sqlValue(value)), id);
  }

  schedules() { return this.list("schedules", ScheduleRecord); }
  schedule(id: string) { return this.get("schedules", "schedule_id", id, ScheduleRecord); }
  createSchedule(values: Omit<ScheduleRecord, "scheduleId" | "createdAt" | "updatedAt">) {
    const at = now(), id = randomUUID();
    this.insert("schedules", ScheduleRecord.parse({ ...values, scheduleId: id, createdAt: at, updatedAt: at }));
    return this.schedule(id);
  }
  updateSchedule(id: string, values: Partial<Omit<ScheduleRecord, "scheduleId" | "createdAt" | "updatedAt">>) {
    const patch = ScheduleRecord.extend({ cronText: z.string() }).omit({ scheduleId: true, createdAt: true, updatedAt: true }).partial().parse(values);
    this.patch("schedules", "schedule_id", id, { ...patch, updatedAt: now() });
    return this.schedule(id);
  }
  deleteSchedule(id: string) {
    this.sql.prepare("DELETE FROM schedules WHERE schedule_id=?").run(id);
  }

  tools() { return this.list("toolbox_items", ToolRecord); }
  tool(id: string) { return this.get("toolbox_items", "tool_id", id, ToolRecord); }
  createTool(values: Omit<ToolRecord, "toolId" | "createdAt" | "updatedAt" | "execution" | "sharedFactSync">) {
    const at = now(), id = randomUUID();
    const { execution: _exec, sharedFactSync: _sync, ...parsed } = ToolRecord.parse({ ...values, toolId: id, createdAt: at, updatedAt: at });
    this.insert("toolbox_items", parsed);
    return this.tool(id);
  }
  updateTool(id: string, values: Partial<Omit<ToolRecord, "toolId" | "createdAt" | "updatedAt" | "execution" | "sharedFactSync">>) {
    const { execution: _exec, sharedFactSync: _sync, ...patch } = ToolRecord.extend({ purpose: z.string() })
      .omit({ toolId: true, createdAt: true, updatedAt: true })
      .partial()
      .parse(values);
    this.patch("toolbox_items", "tool_id", id, { ...patch, updatedAt: now() });
    return this.tool(id);
  }
  deleteTool(id: string) {
    this.sql.prepare("DELETE FROM toolbox_items WHERE tool_id=?").run(id);
  }

  bots() { return this.list("bots", BotRecord); }
  bot(id: string) { return this.get("bots", "bot_id", id, BotRecord); }
  createBot(values: Omit<BotRecord, "botId" | "createdAt" | "updatedAt">) {
    const at = now(), id = randomUUID();
    this.insert("bots", BotRecord.parse({ ...values, botId: id, createdAt: at, updatedAt: at }));
    return this.bot(id);
  }
  updateBot(id: string, values: Partial<Omit<BotRecord, "botId" | "createdAt" | "updatedAt">>) {
    const patch = BotRecord.omit({ botId: true, createdAt: true, updatedAt: true }).partial().parse(values);
    this.patch("bots", "bot_id", id, { ...patch, updatedAt: now() });
    return this.bot(id);
  }
  deleteBot(id: string) {
    this.sql.prepare("DELETE FROM bots WHERE bot_id=?").run(id);
  }

  notifications() { return this.list("notifications", NotificationRecord); }
  notification(id: string) { return this.get("notifications", "notification_id", id, NotificationRecord); }
  createNotification(values: Omit<NotificationRecord, "notificationId" | "createdAt" | "updatedAt">) {
    const at = now(), id = randomUUID();
    this.insert("notifications", NotificationRecord.parse({ ...values, notificationId: id, createdAt: at, updatedAt: at }));
    return this.notification(id);
  }
  updateNotification(id: string, values: Partial<Omit<NotificationRecord, "notificationId" | "createdAt" | "updatedAt">>) {
    const patch = NotificationRecord.omit({ notificationId: true, createdAt: true, updatedAt: true }).partial().parse(values);
    this.patch("notifications", "notification_id", id, { ...patch, updatedAt: now() });
    return this.notification(id);
  }
  deleteNotification(id: string) {
    this.sql.prepare("DELETE FROM notifications WHERE notification_id=?").run(id);
  }
  touched(id: string) {
    return this.sql
      .prepare("SELECT * FROM touched_files WHERE thread_id=? ORDER BY rel_path")
      .all(id)
      .map((r) => TouchedFile.parse(record(r)));
  }
  /**
   * D11: one-shot narrow cleanup for legacy `model[effort]` composite rows in
   * `threads`, `schedules`, and `bots`. Creates a pre-cleanup SQLite backup and
   * NEVER modifies `updated_at` so list sorting/recency stays intact.
   */
  normalizeLegacyCompositeModelIds(dir?: string): {
    threadsUpdated: number;
    schedulesUpdated: number;
    botsUpdated: number;
    backupPath: string | null;
  } {
    const normalizeRows = (table: "threads" | "schedules" | "bots", idCol: string) => {
      const candidates = this.sql
        .prepare(`SELECT ${idCol} AS id, model_id AS modelId FROM ${table} WHERE model_id LIKE '%[%]'`)
        .all() as Array<{ id: string; modelId: string }>;
      const updates: Array<{ id: string; cleanModelId: string }> = [];
      for (const row of candidates) {
        const parsed = splitLegacyModelEffort(row.modelId);
        if (parsed.effort !== null && parsed.modelId && parsed.modelId !== row.modelId) {
          updates.push({ id: row.id, cleanModelId: parsed.modelId });
        }
      }
      return updates;
    };

    const threadUpdates = normalizeRows("threads", "thread_id");
    const scheduleUpdates = normalizeRows("schedules", "schedule_id");
    const botUpdates = normalizeRows("bots", "bot_id");
    if (!threadUpdates.length && !scheduleUpdates.length && !botUpdates.length) {
      return { threadsUpdated: 0, schedulesUpdated: 0, botsUpdated: 0, backupPath: null };
    }

    let backupPath: string | null = null;
    if (dir) {
      const folder = path.resolve(dir, "db-snapshots");
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      fs.chmodSync(folder, 0o700);
      const filename = `kernel-d11-model-cleanup-${Date.now()}-${randomUUID().slice(0, 8)}.sqlite`;
      const destination = path.join(folder, filename);
      const temporary = destination + ".tmp";
      fs.closeSync(fs.openSync(temporary, "wx", 0o600));
      try {
        this.sql.prepare("VACUUM INTO ?").run(temporary);
        fs.chmodSync(temporary, 0o600);
        fs.renameSync(temporary, destination);
        backupPath = destination;
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    }

    this.transaction(() => {
      const updateThreadStmt = this.sql.prepare("UPDATE threads SET model_id=? WHERE thread_id=?");
      for (const u of threadUpdates) updateThreadStmt.run(u.cleanModelId, u.id);
      const updateScheduleStmt = this.sql.prepare("UPDATE schedules SET model_id=? WHERE schedule_id=?");
      for (const u of scheduleUpdates) updateScheduleStmt.run(u.cleanModelId, u.id);
      const updateBotStmt = this.sql.prepare("UPDATE bots SET model_id=? WHERE bot_id=?");
      for (const u of botUpdates) updateBotStmt.run(u.cleanModelId, u.id);
    });

    return {
      threadsUpdated: threadUpdates.length,
      schedulesUpdated: scheduleUpdates.length,
      botsUpdated: botUpdates.length,
      backupPath,
    };
  }
}
export const httpError = (status: number, message: string, extras?: Record<string, unknown>) =>
  Object.assign(new Error(message), { status }, extras);
