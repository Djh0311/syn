import { createInterface } from "node:readline";
import { z } from "zod";
import {
  fixedCapabilityGavelCategory,
  formatCapabilitySummary,
  inferCapabilityMutating,
  resolveCapabilityModuleId,
} from "../shared/capabilitySummaries";
import * as P from "../shared/protocol";
import { createRedactionExit } from "../shared/redaction";
import { RemoteHttpError } from "../shared/remoteClient";
import { invoke, capabilityTools as tools, gatewayControlTools, resolveDoctorTarget, stampMessageInvocationInput } from "../cli/workbench";

const mcpRedactionExit = createRedactionExit("mcp-cli");

export const CORE_MCP_TOOL_NAMES = [
  "list_capability_catalog",
  "invoke_capability",
  "kb_search",
  "kb_read",
  "kb_write",
  "browser_inspect",
  "browser_act",
  "list_projects",
  "list_threads",
  "read_thread",
  "spawn_subagent",
  "wait_threads",
  "list_tools",
  "run_tool",
  "gateway_realtime_state",
  "doctor",
] as const;

const CORE_MCP_TOOL_SET = new Set<string>(CORE_MCP_TOOL_NAMES);

const STRIPPED_SCHEMA_KEYS = new Set([
  "$schema",
  "additionalProperties",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
]);

function slimSchemaNode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(slimSchemaNode);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (STRIPPED_SCHEMA_KEYS.has(k)) continue;
    out[k] = slimSchemaNode(v);
  }
  return out;
}

function compactSchema(schema: Record<string, unknown>, extraProps?: Record<string, unknown>): Record<string, unknown> {
  const cleaned = slimSchemaNode(schema) as Record<string, unknown>;
  const { properties, ...rest } = cleaned;
  const mergedProps = {
    ...((properties as Record<string, unknown> | undefined) ?? {}),
    ...(extraProps ?? {}),
  };
  return {
    ...rest,
    properties: mergedProps,
  };
}

function compactToolDescription(name: string, rawDescription?: string): string {
  return formatCapabilitySummary(rawDescription, name);
}

const mcpOptionFields = {
  idempotencyKey: z.string().optional(),
  gavelTicketId: z.string().optional(),
  node: z.string().optional(),
};

function inferFallbackPermission(id: string): {
  permission: "normal" | "gavel" | "redline";
  gavelCategory?: P.GavelCategory;
} {
  const gavelCategory = fixedCapabilityGavelCategory(id);
  return gavelCategory ? { permission: "gavel", gavelCategory } : { permission: "normal" };
}

export function formatOnlineMcpTools(catalog: P.CapabilityDescriptor[]) {
  const { $schema: _s, ...optionJson } = z.toJSONSchema(z.object(mcpOptionFields));
  const optionProps = optionJson.properties as Record<string, unknown>;
  return catalog
    .filter((tool) => tool.id !== "issue_token")
    .map((item) => ({
      name: item.id,
      description: compactToolDescription(item.id, item.description),
      inputSchema: compactSchema(item.inputSchema, optionProps),
      moduleId: item.moduleId,
      permission: item.permission,
      mutating: item.mutating,
      ...(item.gavelCategory ? { gavelCategory: item.gavelCategory } : {}),
      annotations: {
        title: item.title,
        readOnlyHint: !item.mutating,
        destructiveHint: item.permission !== "normal",
      },
      _meta: {
        moduleId: item.moduleId,
        permission: item.permission,
        mutating: item.mutating,
        ...(item.gavelCategory ? { gavelCategory: item.gavelCategory } : {}),
      },
    }));
}

export function formatFallbackMcpTools() {
  const fallback = [...tools].filter(([name]) => name !== "issue_token");
  const controlEntries = new Map(Object.entries(P.gatewayControlCapabilities));
  return [...fallback, ...gatewayControlTools].map(([name, t]) => {
    const controlSpec = controlEntries.get(name);
    const toolMeta = t as { moduleId?: string; permission?: "normal" | "gavel" | "redline"; mutating?: boolean };
    const moduleId =
      toolMeta.moduleId ??
      (controlSpec ? (controlSpec.group === "mcp" ? "settingsMcp" : "gateway") : resolveCapabilityModuleId(name));
    const inferredPerm = controlSpec
      ? "gavel" in controlSpec
        ? { permission: "gavel" as const, gavelCategory: "architecture_or_service_switch" as const }
        : { permission: "normal" as const }
      : inferFallbackPermission(name);
    const permission = toolMeta.permission ?? inferredPerm.permission;
    const gavelCategory = inferredPerm.gavelCategory;
    const mutating =
      typeof toolMeta.mutating === "boolean"
        ? toolMeta.mutating
        : controlSpec
          ? controlSpec.method !== "GET" && !("readOnly" in controlSpec && controlSpec.readOnly)
          : inferCapabilityMutating(name);

    return {
      name,
      description: compactToolDescription(name, t.description),
      inputSchema: compactSchema(z.toJSONSchema(t.schema.extend(mcpOptionFields), { io: "input" }) as Record<string, unknown>),
      moduleId,
      permission,
      mutating,
      ...(gavelCategory ? { gavelCategory } : {}),
      annotations: {
        title: name,
        readOnlyHint: !mutating,
        destructiveHint: permission !== "normal",
      },
      _meta: {
        moduleId,
        permission,
        mutating,
        ...(gavelCategory ? { gavelCategory } : {}),
      },
    };
  });
}

export function buildOfflineCapabilityCatalogSummary(args: Record<string, unknown> = {}) {
  const needle = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
  const kindFilter = typeof args.kind === "string" ? args.kind : undefined;
  const mutatingFilter = typeof args.mutating === "boolean" ? args.mutating : undefined;
  const items = formatFallbackMcpTools()
    .map((tool) => ({
      id: tool.name,
      invokeCapabilityId: tool.name,
      kind: "capability" as const,
      moduleId: tool.moduleId,
      title: tool.name,
      description: tool.description,
      mutating: tool.mutating,
      permission: tool.permission,
      available: true,
      source: "offline-fallback",
    }))
    .filter((item) => {
      if (kindFilter && item.kind !== kindFilter) return false;
      if (mutatingFilter !== undefined && item.mutating !== mutatingFilter) return false;
      if (needle) {
        return (
          item.id.toLowerCase().includes(needle) ||
          item.moduleId.toLowerCase().includes(needle) ||
          item.description.toLowerCase().includes(needle)
        );
      }
      return true;
    });
  return {
    generatedAt: new Date().toISOString(),
    offlineFallback: true,
    items,
    summary: {
      total: items.length,
      availableCount: items.length,
      mutatingCount: items.filter((i) => i.mutating).length,
      byKind: items.length ? { capability: items.length } : {},
    },
  };
}

const TOOLBOX_NAME_RESOLVABLE = new Set(["run_tool", "start_tool", "stop_tool", "read_tool_logs"]);

export async function listMcpTools(
  resolveTarget: typeof resolveDoctorTarget = resolveDoctorTarget,
) {
  try {
    const { client } = await resolveTarget({}, undefined, "mcp");
    const catalog = await client.listCapabilities();
    const formatted = formatOnlineMcpTools(catalog).filter((item) => CORE_MCP_TOOL_SET.has(item.name));
    if (typeof (client as { listTools?: unknown }).listTools === "function") {
      let userTools: P.ToolRecord[] = [];
      try {
        userTools = await client.listTools();
      } catch (err) {
        console.error("[syn-mcp] listTools failed; omitting toolbox preview:", mcpRedactionExit.diagnosticError(err));
      }
      if (userTools.length > 0) {
        const preview = userTools
          .slice(0, 12)
          .map((t) => {
            const safeName = mcpRedactionExit.businessText(t.name);
            const safePurpose = t.purpose ? mcpRedactionExit.businessText(t.purpose).slice(0, 24) : "";
            return `${safeName}(${t.kind === "daemon" ? "常驻" : "一键"}${safePurpose ? ":" + safePurpose : ""})`;
          })
          .join("、");
        const suffix = userTools.length > 12 ? ` 等 ${userTools.length} 项` : "";
        const safePreview = mcpRedactionExit.businessText(`${preview}${suffix}`);
        for (const item of formatted) {
          if (item.name === "list_tools" || item.name === "run_tool") {
            item.description = mcpRedactionExit.businessText(
              `${item.description}（支持直接传 toolId 或工具名；当前工具箱已登记：${safePreview}）`,
            );
          }
        }
      }
    }
    return formatted;
  } catch (err) {
    console.error("[syn-mcp] kernel unreachable, falling back to static tool catalog:", mcpRedactionExit.diagnosticError(err));
    return formatFallbackMcpTools().filter((item) => CORE_MCP_TOOL_SET.has(item.name));
  }
}

async function resolveToolboxArgs(
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!TOOLBOX_NAME_RESOLVABLE.has(name)) return args;
  const raw = typeof args.toolId === "string" && args.toolId.trim()
    ? args.toolId.trim()
    : typeof args.name === "string" && args.name.trim()
      ? args.name.trim()
      : "";
  if (!raw) return args;
  // Already a UUID -> use directly without extra round-trip
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) return args;
  try {
    const { client } = await resolveDoctorTarget({}, undefined, "mcp");
    if (typeof (client as { listTools?: unknown }).listTools !== "function") return args;
    const toolsList = await client.listTools();
    const needle = raw.toLowerCase();
    const exact = toolsList.find((t) => t.toolId === raw || t.name.toLowerCase() === needle);
    const fuzzy = exact ?? (() => {
      const matches = toolsList.filter((t) => t.name.toLowerCase().includes(needle));
      return matches.length === 1 ? matches[0] : undefined;
    })();
    if (!fuzzy) return args;
    const next: Record<string, unknown> = { ...args, toolId: fuzzy.toolId };
    delete next.name;
    return next;
  } catch {
    return args;
  }
}

const send = (frame: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
export async function handle(line: string) {
  let req;
  try { req = JSON.parse(line); }
  catch { return send({ id: null, error: { code: -32700, message: "Parse error" } }); }
  if (req?.jsonrpc !== "2.0" || typeof req.method !== "string")
    return send({ id: null, error: { code: -32600, message: "Invalid request" } });
  if (req.id === undefined) return;
  const { id, method } = req;
  if (method === "initialize") return send({ id, result: {
    protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(req.params?.protocolVersion)
      ? req.params.protocolVersion : "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "syn", version: "1" } } });
  if (method === "ping") return send({ id, result: {} });
  if (method === "tools/list") {
    return send({ id, result: { tools: await listMcpTools() } });
  }
  if (method !== "tools/call") return send({ id, error: { code: -32601, message: "Unknown method" } });
  try {
    const name=z.string().parse(req.params?.name);
    const {idempotencyKey,gavelTicketId,...rawArgs}=z.record(z.string(),z.unknown()).parse(req.params?.arguments ?? {});
    const resolvedArgs = await resolveToolboxArgs(name, rawArgs);
    const args = stampMessageInvocationInput(name, resolvedArgs, "mcp");
    let result: unknown;
    try {
      result = await invoke(name,args,"mcp",{idempotencyKey:z.string().optional().parse(idempotencyKey),gavelTicketId:z.string().optional().parse(gavelTicketId)});
    } catch (invokeErr) {
      if (name === "list_capability_catalog" && !(invokeErr instanceof RemoteHttpError)) {
        result = buildOfflineCapabilityCatalogSummary(args);
      } else {
        throw invokeErr;
      }
    }
    send({id,result:{content:[{type:"text",text:mcpRedactionExit.businessJson(result)}]}});
  } catch(error) {
    const rawEnvelope =
      error && typeof error === "object" && "errorEnvelope" in error && (error as { errorEnvelope?: unknown }).errorEnvelope && typeof (error as { errorEnvelope?: unknown }).errorEnvelope === "object"
        ? (error as { errorEnvelope: unknown }).errorEnvelope
        : undefined;
    const data = mcpRedactionExit.diagnosticValue(
      error instanceof RemoteHttpError
        ? {
            error: error.message,
            code: error.code,
            status: error.status,
            ticket: error.ticket,
            reason: error.reason,
            ruleId: error.ruleId,
            moduleId: error.moduleId,
            retryAfterMs: error.retryAfterMs,
            hint: error.ticket ? "请先核对这次操作，确认后带上该确认单再试。" : undefined,
            ...(rawEnvelope !== undefined ? { errorEnvelope: rawEnvelope } : {}),
          }
        : {
            error: "Invalid request or kernel unavailable",
            ...(rawEnvelope !== undefined ? { errorEnvelope: rawEnvelope } : {}),
          },
    );
    send({id,result:{isError:true,structuredContent:data,content:[{type:"text",text:JSON.stringify(data)}]}});
  }
}

if (!(globalThis as { __vitest_worker__?: unknown }).__vitest_worker__) {
  createInterface({ input: process.stdin }).on("line", line => { if (line.trim()) void handle(line); });
}
