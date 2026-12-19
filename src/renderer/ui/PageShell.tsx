import type { ReactNode } from "react";
import { cn } from "./primitives";

export interface PageShellProps {
  header?: ReactNode;
  subBar?: ReactNode;
  sidebar?: ReactNode;
  sidebarClassName?: string;
  children: ReactNode;
  /** Constrains reading width to `max-w-3xl mx-auto` when true; defaults to full-width comfortable layout (`px-6 py-4`). */
  prose?: boolean;
  /** Enables independent inner vertical scroll (`min-h-0 flex-1 overflow-y-auto`); set false for split-pane layouts managing their own columns. */
  scroll?: boolean;
  className?: string;
  contentClassName?: string;
  "data-testid"?: string;
}

/**
 * Fixed-viewport page shell with pinned header/subBar, optional left sidebar,
 * independent inner container scroll, and full-width comfortable padding (`24px` horizontal).
 */
export function PageShell({
  header,
  subBar,
  sidebar,
  sidebarClassName,
  children,
  prose = false,
  scroll = true,
  className,
  contentClassName,
  "data-testid": dataTestId,
}: PageShellProps) {
  return (
    <div
      data-testid={dataTestId}
      className={cn("flex h-full min-h-0 w-full flex-col overflow-clip bg-background", className)}
    >
      {header}
      {subBar}
      <div className="flex min-h-0 flex-1 overflow-clip">
        {sidebar && (
          <aside className={cn("flex min-h-0 shrink-0 flex-col overflow-y-auto", sidebarClassName)}>
            {sidebar}
          </aside>
        )}
        <div
          data-page-shell-body=""
          className={cn(
            "min-h-0 flex-1",
            scroll ? "overflow-y-auto" : "flex flex-col overflow-clip",
          )}
        >
          <div
            data-page-shell-content=""
            className={cn(
              "w-full px-6 py-4",
              prose && "mx-auto max-w-3xl",
              !scroll && "flex min-h-0 flex-1 flex-col",
              contentClassName,
            )}
          >
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
