// Decode only fields used by the gateway. Unknown subtrees (including env,
// headers and credentials) are scanned for their closing delimiter only.
import {
  readCachedMetadataSafe,
  type MetadataShape,
} from "../adapters/legacy-magpie/routerStateProjection";

export type Shape = MetadataShape;

function cloneMutable<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(cloneMutable) as unknown as T;
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.getOwnPropertyNames(value)) {
    out[key] = cloneMutable((value as Record<string, unknown>)[key]);
  }
  return out as T;
}

export function metadata(root: string, relative: string, shape: Shape): any {
  const projected = readCachedMetadataSafe(root, relative, shape);
  if (projected === undefined) return undefined;
  // Large router_state.json projections are read-only and must stay O(1) zero-copy.
  if (relative.endsWith("router_state.json")) return projected;
  return cloneMutable(projected);
}
