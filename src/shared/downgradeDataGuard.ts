import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type DowngradeIncompatibleKind =
  | "room_threads"
  | "apikey_multikey_or_extended"
  | "sqlite_unreadable"
  | "apikey_metadata_unreadable"
  | "apikey_secrets_unreadable"
  | "apikey_secrets_inconsistent";

export interface DowngradeIncompatibleIssue {
  kind: DowngradeIncompatibleKind;
  detail: string;
}

export interface CheckDowngradeDataCompatibilityOptions {
  targetVersion: string;
  dataDir: string;
  dbPath?: string;
  apiKeyProvidersPath?: string;
  apiKeySecretsPath?: string;
}

export interface DowngradeDataCompatibilityResult {
  compatible: boolean;
  targetVersion: string;
  issues: DowngradeIncompatibleIssue[];
  message?: string;
  remediation?: string;
}

const LEGACY_037_REMEDIATION =
  "请先还原升级 0.3.8 前通过 `syn backup run` 生成的 0.3.7 数据备份（`syn backup restore`），确认数据已回滚到 0.3.7 状态后再执行版本回退。";

const SEMVER_CORE_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/i;

/** Returns true when `targetVersion` is semver `<= 0.3.7` (including 0.3.7 prereleases). */
export function isDowngradeTargetAtMost037(targetVersion: string): boolean {
  const match = SEMVER_CORE_RE.exec(targetVersion.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (major !== 0) return major < 0;
  if (minor !== 3) return minor < 3;
  return patch <= 7;
}

/** Returns true when `version` is semver `>= 0.3.8` (including 0.3.8 prereleases). */
export function isVersionAtLeast038(version: string): boolean {
  const match = SEMVER_CORE_RE.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (major !== 0) return major > 0;
  if (minor !== 3) return minor > 3;
  return patch >= 8;
}

function inspectRoomThreadsInSqlite(dbFile: string, issues: DowngradeIncompatibleIssue[]): void {
  if (!fs.existsSync(dbFile)) return;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'threads'")
      .get();
    if (!table) return;
    const cols = db.prepare("PRAGMA table_info(threads)").all() as Array<{ name?: unknown }>;
    if (!cols.some((c) => c.name === "origin_kind")) return;
    const row = db
      .prepare("SELECT COUNT(*) AS cnt FROM threads WHERE origin_kind = 'room'")
      .get() as { cnt?: unknown } | undefined;
    const count = Number(row?.cnt ?? 0);
    if (count > 0) {
      issues.push({
        kind: "room_threads",
        detail: `kernel.sqlite 中已有 ${count} 条 originKind="room" 讨论组线程（0.3.7 无法解析该枚举，会导致整机快照崩溃）`,
      });
    }
  } catch (err) {
    issues.push({
      kind: "sqlite_unreadable",
      detail: `无法只读校验 ${path.basename(dbFile)}：${err instanceof Error ? err.message : String(err)}`,
    });
  } finally {
    db?.close();
  }
}

function hasIncompatible038ApiKeyProvider(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "unknown-entry";
  const rec = raw as Record<string, unknown>;
  const providerId = typeof rec.providerId === "string" && rec.providerId.trim() ? rec.providerId.trim() : "";
  if (!providerId) return "unknown-entry";
  const hasMultiKeyCount = typeof rec.keyCount === "number" && rec.keyCount > 1;
  const keys = Array.isArray(rec.keys) ? rec.keys : undefined;
  const hasNonLegacyKeys = Boolean(
    keys &&
      (keys.length > 1 ||
        keys.some((k) => !k || typeof k !== "object" || (k as { id?: unknown }).id !== "default")),
  );
  const hasExtendedFields =
    rec.group !== undefined ||
    rec.autoRotate !== undefined ||
    rec.urgencyTier !== undefined ||
    rec.requiresNonUsNode !== undefined ||
    rec.skipReason !== undefined;
  return hasMultiKeyCount || hasNonLegacyKeys || hasExtendedFields ? providerId : null;
}

interface ParsedMetaSummary {
  exists: boolean;
  parseFailed: boolean;
  mtimeMs: number | null;
  providers: Map<string, { hasApiKey: boolean }>;
}

function inspectApiKeyProvidersMetadata(metaFile: string, issues: DowngradeIncompatibleIssue[]): ParsedMetaSummary {
  const summary: ParsedMetaSummary = { exists: false, parseFailed: false, mtimeMs: null, providers: new Map() };
  if (!fs.existsSync(metaFile)) return summary;
  summary.exists = true;
  try {
    summary.mtimeMs = fs.statSync(metaFile).mtimeMs;
    const raw = fs.readFileSync(metaFile, "utf8").trim();
    if (!raw) return summary;
    const parsed = JSON.parse(raw) as unknown;
    const providers =
      parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray((parsed as { providers?: unknown }).providers)
        ? ((parsed as { providers: unknown[] }).providers)
        : [];
    const incompatibleIds: string[] = [];
    for (const item of providers) {
      const hit = hasIncompatible038ApiKeyProvider(item);
      if (hit) incompatibleIds.push(hit);
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        const pid = typeof rec.providerId === "string" ? rec.providerId.trim().toLowerCase() : "";
        if (pid) summary.providers.set(pid, { hasApiKey: rec.hasApiKey === true });
      }
    }
    if (incompatibleIds.length > 0) {
      issues.push({
        kind: "apikey_multikey_or_extended",
        detail: `api-key-providers.json 含 0.3.7 不兼容的多密钥对象或扩展渠道配置（${incompatibleIds.join("、")}）`,
      });
    }
  } catch (err) {
    summary.parseFailed = true;
    issues.push({
      kind: "apikey_metadata_unreadable",
      detail: `无法解析 ${path.basename(metaFile)}：${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return summary;
}

interface ParsedSecretBoxMeta {
  ok: true;
  sha256: string;
  ciphertextBytes: number;
  mtimeMs: number;
}

function inspectSecretEnvelopeReadOnly(
  secretsFile: string,
): ParsedSecretBoxMeta | { ok: false; reason: string } {
  try {
    const stat = fs.lstatSync(secretsFile);
    if (!stat.isFile()) return { ok: false, reason: "密钥文件不是普通文件" };
    const rawBytes = fs.readFileSync(secretsFile);
    const trimmed = rawBytes.toString("utf8").trim();
    if (!trimmed) return { ok: false, reason: "密钥文件为空" };
    const box = JSON.parse(trimmed) as { v?: unknown; nonce?: unknown; tag?: unknown; data?: unknown };
    if (
      !box ||
      typeof box !== "object" ||
      box.v !== 1 ||
      typeof box.nonce !== "string" ||
      typeof box.tag !== "string" ||
      typeof box.data !== "string"
    ) {
      return { ok: false, reason: "密文信封结构异常或版本不兼容" };
    }
    const nonce = Buffer.from(box.nonce, "base64");
    const tag = Buffer.from(box.tag, "base64");
    const data = Buffer.from(box.data, "base64");
    if (nonce.length !== 12 || tag.length !== 16 || data.length === 0) {
      return { ok: false, reason: "密文参数长度异常" };
    }
    return {
      ok: true,
      sha256: createHash("sha256").update(rawBytes).digest("hex"),
      ciphertextBytes: data.length,
      mtimeMs: stat.mtimeMs,
    };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function inspectApiKeySecretsConsistency(
  secretsFile: string,
  meta: ParsedMetaSummary,
  issues: DowngradeIncompatibleIssue[],
): void {
  if (!fs.existsSync(secretsFile)) return;
  const envelope = inspectSecretEnvelopeReadOnly(secretsFile);
  if (!envelope.ok) {
    issues.push({
      kind: "apikey_secrets_unreadable",
      detail: `存在 ${path.basename(secretsFile)} 密钥密文文件但无法校验其 0.3.7 兼容性（${envelope.reason}）`,
    });
    return;
  }

  const formatFile = path.join(path.dirname(secretsFile), "api-key-providers.format.json");
  if (fs.existsSync(formatFile)) {
    let formatObj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(fs.readFileSync(formatFile, "utf8").trim()) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("格式描述文件结构无效");
      }
      formatObj = parsed as Record<string, unknown>;
    } catch (err) {
      issues.push({
        kind: "apikey_secrets_unreadable",
        detail: `无法解析 ${path.basename(formatFile)}：${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    if (formatObj.secretsSha256 !== envelope.sha256) {
      issues.push({
        kind: "apikey_secrets_inconsistent",
        detail: `${path.basename(secretsFile)} 与密钥格式摘要校验不一致，可能存在未完成的写入`,
      });
      return;
    }

    const multiOrExtendedIds = Array.isArray(formatObj.multiOrExtendedIds)
      ? formatObj.multiOrExtendedIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
    if (formatObj.hasMultiKeyOrExtended === true || multiOrExtendedIds.length > 0) {
      issues.push({
        kind: "apikey_multikey_or_extended",
        detail: `${path.basename(secretsFile)} 含 0.3.7 不兼容的多密钥或扩展密钥结构（${multiOrExtendedIds.join("、") || "unknown"}）`,
      });
    }

    const secretProviderIds = new Set(
      Array.isArray(formatObj.providerIds)
        ? formatObj.providerIds
            .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
            .map((x) => x.trim().toLowerCase())
        : [],
    );
    const inconsistentIds = new Set<string>();
    for (const pid of secretProviderIds) {
      const metaRow = meta.providers.get(pid);
      if (!meta.exists || meta.parseFailed || !metaRow || !metaRow.hasApiKey) {
        inconsistentIds.add(pid);
      }
    }
    if (meta.exists && !meta.parseFailed) {
      for (const [pid, info] of meta.providers.entries()) {
        if (info.hasApiKey && !secretProviderIds.has(pid)) {
          inconsistentIds.add(pid);
        }
      }
    }
    if (inconsistentIds.size > 0) {
      issues.push({
        kind: "apikey_secrets_inconsistent",
        detail: `${path.basename(secretsFile)} 与 api-key-providers.json 公开元数据不一致（${[...inconsistentIds].join("、")}）`,
      });
    }
    return;
  }

  // Fallback when no 0.3.8 format digest exists alongside the ciphertext file:
  // block conservatively if metadata is missing/unreadable, if non-empty ciphertext exists
  // with zero keyed metadata entries, or if secrets were written after metadata (partial write drift).
  const hasAnyMetaKey = [...meta.providers.values()].some((p) => p.hasApiKey);
  if (!meta.exists || meta.parseFailed) {
    if (envelope.ciphertextBytes > 2) {
      issues.push({
        kind: "apikey_secrets_inconsistent",
        detail: `存在 ${path.basename(secretsFile)} 密钥密文文件但缺少可读的 api-key-providers.json 公开元数据`,
      });
    }
    return;
  }
  if (!hasAnyMetaKey && envelope.ciphertextBytes > 2) {
    issues.push({
      kind: "apikey_secrets_inconsistent",
      detail: `${path.basename(secretsFile)} 含未在 api-key-providers.json 中登记的孤立密钥`,
    });
    return;
  }
  if (meta.mtimeMs !== null && envelope.mtimeMs > meta.mtimeMs + 10) {
    issues.push({
      kind: "apikey_secrets_inconsistent",
      detail: `${path.basename(secretsFile)} 更新时间晚于 api-key-providers.json，可能存在未落盘的 0.3.8 密钥变更`,
    });
  }
}

/**
 * Lightweight rollback data-compatibility guard for `selfUpgrade` (`switchLocked` / `applyVersion` / `rollbackVersion`).
 * Blocks switching to `<= 0.3.7` when the data directory already contains 0.3.8-only
 * `originKind="room"` threads, multi-key/extended API-key provider structures, or secret/metadata drift.
 */
export function checkDowngradeDataCompatibility(
  options: CheckDowngradeDataCompatibilityOptions,
): DowngradeDataCompatibilityResult {
  const targetVersion = options.targetVersion.trim();
  if (!isDowngradeTargetAtMost037(targetVersion)) {
    return { compatible: true, targetVersion, issues: [] };
  }
  const issues: DowngradeIncompatibleIssue[] = [];
  const dbFile = options.dbPath ?? path.join(options.dataDir, "kernel.sqlite");
  const metaFile =
    options.apiKeyProvidersPath ?? path.join(options.dataDir, "account-gateway", "api-key-providers.json");
  const secretsFile =
    options.apiKeySecretsPath ?? path.join(options.dataDir, "secrets", "api-key-providers.enc.json");

  inspectRoomThreadsInSqlite(dbFile, issues);
  const metaSummary = inspectApiKeyProvidersMetadata(metaFile, issues);
  inspectApiKeySecretsConsistency(secretsFile, metaSummary, issues);

  if (issues.length === 0) {
    return { compatible: true, targetVersion, issues: [] };
  }
  const summary = issues.map((i) => i.detail).join("；");
  return {
    compatible: false,
    targetVersion,
    issues,
    remediation: LEGACY_037_REMEDIATION,
    message: `拒绝回退到 ${targetVersion}：检测到当前数据目录存在 0.3.7 不兼容数据（${summary}）。${LEGACY_037_REMEDIATION}`,
  };
}

export function assertDowngradeDataCompatible(options: CheckDowngradeDataCompatibilityOptions): void {
  const result = checkDowngradeDataCompatibility(options);
  if (!result.compatible) {
    throw new Error(result.message ?? `拒绝回退到 ${options.targetVersion}：数据不兼容`);
  }
}
