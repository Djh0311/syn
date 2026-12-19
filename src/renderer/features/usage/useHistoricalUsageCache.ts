import { startTransition, useEffect, useMemo, useRef, useState } from "react";
import type { UsageRange, UsageSummaryResponse } from "../../../shared/protocol";
import {
  HISTORICAL_USAGE_TTL_MS,
  type ResourceEntry,
  invalidateModule,
  isResourceFresh,
  readResource,
  useResourceMeta,
  writeResource,
} from "../../store/resourceStore";
import * as api from "../../store/workbenchStore";
import type { NodeView } from "../../store/workbenchStore";

export const USAGE_HISTORY_MODULE = "usage-history";
export const USAGE_HISTORY_REV = 1;
export const MAX_PARTIAL_RETRIES = 3;
const PARTIAL_RETRY_DELAYS_MS = [1500, 3000, 6000];

export const usageHistorySubKey = (range: UsageRange) => `range:${range}`;

export function invalidateHistoricalUsage(nodeIds: readonly string[]): void {
  for (const nodeId of nodeIds) if (nodeId) invalidateModule(USAGE_HISTORY_MODULE, nodeId);
}

export interface HistoricalUsageResult {
  summaries: UsageSummaryResponse[];
  errors: string[];
  busy: boolean;
  partialExhausted: boolean;
}

function reusable(entry: ResourceEntry<UsageSummaryResponse> | undefined) {
  return isResourceFresh(entry, HISTORICAL_USAGE_TTL_MS) &&
    !entry?.data.scanMeta?.partial && !entry?.data.scanMeta?.cacheWriteError;
}

function readCachedForNodes(nodes: readonly NodeView[], subKey: string) {
  const cachedByNode = new Map<string, UsageSummaryResponse>();
  const missingNodes: NodeView[] = [];
  const offlineErrors: string[] = [];
  for (const n of nodes) {
    const hit = readResource<UsageSummaryResponse>(n.config.nodeId, USAGE_HISTORY_MODULE, USAGE_HISTORY_REV, subKey);
    if (hit && reusable(hit)) {
      cachedByNode.set(n.config.nodeId, hit.data);
      continue;
    }
    if (n.status !== "online" && !n.snapshot) {
      offlineErrors.push(`${n.config.label} · 机器离线，请在「设置 → 机器」检查连接`);
      continue;
    }
    if (hit) cachedByNode.set(n.config.nodeId, hit.data);
    missingNodes.push(n);
  }
  return { cachedByNode, missingNodes, offlineErrors };
}

/**
 * Independent 10-minute per-(nodeId, range) cache for historical usage summaries.
 * Strictly decoupled from `gatewayRevision` and `quotas` invalidations.
 */
export function useHistoricalUsageCache({
  enabled,
  nodes,
  range,
}: {
  enabled: boolean;
  nodes: readonly NodeView[];
  range: UsageRange;
}): HistoricalUsageResult {
  const invalidations = useResourceMeta((s) => s.invalidations);
  const [focusTick, setFocusTick] = useState(0);
  const subKey = usageHistorySubKey(range);
  const nodeKey = JSON.stringify(nodes.map(n => [n.config.nodeId, n.connectionGeneration, n.status]));
  const invalidationToken = useMemo(
    () => nodes.map((n) => `${n.config.nodeId}:${invalidations[`${n.config.nodeId}::${USAGE_HISTORY_MODULE}`] ?? 0}`).join(","),
    [nodes, invalidations],
  );
  const scopeKey = `${subKey}#${nodeKey}#${invalidationToken}`;

  const [state, setState] = useState<{ scopeKey: string } & HistoricalUsageResult>(() => {
    const init = enabled ? readCachedForNodes(nodes, subKey) : null;
    return { scopeKey, summaries: init ? [...init.cachedByNode.values()] : [], errors: init?.offlineErrors ?? [], busy: false, partialExhausted: false };
  });

  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;

  useEffect(() => {
    if (!enabled) return;
    const onFocus = () => {
      const anyStale = nodesRef.current.some((n) => {
        if (n.status !== "online" && !n.snapshot) return false;
        const entry = readResource<UsageSummaryResponse>(n.config.nodeId, USAGE_HISTORY_MODULE, USAGE_HISTORY_REV, subKey);
        return !reusable(entry);
      });
      if (anyStale) setFocusTick((v) => v + 1);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [enabled, subKey]);

  useEffect(() => {
    if (!enabled) return;
    const targetNodes = nodesRef.current;
    const { cachedByNode, missingNodes, offlineErrors } = readCachedForNodes(targetNodes, subKey);
    if (missingNodes.length === 0) {
      setState({ scopeKey, summaries: [...cachedByNode.values()], errors: offlineErrors, busy: false, partialExhausted: false });
      return;
    }

    let current = true;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let partialRetryCount = 0;

    setState((prev) => ({
      scopeKey,
      summaries: prev.scopeKey === scopeKey && prev.summaries.length ? prev.summaries : [...cachedByNode.values()],
      errors: offlineErrors,
      busy: true,
      partialExhausted: false,
    }));

    const fetchTargets = (toFetch: readonly NodeView[]) => {
      void Promise.allSettled(
        toFetch.map(async (n) => ({ nodeId: n.config.nodeId, data: await api.loadUsageSummary(n.config.nodeId, range, abort.signal) })),
      ).then((results) => {
        if (!current || abort.signal.aborted) return;
        const nextErrors = [...offlineErrors];
        const partialNodes: NodeView[] = [];
        for (let i = 0; i < results.length; i++) {
          const r = results[i];
          const n = toFetch[i];
          if (r.status === "fulfilled") {
            writeResource(n.config.nodeId, USAGE_HISTORY_MODULE, USAGE_HISTORY_REV, r.value.data, subKey);
            cachedByNode.set(n.config.nodeId, r.value.data);
            if (r.value.data.scanMeta?.partial) partialNodes.push(n);
          } else {
            nextErrors.push(`${n.config.label} · ${api.errorLabel(r.reason)}`);
          }
        }
        const merged = targetNodes.map((n) => cachedByNode.get(n.config.nodeId)).filter((v): v is UsageSummaryResponse => Boolean(v));
        startTransition(() => {
          setState({
            scopeKey,
            summaries: merged,
            errors: nextErrors,
            busy: false,
            partialExhausted: partialNodes.length > 0 && partialRetryCount >= MAX_PARTIAL_RETRIES,
          });
        });
        if (partialNodes.length > 0 && partialRetryCount < MAX_PARTIAL_RETRIES) {
          const delay = PARTIAL_RETRY_DELAYS_MS[partialRetryCount] ?? 6000;
          partialRetryCount += 1;
          timer = setTimeout(() => fetchTargets(partialNodes), delay);
        }
      });
    };

    fetchTargets(missingNodes);
    return () => { current = false; abort.abort(); clearTimeout(timer); };
  }, [enabled, scopeKey, subKey, range, focusTick]);

  return useMemo(() => {
    if (!enabled) return { summaries: [], errors: [], busy: false, partialExhausted: false };
    if (state.scopeKey === scopeKey) return state;
    const { cachedByNode, offlineErrors } = readCachedForNodes(nodes, subKey);
    return { summaries: [...cachedByNode.values()], errors: offlineErrors, busy: state.busy, partialExhausted: false };
  }, [enabled, state, scopeKey, nodes, subKey]);
}
