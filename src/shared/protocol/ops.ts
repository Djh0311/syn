import { z } from "zod";
import { count, id, KbSyncStatus, MachineDescriptor, timestamp } from "./core";
import { ModuleState } from "./governance";
export * from "../contracts/cloudCompute";

export const DoctorCheckStatus = z.enum(["ok", "warn", "fail"]);
export type DoctorCheckStatus = z.infer<typeof DoctorCheckStatus>;
export const DoctorCheckItem = z.object({
  id, label: id, category: z.enum(["liveness", "readiness", "integrity"]),
  alive: z.boolean().nullable().optional(), ready: z.boolean().nullable().optional(),
  status: DoctorCheckStatus, summary: id, detail: z.string().optional(), suggestion: z.string().optional(),
});
export type DoctorCheckItem = z.infer<typeof DoctorCheckItem>;
export const MigrationC4State = z.enum(["not-applicable", "pending", "matched", "drifted", "blocked"]);
export type MigrationC4State = z.infer<typeof MigrationC4State>;
export const MigrationDoctorItem = z.object({
  id: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  name: z.enum(["account_strategy", "agy_native_refresh", "pi_gateway_cutover"]),
  state: MigrationC4State,
  reason: z.string(),
  rawReason: z.string().optional(),
  isLegacyV024Patch: z.boolean().optional(),
});
export type MigrationDoctorItem = z.infer<typeof MigrationDoctorItem>;
export const MigrationDoctorSummary = z.object({
  items: z.array(MigrationDoctorItem),
  interrupted: z.boolean(),
  interruptedReason: z.string().nullable().optional(),
  receiptCorrupt: z.boolean().optional(),
});
export type MigrationDoctorSummary = z.infer<typeof MigrationDoctorSummary>;

export const DoctorReport = z.object({
  modules: ModuleState.array().optional(),
  kbSyncStatus: KbSyncStatus.optional(),
  migrations: MigrationDoctorSummary.optional(),
  ok: z.boolean(), overall: DoctorCheckStatus, alive: z.boolean(), ready: z.boolean(),
  checkedAt: timestamp, machine: MachineDescriptor, version: id, summary: id, checks: z.array(DoctorCheckItem),
});
export type DoctorReport = z.infer<typeof DoctorReport>;

export const OpsMachineIds: readonly string[] = [
  "mac",
  "win-wsl",
  "windows-tasks",
] as const;
const opsStrings = z.string().array(),
  opsPorts = z.int().min(1).max(65535).array();
export const ScanFreshness = z.enum(["fresh", "stale", "missing"]);
export const FleetScanDiff = z.object({
  prevScanDate: z.string().nullable(),
  added: opsStrings,
  removed: opsStrings,
});
export const ScanTransport = z.enum(["local", "direct", "tailscale"]);
export const CronReadStatus = z.enum(["ok", "empty", "error", "unknown"]);
export const PortCollectorKind = z.enum(["ss", "lsof", "none"]);
export const FleetDeviceDetail = z.object({
  runningCount: count.nullable().optional(),
  id: z.string().min(1),
  name: z.string(),
  scanFile: z.string().nullable(),
  scannedAt: z.iso.datetime().nullable(),
  ageMs: z.number().nullable(),
  freshness: ScanFreshness,
  status: z.enum(["ok", "issue", "unknown"]),
  uptime: z.string().nullable(),
  issues: opsStrings,
  services: z.record(z.string(), opsStrings),
  timers: opsStrings,
  crons: opsStrings,
  ports: opsPorts,
  unclaimedPorts: opsPorts,
  diff: FleetScanDiff,
  source: z.enum(["raw_scan", "running_doc", "kb_summary"]),
  host: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  transport: ScanTransport.optional(),
  cronStatus: CronReadStatus.optional(),
  portCollector: PortCollectorKind.optional(),
});
const opsText = z.string().nullable(),
  opsNumber = z.number().nullable();
export const MissedJobAlert = z.object({
  job: z.enum(["backup_daily", "daily_refresh_0800", "sunday_health", "intel_radar"]),
  reason: z.string(),
  lastRunAt: opsText,
});
export const TlsExpiry = z.object({
  subjectCN: opsText,
  issuer: opsText,
  validFrom: opsText,
  validTo: opsText,
  daysRemaining: opsNumber,
  error: opsText,
});
export const DomainExpiry = z.object({ expiresAt: opsText, daysRemaining: opsNumber, error: opsText });
export const CertDomainProbeResult = z.object({
  domain: z.string(),
  error: z.string().optional(),
  tls: TlsExpiry,
  registration: DomainExpiry,
});
export const CertDomainSyncResult = z.object({
  results: CertDomainProbeResult.array(),
  created: count,
  updated: count,
});
export const KomariNode = z.object({
  uuid: id,
  name: z.string(),
  online: z.boolean().nullable(),
  updatedAt: opsText,
  sampledAt: opsText.optional(),
  cpu: opsNumber,
  ramUsed: opsNumber,
  ramTotal: opsNumber,
  diskUsed: opsNumber,
  diskTotal: opsNumber,
  diskPercent: opsNumber,
  traffic: opsNumber,
  trafficLimit: opsNumber,
  trafficPercent: opsNumber,
  failureReason: opsText.optional(),
  trafficPeriodStart: opsText.optional(),
  trafficPeriodEnd: opsText.optional(),
  probeLatencyMs: opsNumber.optional(),
  probePath: opsText.optional(),
});
export const MonitoringSummary = z.object({
  komari: z.object({ configured: z.boolean(), url: opsText.optional(), nodes: KomariNode.array() }),
  uptimeKuma: z.object({
    status: z.enum(["not_configured", "reachable_no_status_page", "ok", "unreachable"]),
    url: opsText.optional(),
    monitors: z.object({ id: z.number(), name: z.string(), status: opsNumber }).array(),
  }),
  sentry: z.object({
    configured: z.boolean(),
    url: opsText.optional(),
    issues: z.object({ id: z.string(), title: z.string() }).array(),
  }),
  fetchedAt: z.string(),
  observedAt: z.string().optional(),
  generatedAt: z.string().optional(),
  warnings: opsStrings,
});
export const OpsAlertItem = z.object({
  alertKey: id,
  message: z.string(),
  severity: z.enum(["warn", "crit"]).optional(),
  sharedScope: z.boolean().optional(),
});
export const OpsAlertItemSchema = OpsAlertItem;
export const FeishuAlertState = z.object({
  active: z.record(z.string(), z.object({ lastSentDay: z.string(), message: z.string(), silent: z.boolean().optional() })),
  sentDays: z.record(z.string(), z.string()).optional(),
});
export const FeishuDispatchReport = z.object({
  configured: z.boolean(),
  sent: opsStrings,
  recovered: opsStrings,
  failed: opsStrings,
  skipped: count,
});
export const UnifiedScheduleEntry = z.object({
  id,
  name: z.string(),
  machine: id,
  source: z.enum(["syn", "systemd", "cron", "launchd", "windows-task", "poracode"]),
  schedule: opsText,
  lastRunAt: opsText,
  nextRunAt: opsText,
  lastStatus: opsText,
  lastExitCode: z.number().int().nullable().optional(),
  failed: z.boolean().optional(),
  enabled: z.boolean().nullable(),
  detail: z.string(),
});
export const UnbackedRepoEntry = z.object({
  unpushedBranches: z.array(z.string()).optional(), error: z.string().optional(),
  path: id,
  branch: opsText,
  changed: count,
  untracked: count,
  unpushed: opsNumber,
  noUpstream: z.boolean(),
  lastCommitAt: opsText,
});
export const SynBackupState = z.object({
  backedUpAt: opsText,
  integrityOk: z.boolean().nullable().optional(),
  exists: z.boolean().optional(),
});
export const ResticAssetGroupStatusSchema = z.object({
  id,
  label: z.string(),
  hosts: z.array(z.string()),
  mode: z.enum(["restic", "git", "excluded"]),
  status: z.enum(["ok", "stale", "missing", "excluded", "unconfigured"]),
  lastBackupAt: z.string().optional(),
  detail: z.string().optional(),
});
export type ResticAssetGroupStatus = z.infer<typeof ResticAssetGroupStatusSchema>;
export const ResticBackupSummarySchema = z.object({
  configured: z.boolean(),
  reachable: z.boolean(),
  checkedAt: z.string().optional(),
  error: z.string().optional(),
  snapshotCount: count.optional(),
  dedupBytes: z.number().nonnegative().optional(),
  rawBytes: z.number().nonnegative().optional(),
  dedupRatio: z.number().nonnegative().optional(),
  recentAddedBytes7d: z.number().nonnegative().optional(),
  usedFallbackDu: z.boolean().optional(),
  latestByHost: z
    .record(
      z.string(),
      z.object({
        lastSnapshotAt: z.string().optional(),
        tags: z.array(z.string()).optional(),
        ok: z.boolean(),
        staleHours: z.number().nonnegative().optional(),
      }),
    )
    .optional(),
  offsite: z
    .object({
      configured: z.boolean(),
      lastCopyAt: z.string().optional(),
      lastCopyOk: z.boolean().optional(),
      lastCheckAt: z.string().optional(),
      lastCheckOk: z.boolean().optional(),
      snapshotCount: count.optional(),
      detail: z.string().optional(),
    })
    .optional(),
  prune: z
    .object({
      lastRunAt: z.string().optional(),
      ok: z.boolean().optional(),
      detail: z.string().optional(),
    })
    .optional(),
  assetGroups: z.array(ResticAssetGroupStatusSchema).optional(),
});
export type ResticBackupSummary = z.infer<typeof ResticBackupSummarySchema>;
export const BackupCardSummary = z.object({
  syn: SynBackupState,
  wsl: z.object({ lastOkAt: opsText, failed: z.boolean() }),
  unbackedRepos: UnbackedRepoEntry.array(),
  restic: ResticBackupSummarySchema.optional(),
});
export const BackupCardSummarySchema = BackupCardSummary;
export const ServiceLogTailResult = z.object({
  redactionDegraded: z.boolean().optional(), warning: z.string().optional(),
  lines: opsStrings,
  ephemeral: z.boolean(),
  doNotPersist: z.boolean(),
  redacted: z.literal(true),
  transport: z.enum(["local", "direct", "tailscale"]).optional(),
  resolvedHost: z.string().optional(),
});
export const FleetScanRunResult = z.object({
  machine: id,
  scannedAt: z.string(),
  text: z.string(),
  scanFile: opsText,
  host: opsText.optional(),
  transport: ScanTransport.optional(),
  cronStatus: CronReadStatus.optional(),
  portCollector: PortCollectorKind.optional(),
});
export const DevStateRepoEntry = z.object({
  path: id,
  name: z.string(),
  branch: opsText,
  changed: count,
  untracked: count,
  unpushed: opsNumber,
  noUpstream: z.boolean(),
  lastCommitAt: opsText,
  unpushedBranches: z.array(z.string()).optional(),
  error: z.string().optional(),
});
export const DevStateWorktreeEntry = z.object({
  repoRoot: id,
  repoName: z.string(),
  path: id,
  branch: opsText,
  idle: z.boolean(),
  protected: z.boolean(),
  protectedReason: opsText,
  locked: z.boolean(),
  dirtyCount: count,
  lastCommitAt: opsText,
  idleDays: opsNumber,
  threadId: opsText,
  source: z.enum(["syn", "git"]),
});
export const DevStateContainerEntry = z.object({
  id,
  name: z.string(),
  image: z.string(),
  status: z.string(),
  createdAt: opsText,
  isProtectedAsset: z.boolean(),
  isProtectedProd: z.boolean(),
});
export const DevStateVolumeEntry = z.object({
  name: id,
  driver: z.string(),
  isProtectedAsset: z.boolean(),
  isProtectedProd: z.boolean(),
});
export const DevStateSizeItem = z.object({
  id: z.string(),
  label: z.string(),
  bucket: z.enum(["B", "C", "D", "ai_cache"]),
  path: z.string(),
  bytes: z.number().nonnegative(),
  sizeError: opsText.optional(),
  fileCount: count.optional(),
  archivable: z.boolean().optional(),
  repoRoot: id.optional(),
  reportCount: count.optional(),
});
export const DevStateBackupInfo = z.object({
  syn: SynBackupState,
  system0415: z.object({ applicable: z.boolean(), lastOkAt: opsText, failed: z.boolean() }),
  latestSuccessAt: opsText,
  status: z.enum(["ok", "warn", "bad", "idle"]),
});
export const DevStateSummary = z.object({
  collectedAt: z.string(),
  repos: DevStateRepoEntry.array(),
  totalRepos: count,
  uncommittedTotal: count,
  unpushedTotal: count,
  noUpstreamCount: count,
  worktrees: DevStateWorktreeEntry.array(),
  idleWorktreeCount: count,
  dockerAvailable: z.boolean(),
  exitedContainers: DevStateContainerEntry.array(),
  protectedUnusedVolumes: DevStateVolumeEntry.array(),
  processFiles: DevStateSizeItem.array(),
  processTotalBytes: z.number().nonnegative(),
  aiCaches: DevStateSizeItem.array(),
  aiCacheTotalBytes: z.number().nonnegative(),
  backup: DevStateBackupInfo,
});
export const OpsDevStateCleanRequest = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("clean_worktree"),
    repoRoot: id,
    worktreePath: id,
    branch: z.string().optional(),
  }),
  z.object({
    action: z.literal("clean_exited_containers"),
    containerIds: z.array(id).min(1),
  }),
  z.object({
    action: z.literal("clean_protected_container"),
    containerId: id,
    containerName: id,
  }),
  z.object({
    action: z.literal("clean_protected_volume"),
    volumeName: id,
  }),
  z.object({
    action: z.literal("archive_reports"),
    repoRoot: id,
    versionTag: z.string().regex(/^[\w.-]+$/).optional(),
  }),
]);
export const OpsDevStateCleanResult = z.object({
  action: z.enum(["clean_worktree", "clean_exited_containers", "clean_protected_container", "clean_protected_volume", "archive_reports"]),
  summary: z.string(),
  affected: z.array(z.string()),
  archivedTo: z.string().optional(),
});
export const KbScanSummaryPayload = z.object({ version: z.literal(1), devices: FleetDeviceDetail.array() });
export const OpsDevices = z.object({
  devices: FleetDeviceDetail.array(),
  missedJobs: MissedJobAlert.array(),
  observedAt: z.string().optional(),
  generatedAt: z.string().optional(),
});
const monitorOrigin = z.url().refine((s) => {
  const u = URL.parse(s);
  return (
    !!u &&
    /^https?:$/.test(u.protocol) &&
    !u.username &&
    !u.password &&
    u.pathname === "/" &&
    !u.search &&
    !u.hash &&
    !["3425", "3430", "3446"].includes(u.port)
  );
}, "监控地址必须是无凭据的 HTTP 来源");
const SAFE_REMOTE_MACHINE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_SSH_HOST_RE = /^(?:[a-zA-Z0-9._-]+@)?(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9][a-zA-Z0-9._-]*|[0-9a-fA-F:]+)(?::[1-9]\d{0,4})?$/;
const RESERVED_LOCAL_OPS_IDS = new Set(["mac", "win-wsl", "windows-tasks"]);

export function isValidRemoteMachineHost(raw: string): boolean {
  const value = raw.trim();
  if (!value || value.length > 128 || value.startsWith("-")) return false;
  if (/[\s"'`\\/$;&|<>()!{}\n\r\t\0]/.test(value)) return false;
  let hostAndPort = value;
  const atIndex = value.indexOf("@");
  if (atIndex >= 0) {
    if (value.indexOf("@", atIndex + 1) >= 0) return false;
    const userPart = value.slice(0, atIndex);
    if (!userPart || userPart.startsWith("-") || userPart.includes(":") || !/^[a-zA-Z0-9._-]+$/.test(userPart)) {
      return false;
    }
    hostAndPort = value.slice(atIndex + 1);
  }
  if (!hostAndPort || hostAndPort.startsWith("-")) return false;
  const bracketedIpv6 = /^\[([0-9a-fA-F:]+)\](?::([1-9]\d{0,4}))?$/.exec(hostAndPort);
  if (bracketedIpv6) {
    if (!bracketedIpv6[1].includes(":")) return false;
    if (bracketedIpv6[2] && Number(bracketedIpv6[2]) > 65535) return false;
    return true;
  }
  if (hostAndPort.includes("[") || hostAndPort.includes("]")) return false;
  const colonCount = (hostAndPort.match(/:/g) ?? []).length;
  if (colonCount > 1) {
    // Bare IPv6 address (no port)
    return /^[0-9a-fA-F:]+$/.test(hostAndPort);
  }
  if (colonCount === 1) {
    const [hostOnly, portStr] = hostAndPort.split(":");
    if (!hostOnly || !portStr || !/^[1-9]\d{0,4}$/.test(portStr) || Number(portStr) > 65535) return false;
    return /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(hostOnly);
  }
  return SAFE_SSH_HOST_RE.test(value);
}

export const OpsRemoteMachineSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  host: z.string().min(1).optional(),
  fallbackHost: z.string().min(1).optional(),
  aliases: z.array(z.string().min(1)).optional(),
  note: z.string().max(240).optional(),
});

export const OpsRemoteMachineInputSchema = z.strictObject({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(SAFE_REMOTE_MACHINE_ID_RE, "服务器 ID 仅支持字母、数字、点、下划线和连字符，且不能以符号开头")
    .refine((v) => !RESERVED_LOCAL_OPS_IDS.has(v.toLowerCase()), "不能使用保留的本机设备 ID")
    .optional(),
  name: z
    .string()
    .trim()
    .min(1, "请填写服务器显示名")
    .max(80, "显示名不能超过 80 个字符")
    .refine((v) => !/[\r\n\0]/.test(v), "显示名不能包含换行或控制字符"),
  host: z
    .string()
    .trim()
    .min(1, "请填写 SSH 别名或 IP")
    .max(128, "SSH 别名或 IP 过长")
    .refine(isValidRemoteMachineHost, "请输入合法的 SSH 别名、主机名或 IP（禁止包含空格、特殊符号或明文密码）"),
  fallbackHost: z
    .string()
    .trim()
    .max(128, "备用地址过长")
    .refine((v) => v === "" || isValidRemoteMachineHost(v), "备用 SSH 地址格式不合法")
    .nullable()
    .optional(),
  aliases: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(64)
        .refine((v) => !/[\r\n\0]/.test(v), "别名不能包含换行或控制字符"),
    )
    .max(10)
    .optional(),
  note: z
    .string()
    .trim()
    .max(240, "备注不能超过 240 个字符")
    .refine((v) => !/[\r\n\0]/.test(v), "备注不能包含换行或控制字符")
    .nullable()
    .optional(),
});

export const OpsRemoteMachineListResponse = z.object({
  machines: z.array(OpsRemoteMachineSchema),
});

export const OpsRemoteMachineUpsertResponse = z.object({
  machine: OpsRemoteMachineSchema,
  machines: z.array(OpsRemoteMachineSchema),
  created: z.boolean(),
});

export const OpsRemoteMachineDeleteRequest = z.strictObject({
  id: z
    .string()
    .trim()
    .min(1, "请指定要删除的服务器 ID")
    .max(64)
    .regex(SAFE_REMOTE_MACHINE_ID_RE, "服务器 ID 格式不合法"),
});

export const OpsRemoteMachineDeleteResponse = z.object({
  removedId: z.string().min(1),
  machines: z.array(OpsRemoteMachineSchema),
});
export const OpsRemoteServicesSchema = z.object({
  g4: z
    .object({
      machine: z.string().min(1).optional(),
      healthUrl: z.string().min(1).optional(),
      statusUrl: z.string().min(1).optional(),
      cliCommand: z.string().min(1).optional(),
    })
    .optional(),
  simularBox: z
    .object({
      machine: z.string().min(1).optional(),
      statusUrl: z.string().min(1).optional(),
      cliCommand: z.string().min(1).optional(),
    })
    .optional(),
  instabox: z
    .object({
      machine: z.string().min(1).optional(),
      statusUrl: z.string().min(1).optional(),
      cliCommand: z.string().min(1).optional(),
    })
    .optional(),
  komari: z
    .object({
      url: z.string().min(1).optional(),
      apiKeyEnv: z.string().min(1).optional(),
      headers: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
  clipHub: z
    .object({
      machine: z.string().min(1).optional(),
      service: z.string().min(1).optional(),
      spoolDir: z.string().min(1).optional(),
    })
    .optional(),
  intelRadar: z
    .object({
      machine: z.string().min(1).optional(),
      dir: z.string().min(1).optional(),
      service: z.string().min(1).optional(),
      timers: z.array(z.string().min(1)).optional(),
    })
    .optional(),
});
export const OpsBackupSettingsSchema = z.object({
  host: z.string().min(1).optional(),
  localLogPath: z.string().min(1).optional(),
  expectedGroups: z
    .array(
      z.object({
        id: z.string().min(1),
        label: z.string().min(1),
        hosts: z.array(z.string().min(1)),
        mode: z.enum(["restic", "git", "excluded"]),
        requiredTags: z.array(z.string().min(1)).optional(),
        requireAllHosts: z.boolean().optional(),
        detail: z.string().default(""),
      }),
    )
    .optional(),
});
export const OpsSettings = z
  .strictObject({
    komariUrl: monitorOrigin,
    uptimeKumaUrl: monitorOrigin,
    uptimeKumaSlug: z.string().regex(/^[\w-]+$/),
    sentryOrg: z.string().regex(/^[\w-]+$/),
    watchedDomains: z.array(z.hostname()),
    feishuEnabled: z.boolean(),
    scanTargets: z.string().min(1).array(),
    backupLogPath: id,
    sshFallbackHosts: z.record(z.string().min(1), z.string().min(1)),
    remoteMachines: z.array(OpsRemoteMachineSchema),
    remoteServices: OpsRemoteServicesSchema,
    backup: OpsBackupSettingsSchema,
    protectedServices: z.array(z.string().min(1)),
    protectedPaths: z.array(z.string().min(1)),
    businessContainerPatterns: z.array(z.string().min(1)),
    toolboxExtraScripts: z.array(z.string().min(1)),
  })
  .partial();
export const OpsConfigUpdate = OpsSettings.extend({
  komariUrl: OpsSettings.shape.komariUrl.nullable(),
  uptimeKumaUrl: OpsSettings.shape.uptimeKumaUrl.nullable(),
  uptimeKumaSlug: OpsSettings.shape.uptimeKumaSlug.nullable(),
  sentryOrg: OpsSettings.shape.sentryOrg.nullable(),

  feishuWebhookUrl: z
    .string()
    .regex(/^https:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[\w-]+$/)
    .nullish(),
  feishuSigningSecret: id.nullish(),
  sentryToken: id.nullish(),
});
export const FeishuStatus = z.object({
  configured: z.boolean(),
  enabled: z.boolean(),
  maskedUrl: z.string().optional(),
  signingConfigured: z.boolean(),
});
export const OpsConfig = OpsSettings.strip().extend({
  credentialsUnavailable: z.boolean().optional(), warning: z.string().optional(),
  feishu: FeishuStatus,
  sentry: z.object({ configured: z.boolean() }),
});
export const OpsAlerts = z.object({
  alerts: OpsAlertItem.array(),
  missedJobs: MissedJobAlert.array(),
  feishu: FeishuStatus,
  observedAt: z.string().optional(),
  generatedAt: z.string().optional(),
});

export const OpsScanResult = OpsDevices.extend({
  scanned: z.string().min(1).array(),
  failed: z.string().min(1).array(),
});
export const OpsScanRequest = z.object({ writeKbSummary: z.boolean().optional() });
export const OpsLogQuery = z.object({
  source: z.enum(["syn-blackbox", "systemd-user", "systemd-system", "docker", "launchd"]),
  target: z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/),
  host: z.string().min(1).optional(),
  lines: z.coerce.number().int().min(1).max(500).optional(),
  preferTailscale: z.boolean().optional(),
});
export const OpsBackupRunRequest = z.object({
  verify: z.boolean().optional(),
});
export const OpsBackupRunResponse = z.object({
  ok: z.boolean(),
  destDir: z.string(),
  filesCopied: z.number().optional(),
  bytesCopied: z.number().optional(),
  verified: z.boolean().optional(),
  durationMs: z.number(),
  ranAt: z.string(),
  summary: z.string(),
});
export const OpsServiceActionRequest = z.object({
  host: z.string().min(1),
  source: z.enum(["systemd-system", "systemd-user", "docker", "launchd"]),
  target: z.string().min(1).max(128),
  action: z.enum(["status", "restart", "start", "stop"]),
});
export const OpsServiceActionResponse = z.object({
  ok: z.boolean(),
  host: z.string().min(1),
  resolvedHost: z.string(),
  transport: z.enum(["local", "direct", "tailscale"]),
  source: z.enum(["systemd-system", "systemd-user", "docker", "launchd"]),
  target: z.string(),
  action: z.enum(["status", "restart", "start", "stop"]),
  exitCode: z.number(),
  stdout: z.string(),
  stderr: z.string(),
  durationMs: z.number(),
  summary: z.string(),
});
export const G4CallRequest = z.object({
  action: z.enum(["health", "status", "queue", "results", "history", "describe", "accounts", "instances", "ledger", "wake", "stop", "cancel", "hold", "unhold", "submit"]),
  pool: z.string().max(64).optional(), jobId: z.string().max(128).optional(),
  endpoint: z.string().max(512).optional(), account: z.string().max(128).optional(),
  all: z.boolean().optional(), force: z.boolean().optional(), clientId: z.string().max(128).optional(),
  profile: z.string().max(128).optional(), prompt: z.string().max(20_000).optional(),
  projectId: z.string().max(128).optional(), threadId: z.string().max(128).optional(),
  externalTransferApproved: z.boolean().optional(),
});
export const G4CallResponse = z.object({
  ok: z.boolean(),
  action: z.string(),
  machine: z.string(),
  transport: z.enum(["local-cli", "http-tailscale", "direct"]),
  exitCode: z.number(),
  data: z.unknown().optional(),
  raw: z.string(),
  stderr: z.string().optional(),
  durationMs: z.number(),
  summary: z.string(),
});
export const ClipHubQueryRequest = z.object({
  action: z.enum(["status", "list_recent", "search", "failed", "restart"]),
  query: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export const ClipHubQueryResponse = z.object({
  ok: z.boolean(),
  action: z.string(),
  machine: z.string(),
  transport: z.enum(["local", "direct", "tailscale"]),
  serviceActive: z.boolean().optional(),
  items: z
    .array(
      z.object({
        id: z.string(),
        title: z.string(),
        path: z.string(),
        updatedAt: z.string().optional(),
        snippet: z.string().optional(),
        status: z.string().optional(),
      }),
    )
    .optional(),
  raw: z.string().optional(),
  durationMs: z.number(),
  summary: z.string(),
});
export const IntelRadarQueryRequest = z.object({
  action: z.enum(["status", "digest_status", "claim_status", "candidates", "timers", "collect", "restart_timers"]),
  query: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export const IntelRadarQueryResponse = z.object({
  ok: z.boolean(),
  action: z.string(),
  machine: z.string(),
  transport: z.enum(["local", "direct", "tailscale"]),
  data: z.unknown().optional(),
  raw: z.string().optional(),
  durationMs: z.number(),
  summary: z.string(),
});

export const OpsComputePoolSchema = z.object({
  id: z.string(),
  name: z.string(),
  gpuType: z.string().nullable().optional(),
  status: z.string(),
  count: z.number().nullable().optional(),
  vramTotalGb: z.number().nullable(),
  vramUsedGb: z.number().nullable(),
  activeJobs: z.number().nullable().optional(),
  queuedJobs: z.number().nullable().optional(),
  concurrencyLimit: z.number().nullable().optional(),
});
export const OpsComputeStatusResponse = z.object({
  g4: z.object({
    configured: z.boolean(),
    reachable: z.boolean(),
    balance: z.number().nullable(),
    accountRate: z.number().nullable(),
    currency: z.string().nullable().optional(),
    pools: OpsComputePoolSchema.array(),
    updatedAt: z.string(),
    error: z.string().optional(),
    gatewayVersion: z.string().nullable().optional(),
    accounts: z.array(z.object({ id: z.string(), status: z.string(), balance: z.number().nullable(), currency: z.string().nullable().optional(), allowedGpus: z.array(z.string()).optional(), activeGpus: z.number().nullable().optional(), maxConcurrent: z.number().nullable().optional(), detail: z.string().nullable().optional() })).optional(),
    instances: z.array(z.object({ endpoint: z.string(), account: z.string().nullable().optional(), pool: z.string().nullable().optional(), gpuType: z.string().nullable().optional(), status: z.string(), managed: z.boolean(), canStop: z.boolean().optional(), idleSeconds: z.number().nullable().optional(), detail: z.string().nullable().optional() })).optional(),
    unmanagedCount: z.number().nullable().optional(), activeSynTasks: z.number().int().nonnegative().optional(),
  }),
  simularBox: z.object({
    configured: z.boolean(),
    reachable: z.boolean(),
    boxes: z
      .object({
        id: z.string(),
        name: z.string(),
        status: z.string(),
        detail: z.string().nullable().optional(),
        activeSynTasks: z.number().int().nonnegative().optional(),
      })
      .array(),
    updatedAt: z.string(),
    error: z.string().optional(),
  }),
  instabox: z.object({
    configured: z.boolean(),
    reachable: z.boolean(),
    instances: z
      .object({
        id: z.string(),
        name: z.string(),
        status: z.string(),
        url: z.string().nullable().optional(),
        detail: z.string().nullable().optional(),
        activeSynTasks: z.number().int().nonnegative().optional(),
      })
      .array(),
    updatedAt: z.string(),
    error: z.string().optional(),
  }),
  updatedAt: z.string(),
  cached: z.boolean().optional(),
});
export const OpsKomariNodeItem = z.object({
  id: z.string(),
  name: z.string(),
  online: z.boolean().nullable(),
  cpuPct: z.number().nullable(),
  memUsedBytes: z.number().nullable(),
  memTotalBytes: z.number().nullable(),
  netInBps: z.number().nullable(),
  netOutBps: z.number().nullable(),
  trafficUsedBytes: z.number().nullable(),
  trafficLimitBytes: z.number().nullable(),
  uptimeSec: z.number().nullable(),
  updatedAt: z.string().nullable(),
  sampledAt: z.string().nullable().optional(),
  diskUsedBytes: z.number().nullable().optional(),
  diskTotalBytes: z.number().nullable().optional(),
  trafficPeriodStart: z.string().nullable().optional(),
  trafficPeriodEnd: z.string().nullable().optional(),
  failureReason: z.string().optional(),
  probeLatencyMs: z.number().nullable().optional(),
  probePath: z.string().nullable().optional(),
});
export const OpsKomariResponse = z.object({
  configured: z.boolean(),
  reachable: z.boolean(),
  url: z.string().nullable().optional(),
  nodes: OpsKomariNodeItem.array(),
  updatedAt: z.string(),
  error: z.string().optional(),
  cached: z.boolean().optional(),
});
export const OpsRenewalSourceKind = z.enum(["live", "gateway", "probe", "manual"]);
export const OpsRenewalSourceItem = z.object({
  id: z.string(),
  key: z.string(),
  label: z.string(),
  sourceKind: OpsRenewalSourceKind,
  status: z.string(),
  amount: z.number().nullable().optional(),
  currency: z.string().nullable().optional(),
  balance: z.number().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  resetAt: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  updatedAt: z.string(),
});
export const OpsRenewalSourcesResponse = z.object({
  items: OpsRenewalSourceItem.array(),
  errors: z.object({ source: z.string(), message: z.string() }).array(),
  updatedAt: z.string(),
  cached: z.boolean().optional(),
});

export type OpsComputePool = z.infer<typeof OpsComputePoolSchema>;
export type OpsComputeStatusResponse = z.infer<typeof OpsComputeStatusResponse>;
export type OpsKomariNodeItem = z.infer<typeof OpsKomariNodeItem>;
export type OpsKomariResponse = z.infer<typeof OpsKomariResponse>;
export type OpsRenewalSourceKind = z.infer<typeof OpsRenewalSourceKind>;
export type OpsRenewalSourceItem = z.infer<typeof OpsRenewalSourceItem>;
export type OpsRenewalSourcesResponse = z.infer<typeof OpsRenewalSourcesResponse>;

export type FleetDeviceDetail = z.infer<typeof FleetDeviceDetail>;
export type MissedJobAlert = z.infer<typeof MissedJobAlert>;
export type TlsExpiry = z.infer<typeof TlsExpiry>;
export type DomainExpiry = z.infer<typeof DomainExpiry>;
export type CertDomainProbeResult = z.infer<typeof CertDomainProbeResult>;
export type CertDomainSyncResult = z.infer<typeof CertDomainSyncResult>;
export type KomariNode = z.infer<typeof KomariNode>;
export type MonitoringSummary = z.infer<typeof MonitoringSummary>;
export type OpsAlertItem = z.infer<typeof OpsAlertItem>;
export type FeishuAlertState = z.infer<typeof FeishuAlertState>;
export type FeishuDispatchReport = z.infer<typeof FeishuDispatchReport>;
export type UnifiedScheduleEntry = z.infer<typeof UnifiedScheduleEntry>;
export type UnbackedRepoEntry = z.infer<typeof UnbackedRepoEntry>;
export type SynBackupState = z.infer<typeof SynBackupState>;
export type BackupCardSummary = z.infer<typeof BackupCardSummary>;
export type ServiceLogTailResult = z.infer<typeof ServiceLogTailResult>;
export type FleetScanRunResult = z.infer<typeof FleetScanRunResult>;
export type KbScanSummaryPayload = z.infer<typeof KbScanSummaryPayload>;
export type OpsConfig = z.infer<typeof OpsConfig>;
export type OpsSettings = z.infer<typeof OpsSettings>;
export type OpsAlerts = z.infer<typeof OpsAlerts>;
export type OpsDevices = z.infer<typeof OpsDevices>;
export const ServiceLogTarget = z.union([
  z.object({
    type: z.enum(["syn-blackbox", "systemd-user", "systemd-system", "docker", "launchd"]),
    name: id,
  }),
  z.object({
    type: z.literal("remote-ssh"),
    host: id,
    kind: z.enum(["systemd-user", "systemd-system", "docker"]),
    name: id,
  }),
]);
export type ServiceLogTarget = z.infer<typeof ServiceLogTarget>;
export type OpsConfigUpdate = z.infer<typeof OpsConfigUpdate>;
export type OpsRemoteMachine = z.infer<typeof OpsRemoteMachineSchema>;
export type OpsRemoteMachineInput = z.infer<typeof OpsRemoteMachineInputSchema>;
export type OpsRemoteMachineListResponse = z.infer<typeof OpsRemoteMachineListResponse>;
export type OpsRemoteMachineUpsertResponse = z.infer<typeof OpsRemoteMachineUpsertResponse>;
export type OpsRemoteMachineDeleteRequest = z.infer<typeof OpsRemoteMachineDeleteRequest>;
export type OpsRemoteMachineDeleteResponse = z.infer<typeof OpsRemoteMachineDeleteResponse>;
export type OpsScanResult = z.infer<typeof OpsScanResult>;
export type OpsLogQuery = z.infer<typeof OpsLogQuery>;
export type ScanTransport = z.infer<typeof ScanTransport>;
export type CronReadStatus = z.infer<typeof CronReadStatus>;
export type PortCollectorKind = z.infer<typeof PortCollectorKind>;
export type DevStateRepoEntry = z.infer<typeof DevStateRepoEntry>;
export type DevStateWorktreeEntry = z.infer<typeof DevStateWorktreeEntry>;
export type DevStateContainerEntry = z.infer<typeof DevStateContainerEntry>;
export type DevStateVolumeEntry = z.infer<typeof DevStateVolumeEntry>;
export type DevStateSizeItem = z.infer<typeof DevStateSizeItem>;
export type DevStateBackupInfo = z.infer<typeof DevStateBackupInfo>;
export type DevStateSummary = z.infer<typeof DevStateSummary>;
export type OpsDevStateCleanRequest = z.infer<typeof OpsDevStateCleanRequest>;
export type OpsDevStateCleanResult = z.infer<typeof OpsDevStateCleanResult>;
export type OpsBackupRunRequest = z.infer<typeof OpsBackupRunRequest>;
export type OpsBackupRunResponse = z.infer<typeof OpsBackupRunResponse>;
export type OpsServiceActionRequest = z.infer<typeof OpsServiceActionRequest>;
export type OpsServiceActionResponse = z.infer<typeof OpsServiceActionResponse>;
export type G4CallRequest = z.infer<typeof G4CallRequest>;
export type G4CallResponse = z.infer<typeof G4CallResponse>;
export type ClipHubQueryRequest = z.infer<typeof ClipHubQueryRequest>;
export type ClipHubQueryResponse = z.infer<typeof ClipHubQueryResponse>;
export type IntelRadarQueryRequest = z.infer<typeof IntelRadarQueryRequest>;
export type IntelRadarQueryResponse = z.infer<typeof IntelRadarQueryResponse>;

export const opsRoutes: Readonly<Record<string, string>> = {
  "GET devices": "ops_devices",
  "GET devices/:id": "ops_device_detail",
  "POST scan": "ops_scan_run",
  "POST kb-summary": "ops_kb_summary_write",
  "GET certs": "ops_certs_check",
  "POST certs/sync": "ops_certs_sync",
  "GET monitors": "ops_monitors",
  "GET alerts": "ops_alerts",
  "POST alerts/dispatch": "ops_alerts_dispatch",
  "GET config": "ops_config_get",
  "PUT config": "ops_config_update",
  "GET remote-machines": "ops_remote_machines_list",
  "POST remote-machines": "ops_remote_machine_upsert",
  "PUT remote-machines/:id": "ops_remote_machine_upsert",
  "DELETE remote-machines/:id": "ops_remote_machine_delete",
  "GET schedules": "ops_schedules",
  "GET backup-card": "ops_backup_card",
  "GET logs": "ops_service_logs",
  "GET dev-state": "ops_dev_state",
  "POST dev-state/clean": "ops_dev_state_clean",
  "POST backup-run": "ops_backup_run",
  "POST service-action": "ops_service_action",
  "POST g4-call": "g4_call",
  "GET cloud-tasks": "cloud_compute_tasks",
  "POST cloud-tasks/dispatch": "cloud_task_dispatch",
  "POST cloud-tasks/finish": "cloud_task_finish",
  "POST clip-hub": "clip_hub_query",
  "POST intel-radar": "intel_radar_query",
};
export const opsReads = new Set(
  Object.entries(opsRoutes)
    .filter(([route]) => route.startsWith("GET "))
    .map(([, id]) => id),
);
