import { SelectMenu } from "../ui";
import type { usePageNode } from "../store/cachedReadHook";

/** The `usePageNode()` projection every node-scoped page already holds. */
export type PageNodeState = Pick<ReturnType<typeof usePageNode>, "online" | "nodeId" | "choose">;

export interface NodePickerProps {
  page: PageNodeState;
  /** Accessible label; defaults to 「切换机器」. */
  ariaLabel?: string;
  size?: "xs" | "sm";
  /** Render even with a single online node (default: hidden below two nodes). */
  showWhenSingle?: boolean;
  className?: string;
  "data-testid"?: string;
}

/**
 * Single node switcher for node-scoped pages (knowledge, renewals, resources, workflows…).
 * Replaces the copies that lived inside MemoryView and were re-imported by sibling pages.
 */
export function NodePicker({ page, ariaLabel = "切换机器", size = "sm", showWhenSingle = false, className, ...rest }: NodePickerProps) {
  if (page.online.length < (showWhenSingle ? 1 : 2)) return null;
  const select = (
    <SelectMenu
      ariaLabel={ariaLabel}
      size={size}
      value={page.nodeId ?? ""}
      onChange={page.choose}
      options={page.online.map(({ config }) => ({ value: config.nodeId, label: config.label }))}
    />
  );
  if (!className && !rest["data-testid"]) return select;
  return (
    <span className={className} data-testid={rest["data-testid"]}>
      {select}
    </span>
  );
}
