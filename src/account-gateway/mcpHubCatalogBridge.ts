import type { CapabilityCatalogEntry } from "../shared/protocol";
import { expandBilingualQueryConceptGroups } from "../shared/mcpServiceSummaries";
import { isRow, type Row } from "../infra/gateway/storage";
import { SYN_LOCAL_SERVICE_ID } from "./synHubLocalBridge";

export function summarizeInputSchema(schema: unknown): { required?: string[]; fields: Record<string, string> } | undefined {
  if (!isRow(schema) || !isRow(schema.properties)) return undefined;
  const fields: Record<string, string> = Object.create(null);
  const entries = Object.entries(schema.properties).slice(0, 16);
  for (const [key, prop] of entries) {
    if (isRow(prop)) {
      const rawType = Array.isArray(prop.type)
        ? prop.type.map(String).join("|")
        : typeof prop.type === "string"
          ? prop.type
          : Array.isArray(prop.enum)
            ? prop.enum.slice(0, 5).map((v) => JSON.stringify(v)).join("|")
            : "any";
      fields[key] = rawType;
    } else {
      fields[key] = "any";
    }
  }
  const required = Array.isArray(schema.required)
    ? schema.required.filter((r): r is string => typeof r === "string")
    : undefined;
  return {
    ...(required && required.length > 0 ? { required } : {}),
    fields,
  };
}

export function clampPaginationInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(val)));
}

export function matchesServerFilter(
  serverNeedle: string,
  meta: { id: string; name?: string; summary?: string },
): boolean {
  if (!serverNeedle) return true;
  const idLower = meta.id.toLowerCase();
  const nameLower = (meta.name ?? "").toLowerCase();
  const summaryLower = (meta.summary ?? "").toLowerCase();
  return (
    idLower.includes(serverNeedle) ||
    nameLower.includes(serverNeedle) ||
    summaryLower.includes(serverNeedle)
  );
}

export function scoreToolAgainstConceptGroups(
  conceptGroups: readonly (readonly string[])[],
  fields: {
    bareNameLower: string;
    fullNameLower: string;
    serviceIdLower: string;
    serviceNameLower: string;
    serviceSummaryLower: string;
    toolDescLower: string;
    paramNamesLower: string;
  },
): number {
  if (conceptGroups.length === 0) return 1;
  let totalScore = 0;

  for (const group of conceptGroups) {
    let bestInGroup = 0;
    let bonusHits = 0;
    for (const term of group) {
      if (!term) continue;
      let termScore = 0;
      if (fields.bareNameLower === term || fields.fullNameLower === term) {
        termScore = 60;
      } else if (fields.bareNameLower.includes(term)) {
        termScore = 32;
      } else if (fields.serviceIdLower === term || fields.serviceNameLower === term) {
        termScore = 26;
      } else if (fields.serviceIdLower.includes(term) || fields.serviceNameLower.includes(term)) {
        termScore = 22;
      } else if (fields.serviceSummaryLower.includes(term)) {
        termScore = 18;
      } else if (fields.toolDescLower.includes(term)) {
        termScore = 10;
      } else if (fields.paramNamesLower.includes(term)) {
        termScore = 6;
      }
      if (termScore > 0) {
        if (termScore > bestInGroup) bestInGroup = termScore;
        else bonusHits += 1;
      }
    }
    if (bestInGroup === 0) return 0;
    totalScore += bestInGroup + Math.min(8, bonusHits * 2);
  }

  return totalScore;
}

export interface RankedHubCatalogCard {
  score: number;
  sortName: string;
  serverId: string;
  card: Row;
}

function classifyCatalogEntry(entry: CapabilityCatalogEntry): "toolbox" | "project_tool" | "skill" | null {
  if (entry.kind === "mcp" || entry.kind === "capability") return null;
  if (entry.source === "global_skill") return "skill";
  if (entry.source === "project_doc") return "project_tool";
  if (
    entry.kind === "tool" &&
    entry.callable !== false &&
    (entry.source === "toolbox" || (entry.source ?? "").startsWith("remote:") || entry.moduleId === "toolbox")
  ) {
    return "toolbox";
  }
  return null;
}

function scoreCatalogEntry(
  entry: CapabilityCatalogEntry,
  conceptGroups: readonly (readonly string[])[],
): number {
  if (conceptGroups.length === 0) return 1;
  const aliases = (entry.aliases ?? []).map((a) => a.toLowerCase());
  const tags = (entry.tags ?? []).map((t) => t.toLowerCase());
  const titleLower = entry.title.toLowerCase();
  const idLower = entry.id.toLowerCase();
  const descLower = entry.description.toLowerCase();
  const machineLower = [entry.machine, entry.node ?? "", entry.machineId ?? ""].join(" ").toLowerCase();
  const pathLower = [entry.docRelPath ?? "", entry.entryRelPath ?? ""].join(" ").toLowerCase();
  const reverseTerms = new Set(
    [titleLower, descLower, ...aliases, ...tags].flatMap((v) => expandBilingualQueryConceptGroups(v).flat()),
  );

  let totalScore = 0;
  for (const group of conceptGroups) {
    let best = 0;
    let bonus = 0;
    for (const term of group) {
      if (!term) continue;
      let s = 0;
      if (aliases.includes(term) || titleLower === term || idLower === term) {
        s = 58;
      } else if (aliases.some((a) => a.includes(term)) || titleLower.includes(term)) {
        s = 36;
      } else if (tags.includes(term)) {
        s = 30;
      } else if (tags.some((t) => t.includes(term))) {
        s = 22;
      } else if (descLower.includes(term)) {
        s = 16;
      } else if (pathLower.includes(term) || machineLower.includes(term)) {
        s = 10;
      }
      if (s > 0) {
        if (s > best) best = s;
        else bonus += 1;
      }
    }
    if (best === 0 && group[0] && reverseTerms.has(group[0])) {
      best = 14;
    }
    if (best === 0) return 0;
    totalScore += best + Math.min(8, bonus * 2);
  }
  return totalScore;
}

function summarizeToolboxSchema(schema: unknown, fallback: (s: unknown) => unknown): unknown {
  if (!isRow(schema)) return fallback(schema);
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const actions: Record<string, { readOnly: boolean; permission: string; required?: string[]; params?: string[] }> = {};
    for (const branch of schema.oneOf) {
      if (!isRow(branch) || !isRow(branch.properties)) continue;
      const actionProp = branch.properties.action;
      const actionName = isRow(actionProp) && typeof actionProp.const === "string" ? actionProp.const : undefined;
      if (!actionName) continue;
      const argsProp = isRow(branch.properties.args) ? branch.properties.args : undefined;
      const req = argsProp && Array.isArray(argsProp.required)
        ? argsProp.required.filter((r): r is string => typeof r === "string")
        : [];
      const paramNames = argsProp && isRow(argsProp.properties) ? Object.keys(argsProp.properties) : [];
      actions[actionName] = {
        readOnly: branch["x-readOnly"] === true,
        permission: typeof branch["x-permission"] === "string" ? branch["x-permission"] : "normal",
        ...(req.length ? { required: req } : {}),
        ...(paramNames.length ? { params: paramNames } : {}),
      };
    }
    if (Object.keys(actions).length > 0) {
      const baseSummary = fallback(schema);
      return isRow(baseSummary) ? { ...baseSummary, actions } : { actions };
    }
  }
  return fallback(schema);
}

export function buildHubCatalogSearchMatches(params: {
  items: readonly CapabilityCatalogEntry[];
  conceptGroups: readonly (readonly string[])[];
  callerRole: string;
  includeSchema: boolean;
  summarizeInputSchema: (schema: unknown) => unknown;
  authorizeToolboxEntry?: (
    invokeCap: "run_tool" | "start_tool",
    entry: CapabilityCatalogEntry,
  ) => { allowed: boolean; code?: string; reason?: string; isReadOnly?: boolean };
}): RankedHubCatalogCard[] {
  const { items, conceptGroups, callerRole, includeSchema, summarizeInputSchema, authorizeToolboxEntry } = params;
  const dedup = new Set<string>();
  const out: RankedHubCatalogCard[] = [];

  for (const entry of items) {
    const entryType = classifyCatalogEntry(entry);
    if (!entryType) continue;
    // Deduplicate strictly by (source, machine scope, id) so same-named external MCPs or cross-machine entries never shadow each other.
    const scope = entry.machineId || entry.machine || entry.node || "local";
    const dedupKey = `${entry.source ?? entryType}::${scope}::${entry.id}`;
    if (dedup.has(dedupKey)) continue;
    dedup.add(dedupKey);

    const score = scoreCatalogEntry(entry, conceptGroups);
    if (score <= 0) continue;

    const rawDesc = entry.description.trim();
    const compactDesc = rawDesc.length > 200 ? rawDesc.slice(0, 199) + "…" : rawDesc;

    if (entryType === "toolbox") {
      const invokeCap = entry.invokeCapabilityId === "start_tool" ? "start_tool" : "run_tool";
      const auth = authorizeToolboxEntry ? authorizeToolboxEntry(invokeCap, entry) : { allowed: true };
      if (!auth.allowed && auth.code === "GROUP_PERMISSION_DENIED") continue;
      const invokeTool = `${SYN_LOCAL_SERVICE_ID}__${invokeCap}`;
      const toolId = entry.toolKey ?? (typeof entry.presetArgs?.toolId === "string" ? entry.presetArgs.toolId : undefined);
      const presetArgs: Record<string, unknown> = {
        ...(entry.presetArgs ?? {}),
        ...(toolId ? { toolId } : {}),
        ...(entry.node ? { targetNode: entry.node } : {}),
      };
      const effectiveAllowed = auth.allowed && entry.available;
      const denyReason = !auth.allowed ? auth.reason : !entry.available ? entry.unavailableReason : undefined;
      const card: Row = {
        name: invokeTool,
        serverId: SYN_LOCAL_SERVICE_ID,
        entryType: "toolbox",
        catalogEntryId: entry.id,
        title: entry.title,
        ...(entry.aliases?.length ? { aliases: entry.aliases } : {}),
        description: compactDesc,
        ...(toolId ? { toolId } : {}),
        targetNode: entry.node,
        machine: entry.machine,
        ...(entry.machineId ? { machineId: entry.machineId } : {}),
        presetArgs,
        callable: true,
        available: entry.available,
        ...(entry.unavailableReason ? { unavailableReason: entry.unavailableReason } : {}),
        readOnly: auth.isReadOnly ?? !entry.mutating,
        codeModeTier: "write_default_single_step",
        codeModeAdmitted: false,
        allowed: effectiveAllowed,
        ...(denyReason ? { denyReason } : {}),
        callerRole,
      };
      if (includeSchema && isRow(entry.inputSchema)) {
        card.inputSchema = entry.inputSchema;
      } else if (isRow(entry.inputSchema)) {
        const paramSummary = summarizeToolboxSchema(entry.inputSchema, summarizeInputSchema);
        if (paramSummary) card.parameters = paramSummary;
      }
      out.push({ score, sortName: `${entry.title}:${entry.id}`, serverId: SYN_LOCAL_SERVICE_ID, card });
      continue;
    }

    if (entryType === "project_tool") {
      const card: Row = {
        name: entry.id,
        serverId: SYN_LOCAL_SERVICE_ID,
        entryType: "project_tool",
        catalogEntryId: entry.id,
        title: entry.title,
        description: compactDesc,
        targetNode: entry.node,
        machine: entry.machine,
        ...(entry.machineId ? { machineId: entry.machineId } : {}),
        ...(entry.projectId ? { projectId: entry.projectId } : {}),
        ...(entry.docRelPath ? { docRelPath: entry.docRelPath } : {}),
        ...(entry.entryRelPath ? { entryRelPath: entry.entryRelPath } : {}),
        callable: false,
        available: entry.available,
        ...(entry.unavailableReason ? { unavailableReason: entry.unavailableReason } : {}),
        registerHint: "项目外层声明/候选脚本，不可直接执行；如需晋升为正式工具箱入口请经确认后调用 syn-local__create_tool 登记。",
        readOnly: true,
        codeModeTier: "write_default_single_step",
        codeModeAdmitted: false,
        allowed: false,
        callerRole,
      };
      out.push({ score, sortName: `${entry.title}:${entry.id}`, serverId: SYN_LOCAL_SERVICE_ID, card });
      continue;
    }

    const skillPath = entry.docRelPath ?? entry.entryRelPath;
    const card: Row = {
      name: entry.id,
      serverId: SYN_LOCAL_SERVICE_ID,
      entryType: "skill",
      catalogEntryId: entry.id,
      title: entry.title,
      ...(entry.aliases?.length ? { aliases: entry.aliases } : {}),
      description: compactDesc,
      targetNode: entry.node,
      machine: entry.machine,
      ...(entry.machineId ? { machineId: entry.machineId } : {}),
      ...(skillPath ? { skillPath } : {}),
      callable: false,
      available: true,
      readHint: "全局 Skill 规程说明，非可执行按钮；请读取 skillPath 指向的 SKILL.md 获取完整操作步骤。",
      readOnly: true,
      codeModeTier: "write_default_single_step",
      codeModeAdmitted: false,
      allowed: false,
      callerRole,
    };
    out.push({ score, sortName: `${entry.title}:${entry.id}`, serverId: SYN_LOCAL_SERVICE_ID, card });
  }

  return out;
}
