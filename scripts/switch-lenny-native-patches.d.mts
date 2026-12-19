import type { DetectionResult, MigrationReceipt } from "../src/shared/migrations";

export type AgyAtomicExchangeOptions = {
  platform?: string;
  arch?: string;
  execFileSync?: (command: string, args: readonly string[], options?: unknown) => unknown;
};
export const AGY_MIGRATION_FILES: readonly string[];
export function patchNativePythonV024(file: string, source: string): string;
export function patchNativePython(
  file: string,
  source: string,
  options?: { requirePopenAnchor?: boolean },
): string;
export function candidateAgyPatchedFile(
  relFile: string,
  source: string,
): {
  version: "unpatched-upstream" | "v0.2.4-lease-patch" | "v0.2.5-native-refresh";
  stripped: string;
  text: string;
};
export function atomicExchangeSupport(options?: AgyAtomicExchangeOptions):
  | { ok: true; platform: string; arch: string }
  | { ok: false; platform: string; arch: string; reason: string };
export function detectAgyMigration(lennyRoot: string, options?: AgyAtomicExchangeOptions): DetectionResult;
export function preflightAgyMigration(lennyRoot: string, backupRoot: string, options?: AgyAtomicExchangeOptions): DetectionResult;
export function prepareAgyMigration(lennyRoot: string, backupRoot: string, options?: AgyAtomicExchangeOptions): MigrationReceipt[];
export function renameExchangeSync(first: string, second: string, options?: AgyAtomicExchangeOptions): void;
export function finishAgyMigration(
  lennyRoot: string,
  backupRoot: string,
  receipts: readonly MigrationReceipt[],
  restore: boolean,
  hooks?: { beforeReplace?: () => void },
  options?: AgyAtomicExchangeOptions,
): MigrationReceipt[];
