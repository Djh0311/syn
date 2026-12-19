import { useCallback } from "react";
import type { WorkflowsPayload } from "../../shared/protocol";
import * as wb from "./workbenchStore";
import { isResourceFresh, readResource, writeResource } from "./resourceStore";

export function useWorkflows(id: string) {
  const version = wb.useWorkbench((s) => s.memoryVersion);
  const url = wb.useWorkbench((s) => s.nodes[id]?.config.baseUrl ?? "");
  const key = id ? JSON.stringify(["workflows", id, url]) : "";
  const result = wb.useNodeRead(
    key,
    version,
    useCallback(
      async (signal: AbortSignal) => {
        const entry = readResource<WorkflowsPayload>(id, "workflows", version, url);
        if (entry && isResourceFresh(entry)) return entry.data;
        const payload = await wb.getWorkflows(id, signal);
        if (!signal.aborted) writeResource(id, "workflows", version, payload, url);
        return payload;
      },
      [id, url, version],
    ),
  );
  return result;
}
export const refreshWorkflows = () => wb.useWorkbench.setState((s) => ({ memoryVersion: s.memoryVersion + 1 }));
