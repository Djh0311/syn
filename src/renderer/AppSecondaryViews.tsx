import { lazy, Suspense } from "react";
import type { KbDoc } from "../shared/protocol";
import { ArchivedView } from "./features/archived/ArchivedView";
import { CapabilitiesView, type CapabilitiesTab } from "./features/capabilities/CapabilitiesView";
import type { KbJumpTarget } from "./features/memory/MemoryView";
import { SettingsView } from "./features/settings/SettingsView";
import type { ViewId } from "./widgets/AppShell/Sidebar";
import type { TodoInboxTarget } from "./features/todo/UnifiedInboxPane";
import { UsageView, type UsageTab } from "./features/usage/UsageView";

const AuditView = lazy(() => import("./features/audit/AuditView"));
const OpsView = lazy(() => import("./features/ops/OpsView").then((m) => ({ default: m.OpsView })));
const TodoInboxView = lazy(() => import("./features/todo/UnifiedInboxPane").then((m) => ({ default: m.TodoInboxView })));
const MemoryView = lazy(() => import("./features/memory/MemoryView").then((m) => ({ default: m.MemoryView })));

export interface AppSecondaryViewsProps {
  view: ViewId;
  opsDevice?: string;
  trashFirst: boolean;
  capabilitiesInitialTab?: { tab: CapabilitiesTab; seq: number };
  usageInitialTab?: { tab: UsageTab; seq: number };
  inboxFocusSeq: number;
  inboxTarget?: TodoInboxTarget;
  kbJumpTarget?: KbJumpTarget;
  morningJumpSeq: number;
  handleSetView: (next: ViewId) => void;
  openGatewaySettings: () => void;
  openMachineDialog: () => void;
  openTrash: () => void;
  openBrowserPanel: () => void;
  openThread: (nodeId: string, threadId: string) => void;
  handleNewChat: (target?: { fresh?: boolean; workflowIds?: string[]; nodeId?: string; projectId?: string }) => void;
  choosePageNode: (nodeId: string) => void;
  setKbJumpTarget: (target: KbJumpTarget | undefined) => void;
  setUsageInitialTab: (tab: { tab: UsageTab; seq: number } | undefined) => void;
  setOpsDevice: (device: string | undefined) => void;
  askWithDoc: (nodeId: string, doc: KbDoc) => Promise<void>;
}

export function AppSecondaryViews({
  view,
  opsDevice,
  trashFirst,
  capabilitiesInitialTab,
  usageInitialTab,
  inboxFocusSeq,
  inboxTarget,
  kbJumpTarget,
  morningJumpSeq,
  handleSetView,
  openGatewaySettings,
  openMachineDialog,
  openTrash,
  openBrowserPanel,
  openThread,
  handleNewChat,
  choosePageNode,
  setKbJumpTarget,
  setUsageInitialTab,
  setOpsDevice,
  askWithDoc,
}: AppSecondaryViewsProps) {
  if (view === "settings") {
    return (
      <SettingsView
        gateway={openGatewaySettings}
        machines={openMachineDialog}
        trash={openTrash}
        openMcp={() => handleSetView("mcp")}
      />
    );
  }
  if (view === "capabilities" || view === "workflows" || view === "toolbox" || view === "mcp" || view === "renewals") {
    return (
      <CapabilitiesView
        initialTab={capabilitiesInitialTab ?? (view === "renewals" ? { tab: "renewals", seq: 0 } : undefined)}
        onNewChat={handleNewChat}
        openChat={() => handleSetView("chat")}
        openMachines={openMachineDialog}
        openOps={() => handleSetView("ops")}
        openTrash={openTrash}
        openBrowser={openBrowserPanel}
      />
    );
  }
  if (view === "archived") {
    return <ArchivedView openThread={openThread} onOpenTrash={openTrash} />;
  }
  if (view === "usage") {
    return (
      <UsageView
        initialTab={usageInitialTab}
        openRenewals={() => handleSetView("renewals")}
        openOps={(id) => {
          setOpsDevice(id);
          handleSetView("ops");
        }}
      />
    );
  }
  return (
    <Suspense fallback={<main className="m-auto text-xs text-muted-foreground">正在打开…</main>}>
      {view === "ops" ? (
        <OpsView initialDevice={opsDevice} />
      ) : view === "audit" ? (
        <AuditView
          trashFirst={trashFirst}
          openSettings={() => handleSetView("settings")}
          onNavigate={(nav) => {
            if (nav.kind === "thread") openThread(nav.nodeId, nav.threadId);
            else if (nav.kind === "kb") {
              choosePageNode(nav.nodeId);
              setKbJumpTarget({ nodeId: nav.nodeId, relPath: nav.relPath, seq: Date.now() });
              handleSetView("memory");
            } else if (nav.kind === "usage") {
              setUsageInitialTab({ tab: nav.tab ?? "accounts", seq: Date.now() });
              handleSetView("usage");
            } else {
              handleSetView(nav.view);
            }
          }}
        />
      ) : view === "todo" ? (
        <TodoInboxView
          inboxFocusSeq={inboxFocusSeq}
          inboxTarget={inboxTarget}
          openMemory={() => handleSetView("memory")}
          openKbDoc={(targetNodeId, relPath) => {
            choosePageNode(targetNodeId);
            setKbJumpTarget({ nodeId: targetNodeId, relPath, seq: Date.now() });
            handleSetView("memory");
          }}
          openOps={(id) => {
            setOpsDevice(id);
            handleSetView("ops");
          }}
          openThread={openThread}
          openRenewals={() => handleSetView("renewals")}
          openView={handleSetView}
          openUsage={(tab) => {
            setUsageInitialTab(tab ? { tab, seq: Date.now() } : undefined);
            handleSetView("usage");
          }}
        />
      ) : (
        <MemoryView
          askWithDoc={askWithDoc}
          kbJumpTarget={kbJumpTarget}
          morningJumpSeq={morningJumpSeq}
          openThread={openThread}
        />
      )}
    </Suspense>
  );
}
