import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isRow } from "../../infra/gateway/storage";
import { containsSyncCredential } from "../../shared/redaction";
import { protectedDirectory, readProtectedFile } from "../../infra/secretStore";
import { resolveLegacyAgyHomesDirs } from "./paths";

export const AGY_NATIVE_REFRESH_NOTE = "网关持有授权，原生客户端换访问令牌";
export const AGY_NEEDS_REAUTH_NOTE = "授权已失效（invalid_grant），需人工重新登录";

const safeText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => !containsSyncCredential(s), "Credential material forbidden in state file");

export const AgyNativeRefreshAccountSchema = z.strictObject({
  accountId: z
    .string()
    .regex(/^[a-z0-9@._+ ·-]{1,240}$/i)
    .refine((s) => !containsSyncCredential(s)),
  nativeRefresh: z.boolean(),
  authEpoch: z.int().positive(),
  grantFingerprint: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .nullable(),
  managedHome: safeText(1024).nullable(),
  invalidGrantReclaimedEpoch: z.int().positive().nullable(),
  needsReauth: z.boolean(),
  updatedAt: z.iso.datetime(),
  statusNote: safeText(240),
});

export const AgyNativeRefreshFileSchema = z.strictObject({
  version: z.literal(1),
  enabled: z.boolean(),
  updatedAt: z.iso.datetime(),
  accounts: z.array(AgyNativeRefreshAccountSchema),
});

export type AgyNativeRefreshAccount = z.infer<typeof AgyNativeRefreshAccountSchema>;
export type AgyNativeRefreshFile = z.infer<typeof AgyNativeRefreshFileSchema>;

export function agyNativeRefreshPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "modules", "account-gateway", "agy-native-refresh.json");
}

export function computeAgyGrantFingerprint(accountId: string, refresh: string): string {
  return createHash("sha256")
    .update("syn-agy-grant-v1\0" + accountId.trim().toLowerCase() + "\0" + refresh.trim())
    .digest("hex")
    .slice(0, 32);
}

export function safeAgyHomeSegment(accountId: string): string {
  return accountId.trim().replaceAll("@", "_at_").replaceAll("/", "_");
}

function emptyState(now = new Date().toISOString()): AgyNativeRefreshFile {
  return {
    version: 1,
    enabled: true,
    updatedAt: now,
    accounts: [],
  };
}

export function readAgyNativeRefreshState(dataDir: string): { exists: boolean; state: AgyNativeRefreshFile } {
  const file = agyNativeRefreshPath(dataDir);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { exists: false, state: emptyState() };
  const dir = path.dirname(file);
  protectedDirectory(dir);
  const raw = readProtectedFile(file);
  if (!raw) return { exists: false, state: emptyState() };
  const parsed = AgyNativeRefreshFileSchema.parse(JSON.parse(raw.toString("utf8")));
  return { exists: true, state: parsed };
}

export function isAgyNativeRefreshEnabled(dataDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.SYN_AGY_NATIVE_REFRESH === "0" || env.SYN_AGY_NATIVE_REFRESH === "false") return false;
  try {
    return readAgyNativeRefreshState(dataDir).state.enabled;
  } catch {
    return false;
  }
}

export function getAgyNativeRefreshAccount(dataDir: string, accountId: string): AgyNativeRefreshAccount | undefined {
  try {
    const { exists, state } = readAgyNativeRefreshState(dataDir);
    if (!exists) return undefined;
    const key = accountId.trim().toLowerCase();
    return state.accounts.find((a) => a.accountId.toLowerCase() === key);
  } catch {
    return undefined;
  }
}

export function isAgyNativeRefreshActive(
  dataDir: string,
  accountId: string,
  currentAuthEpoch?: number,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isAgyNativeRefreshEnabled(dataDir, env)) return false;
  const entry = getAgyNativeRefreshAccount(dataDir, accountId);
  if (!entry || !entry.nativeRefresh || entry.needsReauth) return false;
  if (currentAuthEpoch !== undefined && entry.authEpoch !== currentAuthEpoch) return false;
  return true;
}

export function hasReclaimedAgyInvalidGrant(dataDir: string, accountId: string, currentAuthEpoch: number): boolean {
  const entry = getAgyNativeRefreshAccount(dataDir, accountId);
  return Boolean(entry && entry.needsReauth && entry.invalidGrantReclaimedEpoch === currentAuthEpoch);
}

export type AllowedAgyHomeOptions = {
  dataDir: string;
  configHome?: string;
  lennyHome?: string;
  nativeEnv?: NodeJS.ProcessEnv;
};

export function collectAllowedAgyHomeRoots(opts: AllowedAgyHomeOptions): string[] {
  const roots = new Set<string>();
  const add = (candidate: unknown) => {
    if (typeof candidate !== "string" || !candidate.trim() || candidate.includes("\0")) return;
    if (!path.isAbsolute(candidate)) return;
    const parts = candidate.split(/[\\/]+/);
    if (parts.includes("..")) return;
    roots.add(path.resolve(candidate));
  };
  add(opts.nativeEnv?.AGY_HOMES_DIR);
  if (opts.lennyHome) {
    try {
      const raw = readProtectedFile(path.join(opts.lennyHome, "platform.json"), false);
      if (raw) {
        const parsed = JSON.parse(raw.toString("utf8"));
        const agy = isRow(parsed) && isRow(parsed.agy) ? parsed.agy : undefined;
        add(agy?.homesDir);
        if (typeof agy?.stateDir === "string" && path.isAbsolute(agy.stateDir)) {
          add(path.join(agy.stateDir, "homes"));
        }
      }
    } catch {
      /* optional platform.json */
    }
  }
  for (const dir of resolveLegacyAgyHomesDirs({
    configHome: opts.configHome,
    lennyHome: opts.lennyHome,
    dataDir: opts.dataDir,
  })) {
    add(dir);
  }
  return [...roots];
}
