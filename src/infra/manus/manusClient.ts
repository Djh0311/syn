import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  MANUS_LEDGER_MAX_BYTES,
  MANUS_LEDGER_MAX_ITEMS,
  MANUS_TERMINAL_STATUSES,
  ManusConfigTestOutput,
  ManusDownloadInput,
  ManusDownloadOutput,
  ManusReplyInput,
  ManusReplyOutput,
  ManusSafeTaskId,
  ManusStatusInput,
  ManusStatusOutput,
  ManusSubmitInput,
  ManusSubmitOutput,
  ManusTaskLedger,
  ManusTaskRecord,
  ManusTasksListInput,
  ManusTasksListOutput,
  type ManusArtifact,
  type ManusDownloadedFile,
  type ManusTaskStatus,
} from "../../shared/contracts/manus";
import { redactSecrets } from "../../shared/redaction";
import { ManusSecretStore, normalizeManusBaseUrl } from "./manusSecretStore";

export class ManusClientError extends Error {
  constructor(
    message: string,
    readonly statusCode = 500,
    readonly code = "MANUS_CLIENT_ERROR",
  ) {
    super(message);
    this.name = "ManusClientError";
  }
}

export interface ManusClientOptions {
  dataDir: string;
  secretStore?: ManusSecretStore;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_DOWNLOAD_REDIRECTS = 5;
type LedgerItem = ManusTaskLedger["items"][number];

function sanitizeErrorText(raw: string, apiKey?: string): string {
  const cleaned = redactSecrets(raw);
  return apiKey?.trim() ? cleaned.split(apiKey.trim()).join("[REDACTED]") : cleaned;
}

function summarizePrompt(prompt: string, maxLen = 140): string {
  const singleLine = prompt.replace(/\s+/g, " ").trim();
  return singleLine.length <= maxLen ? singleLine : `${singleLine.slice(0, maxLen - 1)}…`;
}

function normalizeStatus(raw: unknown): ManusTaskStatus {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (v === "queued" || v === "pending" || v === "created") return "queued";
  if (v === "running" || v === "in_progress" || v === "processing" || v === "started") return "running";
  if (v === "waiting_input" || v === "waiting" || v === "ask" || v === "needs_input" || v === "paused") return "waiting_input";
  if (v === "completed" || v === "done" || v === "succeeded" || v === "success") return "completed";
  if (v === "failed" || v === "error") return "failed";
  if (v === "cancelled" || v === "canceled") return "cancelled";
  return "running";
}

function pickString(row: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = row[key];
    if (typeof val === "string" && val.trim()) return val;
  }
  return undefined;
}

function extractOutputAndArtifacts(raw: Record<string, unknown>): { outputText?: string; artifacts: ManusArtifact[] } {
  const textParts: string[] = [];
  const artifacts: ManusArtifact[] = [];

  const pushArtifact = (item: unknown, fallbackIdx: number) => {
    if (!item || typeof item !== "object") return;
    const row = item as Record<string, unknown>;
    const name = pickString(row, "name", "fileName", "filename", "title") ?? `artifact-${fallbackIdx + 1}`;
    const url = pickString(row, "url", "fileUrl", "downloadUrl");
    const mimeType = pickString(row, "mimeType", "contentType");
    const rawSize = typeof row.sizeBytes === "number" ? row.sizeBytes : row.size;
    const sizeBytes = typeof rawSize === "number" && Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : undefined;
    artifacts.push({
      ...(typeof row.id === "string" && row.id ? { id: row.id } : {}),
      name,
      ...(url ? { url } : {}),
      ...(mimeType ? { mimeType } : {}),
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    });
  };

  for (const field of ["artifacts", "attachments", "files"]) {
    const list = raw[field];
    if (Array.isArray(list)) list.forEach((item, idx) => pushArtifact(item, idx));
  }

  const directText = pickString(raw, "outputText", "result", "message", "output");
  if (directText) {
    textParts.push(directText);
  } else if (Array.isArray(raw.output)) {
    for (const msg of raw.output) {
      if (!msg || typeof msg !== "object") continue;
      const m = msg as Record<string, unknown>;
      if (typeof m.text === "string" && m.text.trim()) textParts.push(m.text);
      if (typeof m.content === "string" && m.content.trim()) {
        textParts.push(m.content);
      } else if (Array.isArray(m.content)) {
        for (const block of m.content) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          if (typeof b.text === "string" && b.text.trim()) textParts.push(b.text);
          if ((b.type === "output_file" || typeof b.fileUrl === "string" || typeof b.url === "string") && (b.fileUrl || b.url)) {
            pushArtifact(b, artifacts.length);
          }
        }
      }
    }
  }

  return { ...(textParts.length > 0 ? { outputText: textParts.join("\n\n") } : {}), artifacts };
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + "\n", "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Resolves a path by calling realpath on its deepest existing ancestor to catch symlink escapes. */
function resolveWithRealAncestor(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const tail: string[] = [];
  let cursor = resolved;
  while (true) {
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isSymbolicLink() && !fs.existsSync(cursor)) {
        throw new ManusClientError(`拒绝下载：路径包含悬空符号链接 (${cursor})`, 403, "MANUS_PATH_FORBIDDEN");
      }
      const realAncestor = fs.realpathSync(cursor);
      return tail.length > 0 ? path.join(realAncestor, ...tail.reverse()) : realAncestor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolved;
    tail.push(path.basename(cursor));
    cursor = parent;
  }
}

function isPathInside(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function sanitizeArtifactFilename(rawName: string, index: number, used: Set<string>): string {
  const baseOnly = (rawName.split(/[\\/]/).pop() ?? "").replace(/[\x00-\x1f\x7f]/g, "");
  let safe = baseOnly.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  if (!safe || safe === "." || safe === "..") safe = `artifact-${index + 1}`;
  const ext = path.extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  let candidate = safe;
  let n = 2;
  while (used.has(candidate)) {
    candidate = `${stem}-${n}${ext}`;
    n++;
  }
  used.add(candidate);
  return candidate;
}

export class ManusClient {
  private readonly dataDir: string;
  private readonly secretStore: ManusSecretStore;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly baseUrlOverride?: string;
  private readonly apiKeyOverride?: string;
  private readonly timeoutMs: number;
  private readonly ledgerPath: string;

  constructor(options: ManusClientOptions) {
    this.dataDir = path.resolve(options.dataDir);
    this.now = options.now ?? (() => new Date());
    this.secretStore = options.secretStore ?? new ManusSecretStore(this.dataDir, { now: this.now });
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.baseUrlOverride = options.baseUrl ? normalizeManusBaseUrl(options.baseUrl) : undefined;
    this.apiKeyOverride = options.apiKey?.trim() || undefined;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.ledgerPath = path.join(this.dataDir, "modules", "manus-tasks.json");
  }

  getLedgerPath(): string {
    return this.ledgerPath;
  }

  private resolveConnection(requireKey: boolean): { apiKey?: string; baseUrl: string; connectionId?: string } {
    const stored = this.secretStore.getClientConfig();
    const apiKey = this.apiKeyOverride ?? stored.apiKey;
    const baseUrl = this.baseUrlOverride ?? stored.baseUrl;
    if (requireKey && !apiKey) {
      throw new ManusClientError("Manus API Key 未配置，请先在配置抽屉或 CLI 中设置", 400, "MANUS_NOT_CONFIGURED");
    }
    const connectionId = apiKey === stored.apiKey && baseUrl === stored.baseUrl ? stored.connectionId : undefined;
    return { apiKey, baseUrl, connectionId };
  }

  private async requestJson(
    method: "GET" | "POST",
    pathname: string,
    body?: unknown,
    expectedConnectionId?: string,
  ): Promise<{ data: Record<string, unknown>; apiKey: string; connectionId?: string }> {
    const { apiKey, baseUrl, connectionId } = this.resolveConnection(true);
    if (expectedConnectionId && connectionId !== expectedConnectionId) {
      throw new ManusClientError("Manus 任务绑定的连接已变更", 409, "MANUS_CONNECTION_CHANGED");
    }
    const url = `${baseUrl}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
    const headers: Record<string, string> = {
      API_KEY: apiKey!,
      accept: "application/json",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    };
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const msg = sanitizeErrorText(error instanceof Error ? error.message : String(error), apiKey);
      throw new ManusClientError(`请求 Manus API 失败: ${msg}`, 502, "MANUS_NETWORK_ERROR");
    }
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { rawText: text };
    }
    if (!res.ok) {
      const row = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
      const detail = pickString(row, "error", "message", "detail") ?? `HTTP ${res.status}`;
      const status = res.status >= 400 && res.status < 500 ? res.status : 502;
      throw new ManusClientError(`Manus API 返回错误 (${res.status}): ${sanitizeErrorText(detail, apiKey)}`, status, "MANUS_UPSTREAM_ERROR");
    }
    const data = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
    return { data, apiKey: apiKey!, connectionId };
  }

  private readLedger(): ManusTaskLedger {
    try {
      return ManusTaskLedger.parse(JSON.parse(fs.readFileSync(this.ledgerPath, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, updatedAt: this.now().toISOString(), items: [], truncatedCount: 0 };
      }
      const stamp = `${this.now().getTime()}`;
      let corruptPath = `${this.ledgerPath}.corrupt-${stamp}`;
      if (fs.existsSync(corruptPath)) {
        corruptPath = `${corruptPath}-${randomBytes(4).toString("hex")}`;
      }
      try {
        if (fs.existsSync(this.ledgerPath)) {
          fs.renameSync(this.ledgerPath, corruptPath);
          console.warn(`[manus] 任务账本已损坏，已隔离备份至 ${corruptPath}:`, error);
        } else {
          console.warn("[manus] 读取任务账本失败，已按空账本降级:", error);
        }
      } catch (renameError) {
        console.warn(`[manus] 隔离损坏任务账本失败 (${corruptPath})，已按空账本降级:`, renameError, error);
      }
      return { version: 1, updatedAt: this.now().toISOString(), items: [], truncatedCount: 0 };
    }
  }

  private writeLedger(items: LedgerItem[], previousTruncated = 0): ManusTaskLedger {
    const nowIso = this.now().toISOString();
    const deduped = new Map<string, LedgerItem>();
    for (const item of items) {
      const existing = deduped.get(item.taskId);
      if (!existing || item.updatedAt >= existing.updatedAt) deduped.set(item.taskId, item);
    }
    const sorted = [...deduped.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    let truncatedCount = previousTruncated;

    const buildEnvelope = (list: LedgerItem[]): ManusTaskLedger => ({
      version: 1,
      updatedAt: nowIso,
      items: list,
      ...(truncatedCount > 0 ? { truncatedCount } : {}),
    });

    const exceedsLimits = (list: LedgerItem[]) =>
      list.length > MANUS_LEDGER_MAX_ITEMS ||
      Buffer.byteLength(JSON.stringify(buildEnvelope(list), null, 2) + "\n", "utf8") > MANUS_LEDGER_MAX_BYTES;

    while (exceedsLimits(sorted) && sorted.length > 0) {
      let oldestTerminalIdx = -1;
      let oldestTerminalTime = "";
      for (let i = 0; i < sorted.length; i++) {
        if (!MANUS_TERMINAL_STATUSES.has(sorted[i].status)) continue;
        const ts = sorted[i].completedAt ?? sorted[i].updatedAt ?? sorted[i].createdAt;
        if (oldestTerminalIdx === -1 || ts < oldestTerminalTime) {
          oldestTerminalIdx = i;
          oldestTerminalTime = ts;
        }
      }
      if (oldestTerminalIdx !== -1) {
        sorted.splice(oldestTerminalIdx, 1);
        truncatedCount++;
        continue;
      }
      const TRUNC_SUFFIX = "…[truncated]";
      const MAX_OUTPUT = 512;
      const largeOutputIdx = sorted.findIndex((row) => row.outputText && row.outputText.length > MAX_OUTPUT);
      if (largeOutputIdx !== -1) {
        sorted[largeOutputIdx] = {
          ...sorted[largeOutputIdx],
          outputText: `${sorted[largeOutputIdx].outputText!.slice(0, MAX_OUTPUT - TRUNC_SUFFIX.length)}${TRUNC_SUFFIX}`,
        };
        continue;
      }
      sorted.pop();
      truncatedCount++;
    }

    const ledger = buildEnvelope(sorted);
    writeJsonAtomic(this.ledgerPath, ledger);
    return ledger;
  }

  private upsertTaskRecord(record: ManusTaskRecord, connectionId?: string, ledger = this.readLedger()): ManusTaskRecord {
    this.writeLedger([{ ...record, connectionId }, ...ledger.items.filter((item) => item.taskId !== record.taskId)], ledger.truncatedCount ?? 0);
    return record;
  }

  private mergeRemoteTask(
    raw: Record<string, unknown>,
    fallback: { taskId?: string; title?: string; promptSummary?: string; existing?: ManusTaskRecord },
    apiKey?: string,
  ): ManusTaskRecord {
    const nowIso = this.now().toISOString();
    const taskId = pickString(raw, "task_id", "taskId", "id") ?? fallback.taskId;
    if (!ManusSafeTaskId.safeParse(taskId).success || !taskId || (fallback.taskId && taskId !== fallback.taskId)) {
      throw new ManusClientError("Manus API 响应中的 task_id 缺失或不匹配", 502, "MANUS_INVALID_RESPONSE");
    }
    const { existing } = fallback;
    const status = raw.status !== undefined ? normalizeStatus(raw.status) : (existing?.status ?? "queued");
    const { outputText, artifacts } = extractOutputAndArtifacts(raw);
    const title = pickString(raw, "task_title", "title") ?? fallback.title ?? existing?.title;
    const taskUrl = pickString(raw, "task_url", "taskUrl", "url") ?? existing?.taskUrl;
    const errorMsg = typeof raw.error === "string" && raw.error ? sanitizeErrorText(raw.error, apiKey) : existing?.error;
    const completedAt = MANUS_TERMINAL_STATUSES.has(status)
      ? (typeof raw.completedAt === "string" && raw.completedAt) || existing?.completedAt || nowIso
      : undefined;

    return ManusTaskRecord.parse({
      taskId,
      status,
      ...(title ? { title } : {}),
      promptSummary: fallback.promptSummary ?? existing?.promptSummary ?? title ?? taskId,
      ...(taskUrl ? { taskUrl } : {}),
      ...(typeof raw.model === "string" && raw.model ? { model: raw.model } : existing?.model ? { model: existing.model } : {}),
      createdAt: (typeof raw.createdAt === "string" && raw.createdAt) || existing?.createdAt || nowIso,
      updatedAt: nowIso,
      ...(completedAt ? { completedAt } : {}),
      ...(outputText !== undefined ? { outputText: sanitizeErrorText(outputText, apiKey) } : existing?.outputText !== undefined ? { outputText: existing.outputText } : {}),
      ...(errorMsg ? { error: errorMsg } : {}),
      artifacts: artifacts.length > 0 ? artifacts.map((artifact) => ({
        ...artifact, name: sanitizeErrorText(artifact.name, apiKey),
      })) : (existing?.artifacts ?? []),
      ...(existing?.downloadDir ? { downloadDir: existing.downloadDir } : {}),
      ...(existing?.downloadedPaths ? { downloadedPaths: existing.downloadedPaths } : {}),
    });
  }

  async testConnection(): Promise<ManusConfigTestOutput> {
    const started = Date.now();
    const { apiKey, baseUrl } = this.resolveConnection(false);
    if (!apiKey) {
      return ManusConfigTestOutput.parse({ ok: false, message: "尚未配置 Manus API Key", status: this.secretStore.getStatus() });
    }
    try {
      const res = await this.fetchImpl(`${baseUrl}/tasks?limit=1`, {
        method: "GET",
        headers: { API_KEY: apiKey, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(Math.min(this.timeoutMs, 10_000)),
      });
      const latencyMs = Math.max(0, Date.now() - started);
      const status = this.secretStore.recordTestResult(res.ok);
      if (res.ok) {
        return ManusConfigTestOutput.parse({ ok: true, message: `连接成功 (${latencyMs}ms)`, latencyMs, status });
      }
      const hint = res.status === 401 || res.status === 403 ? "API Key 无效或无权限" : `HTTP ${res.status}`;
      return ManusConfigTestOutput.parse({ ok: false, message: `连接失败：${hint}`, latencyMs, status });
    } catch (error) {
      const latencyMs = Math.max(0, Date.now() - started);
      const status = this.secretStore.recordTestResult(false);
      const msg = sanitizeErrorText(error instanceof Error ? error.message : String(error), apiKey);
      return ManusConfigTestOutput.parse({ ok: false, message: `连接失败：${msg}`, latencyMs, status });
    }
  }

  async submitTask(rawInput: ManusSubmitInput, expectedConnectionId?: string): Promise<ManusSubmitOutput> {
    const input = ManusSubmitInput.parse(rawInput);
    const body: Record<string, unknown> = {
      prompt: input.prompt,
      ...(input.taskMode ? { taskMode: input.taskMode } : {}),
      ...(input.agentProfile ? { agentProfile: input.agentProfile } : {}),
      ...(input.locale ? { locale: input.locale } : {}),
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    };
    const { data, apiKey, connectionId } = await this.requestJson("POST", "/tasks", body, expectedConnectionId);
    const task = this.upsertTaskRecord(
      this.mergeRemoteTask(data, { title: input.title, promptSummary: summarizePrompt(input.prompt) }, apiKey),
      connectionId,
    );
    return ManusSubmitOutput.parse({ ok: true, task });
  }

  async getTaskStatus(rawInput: ManusStatusInput, pollConnectionId?: string): Promise<ManusStatusOutput> {
    const input = ManusStatusInput.parse(rawInput);
    if (input.refresh === false && !pollConnectionId) {
      const existing = this.readLedger().items.find((item) => item.taskId === input.taskId);
      if (!existing) throw new ManusClientError(`本地账本中未找到 Manus 任务: ${input.taskId}`, 404, "MANUS_TASK_NOT_FOUND");
      return ManusStatusOutput.parse({ ok: true, task: existing, source: "ledger" });
    }
    const { data, apiKey, connectionId } = await this.requestJson("GET", `/tasks/${encodeURIComponent(input.taskId)}`, undefined, pollConnectionId);
    const taskId = input.taskId;
    if (pollConnectionId) {
      const task = this.mergeRemoteTask(data, { taskId }, apiKey);
      // Transcript delivery is independent of the bounded local ledger. Only enrich an existing,
      // verified row, and never use its content for the result sent back to the conversation.
      try {
        const ledger = this.readLedger();
        const existing = ledger.items.find((item) => item.taskId === taskId && item.connectionId === pollConnectionId);
        if (existing && this.resolveConnection(false).connectionId === pollConnectionId &&
          (!MANUS_TERMINAL_STATUSES.has(existing.status) || MANUS_TERMINAL_STATUSES.has(task.status))) {
          const snapshot = this.mergeRemoteTask(data, { taskId, existing }, apiKey);
          if (JSON.stringify(snapshot) !== JSON.stringify(ManusTaskRecord.parse({ ...existing, updatedAt: snapshot.updatedAt }))) {
            this.upsertTaskRecord(snapshot, pollConnectionId, ledger);
          }
        }
      } catch {
        console.warn("[manus] 无法同步任务账本，继续回传已校验的结果");
      }
      return ManusStatusOutput.parse({ ok: true, task, source: "remote" });
    }
    const ledger = this.readLedger();
    const existing = ledger.items.find((item) => item.taskId === taskId && item.connectionId === connectionId);
    const task = this.upsertTaskRecord(this.mergeRemoteTask(data, { taskId, existing }, apiKey), connectionId, ledger);
    return ManusStatusOutput.parse({ ok: true, task, source: "remote" });
  }

  async replyTask(rawInput: ManusReplyInput): Promise<ManusReplyOutput> {
    const input = ManusReplyInput.parse(rawInput);
    const { data, apiKey, connectionId } = await this.requestJson("POST", "/tasks", { taskId: input.taskId, prompt: input.message });
    const ledger = this.readLedger();
    const existing = ledger.items.find((item) => item.taskId === input.taskId && item.connectionId === connectionId);
    const task = this.upsertTaskRecord(
      this.mergeRemoteTask({ status: "running", ...data }, { taskId: input.taskId, existing }, apiKey),
      connectionId,
      ledger,
    );
    return ManusReplyOutput.parse({ ok: true, task });
  }

  resolveSafeDownloadDir(taskId: string, targetDir: string | undefined, allowedProjectRoots: string[]): string {
    const safeTaskId = ManusSafeTaskId.parse(taskId);
    const defaultDir = path.join(this.dataDir, "manus-outputs", safeTaskId);
    const resolvedTarget = path.resolve(targetDir?.trim() ? targetDir.trim() : defaultDir);
    const realTarget = resolveWithRealAncestor(resolvedTarget);
    const defaultRoot = path.join(resolveWithRealAncestor(this.dataDir), "manus-outputs", safeTaskId);
    const realRoots = [defaultRoot, ...allowedProjectRoots.map((r) => r.trim()).filter(Boolean).map(resolveWithRealAncestor)];
    if (!realRoots.some((root) => isPathInside(realTarget, root))) {
      throw new ManusClientError(
        `拒绝下载：目标目录 ${resolvedTarget} 不在已登记项目目录或允许的 manus-outputs 目录内`,
        403,
        "MANUS_PATH_FORBIDDEN",
      );
    }
    fs.mkdirSync(resolvedTarget, { recursive: true });
    const postRealTarget = fs.realpathSync(resolvedTarget);
    if (!realRoots.some((root) => isPathInside(postRealTarget, root))) {
      throw new ManusClientError("拒绝下载：创建目录后检测到越界符号链接", 403, "MANUS_PATH_FORBIDDEN");
    }
    return postRealTarget;
  }

  async downloadTaskArtifacts(
    rawInput: ManusDownloadInput & { allowedProjectRoots: string[] },
  ): Promise<ManusDownloadOutput> {
    const input = ManusDownloadInput.parse(rawInput);
    const safeDir = this.resolveSafeDownloadDir(input.taskId, input.targetDir, rawInput.allowedProjectRoots);
    const { apiKey, baseUrl, connectionId } = this.resolveConnection(false);
    const { task } = await this.getTaskStatus({ taskId: input.taskId, refresh: true });
    const apiOrigin = new URL(baseUrl).origin;

    const usedNames = new Set<string>();
    const files: ManusDownloadedFile[] = [];
    const updatedArtifacts: ManusArtifact[] = [];

    const writeArtifactFile = (fileName: string, content: Buffer) => {
      const destPath = path.resolve(safeDir, fileName);
      if (path.dirname(destPath) !== safeDir) {
        throw new ManusClientError(`拒绝写入越界文件名: ${fileName}`, 403, "MANUS_PATH_FORBIDDEN");
      }
      const existingStat = fs.lstatSync(destPath, { throwIfNoEntry: false });
      if (existingStat?.isSymbolicLink()) {
        throw new ManusClientError(`拒绝覆盖符号链接目标: ${fileName}`, 403, "MANUS_PATH_FORBIDDEN");
      }
      if (existingStat && input.overwrite === false) {
        throw new ManusClientError(`目标文件已存在且未开启 overwrite: ${fileName}`, 409, "MANUS_FILE_EXISTS");
      }
      fs.writeFileSync(destPath, content);
      files.push({ name: fileName, path: destPath, sizeBytes: content.byteLength });
      return destPath;
    };

    for (let i = 0; i < task.artifacts.length; i++) {
      const artifact = task.artifacts[i];
      if (!artifact.url) continue;
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(artifact.url, baseUrl);
      } catch {
        throw new ManusClientError(`产物下载地址不合法: ${artifact.name}`, 400, "MANUS_INVALID_ARTIFACT_URL");
      }
      if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
        throw new ManusClientError(`产物协议不受支持: ${parsedUrl.protocol}`, 403, "MANUS_INVALID_ARTIFACT_URL");
      }
      let currentUrl = parsedUrl;
      let res: Response;
      for (let redirects = 0; ; redirects++) {
        const headers: Record<string, string> =
          apiKey && currentUrl.origin === apiOrigin ? { API_KEY: apiKey } : {};
        try {
          res = await this.fetchImpl(currentUrl.toString(), {
            method: "GET",
            headers,
            redirect: "manual",
            signal: AbortSignal.timeout(this.timeoutMs),
          });
        } catch (error) {
          const msg = sanitizeErrorText(error instanceof Error ? error.message : String(error), apiKey);
          throw new ManusClientError(`下载产物 ${artifact.name} 失败: ${msg}`, 502, "MANUS_DOWNLOAD_FAILED");
        }
        if (!REDIRECT_STATUSES.has(res.status)) break;
        if (res.body && typeof res.body.cancel === "function") {
          res.body.cancel().catch((cancelErr) => {
            console.warn(`[manus] 释放重定向响应流失败 (${artifact.name}):`, cancelErr);
          });
        }
        if (redirects >= MAX_DOWNLOAD_REDIRECTS) {
          throw new ManusClientError(
            `下载产物 ${artifact.name} 失败: 重定向次数超过上限 (${MAX_DOWNLOAD_REDIRECTS})`,
            502,
            "MANUS_DOWNLOAD_FAILED",
          );
        }
        const location = res.headers?.get?.("location")?.trim();
        if (!location) {
          throw new ManusClientError(
            `下载产物 ${artifact.name} 失败: HTTP ${res.status} 缺少 Location 响应头`,
            502,
            "MANUS_DOWNLOAD_FAILED",
          );
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new ManusClientError(`产物重定向地址不合法: ${artifact.name}`, 400, "MANUS_INVALID_ARTIFACT_URL");
        }
        if (nextUrl.protocol !== "https:" && nextUrl.protocol !== "http:") {
          throw new ManusClientError(`产物协议不受支持: ${nextUrl.protocol}`, 403, "MANUS_INVALID_ARTIFACT_URL");
        }
        currentUrl = nextUrl;
      }
      if (!res.ok) {
        throw new ManusClientError(`下载产物 ${artifact.name} 失败: HTTP ${res.status}`, 502, "MANUS_DOWNLOAD_FAILED");
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const safeName = sanitizeArtifactFilename(artifact.name, i, usedNames);
      const destPath = writeArtifactFile(safeName, buf);
      updatedArtifacts.push({ ...artifact, name: safeName, sizeBytes: buf.byteLength, localPath: destPath });
    }

    if (files.length === 0 && task.outputText?.trim()) {
      const safeName = sanitizeArtifactFilename("manus-output.md", 0, usedNames);
      const destPath = writeArtifactFile(safeName, Buffer.from(task.outputText, "utf8"));
      updatedArtifacts.push({
        name: safeName,
        mimeType: "text/markdown",
        sizeBytes: Buffer.byteLength(task.outputText, "utf8"),
        localPath: destPath,
      });
    }

    const updatedTask: ManusTaskRecord = {
      ...task,
      updatedAt: this.now().toISOString(),
      artifacts: updatedArtifacts.length > 0 ? updatedArtifacts : task.artifacts,
      downloadDir: safeDir,
      downloadedPaths: files.map((f) => f.path),
    };
    if (this.resolveConnection(false).connectionId === connectionId) this.upsertTaskRecord(updatedTask, connectionId);

    return ManusDownloadOutput.parse({ ok: true, taskId: updatedTask.taskId, targetDir: safeDir, files, task: updatedTask });
  }

  listTasks(rawInput: ManusTasksListInput = {}): ManusTasksListOutput {
    const input = ManusTasksListInput.parse(rawInput);
    const ledger = this.readLedger();
    const filtered = input.status ? ledger.items.filter((item) => item.status === input.status) : ledger.items;
    const tasks = input.limit ? filtered.slice(0, input.limit) : filtered;
    return ManusTasksListOutput.parse({
      ok: true,
      tasks,
      total: filtered.length,
      truncatedCount: ledger.truncatedCount ?? 0,
      updatedAt: ledger.updatedAt,
    });
  }
}
