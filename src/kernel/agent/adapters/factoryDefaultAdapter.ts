import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writePrivateAtomicSync } from "../../../infra/gateway/credentialBundleOwner";
import { sealGcm, unsealGcm } from "../../../infra/secretBox";
import type { CliAdapterModule, CliAdapterCatalogModel } from "../../../shared/contracts/cliAdapter";

type Row = Record<string, any>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(v => v && typeof v === "object") : [];
const levels = (values: unknown): string[] => Array.isArray(values)
  ? [...new Set(values.filter((v): v is string => typeof v === "string" && !!v.trim()))] : [];

export function readFactoryAccess(homeDir: string) {
  const dir = path.join(homeDir, ".factory");
  if (!fs.lstatSync(dir).isDirectory()) throw Error("Factory 隔离目录无效");
  const read = (name: string) => {
    const file = path.join(dir, name);
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.nlink !== 1 || st.size > 512000) throw Error("Factory 凭据文件无效");
    return fs.readFileSync(file, "utf8").trim();
  };
  const key = Buffer.from(read("auth.v2.key"), "base64");
  const [nonce, tag, data] = read("auth.v2.file").split(":");
  const payload = JSON.parse(unsealGcm(key, { nonce, tag, data }, undefined, 16).toString("utf8"));
  if (typeof payload.access_token !== "string" || !payload.access_token) throw Error("缺少 Factory 短期凭据");
  return { accessToken: payload.access_token as string, organizationId: payload.active_organization_id ?? payload.organization_id };
}

export const factoryDefaultAdapter: CliAdapterModule = {
  provider: "factory",
  prepareAuth({ homeDir, accessToken, organizationId, apiKey, authMode }) {
    const env = { HOME: homeDir, USERPROFILE: homeDir, FACTORY_DISABLE_KEYRING: "1", FACTORY_API_KEY: apiKey ?? "" };
    if (apiKey || authMode === "api-key") return { env, homeDir, authMode: "api-key" };
    const dir = path.join(homeDir, ".factory");
    const authFingerprintPath = path.join(dir, "auth.v2.file");
    // Gateway-prepared homes already contain this pair. Only provision a new pair in a fresh verification HOME.
    if (accessToken && !fs.existsSync(authFingerprintPath)) {
      if (fs.lstatSync(homeDir, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error("拒绝软链 HOME");
      fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error("拒绝软链 Factory 目录");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const key = randomBytes(32);
      const payload = JSON.stringify({ access_token: accessToken,
        ...(organizationId ? { active_organization_id: organizationId, organization_id: organizationId } : {}) });
      const box = sealGcm(key, payload, undefined, 16);
      writePrivateAtomicSync(path.join(dir, "auth.v2.key"), key.toString("base64"));
      writePrivateAtomicSync(authFingerprintPath, [box.nonceB64, box.tagB64, box.dataB64].join(":"));
    }
    // droid 1.42 rejects access-only JSON in its interactive login schema. Its ACP
    // environment accepts the same short-lived bearer without transferring renewal.
    env.FACTORY_API_KEY = readFactoryAccess(homeDir).accessToken;
    if (accessToken && env.FACTORY_API_KEY !== accessToken) throw Error("隔离凭据已变化，请重新连接");
    return { env, homeDir, authFingerprintPath, authMode: "oauth" };
  },
  buildSpawnArgs({ args }) {
    const safe = args?.length ? [...args] : ["acp"];
    for (const flag of ["--no-telemetry", "--no-cloud-sync"]) {
      if (safe.includes("acp") && !safe.includes(flag)) safe.push(flag);
    }
    return { args: safe, env: { FACTORY_DISABLE_KEYRING: "1" } };
  },
  parseCatalogAndEfforts(raw, rawModels) {
    const session = (raw ?? {}) as Row;
    const catalog = (rawModels ?? session.models ?? {}) as Row;
    const options = rows(session.configOptions);
    const selector = options.find(o => o.id === "model" || o.category === "model");
    const effort = options.find(o => o.id === "reasoning_effort") ?? options.find(o => o.category === "thought_level");
    const observed = levels(rows(effort?.options).map(o => o.value));
    const defaultModelId = catalog.currentModelId ?? session.models?.currentModelId ?? session.currentModelId ?? selector?.currentValue;
    const models = new Map<string, CliAdapterCatalogModel>();
    const choices = rows(selector?.options).flatMap(c => Array.isArray(c.options) ? rows(c.options) : [c]);
    for (const row of [...rows(catalog.availableModels ?? catalog), ...choices]) {
      const modelId = row.modelId ?? row.value;
      if (typeof modelId !== "string" || !modelId.trim() || models.has(modelId)) continue;
      const meta = row._meta?.factory;
      const advertised = levels(meta?.supportedReasoningEfforts ?? row.efforts);
      const current = modelId === defaultModelId;
      const efforts = current && observed.length ? observed : advertised;
      const preferred = [meta?.defaultReasoningEffort, row.defaultEffort, current && effort?.currentValue]
        .find(v => efforts.includes(v));
      models.set(modelId, {
        modelId, name: row.name || modelId,
        ...(row.group ? { group: row.group } : {}),
        ...(row.vendor ? { vendor: row.vendor } : {}),
        ...(row.familyId ? { familyId: row.familyId } : {}),
        ...(row.familyName ? { familyName: row.familyName } : {}),
        ...(row.description ? { description: row.description } : {}),
        ...(typeof row.supportsImages === "boolean" ? { supportsImages: row.supportsImages } : {}),
        ...(efforts.length ? { efforts, defaultEffort: preferred ?? efforts[0] } : {}),
      });
    }
    return { models: [...models.values()], defaultModelId };
  },
  probeCacheKeyParts({ cliVersion, adapterSha, configRev, accountScope }) {
    return [cliVersion ?? "", adapterSha ?? "builtin", String(configRev ?? 0), accountScope ?? "local"];
  },
};
export default factoryDefaultAdapter;
