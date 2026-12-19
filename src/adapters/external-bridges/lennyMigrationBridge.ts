import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ALL_MIGRATION_IDS,
  Detection,
  LEGACY_V024_REASONS,
  MIGRATION_NAMES,
  MigrationBatchError,
  MigrationDriftError,
  MigrationPreflightError,
  MigrationReceiptJournal,
  Receipt,
  UPSTREAM_REASONS,
  type ApplyMigrationsOptions,
  type ApplyMigrationsResult,
  type DetectionResult,
  type MigrationContext,
  type MigrationId,
  type MigrationName,
  type MigrationReceipt,
  type MigrationStatusEntry,
  type MigrationUpgradeHooks,
  type MigrationV0,
  type PreflightBatchResult,
  type ReconcileMigrationsResult,
} from "../../shared/migrations";
import {
  detectSelector,
  finishSelector,
  preflightSelector,
  prepareSelector,
} from "../../../scripts/patch-account-strategy.mjs";
import * as selectorPatchModule from "../../../scripts/patch-account-strategy.mjs";
import {
  detectPiGatewayMigration,
  finishPiGatewayMigration,
  preflightPiGatewayMigration,
  preparePiGatewayMigration,
} from "../../../scripts/switch-lenny-entries.mjs";
import * as piEntriesModule from "../../../scripts/switch-lenny-entries.mjs";
import {
  detectAgyMigration,
  finishAgyMigration,
  preflightAgyMigration,
  prepareAgyMigration,
} from "../../../scripts/switch-lenny-native-patches.mjs";
import * as agyPatchModule from "../../../scripts/switch-lenny-native-patches.mjs";

export {
  ALL_MIGRATION_IDS,
  Detection,
  LEGACY_V024_REASONS,
  MIGRATION_NAMES,
  MigrationBatchError,
  MigrationDriftError,
  MigrationPreflightError,
  MigrationReceiptJournal,
  Receipt,
  UPSTREAM_REASONS,
  type ApplyMigrationsOptions,
  type ApplyMigrationsResult,
  type DetectionResult,
  type MigrationContext,
  type MigrationId,
  type MigrationName,
  type MigrationReceipt,
  type MigrationStatusEntry,
  type MigrationUpgradeHooks,
  type MigrationV0,
  type PreflightBatchResult,
  type ReconcileMigrationsResult,
};

export { detectSelector, detectPiGatewayMigration, detectAgyMigration };

const candidateSelectorPatch = (selectorPatchModule as unknown as { candidateSelectorPatch(source: string): { text: string } }).candidateSelectorPatch;
const candidatePiFile = (piEntriesModule as unknown as { candidatePiFile(relFile: string, source: string, gatewayOrigin?: string): { text: string } }).candidatePiFile;
const candidateAgyPatchedFile = (agyPatchModule as unknown as { candidateAgyPatchedFile(relFile: string, source: string): { text: string } }).candidateAgyPatchedFile;

const blocked = { state: "blocked", reason: "迁移需要显式绝对路径" } as const;
const RECEIPTS_REL = ["modules", "migrations", "v025-receipts.json"] as const;
const MAX_JOURNAL_BYTES = 2 * 1024 * 1024;

const sha256Bytes = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function validateContext(ctx: MigrationContext) {
  if (
    ![ctx.home, ctx.lennyRoot, ctx.dataDir, ctx.backupRoot].every(
      (p) => typeof p === "string" && path.isAbsolute(p),
    )
  ) {
    throw Error(blocked.reason);
  }
}

function selector(ctx: MigrationContext) {
  validateContext(ctx);
  return path.join(ctx.lennyRoot, "scripts", "account_strategy.py");
}

const accountStrategy: MigrationV0 = {
  id: 1,
  async detect(ctx) {
    try {
      return Detection.parse(detectSelector(selector(ctx)));
    } catch {
      return blocked;
    }
  },
  async preflight(ctx) {
    try {
      return Detection.parse(preflightSelector(selector(ctx), ctx.backupRoot));
    } catch {
      return blocked;
    }
  },
  async prepare(ctx) {
    return Receipt.array().parse(prepareSelector(selector(ctx), ctx.backupRoot));
  },
  async upgrade(ctx, receipts, hooks) {
    return Receipt.array().parse(
      finishSelector(selector(ctx), ctx.backupRoot, Receipt.array().parse(receipts), false, hooks),
    );
  },
  async restore(ctx, receipts) {
    return Receipt.array().parse(
      finishSelector(selector(ctx), ctx.backupRoot, Receipt.array().parse(receipts), true),
    );
  },
};

const agyNativeRefreshMigration: MigrationV0 = {
  id: 2,
  async detect(ctx) {
    try {
      validateContext(ctx);
      return Detection.parse(detectAgyMigration(ctx.lennyRoot, { platform: ctx.platform }));
    } catch {
      return blocked;
    }
  },
  async preflight(ctx) {
    try {
      validateContext(ctx);
      return Detection.parse(preflightAgyMigration(ctx.lennyRoot, ctx.backupRoot, { platform: ctx.platform }));
    } catch {
      return blocked;
    }
  },
  async prepare(ctx) {
    validateContext(ctx);
    return Receipt.array().parse(prepareAgyMigration(ctx.lennyRoot, ctx.backupRoot, { platform: ctx.platform }));
  },
  async upgrade(ctx, receipts, hooks) {
    validateContext(ctx);
    return Receipt.array().parse(
      finishAgyMigration(ctx.lennyRoot, ctx.backupRoot, Receipt.array().parse(receipts), false, hooks, { platform: ctx.platform }),
    );
  },
  async restore(ctx, receipts) {
    validateContext(ctx);
    return Receipt.array().parse(
      finishAgyMigration(ctx.lennyRoot, ctx.backupRoot, Receipt.array().parse(receipts), true, {}, { platform: ctx.platform }),
    );
  },
};

const piGatewayCutoverMigration: MigrationV0 = {
  id: 3,
  async detect(ctx) {
    try {
      validateContext(ctx);
      return Detection.parse(detectPiGatewayMigration(ctx.lennyRoot, ctx.dataDir));
    } catch {
      return blocked;
    }
  },
  async preflight(ctx) {
    try {
      validateContext(ctx);
      return Detection.parse(preflightPiGatewayMigration(ctx.lennyRoot, ctx.backupRoot, ctx.dataDir));
    } catch {
      return blocked;
    }
  },
  async prepare(ctx) {
    validateContext(ctx);
    return Receipt.array().parse(preparePiGatewayMigration(ctx.lennyRoot, ctx.backupRoot, ctx.dataDir));
  },
  async upgrade(ctx, receipts, hooks) {
    validateContext(ctx);
    return Receipt.array().parse(
      finishPiGatewayMigration(
        ctx.lennyRoot,
        ctx.backupRoot,
        Receipt.array().parse(receipts),
        false,
        ctx.dataDir,
        hooks,
      ),
    );
  },
  async restore(ctx, receipts) {
    validateContext(ctx);
    return Receipt.array().parse(
      finishPiGatewayMigration(
        ctx.lennyRoot,
        ctx.backupRoot,
        Receipt.array().parse(receipts),
        true,
        ctx.dataDir,
      ),
    );
  },
};

export const migrations: ReadonlyMap<MigrationV0["id"], MigrationV0> = new Map([
  [accountStrategy.id, accountStrategy],
  [agyNativeRefreshMigration.id, agyNativeRefreshMigration],
  [piGatewayCutoverMigration.id, piGatewayCutoverMigration],
]);

function normalizeIds(ids: readonly MigrationId[] = ALL_MIGRATION_IDS): MigrationId[] {
  const seen = new Set<MigrationId>();
  for (const id of ids) {
    if (!migrations.has(id)) throw Error(`未知的迁移编号: ${String(id)}`);
    seen.add(id);
  }
  return ALL_MIGRATION_IDS.filter((id) => seen.has(id));
}

function formatDetectionEntry(id: MigrationId, det: DetectionResult): MigrationStatusEntry {
  const name = MIGRATION_NAMES[id];
  const rawReason = det.reason;
  const isLegacyV024Patch = det.state === "pending" && LEGACY_V024_REASONS.has(rawReason);
  const isUpstreamOriginal = det.state === "pending" && UPSTREAM_REASONS.has(rawReason);
  let reason = rawReason;
  if (det.state === "pending") {
    reason = isLegacyV024Patch
      ? `仍是 v0.2.4 旧补丁（${rawReason}），待升级至 v0.2.5`
      : isUpstreamOriginal
        ? `仍是未打补丁的上游原件（${rawReason}），待执行 v0.2.5 迁移`
        : `处于部分或非标准补丁状态（${rawReason}），需人工核对后执行 v0.2.5 迁移`;
  } else if (det.state === "matched") {
    reason = `已对齐 v0.2.5 补丁（${rawReason}）`;
  } else if (det.state === "drifted") {
    reason = rawReason.includes("漂移") ? rawReason : `目标文件已发生外部漂移：${rawReason}`;
  } else if (det.state === "blocked") {
    reason = rawReason.startsWith("前置") ? rawReason : `前置条件受阻：${rawReason}`;
  }
  return { id, name, state: det.state, reason, rawReason, isLegacyV024Patch };
}

export function migrationReceiptsPath(dataDir: string): string {
  if (typeof dataDir !== "string" || !path.isAbsolute(dataDir)) {
    throw Error(blocked.reason);
  }
  return path.join(path.resolve(dataDir), ...RECEIPTS_REL);
}

function ensurePrivateReceiptsDir(dataDir: string): string {
  if (typeof dataDir !== "string" || !path.isAbsolute(dataDir)) throw Error(blocked.reason);
  const resolvedBase = path.resolve(dataDir);
  const baseStat = fs.lstatSync(resolvedBase, { throwIfNoEntry: false });
  if (baseStat?.isSymbolicLink()) throw Error("数据目录不可为符号链接");
  fs.mkdirSync(resolvedBase, { recursive: true, mode: 0o700 });
  const realBase = fs.realpathSync(resolvedBase);
  let cur = realBase;
  for (const seg of RECEIPTS_REL.slice(0, -1)) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw Error(`迁移回执目录异常（非普通目录或符号链接）：${seg}`);
      }
    } else {
      fs.mkdirSync(cur, { mode: 0o700 });
    }
    if (seg === "migrations") fs.chmodSync(cur, 0o700);
  }
  return cur;
}

function readSafeNoFollow(filePath: string, maxBytes = MAX_JOURNAL_BYTES): Buffer {
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) throw Error("回执文件不是直接普通文件");
  const fd = fs.openSync(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
  );
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size > maxBytes) throw Error("回执文件大小或类型异常");
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function readMigrationReceiptJournal(
  dataDir: string,
): { exists: false; journal: null } | { exists: true; journal: MigrationReceiptJournal } {
  if (typeof dataDir !== "string" || !path.isAbsolute(dataDir)) {
    throw Error(blocked.reason);
  }
  const resolvedBase = path.resolve(dataDir);
  const baseStat = fs.lstatSync(resolvedBase, { throwIfNoEntry: false });
  if (!baseStat) return { exists: false, journal: null };
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw Error("数据目录不是直接普通目录");
  }
  let cur = fs.realpathSync(resolvedBase);
  for (const seg of RECEIPTS_REL.slice(0, -1)) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return { exists: false, journal: null };
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw Error(`迁移回执父目录不是普通目录：${seg}`);
    }
  }
  const file = path.join(cur, RECEIPTS_REL[2]);
  const fst = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!fst) return { exists: false, journal: null };
  const raw = readSafeNoFollow(file).toString("utf8");
  return { exists: true, journal: MigrationReceiptJournal.parse(JSON.parse(raw)) };
}

export function writeMigrationReceiptJournal(
  dataDir: string,
  journal: MigrationReceiptJournal,
): { file: string; journal: MigrationReceiptJournal } {
  const validated = MigrationReceiptJournal.parse(journal);
  const dir = ensurePrivateReceiptsDir(dataDir);
  const target = path.join(dir, RECEIPTS_REL[2]);
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw Error("拒绝覆写非常规迁移回执文件");
  }
  const tmp = path.join(dir, `.v025-receipts-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(validated, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    try {
      const fd = fs.openSync(tmp, "r");
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch { /* best-effort file durability */ }
    fs.renameSync(tmp, target);
    try {
      const fd = fs.openSync(dir, "r");
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch { /* directory fsync is platform dependent */ }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return { file: target, journal: validated };
}

function isJournalInterrupted(journal: MigrationReceiptJournal | null): {
  interrupted: boolean;
  reason: string | null;
} {
  if (!journal) return { interrupted: false, reason: null };
  if (journal.phase === "failed_drift") {
    return {
      interrupted: true,
      reason: journal.lastError || "上次中断迁移恢复时检测到外部文件漂移，需人工核查",
    };
  }
  if (journal.phase === "in_progress") {
    return {
      interrupted: true,
      reason: `存在半途中断的 v0.2.5 迁移批次（batchId=${journal.batchId}，已记录 ${journal.receipts.length} 条文件回执）`,
    };
  }
  if (journal.phase === "completed" && journal.receipts.some((r) => r.status === "prepared")) {
    return {
      interrupted: true,
      reason: `迁移回执存在未完成落盘的 prepared 条目（batchId=${journal.batchId}）`,
    };
  }
  return { interrupted: false, reason: null };
}

export async function detectAllMigrations(
  ctx: MigrationContext,
  ids: readonly MigrationId[] = ALL_MIGRATION_IDS,
): Promise<MigrationStatusEntry[]> {
  const ordered = normalizeIds(ids);
  const results: MigrationStatusEntry[] = [];
  for (const id of ordered) {
    const mig = migrations.get(id)!;
    const det = await mig.detect(ctx);
    results.push(formatDetectionEntry(id, det));
  }
  return results;
}

export async function inspectMigrationDiagnostics(ctx: MigrationContext): Promise<{
  items: MigrationStatusEntry[];
  interrupted: boolean;
  interruptedReason: string | null;
  receiptCorrupt?: boolean;
}> {
  const items = await detectAllMigrations(ctx, ALL_MIGRATION_IDS);
  try {
    const { journal } = readMigrationReceiptJournal(ctx.dataDir);
    const intr = isJournalInterrupted(journal);
    return { items, interrupted: intr.interrupted, interruptedReason: intr.reason };
  } catch (err) {
    return {
      items,
      interrupted: true,
      interruptedReason: `迁移回执文件无法读取或已损坏：${err instanceof Error ? err.message : String(err)}`,
      receiptCorrupt: true,
    };
  }
}

export async function preflightAllMigrations(
  ctx: MigrationContext,
  ids: readonly MigrationId[] = ALL_MIGRATION_IDS,
): Promise<PreflightBatchResult> {
  const ordered = normalizeIds(ids);
  let interruptedReason: string | null = null;
  try {
    validateContext(ctx);
    const { journal } = readMigrationReceiptJournal(ctx.dataDir);
    const intr = isJournalInterrupted(journal);
    if (intr.interrupted) interruptedReason = intr.reason;
  } catch (err) {
    interruptedReason = err instanceof Error ? err.message : String(err);
  }

  const items: MigrationStatusEntry[] = [];
  for (const id of ordered) {
    const mig = migrations.get(id)!;
    const res = await mig.preflight(ctx);
    items.push(formatDetectionEntry(id, res));
  }
  const blockedBy = items.filter((item) => item.state === "blocked" || item.state === "drifted");
  return {
    ok: blockedBy.length === 0 && !interruptedReason,
    items,
    blockedBy,
    interruptedReason,
  };
}

function checkReceiptsNoExternalDrift(
  backupRoot: string,
  receipts: readonly MigrationReceipt[],
): { ok: true } | { ok: false; driftedTargets: string[]; reason: string } {
  const driftedTargets: string[] = [];
  const reasons: string[] = [];
  const resolvedBackupRoot = path.resolve(backupRoot);

  for (const r of receipts) {
    if (r.status === "restored") continue;
    const targetPath = path.resolve(r.target);
    const tst = fs.lstatSync(targetPath, { throwIfNoEntry: false });
    if (!tst || tst.isSymbolicLink() || !tst.isFile()) {
      driftedTargets.push(targetPath);
      reasons.push(`目标文件缺失或被替换为符号链接/非常规文件：${targetPath}`);
      continue;
    }
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(targetPath);
    } catch {
      driftedTargets.push(targetPath);
      reasons.push(`目标文件真实路径无法解析：${targetPath}`);
      continue;
    }
    if (realTarget !== targetPath) {
      driftedTargets.push(targetPath);
      reasons.push(`目标文件父路径包含符号链接漂移：${targetPath}`);
      continue;
    }
    if (r.beforeMode !== null && (tst.mode & 0o7777) !== r.beforeMode) {
      driftedTargets.push(targetPath);
      reasons.push(`目标文件权限已发生外部漂移：${targetPath}`);
      continue;
    }
    const actualSha = sha256Bytes(readSafeNoFollow(targetPath, 16 * 1024 * 1024));
    if (actualSha !== r.beforeSha256 && actualSha !== r.afterSha256) {
      driftedTargets.push(targetPath);
      reasons.push(`目标文件内容摘要漂移（既非原件也非 v0.2.5 补丁）：${targetPath}`);
      continue;
    }
    if (!r.backupId) {
      driftedTargets.push(targetPath);
      reasons.push(`回执缺少备份标识：${targetPath}`);
      continue;
    }
    const backupFile = path.resolve(resolvedBackupRoot, r.backupId);
    const bst = fs.lstatSync(backupFile, { throwIfNoEntry: false });
    if (!bst || bst.isSymbolicLink() || !bst.isFile() || fs.realpathSync(backupFile) !== backupFile) {
      driftedTargets.push(targetPath);
      reasons.push(`原始备份文件缺失或异常：${backupFile}`);
      continue;
    }
    const backupSha = sha256Bytes(readSafeNoFollow(backupFile, 16 * 1024 * 1024));
    if (backupSha !== r.beforeSha256) {
      driftedTargets.push(targetPath);
      reasons.push(`原始备份文件摘要不匹配：${backupFile}`);
    }
  }

  if (driftedTargets.length > 0) {
    return {
      ok: false,
      driftedTargets: [...new Set(driftedTargets)],
      reason: reasons.join("；"),
    };
  }
  return { ok: true };
}

export function canonicalComparablePath(input: string): string {
  const resolved = path.resolve(input);
  if (fs.existsSync(resolved)) return fs.realpathSync(resolved);
  const missing: string[] = [];
  let cursor = resolved;
  while (!fs.existsSync(cursor)) {
    missing.unshift(path.basename(cursor));
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolved;
    cursor = parent;
  }
  return path.join(fs.realpathSync(cursor), ...missing);
}

function assertJournalRootsMatch(ctx: MigrationContext, journal: MigrationReceiptJournal): void {
  const mismatches: string[] = [];
  const explicitLenny = canonicalComparablePath(ctx.lennyRoot);
  const journalLenny = canonicalComparablePath(journal.lennyRoot);
  if (explicitLenny !== journalLenny) mismatches.push(`lennyRoot 显式传入 ${path.resolve(ctx.lennyRoot)}（规范化 ${explicitLenny}），回执记录 ${journal.lennyRoot}（规范化 ${journalLenny}）`);
  const explicitBackup = canonicalComparablePath(ctx.backupRoot);
  const journalBackup = canonicalComparablePath(journal.backupRoot);
  if (explicitBackup !== journalBackup) mismatches.push(`backupRoot 显式传入 ${path.resolve(ctx.backupRoot)}（规范化 ${explicitBackup}），回执记录 ${journal.backupRoot}（规范化 ${journalBackup}）`);
  if (mismatches.length) throw Error(`迁移根目录与回执不一致，拒绝静默切换根目录且未修改任何文件：${mismatches.join("；")}`);
}

function receiptBelongsToJournalBatch(receipt: MigrationReceipt, journal: MigrationReceiptJournal): boolean {
  if (receipt.batchId) return receipt.batchId === journal.batchId;
  return journal.requestedIds.includes(receipt.migration);
}

function retainStillValidPriorReceipts(
  ctx: MigrationContext,
  prior: MigrationReceiptJournal | null,
  overwrittenIds: ReadonlySet<MigrationId>,
): MigrationReceipt[] {
  if (!prior) return [];
  if (
    path.resolve(prior.backupRoot) !== path.resolve(ctx.backupRoot) ||
    path.resolve(prior.lennyRoot) !== path.resolve(ctx.lennyRoot)
  ) {
    return [];
  }
  return prior.receipts.filter((r) => {
    if (overwrittenIds.has(r.migration) || r.status !== "applied") return false;
    try {
      const targetPath = path.resolve(r.target);
      const backupFile = path.resolve(ctx.backupRoot, r.backupId ?? "");
      const tst = fs.lstatSync(targetPath, { throwIfNoEntry: false });
      const bst = fs.lstatSync(backupFile, { throwIfNoEntry: false });
      if (!tst?.isFile() || tst.isSymbolicLink() || !bst?.isFile() || bst.isSymbolicLink()) return false;
      return (
        sha256Bytes(fs.readFileSync(targetPath)) === r.afterSha256 &&
        sha256Bytes(fs.readFileSync(backupFile)) === r.beforeSha256
      );
    } catch {
      return false;
    }
  });
}

async function restoreGroupsInReverseOrder(
  ctx: MigrationContext,
  byId: ReadonlyMap<MigrationId, MigrationReceipt[]>,
): Promise<{
  restoredIds: MigrationId[];
  restoredReceipts: MigrationReceipt[];
  rollbackErrors: string[];
}> {
  const reverseOrder: MigrationId[] = [3, 2, 1];
  const restoredIds: MigrationId[] = [];
  const restoredReceipts: MigrationReceipt[] = [];
  const rollbackErrors: string[] = [];

  for (const id of reverseOrder) {
    const group = byId.get(id);
    if (!group?.length) continue;
    const active = group.filter((r) => r.status === "prepared" || r.status === "applied");
    if (!active.length) {
      restoredReceipts.push(...group);
      continue;
    }
    try {
      const restored = await migrations.get(id)!.restore(ctx, active);
      restoredIds.push(id);
      restoredReceipts.push(...restored);
    } catch (err) {
      rollbackErrors.push(`#${id} (${MIGRATION_NAMES[id]}) 恢复失败：${err instanceof Error ? err.message : String(err)}`);
      restoredReceipts.push(...active);
    }
  }
  return { restoredIds, restoredReceipts, rollbackErrors };
}

async function applyMigrationsOrderedUnlocked(
  ctx: MigrationContext,
  ids: readonly MigrationId[] = ALL_MIGRATION_IDS,
  opts: ApplyMigrationsOptions = {},
): Promise<ApplyMigrationsResult> {
  validateContext(ctx);
  const ordered = normalizeIds(ids);
  const preflight = await preflightAllMigrations(ctx, ordered);
  if (!preflight.ok) {
    const detail = [
      preflight.interruptedReason,
      ...preflight.blockedBy.map((b) => `#${b.id} ${b.name}: ${b.state} (${b.reason})`),
    ]
      .filter(Boolean)
      .join("；");
    throw new MigrationPreflightError(`迁移全量预检未通过，已中止（0 写入）：${detail}`, preflight);
  }

  const priorJournal = readMigrationReceiptJournal(ctx.dataDir).journal;
  const batchId = randomUUID();
  const startedAt = new Date().toISOString();
  const currentBatchById = new Map<MigrationId, MigrationReceipt[]>();
  const appliedIds: MigrationId[] = [];
  const skippedIds: MigrationId[] = [];

  const flattenCurrentReceipts = () => {
    const touchedIds = new Set(currentBatchById.keys());
    const retained = retainStillValidPriorReceipts(ctx, priorJournal, touchedIds);
    const current = ALL_MIGRATION_IDS.flatMap((id) => currentBatchById.get(id) ?? []);
    return [...retained, ...current];
  };

  const persistProgress = (
    phase: MigrationReceiptJournal["phase"],
    receiptsOverride?: MigrationReceipt[],
    lastError: string | null = null,
  ) =>
    writeMigrationReceiptJournal(ctx.dataDir, {
      schemaVersion: 1,
      batchId,
      requestedIds: ordered,
      phase,
      startedAt,
      updatedAt: new Date().toISOString(),
      lennyRoot: path.resolve(ctx.lennyRoot),
      backupRoot: path.resolve(ctx.backupRoot),
      receipts: receiptsOverride ?? flattenCurrentReceipts(),
      lastError,
    });

  let activeId: MigrationId = ordered[0] ?? 1;
  let activeStage: "prepare" | "upgrade" = "prepare";

  try {
    for (const id of ordered) {
      activeId = id;
      activeStage = "prepare";
      await opts.hooks?.beforePrepare?.(id);
      const mig = migrations.get(id)!;
      const prepared = (await mig.prepare(ctx)).map((receipt) => ({ ...receipt, batchId }));
      if (!prepared.length) {
        skippedIds.push(id);
        await opts.hooks?.afterPrepare?.(id, []);
        continue;
      }
      currentBatchById.set(id, prepared);
      persistProgress("in_progress");
      await opts.hooks?.afterPrepare?.(id, prepared);

      activeStage = "upgrade";
      await opts.hooks?.beforeUpgrade?.(id, prepared);
      const applied = await mig.upgrade(ctx, prepared, {
        beforeReplace: opts.hooks?.beforeReplace ? () => opts.hooks?.beforeReplace?.(id) : undefined,
      });
      currentBatchById.set(id, applied);
      appliedIds.push(id);
      persistProgress("in_progress");
      await opts.hooks?.afterUpgrade?.(id, applied);
    }

    const finalReceipts = flattenCurrentReceipts();
    const saved = persistProgress("completed", finalReceipts, null);
    return {
      batchId,
      requestedIds: ordered,
      appliedIds,
      skippedIds,
      receipts: finalReceipts,
      receiptFile: saved.file,
      journal: saved.journal,
    };
  } catch (err) {
    const primaryMsg = err instanceof Error ? err.message : String(err);
    const { restoredIds, restoredReceipts, rollbackErrors } = await restoreGroupsInReverseOrder(
      ctx,
      currentBatchById,
    );
    const retained = retainStillValidPriorReceipts(
      ctx,
      priorJournal,
      new Set(currentBatchById.keys()),
    );
    const combinedReceipts = [...retained, ...restoredReceipts];
    const finalPhase: MigrationReceiptJournal["phase"] = rollbackErrors.length
      ? "failed_drift"
      : "rolled_back";
    const fullError = rollbackErrors.length
      ? `迁移 #${activeId} (${MIGRATION_NAMES[activeId]}) 在 ${activeStage} 阶段失败：${primaryMsg}；且逆序回滚存在错误：${rollbackErrors.join("；")}`
      : `迁移 #${activeId} (${MIGRATION_NAMES[activeId]}) 在 ${activeStage} 阶段失败：${primaryMsg}；已按逆序自动恢复 [${restoredIds.map((n) => `#${n}`).join(", ") || "无"}]`;
    const saved = persistProgress(finalPhase, combinedReceipts, fullError);
    throw new MigrationBatchError(fullError, {
      cause: err,
      failedMigrationId: activeId,
      failedStage: activeStage,
      restoredIds,
      receipts: restoredReceipts,
      journal: saved.journal,
      rollbackErrors,
    });
  }
}

function quarantineCorruptReceiptJournal(dataDir: string): string | null {
  const target = migrationReceiptsPath(dataDir);
  const st = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile()) throw Error("迁移回执异常，拒绝隔离非常规文件");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const quarantine = `${target}.corrupt-${stamp}-${randomUUID().slice(0, 8)}`;
  fs.renameSync(target, quarantine);
  try {
    const fd = fs.openSync(path.dirname(target), "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* directory fsync is platform dependent */ }
  return quarantine;
}

function latestMigrationBackups(backupRoot: string) {
  const root = path.resolve(backupRoot);
  const st = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
  const specs: Array<{ migration: MigrationId; relFile: string; prefix: string }> = [
    { migration: 1, relFile: "scripts/account_strategy.py", prefix: "account_strategy.py.bak." },
    ...["scripts/start_agy.py", "adapters/agy/magpie_accounts.py", "adapters/agy/agy_account_router.py", "adapters/agy/acp_bridge.py"].map((relFile) => ({
      migration: 2 as const,
      relFile,
      prefix: relFile.replaceAll("/", "__") + ".bak.",
    })),
    ...["bin/lenny-pi-acp", "adapters/pi/lenny-magpie.mjs"].map((relFile) => ({
      migration: 3 as const,
      relFile,
      prefix: "pi__" + relFile.replaceAll("/", "__") + ".bak.",
    })),
  ];
  const chosen = new Map<string, { spec: (typeof specs)[number]; file: string; backupId: string; mtimeMs: number }>();
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const spec = specs.find((row) => entry.name.startsWith(row.prefix) && /^[\da-f-]{36}$/.test(entry.name.slice(row.prefix.length)));
    if (!spec) continue;
    const file = path.join(root, entry.name);
    const fst = fs.lstatSync(file);
    if (fst.isSymbolicLink() || !fst.isFile()) continue;
    const key = `${spec.migration}:${spec.relFile}`;
    const prev = chosen.get(key);
    if (!prev || fst.mtimeMs > prev.mtimeMs) chosen.set(key, { spec, file, backupId: entry.name, mtimeMs: fst.mtimeMs });
  }
  return [...chosen.values()];
}

function reconstructReceiptsFromBackups(ctx: MigrationContext, batchId: string): MigrationReceipt[] {
  const gatewayOrigin = (() => {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, "settings.json"), "utf8"));
      return typeof cfg?.ownGatewayUrl === "string" && cfg.ownGatewayUrl.trim() ? cfg.ownGatewayUrl.trim() : undefined;
    } catch { return undefined; }
  })();
  const receipts: MigrationReceipt[] = [];
  for (const row of latestMigrationBackups(ctx.backupRoot)) {
    const backupBytes = fs.readFileSync(row.file);
    const backupText = backupBytes.toString("utf8");
    let afterText: string;
    if (row.spec.migration === 1) afterText = candidateSelectorPatch(backupText).text;
    else if (row.spec.migration === 2) afterText = candidateAgyPatchedFile(row.spec.relFile, backupText).text;
    else afterText = candidatePiFile(row.spec.relFile, backupText, gatewayOrigin).text;
    const target = path.resolve(ctx.lennyRoot, row.spec.relFile);
    const tst = fs.lstatSync(target, { throwIfNoEntry: false });
    const targetBytes = tst?.isFile() && !tst.isSymbolicLink() ? fs.readFileSync(target) : null;
    const beforeSha = sha256Bytes(backupBytes);
    const afterSha = sha256Bytes(Buffer.from(afterText, "utf8"));
    const currentSha = targetBytes ? sha256Bytes(targetBytes) : null;
    receipts.push({
      version: 0,
      migration: row.spec.migration,
      target,
      beforeVersion: null,
      beforeSha256: beforeSha,
      beforeMode: tst?.isFile() ? tst.mode & 0o7777 : null,
      backupId: row.backupId,
      batchId,
      afterSha256: afterSha,
      status: currentSha === afterSha ? "applied" : "prepared",
    });
  }
  return Receipt.array().parse(receipts);
}

function reconstructCorruptedJournalFromBackups(ctx: MigrationContext): ReconcileMigrationsResult {
  validateContext(ctx);
  const quarantined = quarantineCorruptReceiptJournal(ctx.dataDir);
  const batchId = "recovered-" + randomUUID();
  const receipts = reconstructReceiptsFromBackups(ctx, batchId);
  const now = new Date().toISOString();
  const saved = writeMigrationReceiptJournal(ctx.dataDir, {
    schemaVersion: 1,
    batchId,
    requestedIds: [...new Set(receipts.map((r) => r.migration))].sort() as MigrationId[],
    phase: "completed",
    startedAt: now,
    updatedAt: now,
    lennyRoot: path.resolve(ctx.lennyRoot),
    backupRoot: path.resolve(ctx.backupRoot),
    receipts,
    lastError: quarantined
      ? `损坏回执已隔离为 ${path.basename(quarantined)}，并由备份与当前磁盘状态重建`
      : "未找到可隔离的回执文件，已由备份与当前磁盘状态重建空回执",
  });
  return {
    ok: true,
    interrupted: false,
    state: "restored",
    reason: `损坏回执已隔离（${quarantined ?? "无原文件"}），并从 backupRoot/当前磁盘状态重建安全回执`,
    restoredIds: [],
    driftedTargets: [],
    receipts,
    journal: saved.journal,
  };
}

async function reconcileInterruptedMigrationsUnlocked(
  ctx: MigrationContext,
): Promise<ReconcileMigrationsResult> {
  validateContext(ctx);
  const { exists, journal } = readMigrationReceiptJournal(ctx.dataDir);
  if (!exists || !journal) {
    return {
      ok: true,
      interrupted: false,
      state: "clean",
      reason: "无遗留迁移回执",
      restoredIds: [],
      driftedTargets: [],
      receipts: [],
      journal: null,
    };
  }

  assertJournalRootsMatch(ctx, journal);
  const intr = isJournalInterrupted(journal);
  if (!intr.interrupted) {
    return {
      ok: true,
      interrupted: false,
      state: "clean",
      reason: `最近一次迁移批次状态正常（phase=${journal.phase}）`,
      restoredIds: [],
      driftedTargets: [],
      receipts: journal.receipts,
      journal,
    };
  }

  const effectiveCtx: MigrationContext = {
    ...ctx,
    lennyRoot: journal.lennyRoot,
    backupRoot: journal.backupRoot,
  };
  const currentBatchReceipts = journal.receipts.filter((r) => receiptBelongsToJournalBatch(r, journal));
  const retainedBatchReceipts = journal.receipts.filter((r) => !receiptBelongsToJournalBatch(r, journal));
  const pendingRestore = currentBatchReceipts.filter(
    (r) => r.status === "prepared" || r.status === "applied",
  );
  if (!pendingRestore.length) {
    const saved = writeMigrationReceiptJournal(ctx.dataDir, {
      ...journal,
      phase: "rolled_back",
      updatedAt: new Date().toISOString(),
      lastError: null,
    });
    return {
      ok: true,
      interrupted: false,
      state: "restored",
      reason: "空中断回执已收口为 rolled_back",
      restoredIds: [],
      driftedTargets: [],
      receipts: saved.journal.receipts,
      journal: saved.journal,
    };
  }

  const driftCheck = checkReceiptsNoExternalDrift(effectiveCtx.backupRoot, pendingRestore);
  if (!driftCheck.ok) {
    const saved = writeMigrationReceiptJournal(ctx.dataDir, {
      ...journal,
      phase: "failed_drift",
      updatedAt: new Date().toISOString(),
      lastError: driftCheck.reason,
    });
    return {
      ok: false,
      interrupted: true,
      state: "drifted",
      reason: `检测到外部手工修改导致摘要漂移，拒绝盲目覆写：${driftCheck.reason}`,
      restoredIds: [],
      driftedTargets: driftCheck.driftedTargets,
      receipts: saved.journal.receipts,
      journal: saved.journal,
    };
  }

  const grouped = new Map<MigrationId, MigrationReceipt[]>();
  for (const r of currentBatchReceipts) {
    const list = grouped.get(r.migration) ?? [];
    list.push(r);
    grouped.set(r.migration, list);
  }

  const { restoredIds, restoredCurrentReceipts, rollbackErrors } = await (async () => {
    const out = await restoreGroupsInReverseOrder(effectiveCtx, grouped);
    return { ...out, restoredCurrentReceipts: out.restoredReceipts };
  })();
  const restoredReceipts = [...retainedBatchReceipts, ...restoredCurrentReceipts];
  if (rollbackErrors.length > 0) {
    const reason = rollbackErrors.join("；");
    const saved = writeMigrationReceiptJournal(ctx.dataDir, {
      ...journal,
      phase: "failed_drift",
      updatedAt: new Date().toISOString(),
      receipts: restoredReceipts,
      lastError: reason,
    });
    return {
      ok: false,
      interrupted: true,
      state: "blocked",
      reason,
      restoredIds,
      driftedTargets: [],
      receipts: restoredReceipts,
      journal: saved.journal,
    };
  }

  const saved = writeMigrationReceiptJournal(ctx.dataDir, {
    ...journal,
    phase: "rolled_back",
    updatedAt: new Date().toISOString(),
    receipts: restoredReceipts,
    lastError: null,
  });
  return {
    ok: true,
    interrupted: false,
    state: "restored",
    reason: `已按严格逆序恢复中断迁移批次 [${restoredIds.map((id) => `#${id}`).join(" → ")}]`,
    restoredIds,
    driftedTargets: [],
    receipts: restoredReceipts,
    journal: saved.journal,
  };
}

async function restoreMigrationsReverseUnlocked(
  ctx: MigrationContext,
  receiptsOrJournal?: readonly MigrationReceipt[] | MigrationReceiptJournal,
): Promise<MigrationReceipt[]> {
  validateContext(ctx);
  const usingStoredJournal = receiptsOrJournal === undefined;
  let sourceJournal: MigrationReceiptJournal | null = null;
  let rawReceipts: readonly MigrationReceipt[];

  if (receiptsOrJournal === undefined) {
    sourceJournal = readMigrationReceiptJournal(ctx.dataDir).journal;
    if (!sourceJournal) return [];
    rawReceipts = sourceJournal.receipts;
  } else if (Array.isArray(receiptsOrJournal)) {
    rawReceipts = Receipt.array().parse(receiptsOrJournal);
  } else {
    sourceJournal = MigrationReceiptJournal.parse(receiptsOrJournal as MigrationReceiptJournal);
    rawReceipts = sourceJournal.receipts;
  }

  if (sourceJournal) assertJournalRootsMatch(ctx, sourceJournal);
  const effectiveCtx: MigrationContext = ctx;

  const activeReceipts = rawReceipts.filter(
    (r) => r.status === "applied" || r.status === "prepared",
  );
  if (!activeReceipts.length) {
    return rawReceipts.filter((r) => r.status === "restored");
  }

  const driftCheck = checkReceiptsNoExternalDrift(effectiveCtx.backupRoot, activeReceipts);
  if (!driftCheck.ok) {
    throw new MigrationDriftError(
      `整版逆序回滚前检测到外部摘要漂移，已拒绝覆写：${driftCheck.reason}`,
      driftCheck.driftedTargets,
      [...activeReceipts],
    );
  }

  const grouped = new Map<MigrationId, MigrationReceipt[]>();
  for (const r of activeReceipts) {
    const list = grouped.get(r.migration) ?? [];
    list.push(r);
    grouped.set(r.migration, list);
  }

  const { restoredReceipts, rollbackErrors } = await restoreGroupsInReverseOrder(
    effectiveCtx,
    grouped,
  );
  if (rollbackErrors.length > 0) {
    throw Error(`整版逆序回滚失败：${rollbackErrors.join("；")}`);
  }

  if (usingStoredJournal && sourceJournal) {
    writeMigrationReceiptJournal(ctx.dataDir, {
      ...sourceJournal,
      phase: "rolled_back",
      updatedAt: new Date().toISOString(),
      receipts: restoredReceipts,
      lastError: null,
    });
  }
  return restoredReceipts;
}

class MigrationBatchLockError extends Error {
  readonly code = "MIGRATION_BATCH_LOCKED";
}

function migrationBatchLockPath(dataDir: string) {
  return path.join(ensurePrivateReceiptsDir(dataDir), "batch.lock");
}

function acquireMigrationBatchLock(dataDir: string): () => void {
  const file = migrationBatchLockPath(dataDir);
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new MigrationBatchLockError(`拒绝符号链接迁移锁: ${file}`);
  }
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() });
  const writeAtomicLock = () => {
    const tmp = `${file}.${token}.tmp`;
    try {
      fs.writeFileSync(tmp, payload, { flag: "wx", mode: 0o600 });
      try {
        fs.linkSync(tmp, file);
      } catch (linkErr) {
        const code = (linkErr as NodeJS.ErrnoException).code;
        if (code === "EPERM" || code === "EXDEV" || code === "ENOSYS" || code === "ENOTSUP") {
          fs.writeFileSync(file, payload, { flag: "wx", mode: 0o600 });
        } else {
          throw linkErr;
        }
      }
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  };
  try {
    writeAtomicLock();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      throw new MigrationBatchLockError(`拒绝符号链接迁移锁: ${file}`);
    }
    let owner: { pid?: unknown; token?: unknown } = {};
    let parsedOk = false;
    try {
      owner = JSON.parse(fs.readFileSync(file, "utf8"));
      parsedOk = true;
    } catch {
      /* Corrupt or empty lock is only stale after grace period when no valid PID is alive. */
    }
    const pid = typeof owner.pid === "number" ? owner.pid : -1;
    let alive = false;
    if (pid > 0) {
      try {
        process.kill(pid, 0);
        alive = true;
      } catch (killErr) {
        alive = (killErr as NodeJS.ErrnoException).code === "EPERM";
      }
    } else if (!parsedOk && st && Date.now() - st.mtimeMs < 5000) {
      alive = true;
    }
    if (alive) throw new MigrationBatchLockError("另一个 v0.2.5 迁移批次正在进行，已拒绝并发 apply/reconcile/restore");
    const tombstone = file + ".stale-" + randomUUID();
    try {
      fs.renameSync(file, tombstone);
      fs.unlinkSync(tombstone);
    } catch {
      throw new MigrationBatchLockError("另一个迁移批次刚刚取得锁，已拒绝并发执行");
    }
    writeAtomicLock();
  }
  const identity = fs.lstatSync(file);
  return () => {
    try {
      const current = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!current || current.ino !== identity.ino || current.dev !== identity.dev) return;
      const owner = JSON.parse(fs.readFileSync(file, "utf8"));
      if (owner?.token === token && owner?.pid === process.pid) fs.unlinkSync(file);
    } catch {
      /* Do not delete another owner's lock */
    }
  };
}

async function withMigrationBatchLock<T>(ctx: MigrationContext, fn: () => Promise<T>): Promise<T> {
  const release = acquireMigrationBatchLock(ctx.dataDir);
  try {
    return await fn();
  } finally {
    release();
  }
}

export async function applyMigrationsOrdered(
  ctx: MigrationContext,
  ids: readonly MigrationId[] = ALL_MIGRATION_IDS,
  opts: ApplyMigrationsOptions = {},
): Promise<ApplyMigrationsResult> {
  return withMigrationBatchLock(ctx, () => applyMigrationsOrderedUnlocked(ctx, ids, opts));
}

export async function reconcileInterruptedMigrations(
  ctx: MigrationContext,
  options: { fromBackups?: boolean } = {},
): Promise<ReconcileMigrationsResult> {
  return withMigrationBatchLock(ctx, () =>
    options.fromBackups ? Promise.resolve(reconstructCorruptedJournalFromBackups(ctx)) : reconcileInterruptedMigrationsUnlocked(ctx),
  );
}

export async function restoreMigrationsReverse(
  ctx: MigrationContext,
  receiptsOrJournal?: readonly MigrationReceipt[] | MigrationReceiptJournal,
): Promise<MigrationReceipt[]> {
  return withMigrationBatchLock(ctx, () => restoreMigrationsReverseUnlocked(ctx, receiptsOrJournal));
}
