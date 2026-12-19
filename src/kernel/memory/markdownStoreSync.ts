import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AuditStore } from "../auditStore";
import { httpError } from "../db";
import { withBoundedFileLock } from "../../infra/gateway/moduleStorage";
import { captureKbPreWriteSnapshot } from "../gitSnapshot";
import { invalidateKbSyncStatusCache } from "./kbGitSync";
import type { KbMirrorCoordinator } from "./kbMirror";
import { KbPrimaryClient, KbPrimaryError, type KbPrimaryFileMutation } from "./kbPrimary";
import {
  KB_HISTORY_FILE,
  KB_HISTORY_RETENTION_LIMIT,
  KB_META_DIR,
  assertBusinessDocsCleanOfSecrets,
  business,
  diff,
  hashContent,
  isInternalKbMetaPath,
  isLegacyProtectedRecoveryPath,
  kbVersions,
  normalized,
  writePrivateMemoryJson,
  type ChangeInfo,
  type Mutation,
  type StoreTxState,
  type VersionFile,
} from "./markdownStorePaths";
import { gitRepoInfoForKbDir } from "./markdownStoreQueries";
import {
  MemoryChange,
  MemoryChangeDetail,
  type KbPrimaryConfig,
  type KbSyncPrimaryStatus,
  type KbSyncPublishResult,
} from "../../shared/protocol";

export interface PrimaryOutcome {
  reachable: boolean;
  route: "direct" | "tailscale";
  writeId?: string;
  writeStatus?: "ok" | "failed" | "unknown";
  commitSha?: string | null;
}

export interface PrimarySyncHost {
  kbDir: string;
  snapshotDataDir: string;
  kbPrimaryClient?: KbPrimaryClient;
  kbMirror?: KbMirrorCoordinator;
  getLastPrimaryOutcome: () => PrimaryOutcome | undefined;
  setLastPrimaryOutcome: (value: PrimaryOutcome | undefined) => void;
  setLastSyncResult: (value: KbSyncPublishResult | undefined) => void;
  committedOverlay: Map<
    string,
    {
      content: string | null;
      baseDiskHash: string | null;
      allowedDiskHashes?: Set<string | null>;
      commitSha: string | null;
      atMs: number;
    }
  >;
  getPendingWriteJobIds: () => Set<string>;
  getStorageMode: () => string;
  listHistory: () => Array<MemoryChange & { jobId?: string }>;
  readFromDisk: (rel: string) => string | null;
  writeLocalFile: (rel: string, content: string | null) => void;
  onKbSyncResult: (result: KbSyncPublishResult) => void;
}

/** Build the primary status projection when no mirror coordinator is attached. */
export function buildPrimaryStatusProjectionFromOutcome(
  primaryConfig: KbPrimaryConfig | undefined,
  kbMirror: KbMirrorCoordinator | undefined,
  lastPrimaryOutcome: PrimaryOutcome | undefined,
) {
  if (kbMirror) return kbMirror.getProjection();
  if (!primaryConfig || !lastPrimaryOutcome) return null;
  const o = lastPrimaryOutcome;
  const primary: KbSyncPrimaryStatus = {
    host: primaryConfig.host,
    route: o.route,
    reachable: o.reachable,
    ...(o.writeId ? { lastWriteId: o.writeId } : {}),
    ...(o.writeStatus ? { lastWriteStatus: o.writeStatus } : {}),
  };
  const healthy = o.writeStatus !== "failed" && o.writeStatus !== "unknown" && o.reachable;
  return {
    primary,
    healthy,
    ...(o.writeStatus === "unknown"
      ? {
          stateOverride: "publish_pending" as const,
          summary: "最近一次写入结果核对中（远端知识主本超时），请勿重复提交",
          actionHint: "待恢复连通后内核将自动核对 writeId 是否已落主本。",
        }
      : o.writeStatus === "failed" || !o.reachable
        ? {
            stateOverride: "publish_failed" as const,
            summary: "最近一次写入远端知识主本失败（本机镜像保持只读未改动）",
            actionHint: "请检查公网 SSH 或 Tailscale 回退线路连通性后重试。",
          }
        : {
            stateOverride: "up_to_date" as const,
            summary: o.route === "tailscale" ? "远端知识主本 · 已通过 Tailscale 同步" : "远端知识主本 · 刚刚同步",
            actionHint: null,
          }),
  };
}

/** Build change metadata, file diffs, and version hashes for a KB batch write. */
export function prepareWriteBatchData(params: {
  files: Mutation[];
  paths: string[];
  info: ChangeInfo;
  jobId?: string;
  read: (rel: string) => string | null;
}) {
  const { files, paths, info, jobId, read } = params;
  const entry: MemoryChange & { jobId?: string } = {
    ...MemoryChange.parse({ ...info, changeId: randomUUID(), createdAt: new Date().toISOString(), paths }),
    ...(jobId && { jobId }),
  };
  const preimages = new Map(paths.map((relPath) => [relPath, read(relPath)]));
  const details = files.map(({ content, expectedFileHash }, i) => {
    const beforeContent = preimages.get(paths[i])!;
    if (
      expectedFileHash !== undefined &&
      (beforeContent === null || hashContent(beforeContent) !== expectedFileHash)
    ) {
      throw httpError(409, "文件已变更");
    }
    return {
      relPath: paths[i],
      beforeContent,
      afterContent: content ?? "",
      deleted: content === null,
      diffLines: diff(beforeContent, content ?? ""),
    };
  });
  const versionFiles: VersionFile[] = details.map((d) => ({
    relPath: d.relPath,
    beforeHash: d.beforeContent === null ? null : hashContent(d.beforeContent),
    afterHash: d.deleted ? null : hashContent(d.afterContent),
  }));
  const versions = kbVersions([{ versionFiles }]);
  return { entry, preimages, details, versionFiles, versions };
}

/** Reconcile unknown or pending primary KB writes against the remote primary host. */
export async function reconcilePrimaryPendingWrites(host: PrimarySyncHost): Promise<void> {
  if (host.getStorageMode() !== "primary" || !host.kbPrimaryClient) return;
  const history = host.listHistory();
  const pendingEntries = history.filter((h) => h.kbSync?.status === "pending" && h.kbSync.queueId);
  if (!pendingEntries.length) {
    const lastOutcome = host.getLastPrimaryOutcome();
    const unknownWriteId = lastOutcome?.writeStatus === "unknown" ? lastOutcome.writeId : undefined;
    if (!unknownWriteId) return;
    try {
      const res = await host.kbPrimaryClient.status(unknownWriteId);
      const at = new Date().toISOString();
      const outcome: PrimaryOutcome = {
        reachable: true,
        route: res.route,
        writeId: unknownWriteId,
        writeStatus: res.found ? "ok" : "failed",
        commitSha: res.commitSha ?? null,
      };
      const syncResult: KbSyncPublishResult = res.found
        ? {
            status: "ok",
            at,
            commitSha: res.commitSha ?? null,
            paths: [],
            detail: "重连核对确认已写入远端知识主本",
            usedTailscale: res.route === "tailscale",
          }
        : {
            status: "failed",
            at,
            commitSha: null,
            paths: [],
            detail: "重连核对确认未写入远端知识主本（本机未改动）",
            usedTailscale: res.route === "tailscale",
          };
      host.setLastPrimaryOutcome(outcome);
      host.setLastSyncResult(syncResult);
      host.kbMirror?.recordWriteOutcome({
        reachable: outcome.reachable,
        route: outcome.route,
        writeId: outcome.writeId,
        writeStatus: outcome.writeStatus,
        commitSha: outcome.commitSha,
      });
      invalidateKbSyncStatusCache(host.kbDir, host.snapshotDataDir);
      if (res.found) {
        await host.kbMirror?.syncAfterWrite({ waitBudgetMs: 1200 }).catch(() => undefined);
      }
      host.onKbSyncResult(syncResult);
    } catch {
      /* Keep pending if still unreachable */
    }
    return;
  }

  let updated = false;
  let resolvedAny = false;
  let stillPending = 0;
  let lastOutcome:
    | {
        reachable: boolean;
        route: "direct" | "tailscale";
        writeId: string;
        writeStatus: "ok" | "failed";
        commitSha: string | null;
      }
    | undefined;
  let lastResolvedKbSync: KbSyncPublishResult | undefined;
  const resolvedByChangeId = new Map<string, KbSyncPublishResult>();
  for (const entry of pendingEntries) {
    const writeId = entry.kbSync?.queueId;
    if (entry.kbSync?.status !== "pending" || !writeId) continue;
    try {
      const res = await host.kbPrimaryClient.status(writeId);
      const at = new Date().toISOString();
      const nextKbSync: KbSyncPublishResult = res.found
        ? {
            status: "ok",
            at,
            commitSha: res.commitSha ?? null,
            paths: entry.paths,
            detail: "重连核对确认已写入远端知识主本",
            usedTailscale: res.route === "tailscale",
          }
        : {
            status: "failed",
            at,
            commitSha: null,
            paths: entry.paths,
            detail: "重连核对确认未写入远端知识主本（本机未改动）",
            usedTailscale: res.route === "tailscale",
          };
      resolvedByChangeId.set(entry.changeId, nextKbSync);
      const detailPath = KB_META_DIR + "snapshots/" + entry.changeId + "/detail.json";
      const rawDetail = host.readFromDisk(detailPath);
      if (rawDetail) {
        try {
          const detailObj = JSON.parse(rawDetail);
          host.writeLocalFile(detailPath, JSON.stringify({ ...detailObj, kbSync: nextKbSync }));
        } catch {
          /* best-effort detail update */
        }
      }
      updated = true;
      if (res.found) resolvedAny = true;
      lastResolvedKbSync = nextKbSync;
      lastOutcome = {
        reachable: true,
        route: res.route,
        writeId,
        writeStatus: res.found ? "ok" : "failed",
        commitSha: res.commitSha ?? null,
      };
    } catch {
      stillPending += 1;
      /* Keep pending if still unreachable */
    }
  }
  if (updated) {
    withBoundedFileLock(path.join(host.snapshotDataDir || host.kbDir, ".syn-memory-history.lock"), () => {
      const latestHistory = host.listHistory();
      const mergedHistory = latestHistory.map((item) => {
        const resolved = resolvedByChangeId.get(item.changeId);
        return resolved ? { ...item, kbSync: resolved } : item;
      });
      host.writeLocalFile(KB_HISTORY_FILE, JSON.stringify(mergedHistory));
    });
    if (lastResolvedKbSync) {
      host.setLastSyncResult(lastResolvedKbSync);
    }
    if (stillPending === 0 && lastOutcome) {
      host.setLastPrimaryOutcome(lastOutcome);
      host.kbMirror?.recordWriteOutcome(lastOutcome);
    }
    invalidateKbSyncStatusCache(host.kbDir, host.snapshotDataDir);
    if (resolvedAny) {
      await host.kbMirror?.syncAfterWrite({ waitBudgetMs: 1200 }).catch(() => undefined);
    }
    if (lastResolvedKbSync) {
      host.onKbSyncResult(lastResolvedKbSync);
    }
  }
}

/** Flush staged transaction mutations to the primary KB host and commit deferred local metadata. */
export async function flushPrimaryPendingTx(
  host: PrimarySyncHost,
  storeTx: StoreTxState | undefined,
): Promise<KbSyncPublishResult> {
  const nowIso = new Date().toISOString();
  if (host.getStorageMode() !== "primary" || !host.kbPrimaryClient) {
    if (storeTx) {
      storeTx.stagedFiles.clear();
      storeTx.readBaselineHashes.clear();
      storeTx.pendingBatches.length = 0;
      storeTx.deferredLocalWrites.length = 0;
      storeTx.pendingRevertedIds.clear();
    }
    return {
      status: "skipped",
      at: nowIso,
      commitSha: null,
      paths: [],
      detail: "本地模式直接写入",
      usedTailscale: false,
    };
  }

  if (!storeTx || (storeTx.stagedFiles.size === 0 && storeTx.deferredLocalWrites.length === 0)) {
    return {
      status: "skipped",
      at: nowIso,
      commitSha: null,
      paths: [],
      detail: "没有待提交的知识库变更",
      usedTailscale: false,
    };
  }

  const stagedEntries = [...storeTx.stagedFiles.entries()];
  const batches = [...storeTx.pendingBatches];
  const deferredLocalWrites = [...storeTx.deferredLocalWrites];
  const baselineSnapshot = new Map(storeTx.readBaselineHashes);

  storeTx.stagedFiles.clear();
  storeTx.readBaselineHashes.clear();
  storeTx.pendingBatches.length = 0;
  storeTx.deferredLocalWrites.length = 0;
  storeTx.pendingRevertedIds.clear();

  if (!stagedEntries.length) {
    for (const localMut of deferredLocalWrites) {
      host.writeLocalFile(localMut.relPath, localMut.content);
    }
    return {
      status: "skipped",
      at: nowIso,
      commitSha: null,
      paths: [],
      detail: "仅本机元数据写入",
      usedTailscale: false,
    };
  }

  // All-document pre-SSH secret inspection (0 bytes sent when secrets detected).
  assertBusinessDocsCleanOfSecrets(stagedEntries.map(([relPath, item]) => ({ relPath, content: item.content })));

  const filesToApply: KbPrimaryFileMutation[] = stagedEntries.map(([relPath, item]) => ({
    relPath,
    content: item.content,
    expectSha256:
      item.explicitExpectedHash !== undefined
        ? item.explicitExpectedHash
        : (baselineSnapshot.get(relPath) ?? null),
  }));

  const summary =
    [...new Set(batches.map((b) => b.summary).filter(Boolean))].join("；").slice(0, 200) || "Syn 知识库更新";
  const changeId = batches[0]?.changeId ?? randomUUID();
  const writeId = randomUUID();
  const actor = batches.map((b) => b.by).find(Boolean) || "syn";
  const allPaths = [...new Set(stagedEntries.map(([relPath]) => relPath))];

  try {
    const res = await host.kbPrimaryClient.apply({
      writeId,
      changeId,
      node: os.hostname(),
      actor,
      message: summary,
      files: filesToApply,
    });

    const finishedAt = new Date().toISOString();
    const baseSyncResult: KbSyncPublishResult = {
      status: "ok",
      at: finishedAt,
      commitSha: res.commitSha,
      paths: allPaths,
      detail: res.usedTailscale ? "已通过 Tailscale 写入远端知识主本" : "已写入远端知识主本",
      usedTailscale: res.usedTailscale,
    };

    // Update short-lived committed overlay so immediate reads reflect committed state even before mirror ff-only completes.
    for (const [relPath, item] of stagedEntries) {
      const disk = host.readFromDisk(relPath);
      const diskHash = disk === null ? null : hashContent(disk);
      const prevOverlay = host.committedOverlay.get(relPath);
      const allowedDiskHashes = new Set<string | null>(prevOverlay?.allowedDiskHashes ?? []);
      if (prevOverlay) {
        allowedDiskHashes.add(prevOverlay.baseDiskHash);
        allowedDiskHashes.add(prevOverlay.content === null ? null : hashContent(prevOverlay.content));
      }
      allowedDiskHashes.add(diskHash);
      host.committedOverlay.set(relPath, {
        content: item.content,
        baseDiskHash: diskHash,
        allowedDiskHashes,
        commitSha: res.commitSha,
        atMs: Date.now(),
      });
    }

    // Persist deferred local .syn-memory/*.json metadata after remote commit succeeds.
    withBoundedFileLock(path.join(host.snapshotDataDir, ".syn-memory-history.lock"), () => {
      const currentHistory = host.listHistory();
      const newEntries: Array<MemoryChange & { jobId?: string }> = [];
      const revertMap = new Map<string, MemoryChange>();

      for (const batch of batches) {
        const batchSync: KbSyncPublishResult = {
          ...baseSyncResult,
          paths: [...batch.kbSync.paths],
        };
        delete batch.kbSync.queueId;
        delete batch.kbSync.reason;
        delete batch.kbSync.includesPriorUncommitted;
        Object.assign(batch.kbSync, batchSync);

        if (batch.isRevert && batch.revertRecord) {
          revertMap.set(batch.changeId, { ...batch.revertRecord, kbSync: batchSync });
          const detailPath = KB_META_DIR + "snapshots/" + batch.changeId + "/detail.json";
          const rawDetail = host.readFromDisk(detailPath);
          if (rawDetail) {
            const detailObj = JSON.parse(rawDetail);
            host.writeLocalFile(detailPath, JSON.stringify({ ...detailObj, ...batch.revertRecord, kbSync: batchSync }));
          }
        } else {
          const entryWithSync = { ...batch.entry, kbSync: batchSync };
          newEntries.push(entryWithSync);
          host.writeLocalFile(
            KB_META_DIR + "snapshots/" + batch.changeId + "/detail.json",
            JSON.stringify({ ...entryWithSync, files: batch.details }),
          );
          if (batch.jobManifest) {
            host.writeLocalFile(batch.jobManifest.relPath, batch.jobManifest.content);
          }
          for (const extraMut of batch.extraLocalMutations) {
            host.writeLocalFile(extraMut.relPath, extraMut.content);
          }
        }
      }

      const mergedHistory = [
        ...newEntries.reverse(),
        ...currentHistory.map((h) => (revertMap.has(h.changeId) ? { ...h, ...revertMap.get(h.changeId)! } : h)),
      ];
      const protectedIds =
        mergedHistory.length > KB_HISTORY_RETENTION_LIMIT
          ? new AuditStore(host.snapshotDataDir).protectedChangeIds()
          : new Set<string>();
      const pendingJobs =
        mergedHistory.length > KB_HISTORY_RETENTION_LIMIT ? host.getPendingWriteJobIds() : new Set<string>();
      const expired = mergedHistory
        .slice(KB_HISTORY_RETENTION_LIMIT)
        .filter((h) => !protectedIds.has(h.changeId) && !(h.jobId && pendingJobs.has(h.jobId)));
      const expiredIds = new Set(expired.map((h) => h.changeId));
      host.writeLocalFile(KB_HISTORY_FILE, JSON.stringify(mergedHistory.filter((h) => !expiredIds.has(h.changeId))));
      for (const h of expired) {
        host.writeLocalFile(KB_META_DIR + "snapshots/" + h.changeId + "/detail.json", null);
      }
      for (const localMut of deferredLocalWrites) {
        host.writeLocalFile(localMut.relPath, localMut.content);
      }
    });

    const finalSyncResult = batches.at(-1)?.kbSync ?? baseSyncResult;
    host.setLastSyncResult(finalSyncResult);
    invalidateKbSyncStatusCache(host.kbDir, host.snapshotDataDir);
    host.onKbSyncResult(finalSyncResult);
    if (host.kbMirror) {
      void Promise.resolve(
        host.kbMirror.syncAfterWrite({ commitSha: res.commitSha, waitBudgetMs: 1200 }),
      )
        .then((syncOutcome) => {
          invalidateKbSyncStatusCache(host.kbDir, host.snapshotDataDir);
          if (syncOutcome && syncOutcome.fresh === false && syncOutcome.error) {
            console.warn("知识库写入后后台镜像同步告警:", syncOutcome.error);
          }
        })
        .catch((err) => {
          console.warn("知识库写入后后台镜像同步失败:", err);
        });
    }
    return finalSyncResult;
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    const isUnknownOutcome = error instanceof KbPrimaryError && error.status === 504;
    const isConflict = error instanceof KbPrimaryError && error.status === 409;
    const failedAt = new Date().toISOString();

    if (isUnknownOutcome) {
      const pendingSync: KbSyncPublishResult = {
        status: "pending",
        at: failedAt,
        commitSha: null,
        paths: allPaths,
        detail: errMsg,
        usedTailscale: false,
        queueId: error.writeId ?? writeId,
      };
      const currentHistory = host.listHistory();
      const newPendingEntries: Array<MemoryChange & { jobId?: string }> = [];
      for (const batch of batches) {
        const batchPending: KbSyncPublishResult = {
          ...pendingSync,
          paths: [...batch.kbSync.paths],
        };
        Object.assign(batch.kbSync, batchPending);
        if (!batch.isRevert) {
          newPendingEntries.push({ ...batch.entry, kbSync: batchPending });
          host.writeLocalFile(
            KB_META_DIR + "snapshots/" + batch.changeId + "/detail.json",
            JSON.stringify({ ...batch.entry, kbSync: batchPending, files: batch.details }),
          );
        }
      }
      if (newPendingEntries.length) {
        host.writeLocalFile(KB_HISTORY_FILE, JSON.stringify([...newPendingEntries.reverse(), ...currentHistory]));
      }
      const lastPendingSync = batches.at(-1)?.kbSync ?? pendingSync;
      host.setLastSyncResult(lastPendingSync);
      invalidateKbSyncStatusCache(host.kbDir, host.snapshotDataDir);
      host.onKbSyncResult(lastPendingSync);
    } else {
      const failedSync: KbSyncPublishResult = {
        status: "failed",
        at: failedAt,
        commitSha: null,
        paths: allPaths,
        detail: errMsg,
        usedTailscale: false,
      };
      for (const batch of batches) {
        Object.assign(batch.kbSync, { ...failedSync, paths: [...batch.kbSync.paths] });
      }
      host.setLastSyncResult(batches.at(-1)?.kbSync ?? failedSync);
      if (isConflict) {
        await host.kbMirror?.ensureFresh({ force: true, waitBudgetMs: 1200 }).catch(() => undefined);
      }
      invalidateKbSyncStatusCache(host.kbDir, host.snapshotDataDir);
    }

    throw error;
  }
}

export interface MutationHost extends PrimarySyncHost {
  getWritingJobId: () => string | undefined;
  assertWritable: (rel: string) => void;
  read: (rel: string) => string | null;
  getStoreTx: (create?: boolean) => StoreTxState | undefined;
  jobPath: (jobId: string) => string;
  jobWrites: (jobId: string) => Array<{ changeId: string; snapshotId: string; versionFiles: VersionFile[] }>;
  commit: (files: Mutation[], preimages?: Map<string, string | null>) => void;
  persistKbSyncMetadata: (changeId: string, kbSync: KbSyncPublishResult) => void;
  getHistoryDetail: (changeId: string) => MemoryChangeDetail;
  onWrite: (change: {
    versionFiles: VersionFile[];
    changeId: string;
    snapshotId: string;
    beforeContentHash: string;
    afterContentHash: string;
    kbSync?: KbSyncPublishResult;
  }) => void;
  onRevert: (files: VersionFile[]) => void;
}

/** Record a batch of document mutations in either primary transaction mode or local snapshot mode. */
export function recordStoreBatch(host: MutationHost, files: Mutation[], info: ChangeInfo, extra: Mutation[] = []) {
  files.forEach((f) => host.assertWritable(f.relPath));
  const paths = files.map((f) => business(f.relPath));
  if (!paths.length || new Set(paths.map((p) => p.toLowerCase())).size !== paths.length) {
    throw httpError(400, "Empty or duplicate changes");
  }
  assertBusinessDocsCleanOfSecrets(files.map((f, i) => ({ relPath: paths[i], content: f.content })));

  const storageMode = host.getStorageMode();
  const jobId = host.getWritingJobId();
  let storeTx: ReturnType<MutationHost["getStoreTx"]> | undefined;
  if (storageMode === "primary") {
    storeTx = host.getStoreTx(true);
    if (!storeTx) {
      throw Object.assign(new Error("主本模式下必须在 write transaction 内写入知识库业务文档"), {
        status: 500,
        statusCode: 500,
        code: "tx_required",
      });
    }
  }
  const { entry, preimages, details, versionFiles, versions } = prepareWriteBatchData({
    files,
    paths,
    info,
    jobId,
    read: (rel) => host.read(rel),
  });

  if (storageMode === "primary" && storeTx) {
    const snapshotId = randomUUID();
    const jobManifest = jobId
      ? {
          relPath: host.jobPath(jobId),
          content: JSON.stringify([...host.jobWrites(jobId), { changeId: entry.changeId, snapshotId, versionFiles }]),
        }
      : undefined;
    const kbSync: KbSyncPublishResult = {
      status: "pending",
      at: new Date().toISOString(),
      commitSha: null,
      paths,
      detail: "知识库写入待提交至远端知识主本",
      usedTailscale: false,
    };
    for (let i = 0; i < details.length; i++) {
      const d = details[i]!;
      const explicitHash = files[i]?.expectedFileHash;
      const prevStaged = storeTx.stagedFiles.get(d.relPath);
      storeTx.stagedFiles.set(d.relPath, {
        content: d.deleted ? null : d.afterContent,
        explicitExpectedHash:
          prevStaged?.explicitExpectedHash !== undefined ? prevStaged.explicitExpectedHash : explicitHash,
      });
    }
    storeTx.pendingBatches.push({
      isRevert: false,
      changeId: entry.changeId,
      entry,
      details,
      versionFiles,
      snapshotId,
      jobManifest,
      extraLocalMutations: extra,
      expiredChangeIds: [],
      kbSync,
      summary: info.summary,
      by: info.by,
    });
    host.setLastSyncResult(undefined);
    const change = {
      ...entry,
      kbSync,
      versionFiles,
      beforeContentHash: versions.beforeVersion,
      afterContentHash: versions.afterVersion,
      snapshotId,
      gitHead: undefined as string | undefined,
    };
    host.onWrite(change);
    return change;
  }

  const history = [entry, ...host.listHistory()];
  const protectedIds =
    history.length > KB_HISTORY_RETENTION_LIMIT
      ? new AuditStore(host.snapshotDataDir).protectedChangeIds()
      : new Set<string>();
  const pendingJobs = history.length > KB_HISTORY_RETENTION_LIMIT ? host.getPendingWriteJobIds() : new Set<string>();
  const expired = history
    .slice(KB_HISTORY_RETENTION_LIMIT)
    .filter((h) => !protectedIds.has(h.changeId) && !(h.jobId && pendingJobs.has(h.jobId)));
  const expiredIds = new Set(expired.map((h) => h.changeId));
  const snapshot = captureKbPreWriteSnapshot({
    dataDir: host.snapshotDataDir,
    kbDir: host.kbDir,
    files: paths,
    reason: info.summary,
  });
  if (details.some((d) => host.read(d.relPath) !== d.beforeContent)) throw httpError(409, "文件已变更");
  const jobManifest = jobId
    ? [
        {
          relPath: host.jobPath(jobId),
          content: JSON.stringify([
            ...host.jobWrites(jobId),
            { changeId: entry.changeId, snapshotId: snapshot.snapshotId, versionFiles },
          ]),
        },
      ]
    : [];
  host.commit(
    [
      {
        relPath: KB_META_DIR + "snapshots/" + entry.changeId + "/detail.json",
        content: JSON.stringify({ ...entry, files: details }),
      },
      ...details.map((d) => ({ relPath: d.relPath, content: d.deleted ? null : d.afterContent })),
      ...extra,
      ...jobManifest,
      { relPath: KB_HISTORY_FILE, content: JSON.stringify(history.filter((h) => !expiredIds.has(h.changeId))) },
      ...expired.map((h) => ({ relPath: KB_META_DIR + "snapshots/" + h.changeId + "/detail.json", content: null })),
    ],
    preimages,
  );
  const kbSync: KbSyncPublishResult = {
    status: "skipped",
    at: new Date().toISOString(),
    commitSha: null,
    paths,
    detail: "本地目录直接写入，未连接远端知识主本",
    usedTailscale: false,
  };
  host.setLastSyncResult(kbSync);
  const includeSync = !!gitRepoInfoForKbDir(host.kbDir);
  if (includeSync) host.persistKbSyncMetadata(entry.changeId, kbSync);
  const change = {
    ...entry,
    ...(includeSync ? { kbSync } : {}),
    versionFiles,
    beforeContentHash: versions.beforeVersion,
    afterContentHash: versions.afterVersion,
    snapshotId: snapshot.snapshotId,
    gitHead: snapshot.gitHead,
  };
  host.onWrite(change);
  return change;
}

/** Revert a previously recorded KB change in primary or local mode. */
export function revertStoreChange(host: MutationHost, changeId: string) {
  if (/^git[-:]/.test(changeId)) {
    throw Object.assign(Error("Git 历史记录仅支持只读查看，不可一键退回"), { status: 400 });
  }
  const { files, ...record } = host.getHistoryDetail(changeId);
  files.forEach((f) => host.assertWritable(f.relPath));

  const storageMode = host.getStorageMode();
  const primaryTx = storageMode === "primary" ? host.getStoreTx(true) : undefined;
  if (storageMode === "primary" && !primaryTx) {
    throw Object.assign(new Error("主本模式下必须在 write transaction 内撤销知识库变更"), {
      status: 500,
      statusCode: 500,
      code: "tx_required",
    });
  }
  if (record.revertedAt || primaryTx?.pendingRevertedIds.has(changeId)) {
    return { record, written: false };
  }
  if (files.some((f) => host.read(business(f.relPath)) !== (f.deleted ? null : f.afterContent))) {
    throw Object.assign(Error("Document changed since this edit"), { status: 409 });
  }
  const changed = files.filter((f) => f.beforeContent !== (f.deleted ? null : f.afterContent));
  const versionFiles = changed.map((f) => ({
    relPath: f.relPath,
    beforeHash: f.deleted ? null : hashContent(f.afterContent),
    afterHash: f.beforeContent === null ? null : hashContent(f.beforeContent),
  }));

  if (primaryTx) {
    assertBusinessDocsCleanOfSecrets(changed.map((f) => ({ relPath: f.relPath, content: f.beforeContent })));
    record.revertedAt = new Date().toISOString();
    record.revertable = false;
    primaryTx.pendingRevertedIds.add(changeId);
    if (versionFiles.length) {
      const kbSync: KbSyncPublishResult = {
        status: "pending",
        at: new Date().toISOString(),
        commitSha: null,
        paths: changed.map((f) => business(f.relPath)),
        detail: "知识库撤销待提交至远端知识主本",
        usedTailscale: false,
      };
      record.kbSync = kbSync;
      host.setLastSyncResult(undefined);
      for (const f of changed) {
        const relPath = business(f.relPath);
        const prevStaged = primaryTx.stagedFiles.get(relPath);
        primaryTx.stagedFiles.set(relPath, {
          content: f.beforeContent,
          explicitExpectedHash: prevStaged?.explicitExpectedHash,
        });
      }
      primaryTx.pendingBatches.push({
        isRevert: true,
        changeId,
        entry: record,
        details: [],
        versionFiles,
        snapshotId: "",
        extraLocalMutations: [],
        expiredChangeIds: [],
        kbSync,
        summary: "退回修改：" + record.summary,
        by: record.by,
        revertRecord: record,
      });
      host.onRevert(versionFiles);
    } else {
      host.writeLocalFile(
        KB_HISTORY_FILE,
        JSON.stringify(host.listHistory().map((h) => (h.changeId === changeId ? { ...h, ...record } : h))),
      );
    }
    return { record, written: !!versionFiles.length, ...(record.kbSync ? { kbSync: record.kbSync } : {}) };
  }

  record.revertedAt = new Date().toISOString();
  record.revertable = false;
  host.commit([
    ...changed.map((f) => ({ relPath: f.relPath, content: f.beforeContent })),
    {
      relPath: KB_HISTORY_FILE,
      content: JSON.stringify(host.listHistory().map((h) => (h.changeId === changeId ? { ...h, ...record } : h))),
    },
  ]);
  if (versionFiles.length) {
    const kbSync: KbSyncPublishResult = {
      status: "skipped",
      at: new Date().toISOString(),
      commitSha: null,
      paths: changed.map((f) => business(f.relPath)),
      detail: "本地目录直接撤销，未连接远端知识主本",
      usedTailscale: false,
    };
    host.setLastSyncResult(kbSync);
    if (gitRepoInfoForKbDir(host.kbDir)) {
      record.kbSync = kbSync;
      host.persistKbSyncMetadata(changeId, kbSync);
    }
    host.onRevert(versionFiles);
  }
  return { record, written: !!versionFiles.length, ...(record.kbSync ? { kbSync: record.kbSync } : {}) };
}

const txJournalSchema = z.array(z.object({ relPath: z.string(), content: z.string().nullable() }));

/** Discard incomplete business-doc replay entries in primary mode and trigger pending write reconciliation. */
export function recoverPrimaryJournal(
  host: PrimarySyncHost & {
    readJson: <T>(rel: string, schema: z.ZodType<T>, fallback: T) => T;
    reconcilePendingWrites: () => Promise<void>;
  },
): void {
  const journal = KB_META_DIR + "transaction.json";
  const rawPrior = host.readJson(journal, txJournalSchema, []);
  if (rawPrior.length) {
    const discardedBusiness = rawPrior.filter((file) => !isInternalKbMetaPath(normalized(file.relPath)));
    if (discardedBusiness.length) {
      writePrivateMemoryJson(host.snapshotDataDir, "primary-transaction-recovery-warning.json", {
        at: new Date().toISOString(),
        discarded: discardedBusiness.map((file) => file.relPath),
        message: "主本模式下已丢弃遗留事务日志中的业务文档回放条目，防止污染本地只读镜像",
      });
      console.warn(
        `[syn-kb] 主本模式启动恢复丢弃 ${discardedBusiness.length} 条未完成业务文档回放，保持只读镜像干净`,
      );
    }
    host.writeLocalFile(journal, null);
  }
  const pendingVerify = host.listHistory().filter((h) => h.kbSync?.status === "pending" && h.kbSync.queueId);
  if (pendingVerify.length && host.kbPrimaryClient) {
    void host.reconcilePendingWrites().catch(() => undefined);
  }
}

/** Replay or safely discard legacy transaction.json entries in local mode. */
export function recoverLocalJournal(host: {
  snapshotDataDir: string;
  getWriteMode: () => string;
  readJson: <T>(rel: string, schema: z.ZodType<T>, fallback: T) => T;
  assertWritable: (rel: string) => void;
  write: (rel: string, content: string | null) => void;
}): void {
  const journal = KB_META_DIR + "transaction.json";
  const rawPrior = host.readJson(journal, txJournalSchema, []);
  const droppedLegacy = rawPrior.filter((file) => isLegacyProtectedRecoveryPath(file.relPath));
  const prior = rawPrior.filter((file) => !isLegacyProtectedRecoveryPath(file.relPath));
  if (host.getWriteMode() === "read-only" && rawPrior.length) {
    writePrivateMemoryJson(host.snapshotDataDir, "read-only-transaction-recovery-skipped.json", {
      at: new Date().toISOString(),
      entries: rawPrior.map((file) => file.relPath),
      droppedDeprecatedLedger: droppedLegacy.map((file) => file.relPath),
      message: "只读知识库模式下跳过 v0.2.4/v0.2.5 遗留事务回放，避免启动失败或误写共享知识库",
    });
    return;
  }
  for (const { relPath } of prior) {
    const snapshot = /^\.syn-memory\/snapshots\/[0-9a-f-]{36}\/detail\.json$/.test(relPath);
    host.assertWritable(relPath);
    const job = /^\.syn-memory\/jobs\/[0-9a-f-]{36}\.json$/.test(relPath);
    if (!snapshot && !job && relPath !== KB_HISTORY_FILE) business(relPath);
  }
  for (const file of prior) host.write(file.relPath, file.content);
  if (droppedLegacy.length) {
    writePrivateMemoryJson(host.snapshotDataDir, "legacy-transaction-recovery-warning.json", {
      at: new Date().toISOString(),
      dropped: droppedLegacy.map((file) => file.relPath),
      message: "v0.2.4 遗留事务日志中由新版纳入保护的条目已被安全丢弃，未回放进共享知识库",
    });
  }
  if (rawPrior.length) host.write(journal, null);
}
