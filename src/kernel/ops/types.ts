export interface LocalMcpSummaryItem {
  id: string;
  name: string;
  enabled?: boolean;
  locked?: boolean;
  transport?: { type: string } | string;
}

export type {
  FleetDeviceDetail,
  MissedJobAlert,
  TlsExpiry,
  DomainExpiry,
  CertDomainProbeResult,
  CertDomainSyncResult,
  KomariNode,
  MonitoringSummary,
  OpsAlertItem,
  FeishuAlertState,
  FeishuDispatchReport,
  UnifiedScheduleEntry,
  UnbackedRepoEntry,
  SynBackupState,
  BackupCardSummary,
  ServiceLogTailResult,
  FleetScanRunResult,
  KbScanSummaryPayload,
  ServiceLogTarget,
  ScanTransport,
  CronReadStatus,
  PortCollectorKind,
  DevStateRepoEntry,
  DevStateWorktreeEntry,
  DevStateContainerEntry,
  DevStateVolumeEntry,
  DevStateSizeItem,
  DevStateBackupInfo,
  DevStateSummary,
  OpsDevStateCleanRequest,
  OpsDevStateCleanResult,
  OpsComputePool,
  OpsComputeStatusResponse,
  OpsKomariNodeItem,
  OpsKomariResponse,
  OpsRenewalSourceKind,
  OpsRenewalSourceItem,
  OpsRenewalSourcesResponse,
} from "../../shared/protocol";
