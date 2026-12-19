import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { resolveLegacyPluginAuthFile } from "../adapters/legacy-magpie/paths";
import { hasTombstone, readTombstones } from "../adapters/legacy-magpie/tombstones";
import { readSelector, removed, type Selector } from "../infra/gateway/selector";
import { fail, isRow, type Row } from "../infra/gateway/storage";
import { protectedDirectory, readProtectedFile } from "../infra/secretStore";
import { authString, publicAccountText, registerAccountSecrets, type AccountVault } from "./accountVault";
import { atomicWriteSync } from "./mcpVault";

const DEFAULT_API_SERVER_URL = "https://server.codeium.com";
const DEFAULT_DEVIN_WEBAPP_HOST = "app.devin.ai";
const DEFAULT_DEVIN_API_URL = "https://api.devin.ai";

export const GatewayDevinPrepareHomeRequest = z.strictObject({
  provider: z.literal("devin").optional(),
  accountId: z.string().trim().min(1).max(256),
});

export const GatewayDevinPrepareHomeResponse = z.strictObject({
  ok: z.literal(true),
  provider: z.literal("devin"),
  accountId: z.string().min(1),
  xdgDataHome: z.string().min(1),
  xdgConfigHome: z.string().min(1),
});

function hasOrgQualifier(raw: string): boolean {
  return raw.includes(" · ");
}

function baseEmailOf(raw: string): string {
  const idx = raw.indexOf(" · ");
  return (idx > 0 ? raw.slice(0, idx) : raw).trim().toLowerCase();
}

function devinHomeBucket(accountId: string): string {
  return createHash("sha256").update(accountId.trim().toLowerCase()).digest("hex").slice(0, 20);
}

interface ResolvedDevinCreds {
  accountId: string;
  windsurfApiKey: string;
  apiServerUrl: string;
  devinWebappHost: string;
  devinApiUrl: string;
}

interface DevinCandidateSlot {
  accountId: string;
  aliases: string[];
  disabled: boolean;
  blocked: boolean;
  creds: ResolvedDevinCreds | null;
}

function extractDevinCreds(accountId: string, raw: Row): ResolvedDevinCreds | null {
  const auth = isRow(raw.auth) ? raw.auth : isRow(raw.credentials) ? raw.credentials : raw;
  const meta = isRow(raw.metadata) ? raw.metadata : isRow(auth.metadata) ? auth.metadata : {};
  const windsurfApiKey = authString(
    auth.windsurf_api_key,
    auth.key,
    auth.apiKey,
    auth.api_key,
    raw.windsurf_api_key,
    raw.key,
  );
  if (!windsurfApiKey) return null;
  registerAccountSecrets({ key: windsurfApiKey, windsurf_api_key: windsurfApiKey });
  const apiServerUrl =
    publicAccountText(auth.api_server_url ?? meta.api_server_url ?? raw.api_server_url) ?? DEFAULT_API_SERVER_URL;
  const devinWebappHost =
    publicAccountText(auth.devin_webapp_host ?? meta.devin_webapp_host ?? raw.devin_webapp_host) ??
    DEFAULT_DEVIN_WEBAPP_HOST;
  const devinApiUrl =
    publicAccountText(auth.devin_api_url ?? meta.devin_api_url ?? raw.devin_api_url) ?? DEFAULT_DEVIN_API_URL;
  return { accountId, windsurfApiKey, apiServerUrl, devinWebappHost, devinApiUrl };
}

function isIdBlocked(sel: Selector, tombstones: ReturnType<typeof readTombstones>, ids: readonly (string | undefined)[]): boolean {
  for (const id of ids) {
    if (!id) continue;
    if (removed(sel, "devin", id) || hasTombstone(tombstones, "devin", id)) return true;
  }
  return false;
}

function collectVaultDevinSlots(
  vault: AccountVault,
  sel: Selector,
  tombstones: ReturnType<typeof readTombstones>,
): DevinCandidateSlot[] {
  const out: DevinCandidateSlot[] = [];
  for (const item of vault.list()) {
    if (item.provider !== "devin") continue;
    const snap = vault.getAccountAuthWithEpoch("devin", item.accountId);
    const email = snap ? publicAccountText(isRow(snap.auth.metadata) ? snap.auth.metadata.email : undefined) : undefined;
    const aliases = [item.accountId, ...(email && email.toLowerCase() !== item.accountId.toLowerCase() ? [email] : [])];
    const blocked = isIdBlocked(sel, tombstones, [item.accountId]);
    const disabled = item.on === false || item.held === true;
    out.push({
      accountId: item.accountId,
      aliases,
      disabled,
      blocked,
      creds: !blocked && !disabled && snap ? extractDevinCreds(item.accountId, snap.auth) : null,
    });
  }
  return out;
}

function collectLegacyPluginDevinSlots(
  configHome: string,
  sel: Selector,
  tombstones: ReturnType<typeof readTombstones>,
): DevinCandidateSlot[] {
  const raw = readProtectedFile(resolveLegacyPluginAuthFile(configHome), false);
  if (!raw) return [];
  let doc: unknown;
  try {
    doc = JSON.parse(raw.toString("utf8"));
  } catch {
    return [];
  }
  if (!isRow(doc)) return [];
  const out: DevinCandidateSlot[] = [];
  for (const [key, value] of Object.entries(doc)) {
    const split = key.indexOf("#");
    const provider = split < 0 ? key : key.slice(0, split);
    const suffix = split < 0 ? undefined : key.slice(split + 1);
    if (provider.toLowerCase() !== "devin" || !isRow(value)) continue;
    const meta = isRow(value.metadata)
      ? value.metadata
      : isRow(value.auth) && isRow(value.auth.metadata)
        ? value.auth.metadata
        : {};
    const email = publicAccountText(value.accountId ?? value.user ?? value.email ?? meta.email ?? value.id);
    const server = publicAccountText(meta.server);
    const composite = email && server ? `${email} · ${server}` : undefined;
    const canonicalId = composite ?? email ?? suffix;
    if (!canonicalId) continue;
    const aliases = [canonicalId, ...(suffix && suffix.toLowerCase() !== canonicalId.toLowerCase() ? [suffix] : [])];
    const blocked = isIdBlocked(sel, tombstones, [canonicalId, email, suffix]);
    const disabled = value.on === false || value.enabled === false || value.held === true;
    out.push({
      accountId: canonicalId,
      aliases,
      disabled,
      blocked,
      creds: !blocked && !disabled ? extractDevinCreds(canonicalId, value) : null,
    });
  }
  return out;
}

function resolveDevinCredentials(opts: {
  dataDir: string;
  configHome: string;
  vault: AccountVault;
  target: string;
}): ResolvedDevinCreds {
  const sel = readSelector(opts.dataDir);
  const tombstones = readTombstones(opts.dataDir);
  if (isIdBlocked(sel, tombstones, [opts.target])) {
    fail("该 Devin 账号已移出号池或已删除", 409);
  }

  const allSlots = [
    ...collectVaultDevinSlots(opts.vault, sel, tombstones),
    ...collectLegacyPluginDevinSlots(opts.configHome, sel, tombstones),
  ];
  const targetLower = opts.target.toLowerCase();

  // Pass 1: exact canonical ID or slot-suffix match (never crosses orgs).
  const exactMatches = allSlots.filter(
    (slot) => slot.accountId.toLowerCase() === targetLower || slot.aliases.some((a) => a.toLowerCase() === targetLower),
  );
  if (exactMatches.length > 0) {
    const eligible = exactMatches.filter((s) => !s.blocked && !s.disabled && s.creds);
    if (eligible.length > 0) return eligible[0]!.creds!;
    if (exactMatches.some((s) => s.blocked || s.disabled)) {
      fail("该 Devin 账号已停用、移出号池或已删除", 409);
    }
    fail(`该 Devin 账号缺少 API 凭据（${opts.target}）`, 409);
  }

  // Pass 2: bare-email fallback ONLY when target has NO explicit " · <org>" qualifier.
  if (hasOrgQualifier(opts.target)) {
    fail(`未找到可用 Devin 账号凭据（${opts.target}），请确认该账号已在账号网关中登录且未停用`, 404);
  }
  const targetBase = baseEmailOf(opts.target);
  const baseMatches = allSlots.filter((slot) => baseEmailOf(slot.accountId) === targetBase);
  if (!baseMatches.length) {
    fail(`未找到可用 Devin 账号凭据（${opts.target}），请确认该账号已在账号网关中登录且未停用`, 404);
  }
  const eligibleByAccount = new Map<string, ResolvedDevinCreds>();
  for (const slot of baseMatches) {
    if (!slot.blocked && !slot.disabled && slot.creds) {
      const k = slot.accountId.toLowerCase();
      if (!eligibleByAccount.has(k)) eligibleByAccount.set(k, slot.creds);
    }
  }
  if (eligibleByAccount.size > 1) {
    fail(`账号 ${opts.target} 存在多个 Devin 组织槽位，请指定完整账号名（含组织后缀）`, 409);
  }
  if (eligibleByAccount.size === 1) {
    return [...eligibleByAccount.values()][0]!;
  }
  if (baseMatches.some((s) => s.blocked || s.disabled)) {
    fail("该 Devin 账号已停用、移出号池或已删除", 409);
  }
  fail(`该 Devin 账号缺少 API 凭据（${opts.target}）`, 409);
}

function assertNoSymlinkPath(dirPath: string): void {
  const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isDirectory())) {
    fail("Refusing symlinked or non-directory Devin managed home path", 403);
  }
}

export function removeManagedDevinHome(dataDir: string, accountId: string): void {
  const clean = accountId.trim();
  if (!clean) return;
  const resolvedDataDir = path.resolve(dataDir);
  const root = path.join(resolvedDataDir, "devin-homes");
  const targets = new Set([clean, ...(hasOrgQualifier(clean) ? [baseEmailOf(clean)] : [])]);
  for (const id of targets) {
    const homeRoot = path.join(root, devinHomeBucket(id));
    try {
      const st = fs.lstatSync(homeRoot, { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && st.isDirectory()) {
        fs.rmSync(homeRoot, { recursive: true, force: true });
      }
    } catch {
      /* best-effort managed home cleanup on account delete */
    }
  }
}

export function prepareManagedDevinHome(opts: {
  dataDir: string;
  configHome: string;
  vault: AccountVault;
  accountId: string;
}): z.infer<typeof GatewayDevinPrepareHomeResponse> {
  const target = opts.accountId.trim();
  if (!target) fail("请指定目标 Devin 账号", 400);

  const creds = resolveDevinCredentials({
    dataDir: opts.dataDir,
    configHome: opts.configHome,
    vault: opts.vault,
    target,
  });

  const resolvedDataDir = path.resolve(opts.dataDir);
  const root = path.join(resolvedDataDir, "devin-homes");
  const homeRoot = path.join(root, devinHomeBucket(creds.accountId));
  const xdgDataHome = path.join(homeRoot, "data");
  const xdgConfigHome = path.join(homeRoot, "config");
  const devinDataDir = path.join(xdgDataHome, "devin");
  const devinConfigDir = path.join(xdgConfigHome, "devin");

  for (const d of [resolvedDataDir, root, homeRoot, xdgDataHome, xdgConfigHome, devinDataDir, devinConfigDir]) {
    assertNoSymlinkPath(d);
    protectedDirectory(d);
  }

  const toml = [
    `windsurf_api_key = ${JSON.stringify(creds.windsurfApiKey)}`,
    `api_server_url = ${JSON.stringify(creds.apiServerUrl)}`,
    `devin_webapp_host = ${JSON.stringify(creds.devinWebappHost)}`,
    `devin_api_url = ${JSON.stringify(creds.devinApiUrl)}`,
    "",
  ].join("\n");
  const credFile = path.join(devinDataDir, "credentials.toml");
  const existingCred = fs.lstatSync(credFile, { throwIfNoEntry: false });
  if (existingCred && (existingCred.isSymbolicLink() || !existingCred.isFile() || existingCred.nlink !== 1)) {
    fail("Refusing unsafe Devin credentials file", 403);
  }
  atomicWriteSync(credFile, toml);

  return GatewayDevinPrepareHomeResponse.parse({
    ok: true,
    provider: "devin",
    accountId: creds.accountId,
    xdgDataHome,
    xdgConfigHome,
  });
}
