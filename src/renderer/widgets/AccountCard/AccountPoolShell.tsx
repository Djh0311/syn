import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Btn, Card, cn } from "../../ui";

export interface AccountPoolShellProps {
  icon: ReactNode;
  title: string;
  badges?: ReactNode;
  countText?: string;
  updatedAtText?: string;
  nodeSwitcher?: ReactNode;
  actions?: ReactNode;
  topBar?: ReactNode;
  notices?: ReactNode;
  emptyState?: ReactNode;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  gridClassName?: string;
  className?: string;
  testId?: string;
  children?: ReactNode;
}

/**
 * Unified outer shell for the four standalone account/channel groups
 * (OpenCode, OMP, Standard API Key, Pure Labor) aligned with UsageAccountPools.
 */
export function AccountPoolShell({
  icon,
  title,
  badges,
  countText,
  updatedAtText,
  nodeSwitcher,
  actions,
  topBar,
  notices,
  emptyState,
  collapsible = true,
  defaultCollapsed = false,
  gridClassName,
  className,
  testId,
  children,
}: AccountPoolShellProps) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);

  return (
    <Card
      data-testid={testId}
      className={cn("@container scroll-mt-4 space-y-2.5 p-3.5 text-xs transition-shadow", className)}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="shrink-0">{icon}</span>
        <h3 className="text-[13px] font-semibold text-foreground">{title}</h3>
        {badges}
        {countText && <span className="num text-[11px] text-muted-foreground">{countText}</span>}
        {updatedAtText && <span className="text-[11px] text-muted-foreground">{updatedAtText}</span>}
        {nodeSwitcher && <div className="shrink-0">{nodeSwitcher}</div>}

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {actions}
          {collapsible && (
            <Btn
              size="xs"
              variant="ghost"
              aria-expanded={!collapsed}
              data-testid={testId ? `${testId}-collapse` : undefined}
              onClick={() => setCollapsed((prev) => !prev)}
            >
              {collapsed ? "展开" : "收起"}
              {collapsed ? <ChevronDown size={11} aria-hidden /> : <ChevronUp size={11} aria-hidden />}
            </Btn>
          )}
        </div>
      </div>

      {!collapsed && (
        <>
          {topBar && <div className="rounded-lg bg-sidebar/45 px-2.5 py-2">{topBar}</div>}
          {notices}
          {emptyState ? (
            emptyState
          ) : children ? (
            <div className={cn("grid grid-cols-1 gap-3 @[680px]:grid-cols-2 @[1050px]:grid-cols-3", gridClassName)}>
              {children}
            </div>
          ) : null}
        </>
      )}
    </Card>
  );
}
