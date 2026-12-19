import { useUiPersistedState } from "../../ui";
import { isStringArray } from "../../store/persistedState";
import { normalizeBrandId } from "../../../shared/brandCatalog";

export const VENDOR_ORDER_KEY = "syn-ui:usage-vendor-order";

export function useVendorOrder() {
  return useUiPersistedState<string[]>(VENDOR_ORDER_KEY, [], isStringArray);
}

/** Preserve the positions of temporarily hidden providers across node switches. */
export function saveVisibleVendorOrder(previous: readonly string[], reordered: readonly string[]): string[] {
  const visible = [...new Set(reordered.filter((id) => id !== "overview").map(normalizeBrandId))];
  const all = [...new Set([...previous.map(normalizeBrandId), ...visible])];
  let index = 0;
  return all.map((id) => visible.includes(id) ? visible[index++]! : id);
}
