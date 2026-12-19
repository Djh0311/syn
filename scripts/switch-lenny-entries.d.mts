export interface PiMigrationDetection {
  state: "not-applicable" | "pending" | "matched" | "drifted" | "blocked";
  reason: string;
}

export interface PiMigrationReceipt {
  version: 0;
  migration: 1 | 2 | 3;
  target: string;
  beforeVersion: string | null;
  beforeSha256: string | null;
  beforeMode: number | null;
  backupId: string | null;
  afterSha256: string | null;
  status: "prepared" | "applied" | "restored";
}

export interface PiCandidateFileResult {
  version: string;
  stripped: string;
  text: string;
}

export const PI_ADAPTER_SECTIONS: readonly { id: string; anchor: string; replacement: string }[];
export const PI_MIGRATION_FILES: readonly ["bin/lenny-pi-acp", "adapters/pi/lenny-magpie.mjs"];
export function resolvePiMigrationGatewayOrigin(dataDir?: string): string;
export function patchPiLauncher(source: string, gatewayOrigin?: string): PiCandidateFileResult;
export function patchPiAdapter(source: string, generation?: "V3" | "V4"): PiCandidateFileResult;
export function candidatePiFile(relFile: string, source: string, gatewayOrigin?: string, generation?: "V3" | "V4"): PiCandidateFileResult;
export function detectPiGatewayMigration(lennyRoot: string, dataDir?: string): PiMigrationDetection;
export function preflightPiGatewayMigration(lennyRoot: string, backupRoot: string, dataDir?: string): PiMigrationDetection;
export function preparePiGatewayMigration(lennyRoot: string, backupRoot: string, dataDir?: string): PiMigrationReceipt[];
export function finishPiGatewayMigration(
  lennyRoot: string,
  backupRoot: string,
  receipts: readonly PiMigrationReceipt[],
  restore: boolean,
  dataDir?: string,
  hooks?: { beforeReplace?: () => void },
): PiMigrationReceipt[];
