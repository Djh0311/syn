import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { isSensitivePathSegment } from "../shared/sensitivePaths";
import { redactSecrets } from '../shared/redaction';
import { isReadOnlyMachine } from './config';
import { httpError } from './db';
import { yieldToEventLoop } from './eventLoopYield';

export type HistorySource = 'syn' | 'claude' | 'codex';
export type HistoryRoot = { source: HistorySource; path: string };
export interface HistoryEntrySnippet { itemId?: string; text: string }
export interface HistoryRecord {
  id: string;
  source: HistorySource;
  sessionId: string;
  title: string;
  body: string;
  preview: string;
  cwd: string;
  model: string;
  messages: number;
  updatedAt: number;
  matchedItemId?: string;
  entries?: HistoryEntrySnippet[];
}

type AnchorSpan = [number, number, string];
type KernelThreadMeta = { title?: string; cwd?: string; model?: string; updatedAtMs?: number };

const CURRENT_SCHEMA_VERSION = '2';
const safe = (text: string) => redactSecrets(text);
export const forbiddenHistoryName = (name: string) =>
  isSensitivePathSegment(name, { projectScoped: false }) ||
  /^(?:oauth[-_.]?tokens?\.json|state\.sqlite.*)$|\.env$/i.test(name);
export function mayResume(source: HistorySource) { return source === 'syn' || source === 'claude'; }
export function assertResume(source: HistorySource) { if (!mayResume(source)) throw httpError(409, '此外部历史只支持带摘要新开'); }
export function historySummary(row: HistoryRecord) { return safe(`历史上下文（仅供参考）：\n${row.title}\n${row.body.slice(-12000)}`); }

/** v0.2.9 B1.5: only index Syn's own threads; external CLI history scanning is permanently removed. */
export function defaultHistoryRoots(dataDir: string): HistoryRoot[] {
  return [{ source: 'syn', path: path.join(dataDir, 'threads') }];
}

function allowed(root: HistoryRoot, file: string) {
  if (root.source !== 'syn') return false;
  const rel = path.relative(root.path, file).split(path.sep).join('/');
  if (rel.split('/').some(forbiddenHistoryName)) return false;
  return /^[\w-]+\.jsonl$/.test(rel);
}

function content(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(content).filter(Boolean).join('\n');
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>;
    return content(v.text ?? v.content);
  }
  return '';
}

const yieldHistoryLoop = yieldToEventLoop;

function loadKernelThreadMetadata(dataDir: string): Map<string, KernelThreadMeta> {
  const out = new Map<string, KernelThreadMeta>();
  const kernelDbPath = path.join(dataDir, 'kernel.sqlite');
  const st = fs.lstatSync(kernelDbPath, { throwIfNoEntry: false });
  if (!st?.isFile() || st.isSymbolicLink()) return out;
  const walStat = fs.lstatSync(kernelDbPath + '-wal', { throwIfNoEntry: false });
  const hasWal = (walStat?.size ?? 0) > 0;
  const hasShm = Boolean(fs.lstatSync(kernelDbPath + '-shm', { throwIfNoEntry: false })?.isFile());
  if (hasWal && !hasShm) return out;
  let kdb: DatabaseSync | undefined;
  try {
    kdb = new DatabaseSync(pathToFileURL(kernelDbPath).href + (hasWal ? '?mode=ro' : '?immutable=1'), { readOnly: true });
    const rows = kdb.prepare(
      `SELECT t.thread_id, t.title, t.model_id, t.entry_id, t.last_activity_at, t.updated_at, p.cwd AS project_cwd
       FROM threads t
       LEFT JOIN projects p ON p.project_id = t.project_id`,
    ).all() as Array<{
      thread_id?: unknown;
      title?: unknown;
      model_id?: unknown;
      entry_id?: unknown;
      last_activity_at?: unknown;
      updated_at?: unknown;
      project_cwd?: unknown;
    }>;
    for (const row of rows) {
      if (typeof row.thread_id !== 'string' || !row.thread_id) continue;
      const activityTs = Date.parse(String(row.last_activity_at || row.updated_at || ''));
      out.set(row.thread_id, {
        title: typeof row.title === 'string' && row.title.trim() ? row.title.trim() : undefined,
        cwd: typeof row.project_cwd === 'string' && row.project_cwd.trim() ? row.project_cwd.trim() : undefined,
        model:
          typeof row.model_id === 'string' && row.model_id.trim()
            ? row.model_id.trim()
            : typeof row.entry_id === 'string' && row.entry_id.trim()
              ? row.entry_id.trim()
              : undefined,
        updatedAtMs: Number.isFinite(activityTs) ? activityTs : undefined,
      });
    }
  } catch {
    /* Optional enrichment: tests or uninitialized dataDir may lack kernel.sqlite. */
  } finally {
    try { kdb?.close(); } catch { /* ignore */ }
  }
  return out;
}

async function parseSynAsync(
  raw: string,
  file: string,
  mtime: number,
  kernelMeta?: KernelThreadMeta,
): Promise<{ record: HistoryRecord; anchors: AnchorSpan[] }> {
  const sessionId = path.basename(file, '.jsonl');
  let cwd = kernelMeta?.cwd ?? '';
  let model = kernelMeta?.model ?? '';
  let title = kernelMeta?.title ?? '';
  const texts: string[] = [];
  const anchors: AnchorSpan[] = [];
  let charCursor = 0;
  const lines = raw.split('\n');
  let sliceStart = performance.now();
  for (let i = 0; i < lines.length; i++) {
    if (i > 0 && ((i & 3) === 0 || performance.now() - sliceStart >= 3)) {
      await yieldHistoryLoop();
      sliceStart = performance.now();
    }
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(lines[i]!) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!row || typeof row !== 'object') continue;
    const payload = (row.payload ?? row) as Record<string, unknown>;
    if (!cwd && typeof (row.cwd ?? payload.cwd) === 'string') cwd = String(row.cwd ?? payload.cwd);
    const msg = row.message as Record<string, unknown> | undefined;
    if (!model && typeof (msg?.model ?? payload.model) === 'string') model = String(msg?.model ?? payload.model);
    if (!title && typeof row.title === 'string' && row.title.trim()) title = row.title;
    const itemId =
      typeof row.itemId === 'string' && row.itemId.trim()
        ? row.itemId.trim()
        : typeof payload?.itemId === 'string' && payload.itemId.trim()
          ? payload.itemId.trim()
          : undefined;
    const text = content(row.message ?? (row.type === 'response_item' ? payload : row));
    if (text) {
      const cleaned = safe(text);
      if (itemId) anchors.push([charCursor, charCursor + cleaned.length, itemId]);
      charCursor += cleaned.length + 1;
      texts.push(cleaned);
    }
  }
  await yieldHistoryLoop();
  const body = texts.join('\n');
  const updatedAt = Math.max(mtime, kernelMeta?.updatedAtMs ?? 0);
  const record: HistoryRecord = {
    id: createHash('sha256').update('syn:' + file).digest('hex'),
    source: 'syn',
    sessionId: safe(sessionId),
    cwd: safe(cwd),
    model: safe(model),
    title: safe(title || texts[0] || '历史对话').slice(0, 160),
    body,
    preview: body.slice(-240),
    messages: texts.length,
    updatedAt,
  };
  return { record, anchors };
}

function isCorruptSqliteError(error: unknown): boolean {
  const msg = error instanceof Error ? `${error.name} ${error.message} ${(error as { code?: string }).code ?? ''}` : String(error);
  return /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database|malformed|no such table|no such column/i.test(msg);
}

function resolveMatchedSnippet(
  body: string,
  fallbackPreview: string,
  anchors: AnchorSpan[],
  lowerTerms: string[],
): { previewText: string; matchedItemId?: string } {
  if (!lowerTerms.length || !body) return { previewText: fallbackPreview };
  const lowerBody = body.toLowerCase();
  if (anchors.length > 0) {
    let bestIdx = -1;
    let firstMatchIdx = -1;
    for (let k = 0; k < anchors.length; k++) {
      const [start, end] = anchors[k]!;
      const slice = lowerBody.slice(start, end);
      if (lowerTerms.every((t) => slice.includes(t))) {
        bestIdx = k;
        break;
      }
      if (firstMatchIdx < 0 && slice.includes(lowerTerms[0]!)) {
        firstMatchIdx = k;
      }
    }
    const chosen = bestIdx >= 0 ? bestIdx : firstMatchIdx;
    if (chosen >= 0) {
      const [spanStart, spanEnd, itemId] = anchors[chosen]!;
      const localAt = lowerBody.slice(spanStart, spanEnd).indexOf(lowerTerms[0]!);
      const absAt = localAt >= 0 ? spanStart + localAt : spanStart;
      const previewStart = Math.max(spanStart, absAt - 60);
      return {
        matchedItemId: itemId,
        previewText: body.slice(previewStart, Math.min(spanEnd, previewStart + 240)).trimEnd(),
      };
    }
  }
  const at = lowerBody.indexOf(lowerTerms[0]!);
  if (at < 0) return { previewText: fallbackPreview };
  const start = Math.max(0, at - 60);
  return { previewText: body.slice(start, start + 240) };
}

export class SessionHistoryStore {
  readonly indexPath: string;
  status = { files: 0, seconds: 0, skipped: 0, scannedAt: 0 };
  private statusLoaded = false;
  private activeScan?: Promise<{ files: number; seconds: number; skipped: number; scannedAt: number }>;
  constructor(readonly dataDir: string, readonly roots?: HistoryRoot[]) {
    this.indexPath = path.join(dataDir, 'modules/session-history/index.sqlite');
  }
  private quarantineCorruptIndex() {
    if (!fs.lstatSync(this.indexPath, { throwIfNoEntry: false })?.isFile()) return;
    const backup = path.join(path.dirname(this.indexPath), `index.corrupt-${Date.now()}.sqlite`);
    try { fs.renameSync(this.indexPath, backup); } catch { fs.rmSync(this.indexPath, { force: true }); }
    for (const suffix of ['-journal', '-wal', '-shm']) fs.rmSync(this.indexPath + suffix, { force: true });
    this.status = { files: 0, seconds: 0, skipped: 0, scannedAt: 0 };
    this.statusLoaded = true;
  }
  private createSlimSchema(db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS records(
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'syn',
        file_path TEXT NOT NULL,
        stamp TEXT NOT NULL,
        title TEXT NOT NULL,
        preview TEXT NOT NULL,
        cwd TEXT NOT NULL,
        model TEXT NOT NULL,
        messages INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        anchors_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS idx_records_updated_at ON records(updated_at DESC);
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(id UNINDEXED, title, body, tokenize='trigram');
    `);
    db.prepare(`INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', ?)`).run(CURRENT_SCHEMA_VERSION);
  }
  private needsSlimRebuild(db: DatabaseSync): boolean {
    const cols = db.prepare(`PRAGMA table_info(records)`).all() as Array<{ name?: string }>;
    if (!cols.length) return false;
    const hasSlimCols =
      cols.some((c) => c.name === 'updated_at') &&
      cols.some((c) => c.name === 'anchors_json') &&
      !cols.some((c) => c.name === 'data');
    if (!hasSlimCols) return true;
    const metaExists = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='meta'`).get();
    if (!metaExists) return true;
    const ver = db.prepare(`SELECT value FROM meta WHERE key='schema_version'`).get() as { value?: string } | undefined;
    if (ver?.value !== CURRENT_SCHEMA_VERSION) return true;
    const externalRow = db.prepare(`SELECT 1 FROM records WHERE source != 'syn' LIMIT 1`).get();
    return Boolean(externalRow);
  }
  private open(retrying = false): DatabaseSync {
    const dir = path.dirname(this.indexPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const fd = fs.openSync(this.indexPath, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.closeSync(fd);
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.indexPath);
      db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY;`);
      const check = db.prepare('PRAGMA quick_check(1)').get() as { quick_check?: string } | undefined;
      if (check?.quick_check && check.quick_check !== 'ok') throw Error(`SQLITE_CORRUPT: ${check.quick_check}`);
      if (this.needsSlimRebuild(db)) {
        db.exec(`DROP TABLE IF EXISTS search; DROP TABLE IF EXISTS records; DROP TABLE IF EXISTS meta;`);
        this.createSlimSchema(db);
        db.exec(`VACUUM; PRAGMA wal_checkpoint(TRUNCATE);`);
        this.status = { files: 0, seconds: 0, skipped: 0, scannedAt: 0 };
        this.statusLoaded = true;
      } else {
        this.createSlimSchema(db);
      }
      if (!this.statusLoaded) {
        const saved = db.prepare(`SELECT value FROM meta WHERE key='status'`).get() as { value?: string } | undefined;
        if (saved?.value) {
          try {
            const parsed = JSON.parse(saved.value) as Partial<SessionHistoryStore['status']>;
            if (typeof parsed.scannedAt === 'number') {
              this.status = {
                files: Number(parsed.files) || 0,
                seconds: Number(parsed.seconds) || 0,
                skipped: Number(parsed.skipped) || 0,
                scannedAt: parsed.scannedAt,
              };
            }
          } catch { /* Ignore corrupt status JSON */ }
        }
        this.statusLoaded = true;
      }
      return db;
    } catch (error) {
      try { db?.close(); } catch { /* ignore */ }
      if (!retrying && isCorruptSqliteError(error) && fs.lstatSync(this.indexPath, { throwIfNoEntry: false })?.isFile()) {
        this.quarantineCorruptIndex();
        return this.open(true);
      }
      throw error;
    }
  }
  openReadOnly(): DatabaseSync | undefined {
    if (!fs.lstatSync(this.indexPath, { throwIfNoEntry: false })?.isFile()) return undefined;
    const log = fs.lstatSync(this.indexPath + '-wal', { throwIfNoEntry: false });
    const wal = (log?.size ?? 0) > 0 && Boolean(fs.lstatSync(this.indexPath + '-shm', { throwIfNoEntry: false })?.isFile());
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(pathToFileURL(this.indexPath).href + (wal ? '?mode=ro' : '?immutable=1'), { readOnly: true });
      if (!this.statusLoaded) {
        try {
          const saved = db.prepare(`SELECT value FROM meta WHERE key='status'`).get() as { value?: string } | undefined;
          if (saved?.value) {
            const parsed = JSON.parse(saved.value) as Partial<SessionHistoryStore['status']>;
            if (typeof parsed.scannedAt === 'number') {
              this.status = {
                files: Number(parsed.files) || 0,
                seconds: Number(parsed.seconds) || 0,
                skipped: Number(parsed.skipped) || 0,
                scannedAt: parsed.scannedAt,
              };
            }
          }
        } catch { /* Ignore missing or unreadable meta table in read-only mode */ }
        this.statusLoaded = true;
      }
      return db;
    } catch (error) {
      try { db?.close(); } catch { /* ignore */ }
      if (isCorruptSqliteError(error)) return undefined;
      throw error;
    }
  }
  scan() {
    if (this.activeScan) return this.activeScan;
    const job = this.runScan().finally(() => {
      if (this.activeScan === job) this.activeScan = undefined;
    });
    this.activeScan = job;
    return job;
  }
  private async runScan() {
    const start = Date.now(), db = this.open();
    let files = 0, skipped = 0, checked = 0;
    let deletedAny = false;
    await yieldHistoryLoop();
    const kernelMetaMap = loadKernelThreadMetadata(this.dataDir);
    await yieldHistoryLoop();
    const stmtSelectStamp = db.prepare('SELECT stamp FROM records WHERE id=?');
    const stmtDeleteSearch = db.prepare('DELETE FROM search WHERE id=?');
    const stmtDeleteRecord = db.prepare('DELETE FROM records WHERE id=?');
    const stmtInsertSearch = db.prepare('INSERT INTO search(id,title,body) VALUES(?,?,?)');
    const stmtUpsertRecord = db.prepare(
      `INSERT OR REPLACE INTO records(id,session_id,source,file_path,stamp,title,preview,cwd,model,messages,updated_at,anchors_json)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const verifiedSafeDirs = new Set<string>();
    const seenIds = new Set<string>();
    const accessibleRoots: Array<{ source: HistorySource; resolvedPath: string }> = [];
    const scanRoots = (this.roots ?? defaultHistoryRoots(this.dataDir)).filter((r) => r.source === 'syn');

    const walk = async (root: HistoryRoot, dir: string): Promise<void> => {
      try {
        const resolved = path.resolve(dir);
        if (!verifiedSafeDirs.has(resolved)) {
          for (let p = resolved; ; p = path.dirname(p)) {
            if ((await fs.promises.lstat(p)).isSymbolicLink()) return;
            if (path.dirname(p) === p) break;
          }
          verifiedSafeDirs.add(resolved);
        }
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        accessibleRoots.push({ source: 'syn', resolvedPath: resolved });
        for (const entry of entries) {
          if (forbiddenHistoryName(entry.name) || entry.isSymbolicLink()) continue;
          const file = path.join(dir, entry.name);
          if (entry.isDirectory() || !entry.isFile() || !allowed(root, file)) continue;
          checked++;
          if ((checked & 3) === 0) await yieldHistoryLoop();
          let fd: number | undefined;
          try {
            const stat = fs.lstatSync(file);
            const threadId = path.basename(file, '.jsonl');
            const kernelMeta = kernelMetaMap.get(threadId);
            const metaSig = kernelMeta
              ? `${kernelMeta.title ?? ''}|${kernelMeta.cwd ?? ''}|${kernelMeta.model ?? ''}|${kernelMeta.updatedAtMs ?? ''}`
              : '';
            const stamp = `v3:${stat.mtimeMs}:${stat.size}:${stat.ino}:${metaSig}`;
            const id = createHash('sha256').update('syn:' + file).digest('hex');
            files++;
            seenIds.add(id);
            if (stmtSelectStamp.get(id)?.stamp === stamp) continue;
            await yieldHistoryLoop();
            fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
            const opened = fs.fstatSync(fd);
            if (!opened.isFile() || opened.ino !== stat.ino || opened.size > 64 * 1024 * 1024) { skipped++; continue; }
            const raw = fs.readFileSync(fd, 'utf8');
            fs.closeSync(fd);
            fd = undefined;
            await yieldHistoryLoop();
            const { record, anchors } = await parseSynAsync(raw, file, stat.mtimeMs, kernelMeta);
            const anchorsJson = JSON.stringify(anchors);
            await yieldHistoryLoop();
            db.exec('BEGIN');
            try {
              stmtDeleteSearch.run(id);
              stmtInsertSearch.run(id, record.title, record.body);
              stmtUpsertRecord.run(
                id,
                record.sessionId,
                'syn',
                path.resolve(file),
                stamp,
                record.title,
                record.preview,
                record.cwd,
                record.model,
                record.messages,
                record.updatedAt,
                anchorsJson,
              );
              db.exec('COMMIT');
            } catch (e) { db.exec('ROLLBACK'); throw e; }
            await yieldHistoryLoop();
          } catch { skipped++; } finally { if (fd !== undefined) fs.closeSync(fd); }
        }
      } catch {
        skipped++;
      }
    };

    try {
      for (const root of scanRoots) await walk(root, root.path);
      if (accessibleRoots.length) {
        const existing = db.prepare(`SELECT id, file_path, source FROM records`).all() as Array<{ id: string; file_path: string | null; source: string | null }>;
        const toDelete: string[] = [];
        for (const row of existing) {
          if (row.source && row.source !== 'syn') {
            toDelete.push(row.id);
            continue;
          }
          if (seenIds.has(row.id)) continue;
          if (row.file_path) {
            const belongsToAccessible = accessibleRoots.some(
              (r) => row.file_path === r.resolvedPath || row.file_path!.startsWith(r.resolvedPath + path.sep),
            );
            if (belongsToAccessible) toDelete.push(row.id);
          }
        }
        if (toDelete.length) {
          deletedAny = true;
          db.exec('BEGIN');
          try {
            for (const id of toDelete) {
              stmtDeleteSearch.run(id);
              stmtDeleteRecord.run(id);
            }
            db.exec('COMMIT');
          } catch (e) { db.exec('ROLLBACK'); throw e; }
        }
      }
      const nextStatus = { files, skipped, seconds: (Date.now() - start) / 1000, scannedAt: Date.now() };
      db.prepare(`INSERT OR REPLACE INTO meta(key, value) VALUES('status', ?)`).run(JSON.stringify(nextStatus));
      const freelist = (db.prepare(`PRAGMA freelist_count`).get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0;
      if (deletedAny || freelist > 128) {
        db.exec(`VACUUM; PRAGMA wal_checkpoint(TRUNCATE);`);
      }
      this.status = nextStatus;
      this.statusLoaded = true;
    } finally { db.close(); }
    return this.status;
  }
  search(query = '') {
    const terms = query.trim().split(/\s+/u).filter(Boolean);
    const strategy = !terms.length ? 'recent' : terms.some((t) => [...t].length < 3) ? 'like' : 'fts';
    const readOnly = isReadOnlyMachine(this.dataDir);
    let db = readOnly ? this.openReadOnly() : this.open();
    if (!db) return { strategy, items: [], status: this.status };
    try {
      const runQuery = (conn: DatabaseSync) => {
        if (strategy === 'recent') {
          return conn.prepare(
            `SELECT id, session_id, source, title, preview, cwd, model, messages, updated_at
             FROM records
             WHERE source = 'syn'
             ORDER BY updated_at DESC
             LIMIT 100`,
          ).all() as Array<Record<string, unknown>>;
        }
        if (strategy === 'like') {
          return conn.prepare(
            `SELECT r.id, r.session_id, r.source, r.title, r.preview, r.cwd, r.model, r.messages, r.updated_at, r.anchors_json, s.body
             FROM records r
             JOIN search s ON s.id = r.id
             WHERE r.source = 'syn' AND ${terms.map(() => "(s.title || char(10) || s.body) LIKE '%' || ? || '%' ESCAPE '\\'").join(' AND ')}
             ORDER BY r.updated_at DESC
             LIMIT 100`,
          ).all(...terms.map((t) => t.replace(/[\\%_]/g, '\\$&'))) as Array<Record<string, unknown>>;
        }
        return conn.prepare(
          `SELECT r.id, r.session_id, r.source, r.title, r.preview, r.cwd, r.model, r.messages, r.updated_at, r.anchors_json, s.body
           FROM search s
           JOIN records r ON r.id = s.id
           WHERE r.source = 'syn' AND search MATCH ?
           ORDER BY r.updated_at DESC
           LIMIT 100`,
        ).all(terms.map((t) => '"' + t.replace(/"/g, '""') + '"').join(' AND ')) as Array<Record<string, unknown>>;
      };

      let rows: Array<Record<string, unknown>>;
      try {
        rows = runQuery(db);
      } catch (error) {
        if (!isCorruptSqliteError(error)) throw error;
        if (readOnly) return { strategy, items: [], status: this.status };
        try { db.close(); } catch { /* ignore */ }
        this.quarantineCorruptIndex();
        db = this.open(true);
        rows = runQuery(db);
      }

      const lowerTerms = terms.map((t) => t.toLowerCase());
      return {
        strategy,
        items: rows.map((r) => {
          const body = typeof r.body === 'string' ? r.body : '';
          const fallbackPreview = String(r.preview ?? '');
          let anchors: AnchorSpan[] = [];
          if (typeof r.anchors_json === 'string' && r.anchors_json.length > 2) {
            try { anchors = JSON.parse(r.anchors_json) as AnchorSpan[]; } catch { anchors = []; }
          }
          const { previewText, matchedItemId } = resolveMatchedSnippet(body, fallbackPreview, anchors, lowerTerms);
          return {
            id: String(r.id),
            source: (r.source === 'syn' ? 'syn' : 'syn') as HistorySource,
            sessionId: String(r.session_id ?? ''),
            title: String(r.title ?? ''),
            body: '',
            preview: previewText,
            cwd: String(r.cwd ?? ''),
            model: String(r.model ?? ''),
            messages: Number(r.messages ?? 0),
            updatedAt: Number(r.updated_at ?? 0),
            ...(matchedItemId ? { matchedItemId } : {}),
          } satisfies HistoryRecord;
        }),
        status: this.status,
      };
    } finally { db.close(); }
  }
  get(id: string): HistoryRecord {
    const readOnly = isReadOnlyMachine(this.dataDir);
    let db = readOnly ? this.openReadOnly() : this.open();
    if (!db) throw httpError(404, '历史会话不存在');
    try {
      let row: Record<string, unknown> | undefined;
      try {
        row = db.prepare(
          `SELECT r.id, r.session_id, r.source, r.title, r.preview, r.cwd, r.model, r.messages, r.updated_at, s.body
           FROM records r
           LEFT JOIN search s ON s.id = r.id
           WHERE r.id = ?`,
        ).get(id) as Record<string, unknown> | undefined;
      } catch (error) {
        if (!isCorruptSqliteError(error)) throw error;
        if (readOnly) throw httpError(404, '历史会话不存在');
        try { db.close(); } catch { /* ignore */ }
        this.quarantineCorruptIndex();
        db = this.open(true);
        row = undefined;
      }
      if (!row) throw httpError(404, '历史会话不存在');
      return {
        id: String(row.id),
        source: (row.source === 'claude' || row.source === 'codex' ? row.source : 'syn') as HistorySource,
        sessionId: String(row.session_id ?? ''),
        title: String(row.title ?? ''),
        body: typeof row.body === 'string' ? row.body : '',
        preview: String(row.preview ?? ''),
        cwd: String(row.cwd ?? ''),
        model: String(row.model ?? ''),
        messages: Number(row.messages ?? 0),
        updatedAt: Number(row.updated_at ?? 0),
      };
    } finally { db.close(); }
  }
}
