import { GatewayMcpImportRequest, GatewayMcpImportResponse, GatewayMcpProbeAllRequest, GatewayMcpProbeAllResponse } from "../../shared/protocol";
import { getNodeApiClient } from "./apiClient";

export function importMcpAuth(nodeId: string, req: GatewayMcpImportRequest) {
  return getNodeApiClient(nodeId).request("/api/mcp/gateway/import", GatewayMcpImportResponse.strip(),
    { method: "POST", body: JSON.stringify(req) });
}

export function probeAllMcpServices(nodeId: string, req: GatewayMcpProbeAllRequest) {
  return getNodeApiClient(nodeId).request("/api/mcp/gateway/probe-all", GatewayMcpProbeAllResponse.strip(),
    { method: "POST", body: JSON.stringify(req) });
}
