import { saveProviderSettings } from "../../store/apiKeyProviderClient";
import type { ApiKeyProviderPublic } from "../../../shared/contracts/apiKeyProviders";
import { GatewayRoutingResponse, type AcpEntryDescriptor } from "../../../shared/protocol";
import * as api from "../../store/workbenchStore";
import { withParts, type ManagedModel, type ModelPart } from "./managedModels";

export type Change = boolean | "reset";
export type ModelReceipt = {
  failed: ManagedModel[];
  routing?: GatewayRoutingResponse;
  provider?: ApiKeyProviderPublic;
  direct?: { id: string; overrides: Record<string, boolean>; entry?: AcpEntryDescriptor };
  warning?: string;
};

export function groupChanges(rows: ManagedModel[]) {
  const groups = new Map<string, ManagedModel[]>();
  for (const row of rows) {
    if (!groups.has(row.sourceKey)) groups.set(row.sourceKey, []);
    groups.get(row.sourceKey)!.push(row);
  }
  return [...groups.values()];
}

export function affectedSettings(rows: ManagedModel[]) {
  return rows.reduce((sum, m) => sum + m.parts.length, 0);
}

export function summarizeTargets(rows: ManagedModel[]) {
  return groupChanges(rows).map(group => {
    const row = group[0];
    const sources = row.isGateway ? [...new Set(group.flatMap(r => r.parts.map(p => p.label)))].join("、") : "";
    const scope = row.entryId ? "全部账号" : sources || "此 API Key";
    return `${row.sourceLabel}（${scope}）${affectedSettings(group)} 项`;
  }).join("，");
}

// One request per original owner. A partial response is applied as returned.
// Only exact IDs whose saved state failed verification can be retried.
export async function saveModelGroup(
  nodeId: string, rows: ManagedModel[], change: Change,
  routing: GatewayRoutingResponse | undefined, providers: ApiKeyProviderPublic[],
): Promise<ModelReceipt> {
  const first = rows[0];
  const parts = rows.flatMap(row => row.parts);
  const ids = [...new Set(parts.map(p => p.id))];
  function unverified(check: (part: ModelPart) => boolean) {
    return rows.map(row => withParts(row, row.parts.filter(check))).filter(row => row.parts.length);
  }
  if (first.entryId) {
    const entryId = first.entryId;
    const body = change === "reset" ? { entryId, resetModelIds: ids }
      : { entryId, updates: ids.map(modelId => ({ modelId, enabled: change })) };
    const res = await api.invokeCapability(nodeId, "entry_model_visibility_update", body);
    const saved = res.result as { ok?: boolean; entryId?: string; overrides?: Record<string, boolean>; entry?: AcpEntryDescriptor } | undefined;
    if (!saved?.overrides || saved.ok === false || (saved.entryId && saved.entryId !== entryId) || (saved.entry && saved.entry.id !== entryId))
      throw new api.WorkbenchInputError("没有收到当前入口的保存结果");
    const { overrides, entry } = saved;
    return {
      direct: { id: entryId, overrides, entry },
      failed: unverified(p => change === "reset" ? Object.hasOwn(overrides, p.id) : overrides[p.id] !== change),
    };
  }
  if (change === "reset") throw new api.WorkbenchInputError("恢复精选只适用于直连入口");
  if (first.providerId) {
    const p = providers.find(item => item.providerId === first.providerId && item.enabled);
    if (!p || !ids.every(id => p.models.some(m => m.id === id)))
      throw new api.WorkbenchInputError("渠道或型号已变化，请刷新目录");
    const set = new Set(ids);
    const models = p.models.map(m => set.has(m.id) ? { ...m, enabled: change, userToggled: true } : m);
    const provider = await saveProviderSettings(nodeId, p, { models });
    return { provider, failed: unverified(part => !provider.models.some(m => m.id === part.id && m.enabled === change)) };
  }
  if (!routing?.canChange) throw new api.WorkbenchInputError("当前聚合渠道只读");
  const revisions = new Map(routing.lenny.sources.map(s => [s.id, s.revision]));
  const sources = new Map<string, { source: string; revision: string; changes: { id: string; enabled: boolean }[] }>();
  for (const { source, id } of parts) {
    if (!source || !revisions.has(source)) throw new api.WorkbenchInputError("供应来源已变化，请刷新目录");
    const item = sources.get(source) ?? { source, revision: revisions.get(source)!, changes: [] };
    if (!item.changes.some(c => c.id === id)) item.changes.push({ id, enabled: change });
    sources.set(source, item);
  }
  if (!sources.size) throw new api.WorkbenchInputError("当前模型没有可调整的来源");
  const raw = await api.updateGatewayModels(nodeId, { sources: [...sources.values()] });
  const receipt = GatewayRoutingResponse.safeParse(raw);
  if (!receipt.success || receipt.data.machine.machineId !== routing.machine.machineId)
    throw new api.WorkbenchInputError("没有收到当前机器的聚合渠道保存结果");
  const result = receipt.data;
  return {
    routing: result, warning: result.warning,
    failed: unverified(part => !result.models.some(m => m.id === part.id &&
      m.offers.some(o => o.source === part.source && o.enabled === change))),
  };
}
