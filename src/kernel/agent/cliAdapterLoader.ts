import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { configRootDir, readCommittedUnifiedConfig } from "../../infra/config/unifiedConfigStore";
import { writePrivateAtomicSync } from "../../infra/gateway/credentialBundleOwner";
import { resolveCliAdaptersHotConfig } from "../../shared/contracts/unifiedConfig";
import { CliAdapterManifestSchema, CliAdapterVersionRefSchema, type CliAdapterModule, type CliAdapterVersionRef } from "../../shared/contracts/cliAdapter";
import { AcpModelDescriptor } from "../../shared/protocol/core";
import builtin from "./adapters/factoryDefaultAdapter";

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const methods = ["prepareAuth", "buildSpawnArgs", "parseCatalogAndEfforts", "probeCacheKeyParts"] as const;
const reject = (message: string): never => { throw Object.assign(Error(message), { statusCode: 403 }); };
const strings = z.array(z.string());
const env = z.record(z.string(), z.string());
const spawn = z.object({ args: z.array(z.string().min(1)).min(1), env: env.optional() });
const auth = z.object({ env, homeDir: z.string().optional(), authFingerprintPath: z.string().optional(), authMode: z.enum(["oauth","api-key"]).optional() });
const catalog = z.object({
  models: AcpModelDescriptor.extend({ name: z.string().min(1).optional() }).array().min(1),
  defaultModelId: z.string().min(1).optional(),
});

export const CliAdapterProviderSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/)
  .refine(id => !Object.hasOwn(Object.prototype, id) && !id.includes(".."), "非法 CLI 适配器标识");

function settings(dataDir: string, provider = "factory") {
  CliAdapterProviderSchema.parse(provider);
  const view = readCommittedUnifiedConfig(dataDir);
  const config = resolveCliAdaptersHotConfig(view.domains["runtime-and-automation"]);
  const root = configRootDir(dataDir);
  const dir = path.resolve(root, config.adaptersDir ?? "adapters");
  if (!dir.startsWith(root + path.sep) || path.dirname(dir) !== root || ["local","revisions","prompts"].includes(path.basename(dir))) {
    reject("适配器目录必须是统一配置下的独立子目录");
  }
  for (const folder of [path.resolve(dataDir), path.dirname(root), root, dir]) {
    if (fs.lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink()) reject("拒绝适配器目录软链");
  }
  const file = path.join(dir, "manifest.json");
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink !== 1 || st.size > 512000)) reject("适配器清单路径异常");
  const manifest = CliAdapterManifestSchema.parse(st ? JSON.parse(fs.readFileSync(file, "utf8")) : { updatedAt: new Date(0).toISOString() });
  const primary = config.primaryWriterMachineId ?? view.current?.primaryWriterMachineId ?? manifest.primaryWriterMachineId;
  if (manifest.primaryWriterMachineId && manifest.primaryWriterMachineId !== primary) reject("适配器清单主写机不匹配");
  return { dir, file, manifest, primary, configRev: view.current?.currentRev ?? 0, enabled: config.enabledProviders.includes(provider) };
}

export type AdapterWriter = { dataDir: string; machineId: string; primaryWriterMachineId: string };
export function assertAdapterWriter(opts: AdapterWriter, provider = "factory") {
  const state = settings(opts.dataDir, provider);
  if (!state.enabled || !opts.machineId || opts.machineId !== opts.primaryWriterMachineId ||
      (state.primary && state.primary !== opts.machineId)) reject("仅启用此 CLI 的主写机可修改适配器");
  return state;
}

const adapterName = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.mjs$/;
export function checkAdapterFile(dir: string, input: CliAdapterVersionRef) {
  const ref = CliAdapterVersionRefSchema.parse(input);
  if (!adapterName.test(ref.file)) reject("非法适配器文件名");
  const file = path.join(dir, ref.file);
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || st.size > 512000) reject("适配器文件异常");
  const bytes = fs.readFileSync(file);
  if (sha(bytes) !== ref.sha256.toLowerCase()) reject("适配器 SHA-256 不匹配");
  return { bytes, mtimeMs: st.mtimeMs };
}

function adapterRefs(manifest: z.infer<typeof CliAdapterManifestSchema>) {
  return Object.values(manifest.providers).flatMap(row => [row.active, row.lastGood])
    .filter((ref): ref is CliAdapterVersionRef => !!ref);
}

export function exportCliAdapterSyncBundle(dataDir: string) {
  try {
    const { dir, manifest } = settings(dataDir);
    const files: Record<string, string> = {};
    for (const ref of adapterRefs(manifest)) files[ref.file] = checkAdapterFile(dir, ref).bytes.toString("utf8");
    return Object.keys(files).length ? { manifest, files } : null;
  } catch (error) {
    console.warn("[CLI] 适配器导出失败，跳过同步", error);
    return null;
  }
}

const syncBundleSchema = z.object({
  manifest: CliAdapterManifestSchema, files: z.record(z.string().regex(adapterName), z.string()),
});
export function mirrorCliAdapterSyncBundle(dataDir: string, rawBundle: unknown) {
  const { manifest, files } = syncBundleSchema.parse(rawBundle);
  const { dir, file, primary } = settings(dataDir);
  const json = JSON.stringify(manifest, null, 2);
  if (Buffer.byteLength(json) > 512000 || (primary && manifest.primaryWriterMachineId && manifest.primaryWriterMachineId !== primary))
    reject("适配器清单大小或主写机异常");
  const refs = adapterRefs(manifest);
  const names = new Set(refs.map(ref => ref.file.toLowerCase()));
  if (!refs.length || names.size !== Object.keys(files).length) reject("适配器文件列表不匹配");
  const pending = new Map<string, string>();
  for (const ref of refs) {
    const content = files[ref.file];
    if (!adapterName.test(ref.file) || !content?.trim() || Buffer.byteLength(content) > 512000 || sha(content) !== ref.sha256.toLowerCase())
      reject("适配器文件名、内容或 SHA-256 异常");
    const target = path.join(dir, ref.file);
    const st = fs.lstatSync(target, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1)) reject("适配器文件路径异常");
    if (!st || st.size > 512000 || sha(fs.readFileSync(target)) !== ref.sha256.toLowerCase()) pending.set(target, content);
  }
  // Validate the complete bundle before publishing files, with the manifest last.
  for (const [target, content] of pending) writePrivateAtomicSync(target, content);
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== json) writePrivateAtomicSync(file, json);
}

export function cliAdapterStatus(dataDir: string, provider = "factory") {
  const { dir, manifest, enabled, primary } = settings(dataDir, provider);
  const valid = (ref?: CliAdapterVersionRef) => {
    if (!ref) return null;
    try { checkAdapterFile(dir, ref); return true; } catch { return false; }
  };
  const row = manifest.providers[provider];
  return { manifest, enabled, primaryWriterMachineId: primary, activeValid: valid(row?.active), lastGoodValid: valid(row?.lastGood) };
}

export function writeCliAdapter(opts: AdapterWriter, source: string, provider = "factory"): CliAdapterVersionRef {
  const { dir } = assertAdapterWriter(opts, provider);
  if (!source.trim() || Buffer.byteLength(source) > 512000) reject("适配器内容为空或过大");
  const sha256 = sha(source);
  const file = `${provider}-${sha256}.mjs`;
  writePrivateAtomicSync(path.join(dir, file), source);
  return { file, sha256, updatedAt: new Date().toISOString(), updatedByMachineId: opts.machineId };
}

export async function importCandidate(dir: string, ref: CliAdapterVersionRef, provider = "factory"): Promise<CliAdapterModule> {
  CliAdapterProviderSchema.parse(provider);
  const { bytes, mtimeMs } = checkAdapterFile(dir, ref);
  // Import exactly the bytes whose fingerprint was checked, never re-open the path for execution.
  const url = "data:text/javascript;base64," + bytes.toString("base64") + "#" + mtimeMs + "-" + ref.sha256;
  const ns = await import(/* @vite-ignore */ url);
  const mod = ns.default ?? ns;
  if (mod?.provider !== provider || methods.some(k => typeof mod[k] !== "function") ||
      Object.keys(mod).some(k => k !== "provider" && !methods.some(m => m === k))) reject(provider + " 适配器四函数契约不符");
  // Verification uses the same validators as normal traffic, but never masks faults with a fallback.
  return {
    provider,
    async prepareAuth(ctx) { return auth.parse(await mod.prepareAuth({ ...ctx })); },
    buildSpawnArgs(ctx) { return spawn.parse(mod.buildSpawnArgs(structuredClone(ctx))); },
    parseCatalogAndEfforts(raw, models) {
      const copy = structuredClone({ raw, models });
      return catalog.parse(mod.parseCatalogAndEfforts(copy.raw, copy.models));
    },
    probeCacheKeyParts(ctx) { return strings.parse(mod.probeCacheKeyParts(structuredClone(ctx))); },
  };
}

function guarded(mod: CliAdapterModule, fallback: CliAdapterModule): CliAdapterModule {
  let failed = false;
  const fail = (method: string) => {
    if (!failed) console.warn(mod.provider + " 适配器 " + method + " 运行异常，已回退到上一可用版本或内置实现");
    failed = true;
  };
  return {
    provider: mod.provider,
    async prepareAuth(ctx) {
      if (!failed) try { return await mod.prepareAuth(ctx); } catch { fail("prepareAuth"); }
      return fallback.prepareAuth(ctx);
    },
    buildSpawnArgs(ctx) {
      if (!failed) try { return mod.buildSpawnArgs(ctx); } catch { fail("buildSpawnArgs"); }
      return fallback.buildSpawnArgs(ctx);
    },
    parseCatalogAndEfforts(raw, models) {
      if (!failed) try { return mod.parseCatalogAndEfforts(raw, models); } catch { fail("parseCatalogAndEfforts"); }
      return fallback.parseCatalogAndEfforts(raw, models);
    },
    probeCacheKeyParts(ctx) {
      if (!failed) try { return mod.probeCacheKeyParts(ctx); } catch { fail("probeCacheKeyParts"); }
      return fallback.probeCacheKeyParts(ctx);
    },
  };
}

export async function loadCliAdapter(dataDir: string, provider = "factory", fallbackBuiltin?: CliAdapterModule) {
  CliAdapterProviderSchema.parse(provider);
  if (fallbackBuiltin && fallbackBuiltin.provider !== provider) reject("内置适配器与目标 CLI 不匹配");
  let adapter = fallbackBuiltin ?? (provider === "factory" ? builtin : undefined);
  let adapterSha = "builtin", configRev = 0;
  try {
    const state = settings(dataDir, provider);
    configRev = state.configRev;
    const row = state.enabled && state.manifest.providers[provider];
    if (row) for (const ref of [row.lastGood, row.active]) {
      if (!ref) continue;
      try {
        const candidate = await importCandidate(state.dir, ref, provider);
        adapter = adapter ? guarded(candidate, adapter) : candidate;
        adapterSha = ref.sha256;
      } catch {
        console.warn(provider, "适配器指纹、语法或契约校验失败", ref.file);
      }
    }
  } catch (error) {
    if (!adapter) throw error;
    console.warn(provider, "适配器配置或清单损坏，回退到内置实现");
  }
  if (!adapter) throw Error(provider + " 未启用或没有可用的 CLI 适配器");
  return { adapter, adapterSha, configRev };
}
