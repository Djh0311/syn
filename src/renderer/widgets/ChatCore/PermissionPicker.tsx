import type { PermissionMode } from "../../../shared/protocol";
import { SelectMenu } from "../../ui";

/** The only three permission levels anywhere in the product, always in this order. */
export const permissionLabels: Record<PermissionMode, string> = { ask: "每步都问", auto: "自动", bypass: "完全访问" };
/** One line each so the menu explains itself: what the agent may do without asking. */
export const permissionHints: Record<PermissionMode, string> = {
  ask: "改文件、跑命令前都先问你",
  auto: "读写文件自动允许，运行命令仍会问你",
  bypass: "全部自动允许，不再询问（请谨慎）",
};
export const permissionModes = Object.keys(permissionLabels) as PermissionMode[];

/**
 * Exactly three choices. When nothing is set explicitly (`value` null/undefined) the item that is
 * actually in effect (`inherited ?? "ask"`) is highlighted, so the menu never shows a 4th "follow default" row.
 */
export function PermissionPicker({ value, inherited, project, disabled, change }: {
  value?: PermissionMode | null; inherited?: PermissionMode; project?: boolean; disabled?: boolean;
  change: (mode: PermissionMode) => void;
}) {
  const effective = value ?? inherited ?? "ask";
  return <SelectMenu size="xs" variant={project ? "default" : "ghost"} disabled={disabled} ariaLabel={project ? "默认权限模式" : "对话权限模式"}
    value={effective} onChange={v => change(v as PermissionMode)}
    className={!project ? "shrink-0 text-muted-foreground hover:text-foreground" : undefined}
    options={permissionModes.map(mode => ({ value: mode, label: permissionLabels[mode], description: permissionHints[mode] }))} />;
}
