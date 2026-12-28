import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";
import { Plug } from "lucide-react";
import { toast } from "sonner";
import type { SkillSummary } from "../../../shared/protocol";
import * as wb from "../../store/workbenchStore";
import { useRenewals } from "../../store/useRenewals";
import { useWorkflows } from "../../store/useWorkflows";
import { NodePicker } from "../../widgets/NodePicker";
import { HarnessResourceView } from "./HarnessResourceView";
import { McpPanel, buildMcpDisplayItems, summarizeMcpDisplayItems } from "./McpPanel";
import { RenewalsView } from "./RenewalsView";
import { SkillsResourceView } from "./SkillsResourceView";
import { ToolboxView } from "./ToolboxView";
import WorkflowsView from "./WorkflowsView";
import { Btn, Card, EmptyState, PageHeader, PageShell, cn, useUiPersistedState } from "../../ui";
import { AlertBanner } from "../../ui/AlertBanner";

const ManusConfigDrawer = lazy(() =>
  import("./ManusConfigDrawer").then((m) => ({ default: m.ManusConfigDrawer })),
);

export type CapabilitiesTab = "mcp" | "workflows" | "skills" | "harness" | "renewals" | "toolbox";
const isCapabilitiesTab = (v: unknown): v is CapabilitiesTab =>
  v === "mcp" || v === "workflows" || v === "skills" || v === "harness" || v === "renewals" || v === "toolbox";

export function CapabilitiesView({
  initialTab,
  onNewChat,
  onPrepareDraft,
  openChat,
  openMachines,
  openTrash,
  openOps,
}: {
  initialTab?: { tab: CapabilitiesTab; seq: number };
  onNewChat: (target: { nodeId: string; workflowIds: string[]; projectId?: string }) => void;
  onPrepareDraft?: (nodeId: string, text: string, projectId?: string) => void;
  openChat: () => void;
  openMachines: () => void;
  openTrash: () => void;
  openOps?: () => void;
}) {
  const [tab, setTab] = useUiPersistedState<CapabilitiesTab>(
    "syn-ui:capabilities-tab",
    "mcp",
    isCapabilitiesTab,
  );
  useEffect(() => {
    if (initialTab) setTab(isCapabilitiesTab(initialTab.tab) ? initialTab.tab : "mcp");
  }, [initialTab?.seq, initialTab?.tab, setTab]);

  const page = wb.usePageNode();
  const allNodes = wb.useWorkbench((s) => s.nodes);
  const mcpRevision = wb.useWorkbench((s) => s.mcpRevision);
  const activeNode = page.nodeId ? allNodes[page.nodeId] : undefined;

  const workflowsResult = useWorkflows(page.nodeId);
  const workflows = workflowsResult?.data?.items ?? [];
  const renewalsResult = useRenewals(page);
  const renewalCount = renewalsResult?.data?.items?.length ?? 0;

  const toolRows = useMemo(
    () => (activeNode?.status === "online" ? (activeNode.snapshot?.tools ?? []).map((tool) => ({ node: activeNode, tool })) : []),
    [activeNode],
  );

  const mcpList = wb.useNodeRead(
    page.nodeId,
    mcpRevision,
    useCallback(
      (signal: AbortSignal) => wb.governanceClient(page.nodeId).listMcpConnectionRecords(signal),
      [page.nodeId],
    ),
  );
  const manusStatusRead = wb.useNodeRead(
    activeNode?.status === "online" ? page.nodeId : "",
    mcpRevision,
    useCallback(
      () => wb.invokeCapability(page.nodeId, "manus_config_get", {}).then((r) => r.result as { configured?: boolean; lastTestOk?: boolean | null; lastTestedAt?: string | null }),
      [page.nodeId],
    ),
  );

  const mcpDisplayItems = useMemo(() => buildMcpDisplayItems(mcpList?.data, manusStatusRead?.data), [mcpList?.data, manusStatusRead?.data]);
  const mcpSummary = useMemo(() => summarizeMcpDisplayItems(mcpDisplayItems), [mcpDisplayItems]);
  const harnessTemplates = wb.useNodeRead(
    page.nodeId,
    mcpRevision,
    useCallback((signal: AbortSignal) => wb.client(page.nodeId).listHarnessTemplates(signal), [page.nodeId]),
  );
  const harnessCount = harnessTemplates?.data?.length ?? 0;

  const skillsSummaryRead = wb.useNodeRead(
    page.nodeId,
    mcpRevision,
    useCallback((signal: AbortSignal) => wb.client(page.nodeId).listSkills(signal), [page.nodeId]),
  );
  const [liveSkillCount, setLiveSkillCount] = useState<number | undefined>(undefined);
  useEffect(() => {
    setLiveSkillCount(undefined);
  }, [page.nodeId]);
  const skillCount = liveSkillCount ?? skillsSummaryRead?.data?.items.length ?? 0;

  const handleUseSkill = useCallback(
    (skill: SkillSummary, targetNodeId: string) => {
      const state = wb.useWorkbench.getState();
      const targetNode = state.nodes[targetNodeId];
      if (!targetNode || targetNode.status !== "online" || !targetNode.snapshot) {
        toast.error(`目标机器「${skill.machineName || targetNodeId}」当前离线，未切换到本机`);
        return;
      }
      const promptText = `请使用「${skill.name}」技能（/${skill.name}）：\n`;
      if (onPrepareDraft) {
        onPrepareDraft(targetNodeId, promptText, skill.projectId);
        return;
      }
      if (skill.projectId) {
        if (
          state.draftBotChat ||
          state.pendingDocRef ||
          wb.hasUnsentDraft(state.draftChat) ||
          wb.hasUnsentDraft(state.savedDraftChat)
        ) {
          toast.info("当前已有未发送草稿，请先发送或清空后再带入 Skill");
          return;
        }
        const started = wb.startNewChat({ fresh: true, nodeId: targetNodeId, projectId: skill.projectId });
        if (!started) {
          toast.error("目标机器或项目暂不可用，未切换到本机");
          return;
        }
        wb.updateDraftChat({ text: promptText });
        wb.useWorkbench.setState((s) => ({ mainOpenSeq: s.mainOpenSeq + 1, mainOpenTarget: "draft" }));
        openChat();
        return;
      }
      const outcome = wb.openPreparedDraft(targetNodeId, promptText);
      if (outcome === "opened") {
        openChat();
      } else if (outcome === "occupied") {
        toast.info("当前已有未发送草稿，请先发送或清空后再带入 Skill");
      } else {
        toast.error(`目标机器「${skill.machineName || targetNodeId}」暂不可用，未切换到本机`);
      }
    },
    [onPrepareDraft, openChat],
  );

  const [manusOpen, setManusOpen] = useState(false);

  const tabItems: { v: CapabilitiesTab; label: string; count?: string }[] = [
    {
      v: "mcp",
      label: "MCP",
      count: mcpSummary.total ? `${mcpSummary.readyCount}/${mcpSummary.total}` : undefined,
    },
    {
      v: "workflows",
      label: "工作流",
      count: workflows.length ? String(workflows.length) : undefined,
    },
    {
      v: "skills",
      label: "Skill",
      count: skillCount ? String(skillCount) : undefined,
    },
    {
      v: "harness",
      label: "Harness",
      count: harnessCount ? String(harnessCount) : undefined,
    },
    {
      v: "toolbox",
      label: "工具箱",
      count: toolRows.length ? String(toolRows.length) : undefined,
    },
    {
      v: "renewals",
      label: "续费",
      count: renewalCount ? String(renewalCount) : undefined,
    },
  ];

  const subBar = (
    <div
      data-testid="capabilities-subbar"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-background px-6 text-xs"
    >
      <div
        role="tablist"
        aria-label="资源分类"
        data-testid="capabilities-tabs"
        className="flex items-center gap-5"
      >
        {tabItems.map((item) => {
          const active = tab === item.v;
          return (
            <button
              key={item.v}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`capabilities-tab-${item.v}`}
              onClick={() => setTab(item.v)}
              className={cn(
                "relative inline-flex items-center gap-1.5 border-b-2 py-2.5 text-[13px] transition-colors",
                active
                  ? "border-primary font-semibold text-foreground"
                  : "border-transparent font-normal text-muted-foreground hover:text-foreground",
              )}
            >
              <span>{item.label}</span>
              {item.count !== undefined && (
                <span
                  className={cn(
                    "num rounded-full px-1.5 py-px text-[10.5px] leading-4",
                    active ? "bg-primary/12 text-primary" : "bg-secondary text-muted-foreground",
                  )}
                >
                  {item.count}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div className="flex items-center gap-2 py-1.5">
        <NodePicker page={page} />
      </div>
    </div>
  );

  return (
    <main
      data-testid="capabilities-view"
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden text-[13px]"
    >
      <PageShell header={<PageHeader title="资源" />} subBar={subBar}>
        {tab === "mcp" && mcpList?.error && (
          <AlertBanner variant="warning" className="mb-3">
            外部工具（MCP）列表读取失败：{mcpList.error}
          </AlertBanner>
        )}
        {tab === "workflows" && workflowsResult?.error && (
          <AlertBanner variant="warning" className="mb-3">
            工作流列表读取失败：{workflowsResult.error}
          </AlertBanner>
        )}

        {tab === "mcp" && (
          <div className="w-full">
            {page.nodeId ? (
              <McpPanel
                key={page.nodeId}
                nodeId={page.nodeId}
                openTrash={openTrash}
                onOpenManus={() => setManusOpen(true)}
              />
            ) : (
              <Card>
                <EmptyState
                  icon={<Plug size={22} />}
                  title="没有在线的机器"
                  hint="先连接一台机器，就能在这里管理它的外部工具连接和授权。"
                  action={
                    <Btn variant="solid" onClick={openMachines}>
                      管理机器
                    </Btn>
                  }
                />
              </Card>
            )}
          </div>
        )}

        {tab === "workflows" && <WorkflowsView embedded onNewChat={onNewChat} />}

        {tab === "skills" && (
          <SkillsResourceView
            nodeId={page.nodeId}
            openMachines={openMachines}
            onUseSkill={handleUseSkill}
            onCountChange={setLiveSkillCount}
          />
        )}

        {tab === "harness" && <HarnessResourceView nodeId={page.nodeId} openMachines={openMachines} />}

        {tab === "toolbox" && <ToolboxView embedded openChat={openChat} onOpenOps={openOps} />}

        {tab === "renewals" && <RenewalsView embedded openChat={openChat} />}
      </PageShell>

      {manusOpen && (
        <Suspense fallback={null}>
          <ManusConfigDrawer
            open={manusOpen}
            onClose={() => {
              setManusOpen(false);
              wb.useWorkbench.setState((s) => ({ mcpRevision: s.mcpRevision + 1 }));
            }}
            nodeId={page.nodeId}
          />
        </Suspense>
      )}
    </main>
  );
}
