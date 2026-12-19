import { useCallback } from "react";
import type { RenewalsPayload } from "../../shared/protocol";
import * as wb from "./workbenchStore";
import { isResourceFresh, readResource, writeResource } from "./resourceStore";

export function useRenewals(page: ReturnType<typeof wb.usePageNode>) {
  const version = wb.useWorkbench((s) => s.overviewVersion);
  const id = page.nodeId;
  const url = page.online.find((n) => n.config.nodeId === id)?.config.baseUrl ?? "";
  const key = id ? JSON.stringify(["renewals", id, url]) : "";
  const result = wb.useNodeRead(
    key,
    version,
    useCallback(
      async (signal: AbortSignal) => {
        const entry = readResource<RenewalsPayload>(id, "renewals", version, url);
        if (entry && isResourceFresh(entry)) return entry.data;
        const payload = await wb.getRenewals(id, signal);
        if (!signal.aborted) writeResource(id, "renewals", version, payload, url);
        return payload;
      },
      [id, url, version],
    ),
  );
  return result;
}
export const refreshRenewals = () => wb.useWorkbench.setState((s) => ({ overviewVersion: s.overviewVersion + 1 }));
