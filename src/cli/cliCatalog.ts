import { z } from "zod";
import { SHARED_CAPABILITY_SPECS, SHARED_GATEWAY_CONTROL_TOOLS } from "../shared/capabilitySpecs";
import * as P from "../shared/protocol";
import type { RemoteKernelClient } from "../shared/remoteClient";

export type CapabilityToolContext = {
  client: RemoteKernelClient;
  listNodes: () => Promise<Omit<P.MachineNodeConfig, "token">[]>;
  source: "cli" | "mcp" | "user" | "bot";
};

export type CapabilityToolMeta = {
  moduleId?: string;
  permission?: "normal" | "gavel" | "redline";
  mutating?: boolean;
};

export interface CapabilityTool extends CapabilityToolMeta {
  schema: z.ZodObject;
  description?: string;
  run?(ctx: CapabilityToolContext, args: unknown): unknown;
}

const nodeArg = { node: z.string().optional().describe("Node ID or label (default: local)") };

const toolCatalog = new Map<string, CapabilityTool>();
const workbenchMap = new Map<string, CapabilityTool>();

for (const spec of SHARED_CAPABILITY_SPECS) {
  const tool: CapabilityTool = {
    moduleId: spec.moduleId,
    permission: spec.permission,
    mutating: spec.mutating,
    description: spec.description,
    schema: spec.schema.extend(nodeArg),
  };
  toolCatalog.set(spec.id, tool);
  if (spec.workbench) {
    workbenchMap.set(spec.id, tool);
  }
}

export const workbenchTools: ReadonlyMap<string, CapabilityTool> = workbenchMap;
export const capabilityTools: ReadonlyMap<string, CapabilityTool> = toolCatalog;
export const gatewayControlTools = SHARED_GATEWAY_CONTROL_TOOLS;
