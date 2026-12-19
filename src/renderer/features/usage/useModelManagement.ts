import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { ApiKeyProviderFetchModelsResult, ApiKeyProviderListResponse, ApiKeyProviderPublic } from "../../../shared/contracts/apiKeyProviders";
import type { AcpEntryDescriptor, GatewayRoutingResponse } from "../../../shared/protocol";
import * as api from "../../store/workbenchStore";
import { isResourceFresh, readResource, useModuleInvalidation, writeResource } from "../../store/resourceStore";
import { saveProviderSettings } from "../../store/apiKeyProviderClient";
import { affectedSettings, groupChanges, saveModelGroup, type Change } from "./modelChanges";
import type { ManagedModel } from "./managedModels";

const EMPTY_ENTRIES: AcpEntryDescriptor[] = [];
type Failure = { rows: ManagedModel[]; change: Change; message: string; scope: string };

export function useModelManagement(nodeId: string, refreshKey: number, scope: string, includeProviders: boolean) {
  const machine = api.useWorkbench(s => s.nodes[nodeId]?.config.label) || nodeId;
  const generation = api.useWorkbench(s => s.nodes[nodeId]?.connectionGeneration);
  const epoch = api.useWorkbench(s => s.nodes[nodeId]?.snapshot?.epoch);
  const [failure, setFailure] = useState<Failure>();
  const [visibilityError, setVisibilityError] = useState("");
  const [visibilityLoading, setVisibilityLoading] = useState(false);
  const mounted = useRef(true);
  const providerSeq = useRef(0);
  const visibilitySeq = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const revision = api.useWorkbench((s) => s.gatewayRevision);
  const online = api.useWorkbench((s) => {
    const n = s.nodes[nodeId];
    return n?.status === "online";
  });

  const routingInvalidation = useModuleInvalidation(nodeId, "routing");
  const routingRev = `${revision}#${routingInvalidation}`;
  const [routingData, setRoutingData] = useState<GatewayRoutingResponse | undefined>(
    () => readResource<GatewayRoutingResponse>(nodeId, "routing", routingRev)?.data,
  );
  const [routingError, setRoutingError] = useState("");
  const routingGen = useRef(0);
  const routingAbortRef = useRef<AbortController | null>(null);

  const snapshotEntries = api.useWorkbench((s) => s.nodes[nodeId]?.snapshot?.entries) ?? EMPTY_ENTRIES;
  const [entryOverrides, setEntryOverrides] = useState<Record<string, Record<string, boolean>>>({});
  const [providers, setProviders] = useState<ApiKeyProviderPublic[]>([]);
  const [providersLoading, setProvidersLoading] = useState(false);
  const [providersError, setProvidersError] = useState("");
  const [mutating, setMutating] = useState(false);
  const [syncingCatalog, setSyncingCatalog] = useState(false);
  const mutationLock = useRef(false);

  const loadRouting = useCallback(async () => {
    if (!nodeId || !online) return;
    routingAbortRef.current?.abort();
    const controller = new AbortController();
    routingAbortRef.current = controller;
    const seq = ++routingGen.current;
    setRoutingError("");
    try {
      const r = await api.loadGatewayRouting(nodeId, controller.signal);
      if (seq === routingGen.current && !controller.signal.aborted) { setRoutingData(r); writeResource(nodeId, "routing", routingRev, r); }
    } catch (e) { if (seq === routingGen.current && !controller.signal.aborted) setRoutingError(api.errorLabel(e)); }
  }, [nodeId, online, routingRev]);

  const loadProviders = useCallback(async () => {
    if (!includeProviders || !nodeId || !online) return;
    const seq = ++providerSeq.current;
    setProvidersLoading(true);
    setProvidersError("");
    try {
      const data = (await api.invokeCapability(nodeId, "gateway_apikey_providers_list", {})).result as (ApiKeyProviderListResponse & { error?: string; unavailable?: boolean }) | undefined;
      if (seq !== providerSeq.current) return;
      if (data?.error || data?.unavailable || !Array.isArray(data?.providers)) {
        setProvidersError(data?.error || "暂时无法读取 API Key 渠道");
        return false;
      }
      setProviders(data.providers);
      return true;
    } catch (err) { if (seq === providerSeq.current) setProvidersError(api.errorLabel(err)); }
    finally { if (seq === providerSeq.current) setProvidersLoading(false); }
  }, [includeProviders, nodeId, online]);

  const loadEntryVisibility = useCallback(async () => {
    if (!nodeId || !online) return;
    const seq = ++visibilitySeq.current;
    setVisibilityError("");
    setVisibilityLoading(true);
    try {
      const res = await api.invokeCapability(nodeId, "entry_model_visibility_get", {});
      const raw = (res.result as { entries?: Record<string, { overrides?: Record<string, boolean> }> } | undefined)?.entries;
      if (seq !== visibilitySeq.current) return;
      if (!raw) {
        setVisibilityError("当前机器没有返回开关设置，暂时显示目录状态");
        return;
      }
      const next: Record<string, Record<string, boolean>> = {};
      for (const [eid, val] of Object.entries(raw)) if (val?.overrides) next[eid] = val.overrides;
      setEntryOverrides(next);
      return true;
    } catch (error) {
      if (seq === visibilitySeq.current) setVisibilityError(api.errorLabel(error));
    } finally {
      if (seq === visibilitySeq.current) setVisibilityLoading(false);
    }
  }, [nodeId, online]);

  useEffect(() => {
    if (!nodeId || !online) { setProvidersLoading(false); setVisibilityLoading(false); return; }
    const cached = readResource<GatewayRoutingResponse>(nodeId, "routing", routingRev);
    if (cached && isResourceFresh(cached, 30_000) && !refreshKey) { setRoutingError(""); setRoutingData(cached.data); }
    else {
      if (cached) setRoutingData(cached.data);
      void loadRouting();
    }
    void loadProviders();
    void loadEntryVisibility();
    return () => { providerSeq.current++; visibilitySeq.current++; routingGen.current++; routingAbortRef.current?.abort(); };
  }, [nodeId, online, routingRev, refreshKey, loadRouting, loadProviders, loadEntryVisibility]);

  const enabledProviders = useMemo(() => providers.filter((p) => p.enabled), [providers]);

  const currentScope = useRef(scope);
  currentScope.current = scope;

  function currentTarget() {
    const node = api.useWorkbench.getState().nodes[nodeId];
    return mounted.current && node?.status === "online" && node.connectionGeneration === generation && node.snapshot?.epoch === epoch;
  }

  function blocked(row: ManagedModel) {
    return !online || mutating || syncingCatalog || !row.parts.length ||
      (row.isGateway && (!routingData?.canChange || !!routingError)) ||
      (!!row.entryId && (visibilityLoading || !!visibilityError)) ||
      (!!row.providerId && (providersLoading || !!providersError));
  }

  async function save(rows: ManagedModel[], change: Change, message?: string) {
    if (!currentTarget() || currentScope.current !== scope || !rows.length || mutationLock.current) return;
    if (rows.some(blocked)) {
      toast.warning("部分来源暂不可修改，请核对筛选范围");
      return;
    }
    mutationLock.current = true;
    setMutating(true);
    setFailure(undefined);
    const groups = groupChanges(rows);
    const failed: ManagedModel[] = [];
    const errors = new Set<string>();
    const warnings = new Set<string>();
    try {
      const results = await Promise.allSettled(groups.map(group =>
        saveModelGroup(nodeId, group, change, routingData, providers)));
      if (!currentTarget()) return;
      for (const [index, result] of results.entries()) {
        if (result.status === "rejected") {
          failed.push(...groups[index]);
          errors.add(api.errorLabel(result.reason));
          continue;
        }
        const { direct, provider, routing, warning } = result.value;
        failed.push(...result.value.failed);
        if (warning) warnings.add(warning);
        if (direct) {
          visibilitySeq.current++;
          setVisibilityLoading(false);
          setVisibilityError("");
          setEntryOverrides(prev => ({ ...prev, [direct.id]: direct.overrides }));
          if (direct.entry) {
            const entries = api.useWorkbench.getState().nodes[nodeId]?.snapshot?.entries ?? [];
            api.applyWorkbenchEvent(nodeId, {
              type: "entries-updated", entries: entries.map(e => e.id === direct.id ? direct.entry! : e),
            });
          }
        }
        if (provider) {
          providerSeq.current++;
          setProvidersLoading(false);
          setProviders(prev => prev.map(p => p.providerId === provider.providerId ? provider : p));
        }
        if (routing) {
          routingGen.current++;
          setRoutingError("");
          setRoutingData(routing);
          writeResource(nodeId, "routing", routingRev, routing);
        }
      }
      if (failed.length) {
        const n = affectedSettings(failed);
        const detail = [`${machine} · ${affectedSettings(rows)} 项中有 ${n} 项未确认保存`,
          [...new Set(failed.map(m => m.sourceLabel))].join("、"), ...errors, ...warnings].join(" · ");
        setFailure({ rows: failed, change, message: detail, scope });
        toast.error(detail);
        if (errors.size) {
          // Refresh only owners whose write failed. A verified sibling must
          // never be reset to an earlier snapshot by the retry.
          if (failed.some(m => m.isGateway)) void loadRouting();
          if (failed.some(m => m.entryId)) void loadEntryVisibility();
          if (failed.some(m => m.providerId)) void loadProviders();
        }
      } else if (warnings.size) toast.warning([...warnings].join(" · "));
      else toast.success(message || (change === "reset" ? "已恢复所选模型的默认设置" :
        `已${change ? "开启" : "关闭"} ${affectedSettings(rows)} 项`));
    } finally {
      mutationLock.current = false;
      if (mounted.current) setMutating(false);
    }
  }

  async function handleSyncCatalog() {
    if (!currentTarget() || mutationLock.current || syncingCatalog) return;
    mutationLock.current = true;
    setSyncingCatalog(true);
    const seq = ++providerSeq.current;
    try {
      const [, ok] = await Promise.all([loadRouting(), loadEntryVisibility()]);
      if (!currentTarget() || seq !== providerSeq.current) return;
      if (!enabledProviders.length) {
        if (await loadProviders() && currentTarget() && (ok || !snapshotEntries.length)) toast.success("模型目录已刷新");
        return;
      }
      const fetched = await Promise.allSettled(enabledProviders.map(async p => {
        const result = (await api.invokeCapability(nodeId, "gateway_apikey_provider_fetch_models", { providerId: p.providerId })).result as ApiKeyProviderFetchModelsResult | undefined;
        if (result?.provider?.providerId !== p.providerId) throw new Error("未收到对应目录");
        return result;
      }));
      if (!currentTarget() || seq !== providerSeq.current) return;
      const updated = new Map<string, ApiKeyProviderPublic>();
      const missing: string[] = [];
      let count = 0;
      for (const [i, item] of fetched.entries()) {
        if (item.status === "rejected") { missing.push(enabledProviders[i].displayName); continue; }
        updated.set(item.value.provider.providerId, item.value.provider);
        count += item.value.fetchedCount;
      }
      setProviders(prev => prev.map(p => updated.get(p.providerId) ?? p));
      if (missing.length) toast.warning(`${missing.join("、")} 的目录未同步，保留上次读数`);
      else toast.success(`目录已同步（已刷新 ${updated.size} 个 API Key 渠道，共 ${count} 个模型）`);
    } catch (error) {
      if (currentTarget()) toast.error(api.errorLabel(error));
    } finally {
      mutationLock.current = false;
      if (mounted.current) setSyncingCatalog(false);
    }
  }

  async function addModel(providerId: string, id: string, name: string) {
    const provider = enabledProviders.find(p => p.providerId === providerId);
    if (!currentTarget() || !id || !provider || mutationLock.current) return false;
    if (provider.models.some(m => m.id === id)) {
      toast.info(`模型 ${id} 已存在于 ${provider.displayName}`);
      return false;
    }
    mutationLock.current = true;
    setMutating(true);
    try {
      const saved = await saveProviderSettings(nodeId, provider, { models: [...provider.models, {
        id, ...(name ? { displayName: name } : {}), enabled: true, userToggled: true,
      }] });
      if (!currentTarget()) return false;
      if (!saved.models.some(m => m.id === id && m.enabled)) throw new api.WorkbenchInputError("没有收到该模型的开启回执");
      providerSeq.current++;
      setProvidersLoading(false);
      setProviders(prev => prev.map(p => p.providerId === saved.providerId ? saved : p));
      toast.success(`已补充并开启 ${name || id}（${provider.displayName}）`);
      return true;
    } catch (error) {
      if (currentTarget()) toast.error(api.errorLabel(error));
      return false;
    } finally {
      mutationLock.current = false;
      if (mounted.current) setMutating(false);
    }
  }

  return {
    machine, online, snapshotEntries, routingData, entryOverrides, enabledProviders,
    providersLoading, mutating, syncingCatalog, visibilityLoading,
    routingError, providersError, visibilityError: snapshotEntries.some(e => e.id !== "lenny" && e.models.length) ? visibilityError : "",
    loadRouting, loadProviders, loadEntryVisibility, handleSyncCatalog, addModel,
    save, blocked, failure: failure?.scope === scope ? failure : undefined,
  };
}
