import { useEffect, useState } from "react";
import type { z } from "zod";
import type { GatewayAccount, RenewalItem } from "../../../shared/protocol";
import * as api from "../../store/workbenchStore";

type Extras = {
  generation?: number;
  stale?: boolean;
  accounts: z.infer<typeof GatewayAccount>[];
  renewals?: RenewalItem[];
};

// A channel may belong to a secondary machine. Read its accounts too, while
// keeping renewal details local to the selected machine's account panel.
export function useUsageAccountExtras(
  nodes: readonly api.NodeView[],
  selected: string,
  revision: number,
  refreshTick: number,
) {
  const [cache, setCache] = useState<Record<string, Extras>>({});
  const readable = nodes.filter(n => n.status === "online" || (n.status === "reconnecting" && n.snapshot));
  const scope = JSON.stringify(readable.map(n => [n.config.nodeId, n.connectionGeneration, n.status]));
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    for (const { config, connectionGeneration } of readable) {
      const id = config.nodeId;
      const load = async () => {
        const [accounts, renewals] = await Promise.allSettled([
          Promise.resolve().then(() => api.governanceClient(id).gatewayAccounts(signal)),
          id === selected ? Promise.resolve().then(() => api.getRenewals(id, signal)) : undefined,
        ]);
        if (signal.aborted) return;
        setCache(prev => {
          const previous = prev[id]?.generation === connectionGeneration ? prev[id] : undefined;
          const fresh = accounts.status === "fulfilled" && !accounts.value?.error ? accounts.value?.accounts : undefined;
          return { ...prev, [id]: {
            generation: connectionGeneration,
            accounts: fresh ?? previous?.accounts ?? [],
            stale: !fresh,
            renewals: renewals.status === "fulfilled" ? renewals.value?.items : previous?.renewals,
          } };
        });
      };
      void load();
    }
    return () => controller.abort();
  }, [scope, selected, revision, refreshTick]);

  const current: Record<string, Extras> = {};
  for (const node of readable) {
    const id = node.config.nodeId;
    const entry = cache[id];
    if (entry && entry.generation === node.connectionGeneration) current[id] = entry;
  }
  return current;
}
