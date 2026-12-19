import { useEffect, useState, type ComponentProps } from "react";
import { Maximize2, Minimize2, X } from "lucide-react";
import type { ThreadRecord } from "../../../shared/protocol";
import type { NodeView } from "../../store/workbenchStore";
import { BotShortcut } from "./BotShortcut";
import { BrowserPanel } from "../BrowserPanel/BrowserPanel";
import { FileDrawer } from "../FileDrawer";
import { FloatingActionCard } from "./FloatingActionCard";
import { ProjectPanel } from "../ProjectPanel/ProjectPanel";
import { SubagentPanel, type RequestedSubagentTarget } from "./SubagentPanel";
import type { RightProjectContextState } from "./useRightProjectContext";
import { Btn, ResizableHandle, type useResizableWidth, type RightPanelMode } from "../../ui";

const RIGHT_PANEL_TITLES: Record<RightPanelMode, string> = {
  files: "项目文件",
  bot: "总控助理",
  project: "项目后续",
  subagent: "子代理",
  browser: "内置浏览器",
};

export interface AppRightCompanionDockProps {
  rightDockVisible: boolean;
  windowsDesktop: boolean;
  rightWidth: ReturnType<typeof useResizableWidth>;
  rightOpen: boolean;
  showingRoomDock: boolean;
  floatingCollapsed: boolean;
  runningCount: number;
  p0Summary: ComponentProps<typeof FloatingActionCard>["p0Summary"];
  activeThreadInfo: ComponentProps<typeof FloatingActionCard>["threadInfo"];
  onFloatingCollapsedChange: (next: boolean) => void;
  onJumpP0: () => void;
  onOpenUsage: () => void;
  setRoomDockHost: (el: HTMLDivElement | null) => void;
  shownMode: RightPanelMode;
  setRightOpen: (v: boolean) => void;
  onEnsureRightMode?: (mode: RightPanelMode) => void;
  filesExpanded?: boolean;
  onToggleFilesExpanded?: () => void;
  browserExpanded?: boolean;
  onBrowserExpandedChange?: (next: boolean) => void;
  visitedModes: Set<RightPanelMode>;
  unreadKeys?: ReadonlySet<string>;
  preview?: { nodeId: string; projectId: string };
  selected?: { nodeId: string; threadId: string };
  nodes: Record<string, NodeView>;
  node?: NodeView;
  thread?: ThreadRecord;
  showingBot: boolean;
  draftActive: boolean;
  onOpenBots: () => void;
  onManageWorkflows: (nodeId: string) => void;
  onOpenThread: (nodeId: string, threadId: string) => void;
  rightProjectContext?: RightProjectContextState;
}

export function AppRightCompanionDock({
  rightDockVisible,
  windowsDesktop,
  rightWidth,
  rightOpen,
  showingRoomDock,
  floatingCollapsed,
  runningCount,
  p0Summary,
  activeThreadInfo,
  onFloatingCollapsedChange,
  onJumpP0,
  onOpenUsage,
  setRoomDockHost,
  shownMode,
  setRightOpen,
  onEnsureRightMode,
  filesExpanded = false,
  onToggleFilesExpanded,
  browserExpanded = false,
  onBrowserExpandedChange,
  visitedModes,
  unreadKeys,
  preview,
  selected,
  nodes,
  node,
  thread,
  showingBot,
  draftActive,
  onOpenBots,
  onManageWorkflows,
  onOpenThread,
  rightProjectContext,
}: AppRightCompanionDockProps) {
  const [requestedSubagent, setRequestedSubagent] = useState<RequestedSubagentTarget>();
  const isFilesExpanded = Boolean(filesExpanded && rightDockVisible && rightOpen && shownMode === "files");
  const isBrowserExpanded = Boolean(browserExpanded && rightDockVisible && rightOpen && shownMode === "browser");
  const isPanelExpanded = isFilesExpanded || isBrowserExpanded;

  useEffect(() => {
    const onOpenSubagentDrawer = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          nodeId?: unknown;
          parentThreadId?: unknown;
          subagentThreadId?: unknown;
        }>
      ).detail;
      if (typeof detail?.subagentThreadId !== "string" || !detail.subagentThreadId) return;
      const targetId = detail.subagentThreadId;
      setRequestedSubagent((prev) => ({
        nodeId: typeof detail.nodeId === "string" && detail.nodeId ? detail.nodeId : undefined,
        parentThreadId: typeof detail.parentThreadId === "string" && detail.parentThreadId ? detail.parentThreadId : undefined,
        subagentThreadId: targetId,
        seq: (prev?.seq ?? 0) + 1,
      }));
      if (onEnsureRightMode) onEnsureRightMode("subagent");
      else setRightOpen(true);
    };
    window.addEventListener("syn:open-subagent-drawer", onOpenSubagentDrawer);
    return () => window.removeEventListener("syn:open-subagent-drawer", onOpenSubagentDrawer);
  }, [onEnsureRightMode, setRightOpen]);

  useEffect(() => {
    if (!rightDockVisible || !rightOpen) return;
    if (shownMode !== "files" && shownMode !== "subagent") return;
    if (shownMode === "files" && !isFilesExpanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.repeat || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (
        document.querySelector(
          '[aria-modal="true"], [data-testid="file-context-menu"], [data-file-inline-input="true"], [role="listbox"], [role="menu"]',
        )
      ) {
        return;
      }
      if (shownMode === "files" && isFilesExpanded) {
        e.preventDefault();
        onToggleFilesExpanded?.();
        return;
      }
      if (shownMode === "subagent") {
        e.preventDefault();
        setRightOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    rightDockVisible,
    rightOpen,
    shownMode,
    isFilesExpanded,
    onToggleFilesExpanded,
    setRightOpen,
  ]);

  return (
    <aside
      hidden={!rightDockVisible}
      id="work-panel"
      data-testid="chat-right-dock"
      aria-label="右侧工具与工作栏"
      className={`${rightDockVisible ? "flex" : "hidden"} relative h-full ${isPanelExpanded ? "min-w-0 flex-1" : "shrink-0"} flex-col bg-chat ${windowsDesktop ? "app-drag pt-10" : "pt-2.5"}`}
      style={isPanelExpanded ? undefined : { width: rightWidth.width }}
    >
      <div className="app-no-drag flex min-h-0 flex-1 flex-col gap-2.5 px-3 pb-3 pt-1">
        {rightDockVisible && !isPanelExpanded && (
          <ResizableHandle sizing={rightWidth} edge="left" label="调整右侧工作栏宽度" controls="work-panel" />
        )}
        {!floatingCollapsed && !isPanelExpanded && (
          <FloatingActionCard
            collapsed={false}
            panelExpanded={rightOpen || showingRoomDock}
            onCollapsedChange={onFloatingCollapsedChange}
            runningCount={runningCount}
            p0Summary={p0Summary}
            onJumpP0={onJumpP0}
            onOpenUsage={onOpenUsage}
            threadInfo={activeThreadInfo}
          />
        )}
        <div
          ref={setRoomDockHost}
          hidden={!showingRoomDock}
          data-testid="room-dock-slot"
          className={showingRoomDock ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden"}
        />
        <div
          hidden={!rightOpen}
          data-testid="right-panel-body"
          className={
            rightOpen
              ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background/85 ring-1 ring-border/80 shadow-[0_1px_4px_rgba(0,0,0,0.03)] dark:bg-card dark:shadow-none"
              : "hidden"
          }
        >
          {shownMode !== "browser" && shownMode !== "project" && (
            <div className="flex h-9 shrink-0 items-center justify-between bg-secondary/45 px-3 text-xs">
              <span className="font-medium text-foreground">{RIGHT_PANEL_TITLES[shownMode]}</span>
              <div className="flex items-center gap-1">
                {shownMode === "files" && onToggleFilesExpanded && (
                  <Btn
                    size="xs"
                    variant="ghost"
                    data-testid="file-drawer-expand-toggle"
                    pressed={isFilesExpanded}
                    aria-label={isFilesExpanded ? "还原文件栏" : "放大文件管理器"}
                    title={isFilesExpanded ? "还原原栏宽（Esc）" : "放大占满工作区"}
                    onClick={onToggleFilesExpanded}
                    className="h-6 gap-1 px-1.5"
                  >
                    {isFilesExpanded ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
                    <span>{isFilesExpanded ? "还原" : "放大"}</span>
                  </Btn>
                )}
                <Btn
                  size="xs"
                  variant="ghost"
                  aria-label="收起右侧栏"
                  title="收起展开面板"
                  onClick={() => setRightOpen(false)}
                  className="size-6 justify-center px-0"
                >
                  <X size={13} />
                </Btn>
              </div>
            </div>
          )}
          {visitedModes.has("browser") && (
            <div hidden={shownMode !== "browser"} className={shownMode === "browser" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
              <BrowserPanel active={rightDockVisible && rightOpen && shownMode === "browser"} fullscreen={isBrowserExpanded} onFullscreenChange={onBrowserExpandedChange} onClose={() => setRightOpen(false)} />
            </div>
          )}
          {visitedModes.has("files") && (preview || (node && thread)) && (
            <div hidden={shownMode !== "files"} className={shownMode === "files" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
              <FileDrawer
                key={preview ? `preview:${preview.nodeId}:${preview.projectId}` : JSON.stringify(selected)}
                node={preview ? nodes[preview.nodeId] : node}
                thread={preview ? undefined : thread}
                previewProjectId={preview?.projectId}
                expanded={isFilesExpanded}
                onClose={() => setRightOpen(false)}
              />
            </div>
          )}
          {visitedModes.has("bot") && (
            <div hidden={shownMode !== "bot"} className={shownMode === "bot" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
              <BotShortcut
                fullHeight
                open={showingBot}
                setOpen={(v) => setRightOpen(v)}
                onClose={() => setRightOpen(false)}
                openFull={onOpenBots}
                onManageWorkflows={onManageWorkflows}
              />
            </div>
          )}
          {visitedModes.has("project") && rightProjectContext && (
            <div hidden={shownMode !== "project"} className={shownMode === "project" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
              <ProjectPanel
                active={rightDockVisible && rightOpen && shownMode === "project"}
                context={rightProjectContext}
                onOpenThread={onOpenThread}
                onClose={() => setRightOpen(false)}
              />
            </div>
          )}
          {visitedModes.has("subagent") && (
            <div hidden={shownMode !== "subagent"} className={shownMode === "subagent" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
              <SubagentPanel
                active={rightDockVisible && rightOpen && shownMode === "subagent"}
                node={node}
                nodes={nodes}
                thread={draftActive ? undefined : thread}
                unreadKeys={unreadKeys}
                openThread={onOpenThread}
                requestedSubagent={requestedSubagent}
                onClose={() => setRightOpen(false)}
              />
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}
