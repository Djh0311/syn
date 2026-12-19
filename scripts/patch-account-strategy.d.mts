import type { DetectionResult, MigrationReceipt } from "../src/shared/migrations";
export function detectSelector(target: string): DetectionResult;
export function preflightSelector(target: string, backupRoot: string): DetectionResult;
export function prepareSelector(target: string, backupRoot: string): MigrationReceipt[];
export function finishSelector(
  target: string,
  backupRoot: string,
  receipts: readonly MigrationReceipt[],
  restore: boolean,
  hooks?: { beforeReplace?: () => void; afterLockDirCreated?: () => void; beforeReclaimLock?: () => void },
): MigrationReceipt[];
