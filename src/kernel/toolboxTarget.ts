import { httpError } from "./db";

export type ToolboxTarget = { toolId?: unknown; name?: unknown };
type Tool = { toolId: string; name: string };

function matchLocalToolbox<T extends Tool>(input: ToolboxTarget, tools: readonly T[]): { key: string; matches: T[] } {
  const key = (typeof input.toolId === "string" && input.toolId.trim()) ||
    (typeof input.name === "string" && input.name.trim()) || "";
  if (!key) return { key: "", matches: [] };
  const byId = tools.find((t) => t.toolId === key);
  if (byId) return { key, matches: [byId] };
  const needle = key.toLowerCase();
  const exact = tools.filter((t) => t.name.toLowerCase() === needle);
  return { key, matches: exact.length ? exact : tools.filter((t) => t.name.toLowerCase().includes(needle)) };
}

export function findLocalToolboxSync<T extends Tool>(input: ToolboxTarget, tools: readonly T[]): T | undefined {
  const { matches } = matchLocalToolbox(input, tools);
  return matches.length === 1 ? matches[0] : undefined;
}

export async function resolveToolboxId(input: ToolboxTarget, list: () => Tool[] | Promise<Tool[]>): Promise<string> {
  const key = (typeof input.toolId === "string" && input.toolId.trim()) ||
    (typeof input.name === "string" && input.name.trim());
  if (!key) throw httpError(400, "请指定 toolId 或工具名");
  if (/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(key)) return key;
  const { matches } = matchLocalToolbox(input, await list());
  if (!matches.length) throw httpError(404, "找不到指定工具");
  if (matches.length > 1) throw httpError(409, "匹配到多个工具，请指定 toolId");
  return matches[0].toolId;
}
