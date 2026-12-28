import { httpError } from "../db";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { sealGcm, unsealGcm } from "../../infra/secretBox";
import { loadOrCreateProtectedKey } from "../../infra/secretStore";
import { createModuleStorage } from "../../infra/gateway/moduleStorage";
import { withModuleFileLock } from "../moduleHost";
import { isReadOnlyMachine } from "../config";
import { day, isMicrosoftSystemTaskPath, safePath } from "./io";
import { redactSecrets } from "./opsSanitizeGuard";
import { registerRedactionSecrets } from "../../shared/redaction";
import { normalizeTaskExitStatus } from "../../shared/taskExitCode";
import {
  RESTIC_OFFSITE_STALE_DAYS,
  detectResticSourceLeak,
  type ResticBackupSummaryWithLeaks,
  type ResticSourceLeak,
} from "./resticBackup";
import { hostStaleThresholdHours, isMacBackupHost } from "./resticProbeParser";
import type {
  BackupCardSummary,
  CertDomainProbeResult,
  FeishuAlertState,
  FeishuDispatchReport,
  FleetDeviceDetail,
  MissedJobAlert,
  MonitoringSummary,
  OpsAlertItem,
  UnifiedScheduleEntry,
} from "./types";

export const RESTIC_SHARED_ALERT_KEYS = new Set([
  "backup:restic-stale",
  "backup:offsite-failed",
  "backup:offsite-stale",
  "backup:prune-failed",
  "backup:source-leak",
]);

function collectResticAlerts(
  restic: ResticBackupSummaryWithLeaks,
  ctx: {
    nowMs: number;
    hasBackupFailure: boolean;
    backupDailyJob?: MissedJobAlert;
    synIntegrityFailed: boolean;
    resticLeaks?: readonly ResticSourceLeak[];
    resticSnapshots?: Parameters<typeof detectResticSourceLeak>[0];
  },
  add: (alertKey: string, message: string, extra?: { severity?: "warn" | "crit"; sharedScope?: boolean }) => void,
) {
  if (!restic.configured) return;

  // 1. backup:restic-stale (30h default, 72h Mac), deduped against backup:failure / backup_daily.
  const staleEntries: Array<{ host: string; hours?: number }> = [];
  for (const [host, info] of Object.entries(restic.latestByHost ?? {})) {
    const threshold = hostStaleThresholdHours(host);
    const hours =
      typeof info.staleHours === "number" && Number.isFinite(info.staleHours)
        ? info.staleHours
        : info.lastSnapshotAt && Number.isFinite(Date.parse(info.lastSnapshotAt))
          ? Math.max(0, (ctx.nowMs - Date.parse(info.lastSnapshotAt)) / 3_600_000)
          : undefined;
    if (info.ok === false || (hours !== undefined && hours > threshold)) {
      staleEntries.push({ host, hours });
    }
  }

  const coversWsl = ctx.hasBackupFailure || Boolean(ctx.backupDailyJob);
  const coversMac =
    ctx.synIntegrityFailed ||
    (Boolean(ctx.backupDailyJob) &&
      (/Syn|Mac/i.test(ctx.backupDailyJob!.reason) || !/WSL/i.test(ctx.backupDailyJob!.reason)));

  const uncoveredStale = staleEntries.filter((entry) => {
    if (entry.host === "win-wsl" && coversWsl) return false;
    if (isMacBackupHost(entry.host) && coversMac) return false;
    return true;
  });

  if (uncoveredStale.length > 0) {
    const detail = uncoveredStale
      .map((e) => (e.hours !== undefined ? `${e.host}（已超 ${Math.round(e.hours)} 小时）` : e.host))
      .join("、");
    add("backup:restic-stale", `restic 备份超期：${detail}`, { severity: "warn", sharedScope: true });
  } else if (
    restic.reachable &&
    restic.snapshotCount === 0 &&
    staleEntries.length === 0 &&
    !ctx.hasBackupFailure &&
    !ctx.backupDailyJob
  ) {
    add("backup:restic-stale", "restic 仓库尚无任何可用快照", { severity: "warn", sharedScope: true });
  }

  // 2. backup:offsite-failed (Google Drive copy or check failed)
  if (restic.offsite?.configured && (restic.offsite.lastCopyOk === false || restic.offsite.lastCheckOk === false)) {
    const reasons: string[] = [];
    if (restic.offsite.lastCopyOk === false) reasons.push("restic copy 失败");
    if (restic.offsite.lastCheckOk === false) reasons.push("restic check 失败");
    if (restic.offsite.detail) reasons.push(restic.offsite.detail);
    add("backup:offsite-failed", `Google 云盘异地备份失败：${reasons.join("；")}`, {
      severity: "crit",
      sharedScope: true,
    });
  }

  // 3. backup:offsite-stale (> 12 days since last successful copy/check)
  if (restic.offsite?.configured) {
    const maxOffsiteMs = RESTIC_OFFSITE_STALE_DAYS * 24 * 3_600_000;
    const copyMs = restic.offsite.lastCopyAt ? Date.parse(restic.offsite.lastCopyAt) : NaN;
    const checkMs = restic.offsite.lastCheckAt ? Date.parse(restic.offsite.lastCheckAt) : NaN;
    const copyStale = Number.isFinite(copyMs) && ctx.nowMs - copyMs > maxOffsiteMs;
    const checkStale = Number.isFinite(checkMs) && ctx.nowMs - checkMs > maxOffsiteMs;
    const neverSynced =
      !restic.offsite.lastCopyAt &&
      !restic.offsite.lastCheckAt &&
      restic.offsite.lastCopyOk === undefined &&
      restic.offsite.lastCheckOk === undefined;
    if (copyStale || checkStale || neverSynced) {
      add(
        "backup:offsite-stale",
        neverSynced
          ? "Google 云盘异地备份尚未完成首次同步"
          : `Google 云盘异地备份或校验已超过 ${RESTIC_OFFSITE_STALE_DAYS} 天未更新`,
        { severity: "warn", sharedScope: true },
      );
    }
  }

  // 4. backup:prune-failed (Sunday forget --prune failed)
  if (restic.prune?.ok === false) {
    add(
      "backup:prune-failed",
      `周日 restic forget --prune 清理失败${restic.prune.detail ? `：${restic.prune.detail}` : ""}`,
      { severity: "warn", sharedScope: true },
    );
  }

  // 5. backup:source-leak (snapshot paths leaked forbidden root/credentials)
  const snapshotLeaks = ctx.resticSnapshots ? detectResticSourceLeak(ctx.resticSnapshots) : [];
  const allLeaks = [...(ctx.resticLeaks ?? []), ...(restic.sourceLeaks ?? []), ...snapshotLeaks];
  const errorLeak = Boolean(
    restic.error && /快照路径(?:泄露|越界)|source[_ -]?leak|Post-ingest verification failed/i.test(restic.error),
  );
  if (allLeaks.length > 0 || errorLeak) {
    const paths = [...new Set(allLeaks.map((l) => l.path))];
    add(
      "backup:source-leak",
      paths.length > 0
        ? `restic 快照包含禁止路径（疑似凭据或裸 .syn-v2 泄露）：${paths.join("、")}`
        : `restic 快照路径越界告警：${restic.error}`,
      { severity: "crit", sharedScope: true },
    );
  }
}

function normalizeOpsTargetKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\.(?:timer|service|plist)$/i, "")
    .replace(/\s+/g, " ");
}

function extractTargetFromDeviceIssue(issue: string): string | null {
  const schedMatch = /^定时任务\s+(.+?)(?:\s+(?:上次非零退出|异常|失败|执行失败|超时|未运行)|\s*[（(]|$)/.exec(
    issue.trim(),
  );
  if (schedMatch?.[1]) return normalizeOpsTargetKey(schedMatch[1]);
  const unitMatch = /(?:^|[:：\s])([a-zA-Z0-9_.@-]+\.(?:service|timer|plist))\b/.exec(issue.trim());
  if (unitMatch?.[1]) return normalizeOpsTargetKey(unitMatch[1]);
  return null;
}

function extractTargetFromScheduleAlert(alert: OpsAlertItem): { machine: string; target: string } | null {
  if (!alert.alertKey.startsWith("schedule:")) return null;
  const rest = alert.alertKey.slice("schedule:".length);
  const sep = rest.indexOf(":");
  if (sep < 0) return null;
  const machine = rest.slice(0, sep);
  const msgMatch = new RegExp(`^${machine.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+定时任务\\s+(.+?)\\s+异常(?:[（(]|$)`).exec(
    alert.message,
  );
  if (msgMatch?.[1]) return { machine, target: normalizeOpsTargetKey(msgMatch[1]) };
  const schedIdTail = rest.slice(sep + 1).split(":").at(-1);
  return schedIdTail ? { machine, target: normalizeOpsTargetKey(schedIdTail) } : null;
}

function appendProvenance(message: string, sourceKey: string): string {
  const tag = `来源合并：${sourceKey}`;
  if (message.includes(sourceKey)) return message;
  const existing = /（来源合并：([^）]+)）$/.exec(message);
  if (existing) {
    return message.slice(0, existing.index) + `（来源合并：${existing[1]} + ${sourceKey}）`;
  }
  return `${message}（${tag}）`;
}

/**
 * Deduplicate/merge duplicate ops alerts targeting the same machine + task/service
 * (e.g., `device:mac` and `schedule:mac:...` reporting the exact same task/service on `mac`),
 * keeping clear provenance in the surviving alert message.
 */
export function deduplicateOpsAlerts(alerts: readonly OpsAlertItem[]): OpsAlertItem[] {
  const out: OpsAlertItem[] = [];
  const scheduleByMachineTarget = new Map<string, number>();

  for (const item of alerts) {
    const parsed = extractTargetFromScheduleAlert(item);
    if (parsed) {
      const compositeKey = `${parsed.machine}\0${parsed.target}`;
      const existingIdx = scheduleByMachineTarget.get(compositeKey);
      if (existingIdx !== undefined) {
        out[existingIdx] = {
          ...out[existingIdx]!,
          message: appendProvenance(out[existingIdx]!.message, item.alertKey),
          ...(item.severity === "crit" ? { severity: "crit" as const } : {}),
          ...(item.sharedScope ? { sharedScope: true } : {}),
        };
        continue;
      }
      scheduleByMachineTarget.set(compositeKey, out.length);
    }
    out.push({ ...item });
  }

  const finalAlerts: OpsAlertItem[] = [];
  for (const item of out) {
    if (!item.alertKey.startsWith("device:")) {
      finalAlerts.push(item);
      continue;
    }
    const machine = item.alertKey.slice("device:".length);
    const colonIdx = item.message.indexOf("：");
    if (colonIdx < 0) {
      finalAlerts.push(item);
      continue;
    }
    const prefix = item.message.slice(0, colonIdx);
    const clauses = item.message
      .slice(colonIdx + 1)
      .split("，")
      .map((s) => s.trim())
      .filter(Boolean);
    const keptClauses: string[] = [];
    for (const clause of clauses) {
      const target = extractTargetFromDeviceIssue(clause);
      const matchedIdx = target ? scheduleByMachineTarget.get(`${machine}\0${target}`) : undefined;
      if (matchedIdx !== undefined) {
        const targetAlert = out[matchedIdx]!;
        const idxInFinal = finalAlerts.findIndex((a) => a.alertKey === targetAlert.alertKey);
        const mergedMsg = appendProvenance(targetAlert.message, item.alertKey);
        targetAlert.message = mergedMsg;
        if (idxInFinal >= 0) finalAlerts[idxInFinal] = { ...finalAlerts[idxInFinal]!, message: mergedMsg };
        continue;
      }
      if (!keptClauses.includes(clause)) keptClauses.push(clause);
    }
    if (keptClauses.length > 0) {
      finalAlerts.push({ ...item, message: `${prefix}：${keptClauses.join("，")}` });
    }
  }
  return finalAlerts;
}

export function collectOpsAlerts(input: {
  devices?: FleetDeviceDetail[];
  jobs?: MissedJobAlert[];
  certs?: CertDomainProbeResult[];
  monitoring?: MonitoringSummary;
  backup?: BackupCardSummary;
  restic?: ResticBackupSummaryWithLeaks;
  resticLeaks?: readonly ResticSourceLeak[];
  resticSnapshots?: Parameters<typeof detectResticSourceLeak>[0];
  schedules?: UnifiedScheduleEntry[];
  now?: Date;
}) {
  const alerts: OpsAlertItem[] = [];
  const add = (
    alertKey: string,
    message: string,
    extra?: { severity?: "warn" | "crit"; sharedScope?: boolean },
  ) =>
    alerts.push({
      alertKey: redactSecrets(alertKey),
      message: redactSecrets(message),
      ...(extra?.severity ? { severity: extra.severity } : {}),
      ...(extra?.sharedScope ? { sharedScope: true } : {}),
    });
  for (const d of input.devices ?? [])
    if (d.status === "issue") add("device:" + d.id, d.name + "：" + d.issues.join("，"));
  for (const j of input.jobs ?? []) add("job:" + j.job, j.reason);
  for (const s of input.schedules ?? []) {
    const norm = normalizeTaskExitStatus(s);
    if (!norm.failed) continue;
    if (s.source === "windows-task") {
      if (
        /RazerCortex|Razer(?:Central|Synapse)|OneDrive|UUYCInstall|Adobe|Nvidia|Dropbox|iCloud|LogiOptions|360(?:Safe|Tray)|BaiduNetdisk|Sogou|Xunlei/i.test(
          s.name,
        )
      ) {
        continue;
      }
      if (s.detail.trim().startsWith("{")) {
        try {
          const task = JSON.parse(s.detail);
          if (isMicrosoftSystemTaskPath(typeof task?.path === "string" ? task.path : null)) continue;
        } catch {
          /* Non-JSON detail */
        }
      }
    }
    const detail =
      norm.exitCode !== undefined && norm.exitCode !== null
        ? "退出码 " + norm.exitCode
        : s.lastStatus || "失败";
    add("schedule:" + s.machine + ":" + s.id, s.machine + " 定时任务 " + s.name + " 异常（" + detail + "）");
  }
  const hasBackupFailure = Boolean(input.backup?.syn.integrityOk === false || input.backup?.wsl.failed);
  if (hasBackupFailure) add("backup:failure", "备份失败");
  const restic = input.restic ?? input.backup?.restic;
  if (restic?.configured) {
    collectResticAlerts(
      restic,
      {
        nowMs: (input.now ?? new Date()).getTime(),
        hasBackupFailure,
        backupDailyJob: (input.jobs ?? []).find((j) => j.job === "backup_daily"),
        synIntegrityFailed: input.backup?.syn.integrityOk === false,
        resticLeaks: input.resticLeaks,
        resticSnapshots: input.resticSnapshots,
      },
      add,
    );
  }
  for (const r of input.certs ?? []) {
    for (const [kind, probe] of [
      ["证书", r.tls],
      ["域名", r.registration],
    ] as const)
      if (!probe.error && probe.daysRemaining !== null && probe.daysRemaining <= 14)
        add(kind + ":" + r.domain, r.domain + " " + kind + "剩余 " + probe.daysRemaining + " 天");
  }
  for (const m of input.monitoring?.uptimeKuma.monitors ?? [])
    if (m.status === 0) add("service:kuma-" + m.id, m.name + " 服务停止");
  for (const n of input.monitoring?.komari.nodes ?? []) {
    if (n.online === false) add("offline:" + n.uuid, n.name + " 离线");
    if ((n.diskPercent ?? 0) >= 85)
      add("disk:" + n.uuid, n.name + " 磁盘已用 " + n.diskPercent!.toFixed(1) + "%");
    if ((n.trafficPercent ?? 0) >= 85)
      add("traffic:" + n.uuid, n.name + " 流量已用 " + n.trafficPercent!.toFixed(1) + "%");
  }
  return deduplicateOpsAlerts(alerts);
}
const FEISHU_EVENTS_AAD = "syn-feishu-events-v1";
const FEISHU_SECRET_FILE = "feishu-secret.json";
const OPS_CREDS_FILE = "credentials.json";
const ALERTS_STATE_FILE = "alerts-state.json";
const ALERTS_DISPATCH_LEASE_TTL_MS = 60_000;

const SealedFeishuSecretSchema = z.object({ nonce: z.string(), tag: z.string(), data: z.string() });
const PlainFeishuSecretSchema = z.object({
  webhookUrl: z.string(),
  signingSecret: z.string().optional(),
});
const SealedOpsCredsSchema = z.object({ iv: z.string(), tag: z.string(), ciphertext: z.string() });
const LegacyOpsCredsSchema = z.object({
  feishuWebhookUrl: z.string().optional(),
  feishuSigningSecret: z.string().optional(),
  sentryToken: z.string().optional(),
});

export interface UnifiedFeishuSecret {
  webhookUrl: string;
  signingSecret?: string;
}

function isLivePid(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLegacyOpsFeishuAndStrip(
  dataDir: string,
  stripFromOps: boolean,
): UnifiedFeishuSecret | undefined {
  const opsStorage = createModuleStorage(dataDir, "ops");
  const opsCredsPath = opsStorage.resolve(OPS_CREDS_FILE);
  if (!fs.existsSync(opsCredsPath)) return undefined;

  const runRead = () => {
    let box: z.infer<typeof SealedOpsCredsSchema> | undefined;
    try {
      box = opsStorage.readJson(OPS_CREDS_FILE, SealedOpsCredsSchema);
    } catch {
      return undefined;
    }
    if (!box) return undefined;
    try {
      const { key } = loadOrCreateProtectedKey({
        dataDir,
        purpose: "kernel-ops-seal",
        scope: path.resolve(dataDir),
        legacyPointerPath: opsStorage.resolve("ops-secret.key"),
        existingCiphertext: true,
      });
      const parsed = LegacyOpsCredsSchema.parse(JSON.parse(unsealGcm(key, box).toString("utf8")));
      registerRedactionSecrets(
        [parsed.feishuSigningSecret, parsed.sentryToken].filter((v): v is string => Boolean(v)),
      );
      if (!parsed.feishuWebhookUrl) return undefined;
      validateFeishuUrl(parsed.feishuWebhookUrl);
      const extracted: UnifiedFeishuSecret = {
        webhookUrl: parsed.feishuWebhookUrl,
        ...(parsed.feishuSigningSecret ? { signingSecret: parsed.feishuSigningSecret } : {}),
      };
      if (stripFromOps && !isReadOnlyMachine(dataDir)) {
        const remaining: Record<string, string> = {};
        if (parsed.sentryToken) remaining.sentryToken = parsed.sentryToken;
        if (Object.keys(remaining).length > 0) {
          const { key: sealKey } = loadOrCreateProtectedKey({
            dataDir,
            purpose: "kernel-ops-seal",
            scope: path.resolve(dataDir),
            legacyPointerPath: opsStorage.resolve("ops-secret.key"),
            existingCiphertext: true,
          });
          const { nonceB64, tagB64, dataB64 } = sealGcm(sealKey, JSON.stringify(remaining));
          opsStorage.writeJson(OPS_CREDS_FILE, { iv: nonceB64, tag: tagB64, ciphertext: dataB64 });
        } else {
          fs.rmSync(opsCredsPath, { force: true });
        }
      }
      return extracted;
    } catch {
      return undefined;
    }
  };

  return stripFromOps && !isReadOnlyMachine(dataDir)
    ? withModuleFileLock(opsStorage, OPS_CREDS_FILE, runRead)
    : runRead();
}

function stripLegacyOpsFeishuFields(dataDir: string): void {
  if (isReadOnlyMachine(dataDir)) return;
  const opsStorage = createModuleStorage(dataDir, "ops");
  const opsCredsPath = opsStorage.resolve(OPS_CREDS_FILE);
  if (!fs.existsSync(opsCredsPath)) return;
  withModuleFileLock(opsStorage, OPS_CREDS_FILE, () => {
    let box: z.infer<typeof SealedOpsCredsSchema> | undefined;
    try {
      box = opsStorage.readJson(OPS_CREDS_FILE, SealedOpsCredsSchema);
    } catch {
      return;
    }
    if (!box) return;
    try {
      const { key } = loadOrCreateProtectedKey({
        dataDir,
        purpose: "kernel-ops-seal",
        scope: path.resolve(dataDir),
        legacyPointerPath: opsStorage.resolve("ops-secret.key"),
        existingCiphertext: true,
      });
      const parsed = LegacyOpsCredsSchema.parse(JSON.parse(unsealGcm(key, box).toString("utf8")));
      if (parsed.feishuWebhookUrl === undefined && parsed.feishuSigningSecret === undefined) return;
      if (parsed.sentryToken) {
        const { nonceB64, tagB64, dataB64 } = sealGcm(key, JSON.stringify({ sentryToken: parsed.sentryToken }));
        opsStorage.writeJson(OPS_CREDS_FILE, { iv: nonceB64, tag: tagB64, ciphertext: dataB64 });
      } else {
        fs.rmSync(opsCredsPath, { force: true });
      }
    } catch {
      /* Preserve corrupt ops credentials for explicit recovery warning */
    }
  });
}

function unsealFeishuSecretRecord(
  dataDir: string,
  record: z.infer<typeof SealedFeishuSecretSchema>,
  throwOnError = false,
): UnifiedFeishuSecret | undefined {
  try {
    const { key } = loadOrCreateProtectedKey({
      dataDir,
      purpose: "feishu-events",
      scope: "notifications",
      existingCiphertext: true,
    });
    const parsed = PlainFeishuSecretSchema.parse(
      JSON.parse(unsealGcm(key, record, FEISHU_EVENTS_AAD).toString("utf8")),
    );
    if (parsed.signingSecret) registerRedactionSecrets([parsed.signingSecret]);
    validateFeishuUrl(parsed.webhookUrl);
    return parsed;
  } catch (err) {
    if (throwOnError) throw err;
    return undefined;
  }
}

function sealAndWriteFeishuSecret(
  dataDir: string,
  notifStorage: ReturnType<typeof createModuleStorage>,
  secret: UnifiedFeishuSecret,
): void {
  validateFeishuUrl(secret.webhookUrl);
  if (secret.signingSecret) registerRedactionSecrets([secret.signingSecret]);
  const { key } = loadOrCreateProtectedKey({
    dataDir,
    purpose: "feishu-events",
    scope: "notifications",
  });
  const payload = {
    webhookUrl: secret.webhookUrl,
    ...(secret.signingSecret ? { signingSecret: secret.signingSecret } : {}),
  };
  const { nonceB64, tagB64, dataB64 } = sealGcm(key, JSON.stringify(payload), FEISHU_EVENTS_AAD);
  notifStorage.writeJson(FEISHU_SECRET_FILE, { nonce: nonceB64, tag: tagB64, data: dataB64 });
}

/**
 * Canonical 2-in-1 encrypted Feishu credential reader (F-089).
 * Reads `modules/notifications/feishu-secret.json`, transparently migrating any legacy
 * `modules/ops/credentials.json` Feishu fields on first read without losing webhooks.
 */
export function readUnifiedFeishuSecret(
  dataDir: string,
  opts?: { throwOnCorrupt?: boolean },
): UnifiedFeishuSecret | undefined {
  const notifStorage = createModuleStorage(dataDir, "notifications");
  const secretPath = notifStorage.resolve(FEISHU_SECRET_FILE);
  if (fs.existsSync(secretPath)) {
    const record = withModuleFileLock(notifStorage, FEISHU_SECRET_FILE, () => {
      try {
        return notifStorage.readJson(FEISHU_SECRET_FILE, SealedFeishuSecretSchema);
      } catch (err) {
        if (opts?.throwOnCorrupt) throw err;
        return undefined;
      }
    });
    if (record) return unsealFeishuSecretRecord(dataDir, record, opts?.throwOnCorrupt === true);
  }

  const readOnly = isReadOnlyMachine(dataDir);
  const legacy = readLegacyOpsFeishuAndStrip(dataDir, false);
  if (!legacy) return undefined;

  if (!readOnly) {
    let migrated = false;
    withModuleFileLock(notifStorage, FEISHU_SECRET_FILE, () => {
      if (!fs.existsSync(secretPath)) {
        sealAndWriteFeishuSecret(dataDir, notifStorage, legacy);
      }
      migrated = true;
    });
    if (migrated) {
      stripLegacyOpsFeishuFields(dataDir);
    }
  }
  return legacy;
}

export function writeUnifiedFeishuSecret(dataDir: string, secret: UnifiedFeishuSecret): void {
  validateFeishuUrl(secret.webhookUrl);
  const notifStorage = createModuleStorage(dataDir, "notifications");
  withModuleFileLock(notifStorage, FEISHU_SECRET_FILE, () => {
    sealAndWriteFeishuSecret(dataDir, notifStorage, secret);
  });
  stripLegacyOpsFeishuFields(dataDir);
}

export function deleteUnifiedFeishuSecret(dataDir: string): void {
  const notifStorage = createModuleStorage(dataDir, "notifications");
  const secretPath = notifStorage.resolve(FEISHU_SECRET_FILE);
  if (fs.existsSync(secretPath)) {
    withModuleFileLock(notifStorage, FEISHU_SECRET_FILE, () => {
      fs.rmSync(secretPath, { force: true });
    });
  }
  stripLegacyOpsFeishuFields(dataDir);
}

export function hasUnifiedFeishuSecret(dataDir: string): boolean {
  const notifStorage = createModuleStorage(dataDir, "notifications");
  if (fs.existsSync(notifStorage.resolve(FEISHU_SECRET_FILE))) return true;
  return Boolean(readLegacyOpsFeishuAndStrip(dataDir, false));
}

export function feishuConfiguration(url = process.env.SYN_FEISHU_WEBHOOK) {
  return url ? { configured: true, maskedUrl: "https://open.feishu.cn/…" } : { configured: false };
}
export function validateFeishuUrl(url: string) {
  if (!/^https:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[\w-]+$/.test(url))
    throw httpError(400, "飞书 Webhook 地址无效");
}
export function cleanFeishuText(text: string, url?: string, secret?: string) {
  const masked = [url, url?.slice(url.lastIndexOf("/") + 1), secret].reduce<string>(
    (v, key) => key ? v.replaceAll(key, "[REDACTED]") : v, text);
  return redactSecrets(masked)
    .replace(/https?:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[\w-]+/gi, "[REDACTED]")
    .replace(/\b(?:sk-|ghp_)[\w-]+|\bBearer\s+[^\s]+|eyJ[\w-]*\.[\w-]+\.[\w-]+/g, "[REDACTED]");
}
function feishuSignature(secret: string | undefined, timestamp: string) {
  return secret ? createHmac("sha256", timestamp + "\n" + secret).digest("base64") : null;
}
export async function sendFeishuText(opts: {
  webhookUrl: string; signingSecret?: string; text: string; now?: Date; fetch?: typeof fetch;
}) {
  validateFeishuUrl(opts.webhookUrl);
  const timestamp = String(Math.floor((opts.now ?? new Date()).valueOf() / 1000));
  const sign = feishuSignature(opts.signingSecret, timestamp);
  const sanitize = (raw: string) =>
    cleanFeishuText(raw, opts.webhookUrl, opts.signingSecret).replace(/\s+/g, " ").trim().slice(0, 200);
  try {
    const response = await (opts.fetch ?? fetch)(opts.webhookUrl, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msg_type: "text", content: { text: cleanFeishuText(opts.text, opts.webhookUrl, opts.signingSecret) }, ...(sign ? { timestamp, sign } : {}) }),
    });
    const rawBody = await response.text().catch(() => "");
    let parsed: Record<string, unknown> | undefined;
    try {
      const json = rawBody ? JSON.parse(rawBody) : undefined;
      if (json && typeof json === "object" && !Array.isArray(json)) parsed = json as Record<string, unknown>;
    } catch {
      parsed = undefined;
    }
    const code = parsed?.code ?? parsed?.StatusCode;
    const msg = parsed?.msg ?? parsed?.StatusMessage ?? parsed?.message;
    if (response.status !== 200 || code !== 0) {
      const parts: string[] = [];
      if (response.status !== 200) parts.push(`HTTP ${response.status}`);
      if (code !== undefined && code !== 0) parts.push(`code=${String(code)}`);
      if (typeof msg === "string" && msg.trim()) parts.push(msg.trim());
      else if (rawBody.trim() && !parsed) parts.push(rawBody.trim());
      const detail = sanitize(parts.join(" "));
      throw Object.assign(Error(detail ? `飞书消息发送失败（${detail}）` : "飞书消息发送失败"), {
        ...(code !== undefined ? { feishuCode: code } : {}),
        httpStatus: response.status,
      });
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("飞书消息发送失败")) throw err;
    const reason = sanitize(err instanceof Error ? err.message : String(err));
    throw Error(reason ? `飞书消息发送失败（${reason}）` : "飞书消息发送失败");
  }
}

const FeishuQuietHoursSchema = z.object({
  quietHours: z.object({
    enabled: z.boolean(),
    start: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    end: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  }).optional(),
});

export function isFeishuQuietHours(dataDir: string, now: Date = new Date()): boolean {
  try {
    const storage = createModuleStorage(dataDir, "notifications");
    if (!fs.existsSync(storage.resolve("feishu-config.json"))) return false;
    const cfg = withModuleFileLock(storage, "feishu-config.json", () =>
      storage.readJson("feishu-config.json", FeishuQuietHoursSchema),
    );
    const qh = cfg?.quietHours;
    if (!qh?.enabled) return false;
    const minutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
    const minute = now.getHours() * 60 + now.getMinutes();
    const start = minutes(qh.start);
    const end = minutes(qh.end);
    return start === end || (start < end ? minute >= start && minute < end : minute >= start || minute < end);
  } catch {
    return false;
  }
}

const DispatchLeaseSchema = z.object({
  pid: z.number().int().positive(),
  startedAt: z.number(),
  expiresAt: z.number(),
});
const AlertsStateDiskSchema = z.object({
  active: z.record(z.string(), z.object({
    lastSentDay: z.string(),
    message: z.string(),
    silent: z.boolean().optional(),
  })).default({}),
  sentDays: z.record(z.string(), z.string()).optional(),
  dispatchLease: DispatchLeaseSchema.optional(),
});

// Pass a complete active snapshot. A failed delivery leaves its previous state retryable.
export async function dispatchFeishuAlerts(opts: {
  dataDir: string;
  items: OpsAlertItem[];
  retainUnknown?: (key: string) => boolean;
  webhookUrl?: string;
  signingSecret?: string;
  now?: Date;
  fetch?: typeof fetch;
}): Promise<FeishuDispatchReport> {
  const unified = opts.webhookUrl === undefined ? readUnifiedFeishuSecret(opts.dataDir) : undefined;
  const url = opts.webhookUrl ?? unified?.webhookUrl ?? process.env.SYN_FEISHU_WEBHOOK,
    secret = opts.signingSecret ?? unified?.signingSecret ?? process.env.SYN_FEISHU_SIGNING_SECRET;
  const report: FeishuDispatchReport = { configured: !!url, sent: [], recovered: [], failed: [], skipped: 0 };
  if (!url) return report;
  validateFeishuUrl(url);
  const now = opts.now ?? new Date(),
    today = day(now);
  if (isFeishuQuietHours(opts.dataDir, now)) {
    report.skipped = opts.items.length;
    return report;
  }
  const clean = (s: string) =>
    [url, url.slice(url.lastIndexOf("/") + 1), secret].reduce<string>(
      (v, key) => (key ? v.replaceAll(key, "[REDACTED]") : v),
      redactSecrets(s),
    );
  const opsStorage = createModuleStorage(opts.dataDir, "ops");
  const file = safePath(opsStorage.resolve(ALERTS_STATE_FILE));
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });

  const readStateLocked = (): FeishuAlertState & { dispatchLease?: z.infer<typeof DispatchLeaseSchema> } => {
    try {
      return opsStorage.readJson(ALERTS_STATE_FILE, AlertsStateDiskSchema) ?? { active: {} };
    } catch {
      return { active: {} };
    }
  };
  const writeStateLocked = (
    activeMap: Map<string, FeishuAlertState["active"][string]>,
    sentDaysMap: Map<string, string>,
    lease?: z.infer<typeof DispatchLeaseSchema>,
  ) => {
    opsStorage.writeJson(ALERTS_STATE_FILE, {
      active: Object.fromEntries(activeMap),
      sentDays: Object.fromEntries(sentDaysMap),
      ...(lease ? { dispatchLease: lease } : {}),
    });
  };

  const nowMs = Date.now();
  const myLease: z.infer<typeof DispatchLeaseSchema> = {
    pid: process.pid,
    startedAt: nowMs,
    expiresAt: nowMs + ALERTS_DISPATCH_LEASE_TTL_MS,
  };

  const initial = withModuleFileLock(opsStorage, ALERTS_STATE_FILE, () => {
    const state = readStateLocked();
    const prevLease = state.dispatchLease;
    if (prevLease && prevLease.expiresAt > nowMs && isLivePid(prevLease.pid)) {
      throw Object.assign(Error("飞书告警分发进行中"), { statusCode: 409 });
    }
    const active = new Map(Object.entries(state.active));
    const sentDays = new Map(Object.entries(state.sentDays ?? {}));
    for (const [key, entry] of active) if (!sentDays.has(key)) sentDays.set(key, entry.lastSentDay);
    writeStateLocked(active, sentDays, myLease);
    return { active, sentDays };
  });

  const active = initial.active;
  const sentDays = initial.sentDays;
  const items = new Map(opts.items.map((i) => [clean(i.alertKey), clean(i.message)]));

  try {
    for (const key of new Set([...items.keys(), ...active.keys()])) {
      const previous = active.get(key),
        recovery = !items.has(key);
      if (recovery && opts.retainUnknown?.(key)) {
        report.skipped++;
        continue;
      }
      if (recovery && previous?.silent) {
        active.delete(key);
        withModuleFileLock(opsStorage, ALERTS_STATE_FILE, () => writeStateLocked(active, sentDays, myLease));
        report.skipped++;
        continue;
      }
      if (!recovery && sentDays.get(key) === today) {
        if (!previous) {
          active.set(key, { lastSentDay: today, message: items.get(key)!, silent: true });
          withModuleFileLock(opsStorage, ALERTS_STATE_FILE, () => writeStateLocked(active, sentDays, myLease));
        }
        report.skipped++;
        continue;
      }
      const message = clean(items.get(key) ?? previous!.message),
        timestamp = String(Math.floor(now.valueOf() / 1000));
      const sign = feishuSignature(secret, timestamp);
      try {
        const response = await (opts.fetch ?? fetch)(url, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(8000),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            msg_type: "text",
            content: { text: (recovery ? "已恢复：" : "告警：") + message },
            ...(sign ? { timestamp, sign } : {}),
          }),
        });
        if (!response.ok) throw Error();
        const ack = await response.json();
        if ((ack.code ?? ack.StatusCode) !== 0) throw Error();
      } catch {
        report.failed.push(key);
        continue;
      }
      if (recovery) {
        active.delete(key);
        report.recovered.push(key);
      } else {
        active.set(key, { lastSentDay: today, message });
        sentDays.set(key, today);
        report.sent.push(key);
      }
      withModuleFileLock(opsStorage, ALERTS_STATE_FILE, () => writeStateLocked(active, sentDays, myLease));
    }
    return report;
  } finally {
    withModuleFileLock(opsStorage, ALERTS_STATE_FILE, () => {
      const current = readStateLocked();
      if (
        current.dispatchLease &&
        current.dispatchLease.pid === myLease.pid &&
        current.dispatchLease.startedAt === myLease.startedAt
      ) {
        writeStateLocked(active, sentDays, undefined);
      }
    });
  }
}
