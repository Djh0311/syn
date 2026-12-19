import { parseOpenCodeAccounts } from "./officialAccountCli";
import { getCliAuthExpiredSignals, type ExecFileLike } from "./cliAuthWatch";
export type { ExecFileLike };
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { createModuleStorage, withModuleFileLock } from "../../infra/gateway/moduleStorage";
import { parseApiKeyModelId } from "../../shared/contracts/apiKeyProviders";
import type { OfficialAccountAuthStatus } from "../../shared/contracts/officialAccounts";
import { curateLiveModels, inferLiveModelVendor, isLiveFreeModel } from "../../shared/liveModelCurator";
import type { AcpEntryDescriptor, AcpModelDescriptor } from "../../shared/protocol";
import { redactSecrets } from "../../shared/redaction";
import { detectOpenCodeBinary, type Entry } from "../acpEntries";
import type { CapabilityDefinition } from "../capabilityRegistry";
import type { EventBus } from "../eventBus";

const execFileAsync = promisify(execFile);
export const OPENCODE_INSTALL_COMMAND = "curl -fsSL https://opencode.ai/install | bash";
export const OPENCODE_LOGIN_COMMAND = "opencode auth login";
const VISIBILITY_FILE = "model-visibility.json";
const MAX_VISIBILITY_BYTES = 512 * 1024;

export interface OpenCodeAuthProviderStatus {
  name: string;
  kind: string;
  status: string;
  authStatus?: OfficialAccountAuthStatus;
  statusMessage?: string;
}
export interface OpenCodeAuthStatusSnapshot {
  installed: boolean;
  binaryPath: string | null;
  version: string | null;
  providers: OpenCodeAuthProviderStatus[];
  authState: "ready" | "expired" | "logged_out" | "not_installed";
  authStatus?: OfficialAccountAuthStatus;
  statusMessage?: string;
  message: string;
  installCommand: string;
  loginCommand: string;
}

const VisibilityFileSchema = z.object({
  version: z.literal(1).default(1),
  entries: z.record(z.string(), z.object({ overrides: z.record(z.string(), z.boolean()).default({}) })).default({}),
});
type VisibilityFile = z.infer<typeof VisibilityFileSchema>;
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const baseCommands = { installCommand: OPENCODE_INSTALL_COMMAND, loginCommand: OPENCODE_LOGIN_COMMAND };

export function parseOpenCodeAuthListOutput(raw: string): OpenCodeAuthProviderStatus[] {
  const providers: OpenCodeAuthProviderStatus[] = [];
  for (const line of stripAnsi(raw).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^[-=─┌┐└┘│]+$/.test(trimmed)) continue;
    if (/^(?:provider|name|供应商)\s+(?:type|kind|method|方式)\s+(?:status|state|状态)/i.test(trimmed)) continue;
    const cols = trimmed.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
    if (cols.length >= 2) {
      providers.push({ name: cols[0], kind: cols.length >= 3 ? cols[1] : "API key", status: cols.length >= 3 ? cols.slice(2).join(" ") : cols[1] });
    }
  }
  return providers;
}

export async function probeOpenCodeAuthStatus(opts?: {
  bin?: string; env?: NodeJS.ProcessEnv; homeDir?: string; dataDir?: string; timeoutMs?: number; execFileImpl?: ExecFileLike;
}): Promise<OpenCodeAuthStatusSnapshot> {
  const env = opts?.env ?? process.env;
  const binaryPath = opts?.bin?.trim() || detectOpenCodeBinary(env, opts?.homeDir);
  if (!binaryPath) {
    return {
      installed: false, binaryPath: null, version: null, providers: [], authState: "not_installed", authStatus: "unknown",
      message: "本机未检测到 opencode 命令，可先安装 OpenCode CLI（不影响其他入口使用）", ...baseCommands,
    };
  }
  const runExec: ExecFileLike = opts?.execFileImpl ?? ((file, args, options) => execFileAsync(file, [...args], options));
  const timeout = opts?.timeoutMs ?? 4000;
  let version: string | null = null;
  let providers: OpenCodeAuthProviderStatus[] = [];
  try {
    const [verRes, authRes] = await Promise.all([
      runExec(binaryPath, ["--version"], { env, timeout, maxBuffer: 256 * 1024, windowsHide: true }),
      runExec(binaryPath, ["auth", "list", "--format", "json"], { env, timeout, maxBuffer: 256 * 1024, windowsHide: true })
        .catch(() => runExec(binaryPath, ["auth", "list"], { env, timeout, maxBuffer: 256 * 1024, windowsHide: true })),
    ]);
    version = stripAnsi(`${verRes.stdout}\n${verRes.stderr}`).match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/)?.[1] ?? null;
    providers = authRes.stdout.trim().startsWith("[")
      ? parseOpenCodeAccounts(authRes.stdout).map(({ item }) => ({
          name: item.provider,
          kind: item.detail,
          status: item.authStatus === "expired" ? "待重登" : item.active ? "当前（已保存）" : "已保存",
          authStatus: item.authStatus ?? "stored",
          ...(item.statusMessage ? { statusMessage: item.statusMessage } : {}),
        }))
      : parseOpenCodeAuthListOutput(`${authRes.stdout}\n${authRes.stderr}`).map((row) => ({
          ...row,
          authStatus: /expired|revoked|unauthorized|invalid_grant/i.test(row.status) ? "expired" : "stored",
        }));
  } catch (err) {
    const safe = redactSecrets(err instanceof Error ? err.message : String(err ?? "探测失败")).slice(0, 200);
    return {
      installed: true, binaryPath, version, providers: [], authState: "logged_out", authStatus: "unknown",
      message: `未获取到外部供应商凭证（仍可直接使用 OpenCode 内置免费模型）：${safe}`, ...baseCommands,
    };
  }
  const effectiveDataDir = opts?.dataDir ?? opts?.env?.SYN_V2_DATA_DIR;
  const expiredSignals = effectiveDataDir
    ? getCliAuthExpiredSignals("opencode", { dataDir: effectiveDataDir })
    : !opts?.execFileImpl
      ? getCliAuthExpiredSignals("opencode")
      : [];
  const expiredDetails: string[] = [];
  if (expiredSignals.length > 0 && providers.length > 0) {
    providers = providers.map((p) => {
      const pLower = p.name.toLowerCase();
      const matched = expiredSignals.find((sig) => {
        if (sig.provider) return sig.provider.toLowerCase() === pLower;
        const detailLower = sig.detail.toLowerCase();
        if (detailLower.includes(pLower)) return true;
        const anyExplicitMatch = providers.some((other) => detailLower.includes(other.name.toLowerCase()));
        if (anyExplicitMatch) return false;
        return /oauth/i.test(p.kind) || providers.length === 1;
      });
      if (!matched) return p;
      expiredDetails.push(matched.detail);
      return { ...p, status: "待重登", authStatus: "expired", statusMessage: matched.detail };
    });
  }
  const combinedExpiredDetail =
    [...new Set([...expiredDetails, ...expiredSignals.map((s) => s.detail)])].filter(Boolean).join("；") || undefined;
  const anyExpired = Boolean(expiredSignals.length > 0 && providers.length > 0) || providers.some((p) => p.authStatus === "expired");
  const allVerified = providers.length > 0 && !anyExpired && providers.every((p) => p.authStatus === "active_verified");
  const authState: OpenCodeAuthStatusSnapshot["authState"] =
    providers.length === 0 ? "logged_out" : anyExpired ? "expired" : "ready";
  const authStatus: OfficialAccountAuthStatus =
    providers.length === 0 ? "unknown" : anyExpired ? "expired" : allVerified ? "active_verified" : "stored";
  const statusMessage =
    authStatus === "expired"
      ? combinedExpiredDetail || "外部供应商 OAuth 凭证已失效，请重新登录"
      : authStatus === "active_verified"
        ? "外部凭证已验证可用"
        : authStatus === "stored"
          ? "已保存外部凭证（opencode auth list 仅证明已存盘，未验活）"
          : "未登录外部供应商";
  const message =
    authState === "expired"
      ? statusMessage
      : authState === "ready"
        ? `已保存 ${providers.length} 个外部凭证（${providers.map((p) => p.name).join("、")}，未验活）`
        : "未登录外部供应商（仍可直接使用 OpenCode 内置免费模型）";
  return { installed: true, binaryPath, version, providers, authState, authStatus, statusMessage, message, ...baseCommands };
}

export function applyEntryModelVisibility(
  dir: string, entryId: string, models: readonly AcpModelDescriptor[], opts?: { resetToDefault?: boolean },
): AcpModelDescriptor[] {
  if (!models.length) return [];
  const file = readEntryModelVisibilityMap(dir);
  const overrides = opts?.resetToDefault ? {} : (file.entries[entryId]?.overrides ?? {});
  const isApiKeyRow = (m: AcpModelDescriptor) =>
    entryId === "lenny" && (m.isApiKeyModel === true || parseApiKeyModelId(m.modelId) !== null);
  const curatableIndices: number[] = [];
  const curatableInputs: Array<{
    id: string; displayName?: string; vendor?: string; enabled?: boolean; userToggled?: boolean; isFree?: boolean;
  }> = [];
  models.forEach((m, idx) => {
    if (isApiKeyRow(m)) return;
    curatableIndices.push(idx);
    curatableInputs.push({
      id: m.modelId,
      displayName: m.name,
      vendor: m.vendor ?? m.group,
      enabled: m.enabled,
      userToggled: false,
      isFree: m.isFree,
    });
  });
  const curated = curatableInputs.length ? curateLiveModels(curatableInputs, overrides) : [];
  const hasCuratableBaseline = curated.some((r) => r.defaultEnabled);
  const curatedByIdx = new Map<number, (typeof curated)[number]>();
  curatableIndices.forEach((origIdx, i) => curatedByIdx.set(origIdx, curated[i]));

  return models.map((m, idx) => {
    const row = curatedByIdx.get(idx);
    if (row) {
      if (!hasCuratableBaseline) {
        if (Object.hasOwn(overrides, m.modelId)) {
          return { ...m, vendor: row.vendor, isFree: row.isFree, enabled: overrides[m.modelId], userToggled: true };
        }
        if (opts?.resetToDefault || m.userToggled) {
          const { userToggled: _prevUt, ...rest } = m;
          return { ...rest, enabled: true };
        }
        return m;
      }
      const { userToggled: _prevUt, ...rest } = m;
      return {
        ...rest,
        vendor: row.vendor,
        isFree: row.isFree,
        enabled: row.enabled,
        ...(row.userToggled ? { userToggled: true } : {}),
      };
    }
    const vendor = inferLiveModelVendor({ id: m.modelId, displayName: m.name, vendor: m.vendor ?? m.group });
    const isFree = m.isFree ?? isLiveFreeModel({ id: m.modelId, displayName: m.name });
    if (Object.hasOwn(overrides, m.modelId)) {
      return { ...m, vendor, isFree, enabled: overrides[m.modelId], userToggled: true };
    }
    const { userToggled: _ut, ...rest } = m;
    return { ...rest, vendor, isFree, enabled: opts?.resetToDefault ? true : m.enabled !== false };
  });
}

export async function probeOpenCodeModelsQuick(opts: {
  dir: string; bin?: string; env?: NodeJS.ProcessEnv; homeDir?: string; timeoutMs?: number; execFileImpl?: ExecFileLike;
}): Promise<AcpModelDescriptor[]> {
  const env = opts.env ?? process.env;
  const binaryPath = opts.bin?.trim() || detectOpenCodeBinary(env, opts.homeDir);
  if (!binaryPath) return [];
  const runExec: ExecFileLike = opts.execFileImpl ?? ((file, args, options) => execFileAsync(file, [...args], options));
  const { stdout } = await runExec(binaryPath, ["models"], { env, timeout: opts.timeoutMs ?? 3000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
  const seen = new Set<string>();
  const rawModels: AcpModelDescriptor[] = [];
  for (const line of stripAnsi(stdout).split(/\r?\n/)) {
    const id = line.trim();
    if (!id || !id.includes("/") || /\s/.test(id) || seen.has(id)) continue;
    seen.add(id);
    rawModels.push({ modelId: id, name: id.split("/").slice(-1)[0] ?? id, capabilitySource: "static_seed" });
  }
  return applyEntryModelVisibility(opts.dir, "opencode", rawModels);
}

export function readEntryModelVisibilityMap(dir: string): VisibilityFile {
  const storage = createModuleStorage(dir, "entries");
  try {
    return storage.readJson(VISIBILITY_FILE, VisibilityFileSchema) ?? { version: 1, entries: {} };
  } catch (err) {
    console.warn("[opencodeAuth] 读取 model-visibility.json 失败:", err);
    return { version: 1, entries: {} };
  }
}

const VisibilityUpdate = z.object({
  entryId: z.string().min(1),
  updates: z.array(z.object({ modelId: z.string().min(1), enabled: z.boolean() })).optional(),
  resetToDefault: z.boolean().optional(),
  // A filtered reset must never be interpreted as a whole-entry reset by an older kernel.
  resetModelIds: z.array(z.string().min(1)).min(1).optional(),
});

export function updateEntryModelVisibility(
  dir: string,
  input: z.infer<typeof VisibilityUpdate>,
): { entryId: string; overrides: Record<string, boolean>; entries: VisibilityFile["entries"] } {
  const storage = createModuleStorage(dir, "entries");
  storage.ensure();
  return withModuleFileLock(storage, VISIBILITY_FILE, () => {
    // Only a missing file is an empty file. Never overwrite a failed or corrupt read.
    const current = storage.readJson(VISIBILITY_FILE, VisibilityFileSchema);
    if (input.resetToDefault && input.resetModelIds) throw new Error("请指定一个恢复范围");
    const nextEntries: VisibilityFile["entries"] = { ...current?.entries };
    if (input.resetToDefault) delete nextEntries[input.entryId];
    else {
      const nextOverrides = { ...(nextEntries[input.entryId]?.overrides ?? {}) };
      for (const id of input.resetModelIds ?? []) delete nextOverrides[id];
      for (const u of input.updates ?? []) nextOverrides[u.modelId] = u.enabled;
      if (Object.keys(nextOverrides).length) nextEntries[input.entryId] = { overrides: nextOverrides };
      else delete nextEntries[input.entryId];
    }
    const payload: VisibilityFile = { version: 1, entries: nextEntries };
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_VISIBILITY_BYTES) {
      throw new Error("模型开关设置超过 512 KB，本次未保存，已保留原设置");
    }
    storage.writeJson(VISIBILITY_FILE, payload);
    return { entryId: input.entryId, overrides: payload.entries[input.entryId]?.overrides ?? {}, entries: payload.entries };
  });
}

export function registerOpenCodeAuthCapabilities(deps: {
  definitions: CapabilityDefinition[]; dir: string; getCatalog?: () => Map<string, Entry>; describeEntry?: (entry: Entry) => AcpEntryDescriptor; bus?: EventBus;
}): void {
  const { definitions, dir, getCatalog, describeEntry, bus } = deps;
  definitions.push(
    {
      id: "opencode_auth_status", moduleId: "gateway", title: "查询 OpenCode 凭证与安装状态",
      description: "检查本机 opencode CLI 安装路径、版本及外部供应商凭证状态", inputSchema: z.object({}), mutating: false, permission: "normal",
      handler: () => probeOpenCodeAuthStatus({ dataDir: dir }),
    },
    {
      id: "entry_model_visibility_get", moduleId: "gateway", title: "读取入口模型显隐覆写",
      description: "读取指定或全部直连入口模型的用户显式开关覆写", inputSchema: z.object({ entryId: z.string().min(1).optional() }), mutating: false, permission: "normal",
      handler: (input) => {
        const entryId = (input as { entryId?: string }).entryId;
        const map = createModuleStorage(dir, "entries").readJson(VISIBILITY_FILE, VisibilityFileSchema)?.entries ?? {};
        return { entries: entryId ? { [entryId]: map[entryId] ?? { overrides: {} } } : map };
      },
    },
    {
      id: "entry_model_visibility_update", moduleId: "gateway", title: "更新入口模型显隐覆写",
      description: "保存或重置直连入口模型开关并广播刷新模型目录",
      inputSchema: VisibilityUpdate,
      mutating: true, permission: "normal",
      handler: (rawInput) => {
        const input = rawInput as z.infer<typeof VisibilityUpdate>;
        const res = updateEntryModelVisibility(dir, input);
        const catalog = getCatalog?.(), target = catalog?.get(input.entryId);
        let updatedEntry: AcpEntryDescriptor | undefined;
        if (target && describeEntry) {
          target.models = applyEntryModelVisibility(dir, input.entryId, target.models, { resetToDefault: input.resetToDefault });
          updatedEntry = describeEntry(target);
          if (bus && catalog) {
            bus.emit({
              type: "entries-updated",
              entries: Array.from(catalog.values(), (e) =>
                describeEntry({ ...e, models: applyEntryModelVisibility(dir, e.id, e.models) }),
              ),
            });
          }
        }
        return { ok: true, entryId: res.entryId, overrides: res.overrides, ...(updatedEntry ? { entry: updatedEntry } : {}) };
      },
    },
  );
}
