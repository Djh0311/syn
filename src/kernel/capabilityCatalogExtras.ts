import type * as P from "../shared/protocol";
import type { SkillSummary } from "../shared/contracts/skills";

type LocalCatalogIdentity = { localNodeId: string; localMachine: string; localMachineId?: string };

function programBasename(program: string): string {
  return program.replace(/\\/g, "/").split("/").pop() ?? "";
}

export function extractCommandAliases(tool: P.ToolRecord): string[] {
  // Read only the first executable word. Arguments and shell bodies stay private.
  const firstWord = tool.command.trim().match(/^(?:"([^"]+)"|'([^']+)'|([^\s;&|<>]+))/);
  return [...new Set([
    ...(tool.aliases ?? []),
    programBasename(firstWord?.[1] ?? firstWord?.[2] ?? firstWord?.[3] ?? ""),
    programBasename(tool.actionSchema?.program ?? ""),
    ...Object.keys(tool.actionSchema?.actions ?? {}),
  ].map((alias) => alias.trim()).filter(Boolean))];
}

export function buildToolboxEntryInputSchema(tool: P.ToolRecord): Record<string, unknown> | undefined {
  const schema = tool.actionSchema;
  if (!schema) return undefined;
  const actions = Object.entries(schema.actions).map(([name, action]) => {
    const properties = Object.fromEntries(Object.entries(action.params ?? {}).map(([key, param]) => [key, {
      type: param.type === "enum" || param.type === "path" ? "string" : param.type,
      ...(param.description ? { description: param.description } : {}),
      ...(param.enumValues ? { enum: param.enumValues } : {}),
      ...(param.pattern ? { pattern: param.pattern } : {}),
      ...(param.maxLength !== undefined ? { maxLength: param.maxLength } : {}),
      ...(param.type === "path" ? { "x-allowedRoots": param.allowedRoots ?? schema.allowedPathRoots ?? [] } : {}),
    }]));
    const required = Object.entries(action.params ?? {}).filter(([, param]) => param.required).map(([key]) => key);
    const description = [action.description, `readOnly=${action.readOnly === true}`, `permission=${action.permission ?? "normal"}`,
      ...(action.gavelCategory ? [`gavel=${action.gavelCategory}`] : [])].filter(Boolean).join(" · ");
    return {
      description: `${name}（${description}）`,
      properties: {
        action: { const: name, description },
        args: { type: "object", properties, required, additionalProperties: false },
      },
      required: [...(schema.defaultAction === name ? [] : ["action"]), ...(required.length ? ["args"] : [])],
      "x-readOnly": action.readOnly === true,
      "x-permission": action.permission ?? "normal",
      ...(action.gavelCategory ? { "x-gavelCategory": action.gavelCategory } : {}),
    };
  });
  return {
    type: "object",
    properties: {
      toolId: { type: "string", const: tool.toolId },
      action: { type: "string", enum: Object.keys(schema.actions), ...(schema.defaultAction ? { default: schema.defaultAction } : {}) },
      args: { type: "object", description: "所选 action 的声明式参数，详见 oneOf 中各动作说明" },
      targetNode: { type: "string", description: "工具归属节点，省略时使用本机" },
    },
    required: ["toolId"],
    oneOf: actions,
    additionalProperties: false,
  };
}

export function buildToolboxCatalogEntry(tool: P.ToolRecord, deps: LocalCatalogIdentity): P.CapabilityCatalogEntry {
  const isError = tool.status === "error";
  const aliases = extractCommandAliases(tool);
  const inputSchema = buildToolboxEntryInputSchema(tool);
  const declaredActions = Object.values(tool.actionSchema?.actions ?? {});
  const allActionsReadOnly = declaredActions.length > 0 && declaredActions.every((action) => action.readOnly === true);
  return {
    id: `tool:${tool.toolId}`,
    invokeCapabilityId: tool.kind === "daemon" ? "start_tool" : "run_tool",
    presetArgs: { toolId: tool.toolId },
    node: deps.localNodeId,
    machine: deps.localMachine,
    ...(deps.localMachineId ? { machineId: deps.localMachineId } : {}),
    ...(tool.projectId ? { projectId: tool.projectId } : {}),
    ...(tool.originKey ? { originKey: tool.originKey } : {}),
    toolKey: tool.toolId,
    kind: "tool",
    moduleId: "toolbox",
    title: tool.name,
    description: tool.purpose ? `${tool.purpose}（${tool.kind} · ${tool.status}）` : `${tool.kind} 工具（${tool.status}）`,
    mutating: !allActionsReadOnly,
    permission: "normal",
    available: !isError,
    ...(isError ? { unavailableReason: tool.errorMessage || "工具箱条目当前处于异常状态" } : {}),
    callable: true,
    source: "toolbox",
    aliases,
    tags: [...new Set(["tool", tool.kind, tool.status, ...aliases])],
    ...(inputSchema ? { inputSchema } : {}),
  };
}

export function buildGlobalSkillCatalogEntries(params: LocalCatalogIdentity & { skills: SkillSummary[] }): P.CapabilityCatalogEntry[] {
  return params.skills.filter((skill) => skill.primarySource !== "project").map((skill) => ({
    id: `skill:${skill.id}`,
    kind: "tool",
    invokeCapabilityId: "list_capability_catalog",
    node: params.localNodeId,
    machine: params.localMachine,
    ...(params.localMachineId ? { machineId: params.localMachineId } : {}),
    moduleId: "workflows",
    callable: false,
    mutating: false,
    permission: "normal",
    available: true,
    source: "global_skill",
    title: skill.displayName || skill.name,
    description: [skill.summaryZh || skill.description, "全局 Skill 规程，不可直接作为可执行按钮调用，请直接读取 SKILL.md"].filter(Boolean).join("。"),
    docRelPath: skill.path,
    entryRelPath: skill.path,
    aliases: [skill.name, skill.displayName].filter((name): name is string => Boolean(name)),
    tags: ["skill", "global_skill", skill.name, skill.primarySource],
  }));
}

export function matchesQuery(entry: P.CapabilityCatalogEntry, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const preset = entry.presetArgs;
  const haystacks = [
    entry.id, entry.invokeCapabilityId, entry.title, entry.description, entry.kind, entry.moduleId, entry.machine,
    entry.machineId, entry.projectId, entry.toolKey, entry.node, entry.source, entry.docRelPath, entry.entryRelPath,
    ...[preset?.serverId, preset?.serviceId, preset?.toolName].filter((value): value is string => typeof value === "string"),
    ...(entry.tags ?? []), ...(entry.aliases ?? []),
  ].filter((value): value is string => typeof value === "string").map((value) => value.toLowerCase());
  return tokens.every((token) => haystacks.some((value) => value.includes(token)));
}
