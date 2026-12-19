import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { redactSecrets } from "./blackbox";
import { isClaudeTeamProvider } from "./gatewayProviderPolicy";
export { isClaudeTeamProvider } from "./gatewayProviderPolicy";
import { SYN_RENEWABLE_PROVIDERS } from "./gatewayVaultProtocol";
export { SYN_RENEWABLE_PROVIDERS } from "./gatewayVaultProtocol";

export const RenewalOwner = z.enum(["magpie", "syn-gateway", "claude-cli", "external"]);
export type RenewalOwner = z.infer<typeof RenewalOwner>;
const defaultOwnerError = "默认续期归属只能是 magpie 或 external，把账号交给 Syn 续期必须逐个登记";
const DefaultOwner = z.enum(["magpie", "external"], { error: defaultOwnerError });
const publicText = z.string().refine(s => redactSecrets(s) === s, "只允许非敏感账号元数据");
export const RenewalAccountEntry = z.strictObject({
  provider: z.string().min(1).pipe(publicText),
  accountId: z.string().min(1).pipe(publicText),
  label: publicText.optional(),
  owner: RenewalOwner,
  updatedAt: publicText,
  note: publicText.optional(),
});
export type RenewalAccountEntry = z.infer<typeof RenewalAccountEntry>;
export const RenewalOwnershipPolicy = z.strictObject({
  version: z.literal(1), defaultOwner: DefaultOwner, updatedAt: publicText,
  accounts: z.array(RenewalAccountEntry),
});
export type RenewalOwnershipPolicy = z.infer<typeof RenewalOwnershipPolicy>;
export const RenewalAccountIdentity = RenewalAccountEntry.pick({ provider: true, accountId: true });
export const AccountOwnerInput = RenewalAccountEntry.omit({ updatedAt: true });
export const DefaultOwnerInput = z.strictObject({ defaultOwner: DefaultOwner });

export function defaultRenewalOwnershipPolicy(): RenewalOwnershipPolicy {
  return { version: 1, defaultOwner: "magpie", updatedAt: new Date().toISOString(), accounts: [] };
}
function normalizeProvider(provider: string) {
  return provider.trim().toLowerCase().replace(/^plugin:/, "");
}
const claudeOwnerOnly = "只有 Claude 来源可使用 claude-cli 续期归属";
const redline = "Claude Team 仅允许官方命令行续期，禁止网关接管";
function identity(provider: string, accountId: string) {
  return JSON.stringify([normalizeProvider(provider), accountId.toLowerCase()]);
}
export function validateRenewalOwnershipPolicy(policy: RenewalOwnershipPolicy) {
  const errors: string[] = [];
  const parsed = RenewalOwnershipPolicy.safeParse(policy);
  if (!parsed.success) {
    errors.push(parsed.error.issues.some(i => i.path[0] === "defaultOwner")
      ? defaultOwnerError : "续期归属策略格式错误，只允许非敏感账号元数据");
  } else {
    const seen = new Set<string>();
    for (const { provider, accountId, owner } of parsed.data.accounts) {
      const key = identity(provider, accountId);
      if (seen.has(key)) errors.push(`账号 ${provider}/${accountId} 存在重复续期归属记录`);
      seen.add(key);
      if (isClaudeTeamProvider(provider) && owner !== "claude-cli") errors.push(redline);
    }
  }
  return { ok: !errors.length, errors };
}
export function resolveAccountRenewalOwner(policy: RenewalOwnershipPolicy, provider: string, accountId: string) {
  if (isClaudeTeamProvider(provider)) return { owner: "claude-cli", source: "redline", reason: redline } as const;
  const key = identity(provider, accountId);
  const entry = policy.accounts.find(e => identity(e.provider, e.accountId) === key);
  if (entry) return { owner: entry.owner, source: "explicit", entry } as const;
  return { owner: policy.defaultOwner, source: "default" } as const;
}
export function canProgramRenewAccount(policy: RenewalOwnershipPolicy, program: RenewalOwner, provider: string, accountId: string) {
  const check = validateRenewalOwnershipPolicy(policy);
  const { owner } = resolveAccountRenewalOwner(policy, provider, accountId);
  if (!check.ok) return { allowed: false, owner, reason: check.errors.join("；") };
  const allowed = owner === program;
  return { allowed, owner, reason: allowed ? "账号续期归属一致" :
    `账号 ${provider}/${accountId} 当前续期归属方为 ${owner}，${program} 仅允许只读或借用临时通行证，禁止续期` };
}
export class RenewalPolicyError extends Error {
  readonly status = 409;
  readonly statusCode = 409;
}
export function assertSynRenewalProvider(provider: string) {
  if (!(SYN_RENEWABLE_PROVIDERS as readonly string[]).includes(provider))
    throw new RenewalPolicyError("该来源暂不支持由 Syn 续期，保持原托管");
}
export class RenewalOwnershipError extends RenewalPolicyError {
  constructor(message: string, readonly owner: RenewalOwner, readonly program: RenewalOwner,
    readonly provider: string, readonly accountId: string) { super(message); }
}
export function validateRefreshIdentity(source:unknown,handle:unknown) {
  const value=(handle && typeof handle==="object" ? handle:{} ) as Record<string,unknown>;
  if(typeof source!=="string" || !/^[a-z][a-z0-9-]{0,60}$/.test(source) ||
    [value.source,value.provider].some(v=>v!==undefined && v!==source) ||
    typeof value.accountId!=="string" || !/^[a-z0-9@._+ ·-]{1,240}$/i.test(value.accountId) || value.accountId.trim() !== value.accountId ||
    /^(?:unknown|null|undefined|none)$/i.test(value.accountId) ||
    redactSecrets(value.accountId)!==value.accountId)
    throw new RenewalOwnershipError("续期句柄缺少有效且一致的来源与账号","external","syn-gateway","unknown","unknown");
  return value.accountId;
}
export function assertProgramCanRenew(policy: RenewalOwnershipPolicy, program: RenewalOwner, provider: string, accountId: string) {
  const result = canProgramRenewAccount(policy, program, provider, accountId);
  if (!result.allowed) throw new RenewalOwnershipError(result.reason, result.owner, program, provider, accountId);
}

export function renewalOwnershipPath(dataDir: string) {
  return join(resolve(dataDir), "modules", "account-gateway", "renewal-ownership.json");
}
function checkLocation(dataDir: string, create: boolean) {
  const file = renewalOwnershipPath(dataDir);
  const dir = dirname(file);
  for (const path of [resolve(dataDir), dirname(dir), dir]) {
    if (create) fs.mkdirSync(path, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(path);
    if (!stat.isDirectory()) throw Error("续期归属目录无效或含符号链接");
  }
  if (create) fs.chmodSync(dir, 0o700);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error("续期归属文件必须为普通独立文件");
  return { file, exists: !!stat };
}
function status(policy: RenewalOwnershipPolicy | null, fileExists: boolean, errors: string[]) {
  const valid = !errors.length;
  const counts = { "syn-gateway": 0, magpie: 0, "claude-cli": 0, external: 0 };
  for (const entry of policy?.accounts ?? []) counts[entry.owner]++;
  return { policy, valid, errors, fileExists, summary: {
    valid, defaultOwner: policy?.defaultOwner ?? null, synOwnedCount: counts["syn-gateway"],
    magpieOwnedCount: counts.magpie, claudeCliCount: counts["claude-cli"], externalCount: counts.external,
    conflictCount: errors.length, errors,
  } };
}
export function readRenewalOwnershipStatus(dataDir: string) {
  try {
    const { file, exists } = checkLocation(dataDir, false);
    if (!exists) return status(defaultRenewalOwnershipPolicy(), false, []);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (!fs.fstatSync(fd).isFile()) throw Error();
      const policy = JSON.parse(fs.readFileSync(fd, "utf8"));
      const { ok, errors } = validateRenewalOwnershipPolicy(policy);
      return status(ok ? policy as RenewalOwnershipPolicy : null, true, errors);
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return status(defaultRenewalOwnershipPolicy(), false, []);
    return status(null, true, ["续期归属文件无法安全读取或 JSON 已损坏"]);
  }
}
function conflict(message: string): never {
  throw new RenewalPolicyError(message);
}
export function loadRenewalOwnershipPolicy(dataDir: string) {
  const result = readRenewalOwnershipStatus(dataDir);
  return result.policy ?? conflict(result.errors.join("；"));
}
function writePolicy(dataDir: string, update: () => RenewalOwnershipPolicy) {
  const { file } = checkLocation(dataDir, true);
  const lock = file + ".lock";
  try { fs.closeSync(fs.openSync(lock, "wx", 0o600)); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") conflict("续期归属文件已锁定");
    throw e;
  }
  try {
    const policy = update();
    const { ok, errors } = validateRenewalOwnershipPolicy(policy);
    if (!ok) conflict(errors.join("；"));
    const tmp = file + "." + randomUUID();
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      try { fs.writeFileSync(fd, JSON.stringify(policy, null, 2) + "\n"); }
      finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
    } finally { fs.rmSync(tmp, { force: true }); }
    return policy;
  } finally { fs.unlinkSync(lock); }
}
export function saveRenewalOwnershipPolicy(dataDir: string, policy: RenewalOwnershipPolicy) {
  const { ok, errors } = validateRenewalOwnershipPolicy(policy);
  if (!ok) conflict(errors.join("；"));
  return writePolicy(dataDir, () => policy);
}
export function setAccountRenewalOwner(dataDir: string, input: z.infer<typeof AccountOwnerInput>) {
  const fields = AccountOwnerInput.safeParse(input);
  if (!fields.success) conflict("账号归属字段无效，只允许非敏感元数据");
  if (isClaudeTeamProvider(fields.data.provider) && fields.data.owner !== "claude-cli") conflict(redline);
  if (fields.data.owner === "claude-cli" && !isClaudeTeamProvider(fields.data.provider)) conflict(claudeOwnerOnly);
  if (fields.data.owner === "syn-gateway") assertSynRenewalProvider(fields.data.provider);
  return writePolicy(dataDir, () => {
    const policy = loadRenewalOwnershipPolicy(dataDir);
    const updatedAt = new Date().toISOString();
    const entry = { ...fields.data, updatedAt };
    const key = identity(entry.provider, entry.accountId);
    const index = policy.accounts.findIndex(e => identity(e.provider, e.accountId) === key);
    if (index === -1) policy.accounts.push(entry);
    else policy.accounts[index] = entry;
    return { ...policy, updatedAt };
  });
}
export function setDefaultRenewalOwner(dataDir: string, defaultOwner: RenewalOwnershipPolicy["defaultOwner"]) {
  if (!DefaultOwner.safeParse(defaultOwner).success) conflict(defaultOwnerError);
  return writePolicy(dataDir, () => ({ ...loadRenewalOwnershipPolicy(dataDir), defaultOwner, updatedAt: new Date().toISOString() }));
}
