import { loadKnowledgeRecallConfig } from "./kbRecallPolicy";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  defaultDataDir,
  getFatalKbSettingsIssue,
  isReadOnlyMachine,
  loadRuntimeSettings,
  resolveKbWriteMode,
  type SettingsLoadIssue,
} from "../config";
import { httpError } from "../db";
import { yieldToEventLoop } from "../eventLoopYield";
import { registerPrimaryKbRoot } from "../gitSnapshot";
import {
  buildSettingsFailSafeStatus,
  inspectKbSyncStatus,
  isCenterVaultOrigin,
  registerKbPrimaryStatusProvider,
  resolveKbGitRepo,
} from "./kbGitSync";
import {
  flushActiveKbWriteTransaction,
  kbTxStorage,
  runIsolatedWriteTransaction,
  runKbWriteTransaction,
} from "./kbWriteTx";
import { KbMirrorCoordinator } from "./kbMirror";
import { KbPrimaryClient, KbPrimaryError } from "./kbPrimary";
import {
  DEPRECATED_LEDGER_DOC, DEPRECATED_LEDGER_MESSAGE, KB_HISTORY_FILE, KB_HISTORY_RETENTION_LIMIT,
  KB_META_DIR, KB_PROFILE_DOC,
  LOCAL_DAILY_SUMMARY_FALLBACK_MOUNT, LOCAL_DAILY_SUMMARY_MOUNT,
  LOCAL_DISTILL_FALLBACK_MOUNT, LOCAL_DISTILL_MOUNT,
  KbReadOnlyError,
  READ_ONLY_KB_MESSAGE,
  assertBusinessDocsCleanOfSecrets,
  business,
  diff,
  ensurePrivateMemorySubdir,
  hashContent,
  isIgnoredKbSegment, isAllowedTopicClipRelPath, TOPIC_CLIPS_MOUNT_PREFIX,
  isInternalKbMetaPath,
  jobWriteSchema,
  kbVersions,
  normalized,
  radarMounts,
  readCheckedFile,
  readPrivateMemoryJson,
  resolveChecked,
  safeDirectory,
  shelfOf,
  writePrivateMemoryDoc,
  writePrivateMemoryJson,
  type ChangeInfo, type FileEdit, type KbStorageMode, type Mutation, type ReadOnlyShelf,
  type StoreTxState, type VersionFile,
} from "./markdownStorePaths";
import {
  buildStartupContextPayload,
  getGitHistoryDetailFromKb,
  hasGitParentInKbDir,
  listDistillDocsFromStore,
  listDistilledCapabilitiesFromDocs,
  listGitHistoryFromKb,
  listPendingDistillItemsFromDocs,
  searchKbDocuments, rebuildKbSearchIndex, warmKbSearchIndex,
  type KbDocumentSearchOptions, type DistillDocCache, type GitHistoryCache, type KbQueryHost,
} from "./markdownStoreQueries";
import {
  buildPrimaryStatusProjectionFromOutcome,
  flushPrimaryPendingTx,
  reconcilePrimaryPendingWrites,
  recordStoreBatch,
  recoverLocalJournal,
  recoverPrimaryJournal,
  revertStoreChange,
  type MutationHost, type PrimaryOutcome, type PrimarySyncHost,
} from "./markdownStoreSync";
import {
  DailyState,
  DistillMaterialItem,
  MemoryChange,
  MemoryChangeDetail,
  ThreadContextState,
  type KbEntry, type KbPrimaryConfig, type KbSearchHit, type KbSyncPublishResult, type KbSyncStatus,
  type KbWriteMode, type StartupContextPayload,
} from "../../shared/protocol";
import { DEFAULT_OPENING_DOCS } from "../../shared/openingDocsDefaults";
import { resolveConfiguredOrDefaultKbDir, seedDefaultLocalKbTemplates } from "./defaultKbBootstrap";

export {
  DEPRECATED_LEDGER_DOC,
  DEPRECATED_LEDGER_MESSAGE,
  KB_HISTORY_RETENTION_LIMIT,
  KbReadOnlyError,
  LOCAL_DAILY_SUMMARY_FALLBACK_MOUNT,
  LOCAL_DAILY_SUMMARY_MOUNT,
  LOCAL_DISTILL_FALLBACK_MOUNT,
  LOCAL_DISTILL_MOUNT,
  READ_ONLY_KB_MESSAGE,
  diff,
  hashContent,
  kbVersions,
  radarMounts,
  readCheckedFile,
  type KbStorageMode,
  type ReadOnlyShelf,
  type VersionFile,
};

export {
  flushActiveKbWriteTransaction,
  runIsolatedWriteTransaction,
  runKbWriteTransaction,
};

/** File-backed Markdown knowledge base store with primary/local/read-only modes and git history support. */
export class MarkdownStore {
  readonly kbDir: string;
  private includeAllTopicClips: boolean;
  private readonly discoverTopics: boolean;
  private readonly mounts: ReadOnlyShelf[];
  private readonly startupMissingMounts: ReadOnlyShelf[] = [];
  readonly snapshotDataDir: string;
  private readonly explicitWriteMode?: KbWriteMode;
  private readonly localDistillDir: string | null;
  private readonly localDistillMountPrefixValue: string;
  private readonly localDailySummaryDir: string | null;
  private readonly localDailySummaryMountPrefixValue: string;
  private readonly readOnlyThreadStates = new Map<string, ThreadContextState>();
  private readonly distillDocCache: DistillDocCache = new Map();
  private readonly gitHistoryCache: GitHistoryCache = new Map();
  private readonly committedOverlay = new Map<
    string,
    {
      content: string | null;
      baseDiskHash: string | null;
      allowedDiskHashes?: Set<string | null>;
      commitSha: string | null;
      atMs: number;
    }
  >();
  private readonly failSafeCenterOrigin: boolean;
  private readonly failSafeSettingsIssue: SettingsLoadIssue | null;
  private readonly primaryConfig?: KbPrimaryConfig;
  private readonly kbPrimaryClient?: KbPrimaryClient;
  private kbMirror?: KbMirrorCoordinator;
  private inflightReconcile?: Promise<void>;
  private lastPrimaryOutcome?: PrimaryOutcome;
  lastSyncResult?: KbSyncPublishResult;

  constructor(
    dataDir: string = defaultDataDir(),
    kbDirArg?: string,
    {
      extraReadOnlyShelves,
      snapshotDataDir = dataDir,
      kbWriteMode,
      kbPrimary,
      kbPrimaryClient,
      kbMirror,
    }: {
      extraReadOnlyShelves?: ReadOnlyShelf[];
      snapshotDataDir?: string;
      kbWriteMode?: KbWriteMode;
      kbPrimary?: KbPrimaryConfig;
      kbPrimaryClient?: KbPrimaryClient;
      kbMirror?: KbMirrorCoordinator;
    } = {},
  ) {
    const hasExplicitKbDir = Boolean(kbDirArg || process.env.SYN_V2_KB_DIR);
    const runtimeSettings = loadRuntimeSettings(dataDir);
    const settingsIssue = getFatalKbSettingsIssue(dataDir);
    this.failSafeSettingsIssue = !hasExplicitKbDir && settingsIssue ? settingsIssue : null;
    const kbDir = resolveConfiguredOrDefaultKbDir(dataDir, kbDirArg);
    this.snapshotDataDir = snapshotDataDir;
    this.discoverTopics = !extraReadOnlyShelves;
    this.includeAllTopicClips = loadKnowledgeRecallConfig(snapshotDataDir).includeAllTopicClips;
    this.explicitWriteMode = kbWriteMode;
    if (fs.lstatSync(kbDir, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error("Unsafe KB root");
    if (!fs.existsSync(kbDir)) {
      if (kbWriteMode === "read-only") {
        this.kbDir = path.resolve(kbDir);
      } else {
        fs.mkdirSync(kbDir, { recursive: true });
        this.kbDir = fs.realpathSync(kbDir);
      }
    } else {
      this.kbDir = fs.realpathSync(kbDir);
    }
    this.failSafeCenterOrigin = isCenterVaultOrigin(this.kbDir, this.snapshotDataDir);
    const runtimePrimary = kbPrimary ?? loadRuntimeSettings(snapshotDataDir).kbPrimary;
    this.primaryConfig = runtimePrimary && runtimePrimary.enabled !== false ? runtimePrimary : undefined;
    this.kbMirror = kbMirror;
    if (this.primaryConfig) {
      this.kbPrimaryClient =
        kbPrimaryClient ??
        new KbPrimaryClient({
          config: this.primaryConfig,
          isCircuitOpen: () => this.kbMirror?.isCircuitOpen() ?? { open: false },
          onOutcome: (outcome) => {
            this.lastPrimaryOutcome = outcome;
            this.kbMirror?.recordWriteOutcome(outcome);
          },
        });
    } else if (kbPrimaryClient) {
      this.kbPrimaryClient = kbPrimaryClient;
      this.primaryConfig = kbPrimaryClient.config;
    }

    const machineReadOnly = isReadOnlyMachine(this.snapshotDataDir);
    this.localDistillDir = ensurePrivateMemorySubdir(this.snapshotDataDir, this.kbDir, "distill", !machineReadOnly);
    this.localDailySummaryDir = ensurePrivateMemorySubdir(
      this.snapshotDataDir,
      this.kbDir,
      "daily-summary",
      !machineReadOnly,
    );

    const configuredRadarDir = process.env.SYN_V2_RADAR_DIR || runtimeSettings.radarDir;
    const configuredMounts =
      extraReadOnlyShelves ?? radarMounts(this.kbDir, runtimeSettings.radarDir, { includeAllTopicClips: this.includeAllTopicClips });
    if (!extraReadOnlyShelves && configuredRadarDir && !configuredMounts.some(m => m.mountPrefix === "情报雷达收件箱")) {
      this.startupMissingMounts.push({
        dir: path.resolve(configuredRadarDir),
        shelf: "情报雷达",
        mountPrefix: "情报雷达收件箱",
      });
    }
    const preferredDistillOccupied = fs.existsSync(path.join(this.kbDir, LOCAL_DISTILL_MOUNT));
    const distillMountPrefix = preferredDistillOccupied ? LOCAL_DISTILL_FALLBACK_MOUNT : LOCAL_DISTILL_MOUNT;
    if (preferredDistillOccupied && fs.existsSync(path.join(this.kbDir, LOCAL_DISTILL_FALLBACK_MOUNT))) {
      throw Error("知识库同时存在 本机沉淀 与 本机沉淀-本机，无法安全挂载本机沉淀；请先人工迁移或重命名");
    }
    this.localDistillMountPrefixValue = distillMountPrefix;

    const preferredDailySummaryOccupied = fs.existsSync(path.join(this.kbDir, LOCAL_DAILY_SUMMARY_MOUNT));
    const dailySummaryMountPrefix = preferredDailySummaryOccupied
      ? LOCAL_DAILY_SUMMARY_FALLBACK_MOUNT
      : LOCAL_DAILY_SUMMARY_MOUNT;
    if (preferredDailySummaryOccupied && fs.existsSync(path.join(this.kbDir, LOCAL_DAILY_SUMMARY_FALLBACK_MOUNT))) {
      throw Error("知识库同时存在 每日总结 与 每日总结-本机，无法安全挂载本机每日总结；请先人工迁移或重命名");
    }
    this.localDailySummaryMountPrefixValue = dailySummaryMountPrefix;

    const allMounts: ReadOnlyShelf[] = [...configuredMounts];
    if (
      this.localDistillDir &&
      !allMounts.some((m) => m.mountPrefix === distillMountPrefix) &&
      !fs.existsSync(path.join(this.kbDir, distillMountPrefix))
    ) {
      allMounts.push({ dir: this.localDistillDir, shelf: "沉淀与日报", mountPrefix: distillMountPrefix });
    }
    if (
      this.localDailySummaryDir &&
      !allMounts.some((m) => m.mountPrefix === dailySummaryMountPrefix) &&
      !fs.existsSync(path.join(this.kbDir, dailySummaryMountPrefix))
    ) {
      allMounts.push({
        dir: this.localDailySummaryDir,
        shelf: "沉淀与日报",
        mountPrefix: dailySummaryMountPrefix,
      });
    }

    this.mounts = allMounts.map((m) => {
      const dir = path.resolve(m.dir);
      const mountPrefix = normalized(m.mountPrefix);
      if (
        !safeDirectory(dir) ||
        mountPrefix.includes("/") ||
        isIgnoredKbSegment(mountPrefix) ||
        mountPrefix.startsWith(".") ||
        fs.existsSync(path.join(this.kbDir, mountPrefix)) ||
        dir === this.kbDir ||
        dir.startsWith(this.kbDir + path.sep) ||
        this.kbDir.startsWith(dir + path.sep)
      ) {
        throw Error("不安全或冲突的只读挂载");
      }
      return { ...m, dir, mountPrefix };
    });
    if (new Set(this.mounts.map((m) => m.mountPrefix)).size !== this.mounts.length) {
      throw Error("只读挂载前缀重复");
    }

    const mode = this.getStorageMode();
    if (mode === "primary") {
      registerPrimaryKbRoot(this.kbDir, true);
      registerKbPrimaryStatusProvider(this.kbDir, () => this.buildPrimaryStatusProjection());
      this.recoverPrimary();
    } else if (mode === "fail-safe") {
      if (this.failSafeSettingsIssue) {
        console.warn(
          `[syn-kb] settings.json 损坏或关键字段失效 (${this.failSafeSettingsIssue.message})，拒绝退回空沙箱，已强制锁死为安全只读模式`,
        );
      } else {
        console.warn(
          `[syn-kb] 检测到中心知识库仓库 (${this.kbDir}) 但未登记 kbPrimary，已强制锁死为安全只读模式`,
        );
      }
    } else if (mode === "local") {
      this.recover();
      if (this.read(KB_PROFILE_DOC) === null) this.write(KB_PROFILE_DOC, "# 我是谁\n\n待用户确认个人画像。\n");
      if (!hasExplicitKbDir && !runtimeSettings.kbDir) {
        seedDefaultLocalKbTemplates(this.kbDir);
      }
    }
  }

  private buildPrimaryStatusProjection() {
    return buildPrimaryStatusProjectionFromOutcome(this.primaryConfig, this.kbMirror, this.lastPrimaryOutcome);
  }

  private syncHost(): PrimarySyncHost {
    const self = this;
    return {
      kbDir: this.kbDir,
      snapshotDataDir: this.snapshotDataDir,
      kbPrimaryClient: this.kbPrimaryClient,
      get kbMirror() {
        return self.kbMirror;
      },
      getLastPrimaryOutcome: () => this.lastPrimaryOutcome,
      setLastPrimaryOutcome: (value) => {
        this.lastPrimaryOutcome = value;
      },
      setLastSyncResult: (value) => {
        this.lastSyncResult = value;
      },
      committedOverlay: this.committedOverlay,
      getPendingWriteJobIds: () => this.pendingWriteJobIds,
      getStorageMode: () => this.getStorageMode(),
      listHistory: () => this.listHistory(),
      readFromDisk: (rel) => this.readFromDisk(rel),
      writeLocalFile: (rel, content) => this.writeLocalFile(rel, content),
      onKbSyncResult: (result) => this.onKbSyncResult(result),
    };
  }

  private refreshTopicMount() {
    this.includeAllTopicClips = loadKnowledgeRecallConfig(this.snapshotDataDir).includeAllTopicClips;
    if (!this.discoverTopics || this.mounts.some(m => m.mountPrefix === TOPIC_CLIPS_MOUNT_PREFIX)) return;
    const topic = radarMounts(this.kbDir, undefined, { includeAllTopicClips: this.includeAllTopicClips })
      .find(m => m.mountPrefix === TOPIC_CLIPS_MOUNT_PREFIX);
    if (topic) this.mounts.push(topic);
  }
  private queryHost(): KbQueryHost {
    this.refreshTopicMount();
    const self = this;
    return {
      kbDir: this.kbDir,
      snapshotDataDir: this.snapshotDataDir,
      mounts: this.mounts,
      committedOverlay: this.committedOverlay,
      get kbMirror() {
        return self.kbMirror;
      },
      location: (rel) => this.location(rel),
      walkDocs: (visit, include, skipUnreadable) => this.walkDocs(visit, include, skipUnreadable),
      readDoc: (rel) => this.readDoc(rel),
      readOptional: (rel) => this.readOptional(rel),
    };
  }

  attachMirror(mirror: KbMirrorCoordinator): void {
    this.kbMirror = mirror;
    if (this.getStorageMode() === "primary") {
      registerKbPrimaryStatusProvider(this.kbDir, () => this.kbMirror!.getProjection());
    }
  }

  getMirror(): KbMirrorCoordinator | undefined {
    return this.kbMirror;
  }

  getStorageMode(): KbStorageMode {
    if (this.explicitWriteMode === "read-only") return "read-only";
    if (this.failSafeSettingsIssue) return "fail-safe";
    const resolvedMode = this.explicitWriteMode ?? resolveKbWriteMode(this.snapshotDataDir);
    if (resolvedMode === "read-only") return "read-only";
    if (this.primaryConfig && this.kbPrimaryClient) return "primary";
    if (this.failSafeCenterOrigin) return "fail-safe";
    return "local";
  }

  getWriteMode(): KbWriteMode {
    const mode = this.getStorageMode();
    return mode === "read-only" || mode === "fail-safe" ? "read-only" : "sync-publish";
  }

  getSyncStatus(): KbSyncStatus {
    if (this.failSafeSettingsIssue) {
      return buildSettingsFailSafeStatus(
        this.failSafeSettingsIssue,
        resolveKbGitRepo(this.kbDir) !== null,
      );
    }
    return inspectKbSyncStatus(this.kbDir, this.snapshotDataDir, this.getWriteMode());
  }

  async runWriteTransaction<T>(fn: () => Promise<T> | T): Promise<T> {
    return runKbWriteTransaction(fn);
  }

  async prepareForWrite(opts?: { waitBudgetMs?: number }): Promise<void> {
    if (this.getWriteMode() === "read-only") {
      throw new KbReadOnlyError(
        this.failSafeSettingsIssue
          ? `settings.json 损坏或关键字段失效（${this.failSafeSettingsIssue.message}），拒绝退回空沙箱，已保护为只读模式`
          : this.failSafeCenterOrigin && !this.primaryConfig
            ? "检测到中心知识库仓库但未登记 kbPrimary，已强制锁死为安全只读模式"
            : READ_ONLY_KB_MESSAGE,
      );
    }
    if (this.getStorageMode() !== "primary" || !this.kbMirror) return;
    const circuit = this.kbMirror.isCircuitOpen();
    if (circuit.open) {
      throw new KbPrimaryError(
        503,
        "circuit_open",
        "远端知识主本处于离线熔断期，请稍后再试（本机镜像未改动）",
        { retryAfterMs: circuit.retryAfterMs ?? 30_000 },
      );
    }
    const ageMs = this.kbMirror.getMirrorAgeMs?.();
    if (ageMs === null || ageMs === undefined || ageMs > 60_000) {
      const waitBudgetMs = opts?.waitBudgetMs ?? 0;
      if (waitBudgetMs > 0) {
        await this.kbMirror.ensureFresh({ waitBudgetMs });
      } else {
        void Promise.resolve(this.kbMirror.ensureFresh({ waitBudgetMs: 0 }))
          .then((syncOutcome) => {
            if (syncOutcome && syncOutcome.fresh === false && syncOutcome.error) {
              console.warn("KB 写入前后台镜像刷新告警:", syncOutcome.error);
            }
          })
          .catch((err) => {
            console.warn("KB 写入前后台镜像刷新失败:", err);
          });
      }
    }
  }

  clearCommittedOverlay(mirrorHead?: string | null): void {
    if (mirrorHead === undefined) {
      this.committedOverlay.clear();
      return;
    }
    for (const [relPath, overlay] of this.committedOverlay.entries()) {
      if (mirrorHead !== null && overlay.commitSha === mirrorHead) {
        this.committedOverlay.delete(relPath);
        continue;
      }
      const disk = this.readFromDisk(relPath);
      const diskHash = disk === null ? null : hashContent(disk);
      const overlayHash = overlay.content === null ? null : hashContent(overlay.content);
      if (diskHash === overlayHash) {
        this.committedOverlay.delete(relPath);
      }
    }
  }

  getLocalDistillMountPrefix(): string {
    return this.localDistillMountPrefixValue;
  }

  getLocalDailySummaryMountPrefix(): string {
    return this.localDailySummaryMountPrefixValue;
  }

  saveLocalDistillDoc(fileName: string, content: string): string {
    if (!/^\d{4}-\d{2}-\d{2}-[\w-]+\.md$/.test(fileName) || fileName.includes("..")) {
      throw httpError(400, "Invalid local distill filename");
    }
    const dir = ensurePrivateMemorySubdir(this.snapshotDataDir, this.kbDir, "distill");
    if (!dir) throw Error("Local distill directory unavailable");
    writePrivateMemoryDoc(dir, fileName, ".syn-distill-tmp-", "Unsafe local distill path", content);
    const relPath = `${this.getLocalDistillMountPrefix()}/${fileName}`;
    this.distillDocCache.delete(relPath);
    return relPath;
  }

  saveDailySummaryDoc(day: string, content: string): string {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw httpError(400, "Invalid daily summary date");
    const dir = ensurePrivateMemorySubdir(this.snapshotDataDir, this.kbDir, "daily-summary");
    if (!dir) throw Error("Local daily summary directory unavailable");
    const fileName = `${day}.md`;
    writePrivateMemoryDoc(dir, fileName, ".syn-daily-tmp-", "Unsafe local daily summary path", content);
    return `${this.getLocalDailySummaryMountPrefix()}/${fileName}`;
  }

  private documentPath(rel: string) {
    rel = rel.normalize("NFC").replace(/\\/g, "/");
    if (rel.split("/").includes("..")) {
      const prefixes = [
        "每日任务记录",
        "工具/每日任务记录",
        "情报雷达收件箱",
        "沉淀",
        ...this.mounts.map((m) => m.mountPrefix),
      ];
      let prefix = "";
      for (const part of rel.split("/")) {
        prefix = path.posix.join(prefix, part);
        if (prefixes.includes(prefix)) throw Error("只读收件箱路径不可回退");
      }
    }
    return business(rel);
  }

  private location(rel: string) {
    const mount = this.mounts.find((m) => rel === m.mountPrefix || rel.startsWith(m.mountPrefix + "/"));
    return mount
      ? { root: mount.dir, key: rel.slice(mount.mountPrefix.length + 1), mount }
      : { root: this.kbDir, key: rel };
  }

  private resolve(rel: string) {
    const { root, key, mount } = this.location(rel);
    if (!key && fs.realpathSync(root) === root) return root;
    return resolveChecked(root, key, mount?.mountPrefix === TOPIC_CLIPS_MOUNT_PREFIX ? this.includeAllTopicClips : undefined);
  }

  private readChecked(rel: string) {
    const { root, key, mount } = this.location(rel);
    return readCheckedFile(root, key, mount?.mountPrefix === TOPIC_CLIPS_MOUNT_PREFIX ? this.includeAllTopicClips : undefined);
  }

  private getStoreTx(create = false): StoreTxState | undefined {
    const tx = kbTxStorage.getStore();
    if (!tx) return undefined;
    let state = tx.perStore.get(this);
    if (!state && create) {
      state = {
        stagedFiles: new Map(),
        readBaselineHashes: new Map(),
        pendingBatches: [],
        deferredLocalWrites: [],
        pendingRevertedIds: new Set(),
      };
      tx.perStore.set(this, state);
    }
    return state;
  }

  private readFromDisk(rel: string): string | null {
    const { root } = this.location(rel);
    if (!fs.existsSync(root)) return null;
    return fs.existsSync(this.resolve(rel)) ? this.readChecked(rel).content : null;
  }

  private read(rel: string) {
    const clean = normalized(rel);
    if (isInternalKbMetaPath(clean) || this.location(clean).mount) {
      return this.readFromDisk(clean);
    }
    const storeTx = this.getStoreTx(true);
    if (storeTx?.stagedFiles.has(clean)) {
      return storeTx.stagedFiles.get(clean)!.content;
    }
    let result: string | null;
    const overlay = this.committedOverlay.get(clean);
    if (overlay) {
      const disk = this.readFromDisk(clean);
      const diskHash = disk === null ? null : hashContent(disk);
      if (diskHash === overlay.baseDiskHash || Boolean(overlay.allowedDiskHashes?.has(diskHash))) {
        result = overlay.content;
      } else {
        this.committedOverlay.delete(clean);
        result = disk;
      }
    } else {
      result = this.readFromDisk(clean);
    }
    if (storeTx && !storeTx.readBaselineHashes.has(clean)) {
      storeTx.readBaselineHashes.set(clean, result === null ? null : hashContent(result));
    }
    return result;
  }

  assertWritable(rel: string) {
    const key = normalized(rel);
    if (key.toLowerCase() === DEPRECATED_LEDGER_DOC.toLowerCase()) {
      throw new KbReadOnlyError(DEPRECATED_LEDGER_MESSAGE);
    }
    if (key.toLowerCase() === "体检.md") {
      throw new KbReadOnlyError("体检.md 仅由周日体检写入，Syn 不得直接修改。");
    }
    if (
      shelfOf(key) === "每日任务记录" ||
      this.location(key).mount ||
      key.startsWith("情报雷达收件箱/") ||
      key.startsWith("沉淀/") ||
      key === LOCAL_DISTILL_MOUNT ||
      key.startsWith(LOCAL_DISTILL_MOUNT + "/") ||
      key === LOCAL_DISTILL_FALLBACK_MOUNT ||
      key.startsWith(LOCAL_DISTILL_FALLBACK_MOUNT + "/") ||
      key === LOCAL_DAILY_SUMMARY_MOUNT ||
      key.startsWith(LOCAL_DAILY_SUMMARY_MOUNT + "/") ||
      key === LOCAL_DAILY_SUMMARY_FALLBACK_MOUNT ||
      key.startsWith(LOCAL_DAILY_SUMMARY_FALLBACK_MOUNT + "/")
    ) {
      throw Object.assign(Error("只读收件箱中的文档不可修改"), { status: 403 });
    }
    const mode = this.getStorageMode();
    if (mode === "fail-safe") {
      throw new KbReadOnlyError(
        this.failSafeSettingsIssue
          ? `settings.json 损坏或关键字段失效（${this.failSafeSettingsIssue.message}），已强制锁死为只读模式（拒绝退回空沙箱）。`
          : "检测到中心知识库仓库但未登记 kbPrimary，已强制锁死为安全只读模式（禁止本地直写）。",
      );
    }
    if (mode === "read-only") {
      throw new KbReadOnlyError(READ_ONLY_KB_MESSAGE);
    }
  }

  private writeLocalFile(rel: string, content: string | null) {
    const target = this.resolve(rel);
    if (content === null) {
      fs.rmSync(target, { force: true });
      return;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temp = path.join(path.dirname(target), ".syn-tmp-" + randomUUID());
    try {
      fs.writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, target);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  private write(rel: string, content: string | null) {
    this.assertWritable(rel);
    const clean = normalized(rel);
    if (this.getStorageMode() === "primary" && !isInternalKbMetaPath(clean)) {
      throw Object.assign(new Error("主本模式下必须在 write transaction 内写入知识库业务文档"), {
        status: 500,
        statusCode: 500,
        code: "tx_required",
      });
    }
    this.writeLocalFile(rel, content);
  }

  private json<T>(rel: string, schema: z.ZodType<T>, fallback: T): T {
    const data = this.read(rel);
    return data === null ? fallback : schema.parse(JSON.parse(data));
  }

  private recoverPrimary() {
    recoverPrimaryJournal(
      Object.assign(this.syncHost(), {
        readJson: <T>(rel: string, schema: z.ZodType<T>, fallback: T) => this.json(rel, schema, fallback),
        reconcilePendingWrites: () => this.reconcilePendingWrites(),
      }),
    );
  }

  hasPendingWrites(): boolean {
    return (
      this.listHistory().some((h) => h.kbSync?.status === "pending" && Boolean(h.kbSync.queueId)) ||
      this.lastPrimaryOutcome?.writeStatus === "unknown"
    );
  }

  async reconcilePendingWrites(): Promise<void> {
    if (this.inflightReconcile) return this.inflightReconcile;
    this.inflightReconcile = reconcilePrimaryPendingWrites(this.syncHost()).finally(() => {
      this.inflightReconcile = undefined;
    });
    return this.inflightReconcile;
  }

  private recover() {
    recoverLocalJournal({
      snapshotDataDir: this.snapshotDataDir,
      getWriteMode: () => this.getWriteMode(),
      readJson: (rel, schema, fallback) => this.json(rel, schema, fallback),
      assertWritable: (rel) => this.assertWritable(rel),
      write: (rel, content) => this.write(rel, content),
    });
  }

  private commit(files: Mutation[], preimages = new Map<string, string | null>()) {
    files.forEach((f) => this.assertWritable(f.relPath));
    const old = files.map((f) => ({
      relPath: f.relPath,
      content: preimages.has(f.relPath) ? preimages.get(f.relPath)! : this.read(f.relPath),
    }));
    assertBusinessDocsCleanOfSecrets(files);
    const journal = KB_META_DIR + "transaction.json";
    this.writeLocalFile(journal, JSON.stringify(old));
    try {
      for (const file of files) this.writeLocalFile(file.relPath, file.content);
      this.writeLocalFile(journal, null);
    } catch (e) {
      this.recover();
      throw e;
    }
  }

  readOptional(rel: string) {
    return this.read(this.documentPath(rel));
  }

  readDoc(rel: string) {
    const relPath = this.documentPath(rel);
    const lower = relPath.toLowerCase();
    const isBusiness = !isInternalKbMetaPath(relPath) && !this.location(relPath).mount;
    const storeTx = isBusiness ? this.getStoreTx(true) : undefined;
    let content: string;
    let updatedAt: string;
    let sizeBytes: number;

    if (isBusiness && storeTx?.stagedFiles.has(relPath)) {
      const staged = storeTx.stagedFiles.get(relPath)!.content;
      if (staged === null) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, open '${relPath}'`), { code: "ENOENT" });
      }
      content = staged;
      updatedAt = new Date().toISOString();
      sizeBytes = Buffer.byteLength(content, "utf8");
    } else if (isBusiness && this.committedOverlay.has(relPath)) {
      const overlay = this.committedOverlay.get(relPath)!;
      const diskContent = this.readFromDisk(relPath);
      const diskHash = diskContent === null ? null : hashContent(diskContent);
      if (diskHash === overlay.baseDiskHash || Boolean(overlay.allowedDiskHashes?.has(diskHash))) {
        if (overlay.content === null) {
          throw Object.assign(new Error(`ENOENT: no such file or directory, open '${relPath}'`), { code: "ENOENT" });
        }
        content = overlay.content;
        if (storeTx && !storeTx.readBaselineHashes.has(relPath)) {
          storeTx.readBaselineHashes.set(relPath, hashContent(content));
        }
        updatedAt = new Date(overlay.atMs).toISOString();
        sizeBytes = Buffer.byteLength(content, "utf8");
      } else {
        this.committedOverlay.delete(relPath);
        const disk = this.readChecked(relPath);
        content = disk.content;
        if (storeTx && !storeTx.readBaselineHashes.has(relPath)) {
          storeTx.readBaselineHashes.set(relPath, hashContent(content));
        }
        updatedAt = disk.stat.mtime.toISOString();
        sizeBytes = disk.stat.size;
      }
    } else {
      try {
        const disk = this.readChecked(relPath);
        content = disk.content;
        if (isBusiness && storeTx && !storeTx.readBaselineHashes.has(relPath)) {
          storeTx.readBaselineHashes.set(relPath, hashContent(content));
        }
        updatedAt = disk.stat.mtime.toISOString();
        sizeBytes = disk.stat.size;
      } catch (err) {
        if (
          isBusiness &&
          storeTx &&
          !storeTx.readBaselineHashes.has(relPath) &&
          (err as NodeJS.ErrnoException)?.code === "ENOENT"
        ) {
          storeTx.readBaselineHashes.set(relPath, null);
        }
        throw err;
      }
    }

    return {
      relPath,
      content,
      title: /^#\s+(.+)$/m.exec(content)?.[1].trim() || path.basename(relPath, ".md"),
      shelf: this.location(relPath).mount?.shelf ?? shelfOf(relPath),
      readOnly:
        this.getWriteMode() === "read-only" ||
        lower === "体检.md" ||
        lower === DEPRECATED_LEDGER_DOC.toLowerCase() ||
        relPath.startsWith("沉淀/") ||
        !!this.location(relPath).mount ||
        shelfOf(relPath) === "每日任务记录",
      updatedAt,
      sizeBytes,
      ...(lower === DEPRECATED_LEDGER_DOC.toLowerCase()
        ? { deprecated: true as const, deprecationNotice: DEPRECATED_LEDGER_MESSAGE }
        : {}),
    };
  }

  private walkDocs(
    visit: (relPath: string, stat: fs.Stats) => void,
    include: (path: string) => boolean,
    skipUnreadable = false,
  ) {
    const walk = (prefix: string) => {
      let directory: string;
      let entries: fs.Dirent[];
      try {
        directory = prefix ? this.resolve(prefix) : this.kbDir;
        if (!prefix && !fs.existsSync(directory)) return;
        entries = fs.readdirSync(directory, { withFileTypes: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR" || skipUnreadable) return;
        throw error;
      }
      for (const e of entries) {
        if (isIgnoredKbSegment(e.name) || e.isSymbolicLink()) continue;
        const key = prefix ? prefix + "/" + e.name : e.name;
        if (!prefix && this.mounts.some((m) => m.mountPrefix === key)) continue;
        if (e.isFile() && key.startsWith(TOPIC_CLIPS_MOUNT_PREFIX + "/") &&
          !isAllowedTopicClipRelPath(key, this.includeAllTopicClips)) continue;
        if (e.isDirectory()) walk(key);
        else if (e.isFile() && include(key) && /\.md$/i.test(key)) {
          try {
            const stat = fs.lstatSync(path.join(directory, e.name));
            if (stat.isFile() && stat.nlink === 1) visit(key, stat);
          } catch (error) {
            if (!skipUnreadable && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
      }
    };
    walk("");
    for (const mount of this.mounts) walk(mount.mountPrefix);
  }

  listShelves(include: (path: string) => boolean = () => true, skipUnreadable = false) {
    this.refreshTopicMount();
    const groups = new Map<string, KbEntry[]>();
    this.walkDocs(
      (key) => {
        try {
          const { content: _, ...entry } = this.readDoc(key);
          const group = groups.get(entry.shelf) ?? [];
          group.push(entry);
          groups.set(entry.shelf, group);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (!skipUnreadable && code !== "ENOENT") throw error;
        }
      },
      include,
      skipUnreadable,
    );
    const order = ["精华层", "项目档案", "教训库", "沉淀与日报", "每日任务记录"];
    const rank = (name: string) => (order.includes(name) ? order.indexOf(name) : order.length);
    return Array.from(groups, ([name, docs]) => ({
      name,
      docs: docs.sort((a, b) =>
        name === "每日任务记录"
          ? path.basename(b.relPath).localeCompare(path.basename(a.relPath), "zh")
          : a.title.localeCompare(b.title, "zh"),
      ),
    })).sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name, "zh"));
  }

  rebuildSearchIndex() { return rebuildKbSearchIndex(this.queryHost()); }

  private searchWarmupScheduled = false;

  scheduleSearchIndexWarmup(): void {
    if (this.searchWarmupScheduled) return;
    this.searchWarmupScheduled = true;
    setTimeout(() => {
      try {
        warmKbSearchIndex(this.queryHost());
      } catch (err) {
        console.warn("[MarkdownStore] search index warmup failed:", err instanceof Error ? err.message : String(err));
        this.searchWarmupScheduled = false;
      }
    }, 1500).unref?.();
  }

  searchKb(query: string, limit?: number, opts?: KbDocumentSearchOptions): KbSearchHit[] {
    return searchKbDocuments(this.queryHost(), query, limit, opts);
  }

  getStartupContext(): StartupContextPayload {
    return buildStartupContextPayload(this.queryHost());
  }

  private states(): ThreadContextState[] {
    const raw = this.read(KB_META_DIR + "threads.json");
    if (raw === null) return [];
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      console.warn("[MarkdownStore] failed to parse legacy threads.json:", err);
      return [];
    }
    if (!Array.isArray(parsedJson)) return [];
    const legacyRowSchema = z
      .object({
        threadId: z.string().min(1),
        enabled: z.boolean().optional(),
        applied: z.boolean().optional(),
        workflowIds: z.array(z.string()).optional(),
      })
      .passthrough();
    const out: ThreadContextState[] = [];
    for (const entry of parsedJson) {
      const checked = legacyRowSchema.safeParse(entry);
      if (!checked.success) continue;
      const row = checked.data;
      out.push({
        threadId: row.threadId,
        enabled: row.enabled ?? true,
        applied: row.applied ?? false,
        ...(row.workflowIds ? { workflowIds: row.workflowIds } : {}),
      });
    }
    return out;
  }

  getLegacyThreadContextRecord(threadId: string): ThreadContextState | null {
    const inMemory = this.readOnlyThreadStates.get(threadId);
    if (inMemory) return inMemory;
    return this.states().find((s) => s.threadId === threadId) ?? null;
  }

  getThreadContextState(threadId: string) {
    return (
      this.getLegacyThreadContextRecord(threadId) ?? {
        threadId,
        enabled: DEFAULT_OPENING_DOCS.whoamiEnabled,
        applied: false,
      }
    );
  }

  private saveContext(state: ThreadContextState) {
    if (this.getWriteMode() === "read-only") {
      this.readOnlyThreadStates.set(state.threadId, state);
      return state;
    }
    this.write(
      KB_META_DIR + "threads.json",
      JSON.stringify([...this.states().filter((s) => s.threadId !== state.threadId), state]),
    );
    return state;
  }

  setInitialWorkflowIds(threadId: string, workflowIds: string[]) {
    return this.saveContext({ ...this.getThreadContextState(threadId), workflowIds });
  }

  setThreadContextEnabled(threadId: string, enabled: boolean) {
    return this.saveContext({ ...this.getThreadContextState(threadId), enabled });
  }

  markThreadContextApplied(threadId: string) {
    const state = this.getThreadContextState(threadId);
    return state.enabled ? this.saveContext({ ...state, applied: true }) : state;
  }

  listHistory() {
    return this.json(KB_HISTORY_FILE, z.array(MemoryChange.extend({ jobId: z.uuid().optional() })), []).map((h) => ({
      ...h,
      source: h.source ?? ("syn" as const),
      revertable: h.revertable ?? !h.revertedAt,
    }));
  }

  hasGitParent(changeId: string) {
    return hasGitParentInKbDir(this.kbDir, changeId);
  }

  listGitHistory(limit = 30, day?: string): MemoryChange[] {
    return listGitHistoryFromKb(this.kbDir, this.gitHistoryCache, limit, day);
  }

  getGitHistoryDetail(changeId: string, include?: (rel: string) => boolean): MemoryChangeDetail {
    return getGitHistoryDetailFromKb(this.kbDir, changeId, include);
  }

  getHistoryDetail(changeId: string) {
    if (/^git[-:]/.test(changeId)) return this.getGitHistoryDetail(changeId);
    const record = this.listHistory().find((h) => h.changeId === changeId);
    if (!record) throw httpError(404, "Unknown change");
    const data = this.read(KB_META_DIR + "snapshots/" + changeId + "/detail.json");
    return MemoryChangeDetail.parse({ ...JSON.parse(data ?? "null"), ...record });
  }

  protected get writingJobId(): string | undefined {
    return undefined;
  }

  protected get pendingWriteJobIds(): Set<string> {
    return new Set();
  }

  private jobPath(jobId: string) {
    return KB_META_DIR + "jobs/" + z.uuid().parse(jobId) + ".json";
  }

  jobWrites(jobId: string) {
    return this.json(this.jobPath(jobId), jobWriteSchema.array(), []);
  }

  private mutationHost(): MutationHost {
    return {
      ...this.syncHost(),
      getWritingJobId: () => this.writingJobId,
      assertWritable: (rel) => this.assertWritable(rel),
      read: (rel) => this.read(rel),
      getStoreTx: (create) => this.getStoreTx(create),
      jobPath: (jobId) => this.jobPath(jobId),
      jobWrites: (jobId) => this.jobWrites(jobId),
      commit: (files, preimages) => this.commit(files, preimages),
      persistKbSyncMetadata: (changeId, kbSync) => this.persistKbSyncMetadata(changeId, kbSync),
      getHistoryDetail: (changeId) => this.getHistoryDetail(changeId),
      onWrite: (change) => this.onWrite(change),
      onRevert: (files) => this.onRevert(files),
    };
  }

  private record(files: Mutation[], info: ChangeInfo, extra: Mutation[] = []) {
    return recordStoreBatch(this.mutationHost(), files, info, extra);
  }

  private persistKbSyncMetadata(changeId: string, kbSync: KbSyncPublishResult) {
    try {
      const detailPath = KB_META_DIR + "snapshots/" + changeId + "/detail.json";
      const rawDetail = this.read(detailPath);
      const detail = rawDetail ? JSON.parse(rawDetail) : null;
      this.commit([
        {
          relPath: KB_HISTORY_FILE,
          content: JSON.stringify(
            this.listHistory().map((h) => (h.changeId === changeId ? { ...h, kbSync } : h)),
          ),
        },
        ...(detail ? [{ relPath: detailPath, content: JSON.stringify({ ...detail, kbSync }) }] : []),
      ]);
    } catch (error) {
      console.warn("知识库同步元数据写入失败", error);
    }
  }

  protected onKbSyncResult(_result: KbSyncPublishResult) {}
  protected onWrite(_change: {
    versionFiles: VersionFile[];
    changeId: string;
    snapshotId: string;
    beforeContentHash: string;
    afterContentHash: string;
    kbSync?: KbSyncPublishResult;
  }) {}

  writeDoc(relPath: string, content: string, info: ChangeInfo) {
    return this.applyBatchChanges([{ relPath, content }], info);
  }

  deleteDoc(relPath: string, info: ChangeInfo) {
    this.assertWritable(this.documentPath(relPath));
    if (this.documentPath(relPath).toLowerCase() === KB_PROFILE_DOC) {
      throw httpError(403, "Profile requires explicit approval");
    }
    return this.record([{ relPath, content: null }], info);
  }

  applyBatchChanges(files: FileEdit[], info: ChangeInfo, _approvedProfile = false) {
    const paths = files.map((f) => this.documentPath(f.relPath));
    paths.forEach((p) => this.assertWritable(p));
    return this.record(files, info);
  }

  writeDailyDoc(relPath: string, content: string, info: ChangeInfo) {
    return { status: "applied" as const, change: this.applyBatchChanges([{ relPath, content }], info) };
  }

  revertChange(changeId: string) {
    return this.revertChangeWithResult(changeId).record;
  }

  revertChangeWithResult(changeId: string) {
    return revertStoreChange(this.mutationHost(), changeId);
  }

  protected onRevert(_files: VersionFile[]) {}

  morningState() {
    return this.json(
      KB_META_DIR + "morning-state.json",
      z.record(z.string(), z.object({ changeId: z.string(), auditId: z.string().optional() })),
      {},
    );
  }

  saveMorningAction(id: string, changeId: string, auditId: string) {
    if (this.getWriteMode() === "read-only") return;
    const payload = JSON.stringify({ ...this.morningState(), [id]: { changeId, auditId } });
    if (this.getStorageMode() === "primary") {
      const storeTx = this.getStoreTx(false);
      if (storeTx && storeTx.pendingBatches.length > 0) {
        storeTx.deferredLocalWrites.push({ relPath: KB_META_DIR + "morning-state.json", content: payload });
        return;
      }
    }
    this.write(KB_META_DIR + "morning-state.json", payload);
  }

  async flushPending(): Promise<KbSyncPublishResult> {
    return flushPrimaryPendingTx(this.syncHost(), this.getStoreTx(false));
  }

  hasStagedWrite(relPath: string): boolean {
    return this.getStoreTx(false)?.stagedFiles.has(normalized(relPath)) ?? false;
  }

  getDailyState() {
    const local = readPrivateMemoryJson(this.snapshotDataDir, "daily-state.json", DailyState.nullable(), null);
    if (local && this.readOptional(local.relPath) !== null) return local;
    const legacy = this.json(KB_META_DIR + "daily-state.json", DailyState.nullable(), null);
    return legacy && this.readOptional(legacy.relPath) !== null ? legacy : null;
  }

  saveDailyState(state: DailyState) {
    writePrivateMemoryJson(this.snapshotDataDir, "daily-state.json", DailyState.parse(state));
  }

  listDistillDocs() {
    return listDistillDocsFromStore(this.queryHost(), this.distillDocCache);
  }

  listPendingDistillItems(): DistillMaterialItem[] {
    return listPendingDistillItemsFromDocs(this.listDistillDocs());
  }

  listDistilledCapabilities() {
    return listDistilledCapabilitiesFromDocs(this.listDistillDocs());
  }

  getMissingReadOnlyMounts(): Array<{ shelf: string; mountPrefix: string; reason: string }> {
    const missing: Array<{ shelf: string; mountPrefix: string; reason: string }> = [];
    const seen = new Set<string>();
    for (const m of [...this.mounts, ...this.startupMissingMounts]) {
      if (seen.has(m.mountPrefix)) continue;
      if (!safeDirectory(m.dir)) {
        seen.add(m.mountPrefix);
        missing.push({ shelf: m.shelf, mountPrefix: m.mountPrefix, reason: "只读资料源目录不存在或未挂载" });
      }
    }
    return missing;
  }

  getMemoryState() {
    const missingMounts = this.getMissingReadOnlyMounts();
    return {
      startupContext: this.getStartupContext(),
      history: this.listHistory(),
      gitHistory: this.listGitHistory(30),
      kbSyncStatus: this.getSyncStatus(),
      ...(missingMounts.length ? { missingMounts } : {}),
      proposals: [],
      dailyState: this.getDailyState(),
      pendingDistillItems: this.listPendingDistillItems(),
    };
  }

  async getMemoryStateAsync() {
    const yieldMemLoop = yieldToEventLoop;
    await yieldMemLoop();
    const startupContext = this.getStartupContext();
    await yieldMemLoop();
    const history = this.listHistory();
    await yieldMemLoop();
    const gitHistory = this.listGitHistory(30);
    await yieldMemLoop();
    const kbSyncStatus = this.getSyncStatus();
    await yieldMemLoop();
    const proposals: [] = [];
    await yieldMemLoop();
    const dailyState = this.getDailyState();
    const pendingDistillItems = this.listPendingDistillItems();
    const missingMounts = this.getMissingReadOnlyMounts();
    return {
      startupContext,
      history,
      gitHistory,
      kbSyncStatus,
      ...(missingMounts.length ? { missingMounts } : {}),
      proposals,
      dailyState,
      pendingDistillItems,
    };
  }
}
