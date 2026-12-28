import { useCallback, useEffect, useMemo, useState } from "react";
import { Archive, ArchiveRestore, Bot, ChevronDown, ChevronRight, Clock, Folder, Settings, Trash2, Users } from "lucide-react";
import { toast } from "sonner";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import { isBotOwnedThread, isRolloverRetiredThread } from "../../../shared/contracts/botLifecycle";
import type { DiscussionRoomSummary } from "../../../shared/contracts/rooms";
import { formatRelativeTime } from "../../../shared/format";
import type { BotRecord, ProjectRecord } from "../../../shared/protocol";
import { listRooms, updateRoom, useRoomsRevision } from "../../store/roomsClient";
import { deleteThread, errorLabel, updateBot, updateProject, updateThread, useWorkbench } from "../../store/workbenchStore";
import {
  AlertBanner,
  Btn,
  Card,
  EmptyState,
  PageHeader,
  PageShell,
  PageSubBar,
  SearchInput,
  Seg,
  SelectMenu,
  Tag,
  formatTime,
  useUiPersistedState,
} from "../../ui";
import { ThreadBrandIcon } from "../../widgets/BrandIcons";
import { entryDisplayName, resolveTriggerModelDisplay } from "../../widgets/ChatCore/ModelPicker";
import { ProjectSettingsModal } from "../../widgets/ProjectSettingsModal";

export type ArchivedTab = "threads" | "rooms" | "bots" | "projects";
const isArchivedTab = (v: unknown): v is ArchivedTab => v === "threads" || v === "rooms" || v === "bots" || v === "projects";

interface ArchivedRoomItem {
  nodeId: string;
  nodeLabel: string;
  online: boolean;
  room: DiscussionRoomSummary;
}

export function ArchivedView({
  openThread,
  onOpenTrash,
}: {
  openThread: (nodeId: string, threadId: string) => void;
  onOpenTrash?: () => void;
}) {
  const nodesMap = useWorkbench((s) => s.nodes);
  const nodes = useMemo(() => Object.values(nodesMap), [nodesMap]);
  const multiNode = nodes.length > 1;
  const roomsRevision = useRoomsRevision();

  const [tab, setTab] = useUiPersistedState<ArchivedTab>("syn-ui:archived-tab", "threads", isArchivedTab);
  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useUiPersistedState<string>("syn-ui:archived-project-filter", "all");
  const [nodeFilter, setNodeFilter] = useUiPersistedState<string>("syn-ui:archived-node-filter", "all");
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [expandedParents, setExpandedParents] = useState<Set<string>>(() => new Set());
  const [projectSettings, setProjectSettings] = useState<{ nodeId: string; project: ProjectRecord }>();

  const [archivedRooms, setArchivedRooms] = useState<ArchivedRoomItem[]>([]);
  const [roomsLoading, setRoomsLoading] = useState(false);
  const [roomsError, setRoomsError] = useState("");

  const onlineNodeKey = nodes
    .filter((n) => n.status === "online")
    .map((n) => n.config.nodeId)
    .sort()
    .join(",");

  const loadArchivedRooms = useCallback(async () => {
    const onlineNodes = nodes.filter((n) => n.status === "online");
    if (!onlineNodes.length) {
      setArchivedRooms([]);
      setRoomsError("");
      return;
    }
    setRoomsLoading(true);
    try {
      const settled = await Promise.allSettled(
        onlineNodes.map(async (n) => {
          const list = await listRooms(n.config.nodeId, true);
          return list
            .filter((r) => r.archived)
            .map((room): ArchivedRoomItem => ({
              nodeId: n.config.nodeId,
              nodeLabel: n.config.label,
              online: true,
              room,
            }));
        }),
      );
      const items: ArchivedRoomItem[] = [];
      let firstError = "";
      for (const res of settled) {
        if (res.status === "fulfilled") {
          items.push(...res.value);
        } else if (!firstError) {
          firstError = errorLabel(res.reason);
        }
      }
      items.sort((a, b) => b.room.updatedAt.localeCompare(a.room.updatedAt));
      setArchivedRooms(items);
      setRoomsError(items.length === 0 && firstError ? firstError : "");
    } finally {
      setRoomsLoading(false);
    }
  }, [onlineNodeKey]);

  useEffect(() => {
    void loadArchivedRooms();
  }, [loadArchivedRooms, roomsRevision]);

  const { rows, projectOptions, archivedProjects, archivedBots } = useMemo(() => {
    const projectMap = new Map<string, string>();
    const items: {
      nodeId: string;
      nodeLabel: string;
      online: boolean;
      threadId: string;
      parentThreadId?: string;
      isSubagent: boolean;
      title: string;
      projectKey: string;
      projectName: string;
      entryId: string;
      entryLabel: string;
      modelId?: string;
      modelLabel?: string;
      defaultModelByEntry?: Record<string, string>;
      originKind?: string;
      status: string;
      lastActivityAt: string;
    }[] = [];
    const projItems: {
      nodeId: string;
      nodeLabel: string;
      online: boolean;
      project: ProjectRecord;
      threadCount: number;
    }[] = [];
    const botItems: {
      nodeId: string;
      nodeLabel: string;
      online: boolean;
      bot: BotRecord;
      entryLabel: string;
    }[] = [];

    for (const n of nodes) {
      const snap = n.snapshot;
      if (!snap) continue;
      const nonSystemProjects = snap.projects.filter((p) => !p.isSystem);
      const projects = new Map(nonSystemProjects.map((p) => [p.projectId, p]));
      const defaultModelByEntry: Record<string, string> = {};
      for (const entry of snap.entries ?? []) {
        const candidate = entry.defaultModelId?.trim() || entry.models?.[0]?.modelId?.trim();
        if (!candidate) continue;
        defaultModelByEntry[entry.id] = candidate;
        const canonical = normalizeBrandId(entry.id);
        if (canonical !== "unknown" && !defaultModelByEntry[canonical]) {
          defaultModelByEntry[canonical] = candidate;
        }
      }

      for (const proj of nonSystemProjects) {
        if (!proj.archived) continue;
        const threadCount = snap.threads.filter(
          (t) =>
            t.projectId === proj.projectId &&
            t.originKind !== "room" &&
            !isRolloverRetiredThread(t) &&
            !isBotOwnedThread(t),
        ).length;
        projItems.push({
          nodeId: n.config.nodeId,
          nodeLabel: n.config.label,
          online: n.status === "online",
          project: proj,
          threadCount,
        });
      }

      for (const bot of snap.bots ?? []) {
        if (!bot.archived) continue;
        const entry = snap.entries.find((e) => e.id === bot.entryId);
        botItems.push({
          nodeId: n.config.nodeId,
          nodeLabel: n.config.label,
          online: n.status === "online",
          bot,
          entryLabel: entryDisplayName(entry ?? { id: bot.entryId, label: bot.entryId }),
        });
      }

      for (const t of snap.threads) {
        if (!t.archived || t.originKind === "room" || isRolloverRetiredThread(t) || isBotOwnedThread(t)) continue;
        const proj = projects.get(t.projectId);
        if (!proj) continue;
        const projectKey = `${n.config.nodeId}::${proj.projectId}`;
        projectMap.set(projectKey, multiNode ? `${proj.name} · ${n.config.label}` : proj.name);
        const entry = snap.entries.find((e) => e.id === t.entryId);
        let modelLabel: string | undefined;
        if (t.modelId) {
          if (entry) {
            const disp = resolveTriggerModelDisplay(entry, t.modelId);
            modelLabel = disp.unavailable ? t.modelId : disp.name + (disp.effort ? " · " + disp.effort : "");
          } else {
            modelLabel = t.modelId;
          }
        }
        items.push({
          nodeId: n.config.nodeId,
          nodeLabel: n.config.label,
          online: n.status === "online",
          threadId: t.threadId,
          parentThreadId: t.parentThreadId ?? undefined,
          isSubagent: Boolean(t.parentThreadId && !isBotOwnedThread(t)),
          title: t.title,
          projectKey,
          projectName: proj.name,
          entryId: t.entryId,
          entryLabel: entryDisplayName(entry ?? { id: t.entryId, label: t.entryId }),
          modelId: t.modelId,
          modelLabel,
          defaultModelByEntry,
          originKind: t.originKind,
          status: t.status,
          lastActivityAt: t.lastActivityAt,
        });
      }
    }
    items.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
    projItems.sort(
      (a, b) => b.project.updatedAt.localeCompare(a.project.updatedAt) || a.project.name.localeCompare(b.project.name),
    );
    botItems.sort(
      (a, b) => b.bot.updatedAt.localeCompare(a.bot.updatedAt) || a.bot.name.localeCompare(b.bot.name),
    );
    return {
      rows: items,
      projectOptions: [
        { value: "all", label: "全部项目" },
        ...[...projectMap.entries()].map(([value, label]) => ({ value, label })),
      ],
      archivedProjects: projItems,
      archivedBots: botItems,
    };
  }, [nodes, multiNode]);

  const needle = query.trim().toLowerCase();
  const effectiveNodeFilter =
    nodeFilter !== "all" && !nodes.some((n) => n.config.nodeId === nodeFilter) ? "all" : nodeFilter;
  const effectiveProjectFilter =
    projectFilter !== "all" && !projectOptions.some((option) => option.value === projectFilter) ? "all" : projectFilter;

  const visible = rows.filter(
    (r) =>
      (effectiveNodeFilter === "all" || r.nodeId === effectiveNodeFilter) &&
      (effectiveProjectFilter === "all" || r.projectKey === effectiveProjectFilter) &&
      (!needle || r.title.toLowerCase().includes(needle) || r.projectName.toLowerCase().includes(needle)),
  );

  const groupedVisible = useMemo(() => {
    type Row = (typeof rows)[number];
    const rowByNodeThread = new Map<string, Row>();
    for (const r of rows) rowByNodeThread.set(`${r.nodeId}:${r.threadId}`, r);
    const visibleSet = new Set(visible.map((r) => `${r.nodeId}:${r.threadId}`));

    const resolveArchivedRootKey = (r: Row): string | undefined => {
      if (!r.isSubagent) return undefined;
      let cur = r.parentThreadId;
      const seen = new Set<string>([r.threadId]);
      let topRoot: string | undefined;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const key = `${r.nodeId}:${cur}`;
        const parent = rowByNodeThread.get(key);
        if (!parent) break;
        topRoot = key;
        if (!parent.isSubagent) break;
        cur = parent.parentThreadId;
      }
      return topRoot;
    };

    const childrenByRoot = new Map<string, Row[]>();
    const topLevel: Row[] = [];
    for (const r of visible) {
      const rootKey = resolveArchivedRootKey(r);
      if (rootKey && visibleSet.has(rootKey)) {
        const list = childrenByRoot.get(rootKey) ?? [];
        list.push(r);
        childrenByRoot.set(rootKey, list);
      } else {
        topLevel.push(r);
      }
    }
    return { topLevel, childrenByRoot };
  }, [rows, visible]);

  function toggleParentExpanded(key: string) {
    setExpandedParents((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  const filtered = !!needle || effectiveProjectFilter !== "all" || effectiveNodeFilter !== "all";

  const visibleRooms = archivedRooms.filter(
    (item) =>
      (effectiveNodeFilter === "all" || item.nodeId === effectiveNodeFilter) &&
      (!needle ||
        item.room.title.toLowerCase().includes(needle) ||
        (item.room.topic ?? "").toLowerCase().includes(needle) ||
        item.room.members.some((m) => m.label.toLowerCase().includes(needle))),
  );

  const visibleProjects = archivedProjects.filter(
    (p) =>
      (effectiveNodeFilter === "all" || p.nodeId === effectiveNodeFilter) &&
      (!needle || p.project.name.toLowerCase().includes(needle) || p.project.cwd.toLowerCase().includes(needle)),
  );

  const visibleBots = archivedBots.filter(
    (b) =>
      (effectiveNodeFilter === "all" || b.nodeId === effectiveNodeFilter) &&
      (!needle || b.bot.name.toLowerCase().includes(needle) || b.entryLabel.toLowerCase().includes(needle)),
  );

  function addBusy(key: string) {
    setBusyIds((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }

  function delBusy(key: string) {
    setBusyIds((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }

  async function removeThread(nodeId: string, threadId: string, title: string) {
    const key = "t:" + nodeId + ":" + threadId;
    addBusy(key);
    try {
      await deleteThread(nodeId, threadId);
      toast.success(`「${title}」已移入回收站`, {
        description: "30 天内可在「历史与撤销 → 回收站」恢复",
        action: {
          label: "去回收站",
          onClick: () => {
            if (onOpenTrash) onOpenTrash();
            else window.dispatchEvent(new CustomEvent("syn:open-trash"));
          },
        },
      });
    } catch (e) {
      toast.error(errorLabel(e));
    } finally {
      delBusy(key);
    }
  }

  async function restoreThread(nodeId: string, threadId: string, title: string) {
    const key = "t:" + nodeId + ":" + threadId;
    addBusy(key);
    try {
      await updateThread(nodeId, threadId, { archived: false });
      toast.success(`「${title}」已移回对话列表`);
    } catch (e) {
      toast.error(errorLabel(e));
    } finally {
      delBusy(key);
    }
  }

  async function restoreRoom(nodeId: string, room: DiscussionRoomSummary) {
    const key = "r:" + nodeId + ":" + room.roomId;
    addBusy(key);
    try {
      await updateRoom(nodeId, room.roomId, { archived: false });
      setArchivedRooms((prev) => prev.filter((item) => !(item.nodeId === nodeId && item.room.roomId === room.roomId)));
      toast.success(`讨论组「${room.title}」已恢复到助手列表`, {
        action: {
          label: "撤销",
          onClick: () => {
            void updateRoom(nodeId, room.roomId, { archived: true }).then(() => {
              void loadArchivedRooms();
              toast.success(`已撤销 · 讨论组「${room.title}」仍在归档中`);
            });
          },
        },
      });
    } catch (e) {
      toast.error(errorLabel(e));
    } finally {
      delBusy(key);
    }
  }

  async function restoreProject(nodeId: string, project: ProjectRecord) {
    const key = "p:" + nodeId + ":" + project.projectId;
    addBusy(key);
    try {
      await updateProject(nodeId, project.projectId, { archived: false });
      toast.success(`项目「${project.name}」及关联对话已恢复`);
    } catch (e) {
      toast.error(errorLabel(e));
    } finally {
      delBusy(key);
    }
  }

  async function restoreBot(nodeId: string, bot: BotRecord) {
    const key = "b:" + nodeId + ":" + bot.botId;
    addBusy(key);
    try {
      await updateBot(nodeId, bot.botId, { archived: false });
      toast.success(`助手「${bot.name}」已恢复到助手列表`);
    } catch (e) {
      toast.error(errorLabel(e));
    } finally {
      delBusy(key);
    }
  }

  const totalCount = rows.length + archivedRooms.length + archivedBots.length + archivedProjects.length;
  const searchPlaceholder =
    tab === "threads"
      ? "搜索已归档对话或项目…"
      : tab === "rooms"
        ? "搜索已归档讨论组或成员…"
        : tab === "bots"
          ? "搜索已归档助手名称或模型…"
          : "搜索已归档项目名或路径…";

  const header = (
    <PageHeader
      title="归档"
      sub={
        totalCount > 0 ? (
          <span className="num">
            对话 {rows.length} · 讨论组 {archivedRooms.length} · 助手 {archivedBots.length} · 项目 {archivedProjects.length}
          </span>
        ) : undefined
      }
    />
  );

  const subBar = (
    <PageSubBar
      left={
        <Seg<ArchivedTab>
          value={tab}
          onChange={setTab}
          options={[
            { v: "threads", l: `对话 (${rows.length})` },
            { v: "rooms", l: `讨论组 (${archivedRooms.length})` },
            { v: "bots", l: `助手 (${archivedBots.length})` },
            { v: "projects", l: `项目 (${archivedProjects.length})` },
          ]}
        />
      }
      right={
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
            className="w-56"
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault();
                setQuery("");
              }
            }}
          />
          {tab === "threads" && projectOptions.length > 2 && (
            <SelectMenu
              ariaLabel="按项目筛选"
              value={effectiveProjectFilter}
              options={projectOptions}
              onChange={setProjectFilter}
            />
          )}
          {multiNode && (
            <SelectMenu
              ariaLabel="按机器筛选"
              value={effectiveNodeFilter}
              options={[
                { value: "all", label: "全部机器" },
                ...nodes.map((n) => ({ value: n.config.nodeId, label: n.config.label })),
              ]}
              onChange={setNodeFilter}
            />
          )}
        </div>
      }
    />
  );

  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden text-[13px]">
      <PageShell header={header} subBar={subBar}>
        <div className="w-full space-y-3">
          {tab === "threads" ? (
            rows.length === 0 ? (
              <Card>
                <EmptyState
                  icon={<Archive size={22} />}
                  title="还没有已归档的对话"
                  hint="归档后的对话会收进这里，记录完整保留，随时可以查看或移回侧栏。"
                />
              </Card>
            ) : visible.length === 0 ? (
              <Card>
                <EmptyState
                  title="没有找到匹配的已归档对话"
                  action={
                    filtered && (
                      <Btn
                        variant="outline"
                        onClick={() => {
                          setQuery("");
                          setProjectFilter("all");
                          setNodeFilter("all");
                        }}
                      >
                        清除筛选
                      </Btn>
                    )
                  }
                />
              </Card>
            ) : (
              <Card className="divide-y">
                {groupedVisible.topLevel.map((r) => {
                  const rowKey = "t:" + r.nodeId + ":" + r.threadId;
                  const groupKey = `${r.nodeId}:${r.threadId}`;
                  const subagents = groupedVisible.childrenByRoot.get(groupKey) ?? [];
                  const isSubExpanded = expandedParents.has(groupKey);
                  const isBusy = busyIds.has(rowKey);
                  return (
                    <div key={rowKey}>
                      <div
                        data-archived-thread={r.threadId}
                        className="flex flex-wrap items-center gap-2.5 px-3.5 py-2.5 transition-colors hover:bg-accent/35"
                      >
                        <button
                          type="button"
                          onClick={() => openThread(r.nodeId, r.threadId)}
                          className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                        >
                          <ThreadBrandIcon
                            entryId={r.entryId}
                            modelId={r.modelId}
                            name={r.modelLabel}
                            defaultModelByEntry={r.defaultModelByEntry}
                            className="size-3.5 shrink-0"
                          />
                          <div className="min-w-0 flex-1">
                            <p className="flex items-center gap-1.5 font-medium">
                              <span className="truncate">{r.title}</span>
                              {r.originKind === "schedule" && (
                                <Clock size={12} aria-label="定时任务创建" className="shrink-0 text-muted-foreground" />
                              )}
                            </p>
                            <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted-foreground">
                              <span>{r.projectName}</span>
                              {multiNode && <span>· {r.nodeLabel}</span>}
                              <span>· {r.entryLabel}</span>
                              {r.modelLabel && <span>· {r.modelLabel}</span>}
                              <span title={formatTime(r.lastActivityAt)}>· {formatRelativeTime(r.lastActivityAt)}</span>
                            </p>
                          </div>
                        </button>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {subagents.length > 0 && (
                            <button
                              type="button"
                              data-testid="archived-subagent-toggle"
                              aria-expanded={isSubExpanded}
                              onClick={() => toggleParentExpanded(groupKey)}
                              className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                            >
                              {isSubExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                              <span>子代理 ({subagents.length})</span>
                            </button>
                          )}
                          {!r.online && <Tag>机器离线</Tag>}
                          <Btn size="xs" variant="ghost" disabled={!r.online} onClick={() => openThread(r.nodeId, r.threadId)}>
                            查看
                          </Btn>
                          <Btn
                            size="xs"
                            variant="outline"
                            loading={isBusy}
                            disabled={!r.online || isBusy}
                            onClick={() => void restoreThread(r.nodeId, r.threadId, r.title)}
                          >
                            <ArchiveRestore size={12} />
                            恢复
                          </Btn>
                          <Btn
                            size="xs"
                            variant="ghost"
                            title={r.status === "running" ? "对话运行中，不能删除" : "删除并移入回收站（30 天内可恢复）"}
                            disabled={!r.online || isBusy || r.status === "running"}
                            onClick={() => void removeThread(r.nodeId, r.threadId, r.title)}
                            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                          >
                            <Trash2 size={12} />
                            删除
                          </Btn>
                        </div>
                      </div>
                      {subagents.length > 0 && isSubExpanded && (
                        <div data-testid="archived-subagent-children" className="divide-y border-t bg-secondary/25 pl-8">
                          {subagents.map((sub) => {
                            const subRowKey = "t:" + sub.nodeId + ":" + sub.threadId;
                            const subBusy = busyIds.has(subRowKey);
                            return (
                              <div
                                key={subRowKey}
                                data-archived-thread={sub.threadId}
                                className="flex flex-wrap items-center gap-2.5 px-3.5 py-2 text-xs"
                              >
                                <button
                                  type="button"
                                  onClick={() => openThread(sub.nodeId, sub.threadId)}
                                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                >
                                  <ThreadBrandIcon
                                    entryId={sub.entryId}
                                    modelId={sub.modelId}
                                    name={sub.modelLabel}
                                    defaultModelByEntry={sub.defaultModelByEntry}
                                    className="size-3 shrink-0"
                                  />
                                  <span className="truncate font-medium">{sub.title}</span>
                                  <span className="text-[11px] text-muted-foreground">· {sub.entryLabel}</span>
                                </button>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  <Btn
                                    size="xs"
                                    variant="ghost"
                                    disabled={!sub.online}
                                    onClick={() => openThread(sub.nodeId, sub.threadId)}
                                  >
                                    查看
                                  </Btn>
                                  <Btn
                                    size="xs"
                                    variant="outline"
                                    loading={subBusy}
                                    disabled={!sub.online || subBusy}
                                    onClick={() => void restoreThread(sub.nodeId, sub.threadId, sub.title)}
                                  >
                                    <ArchiveRestore size={11} />
                                    恢复
                                  </Btn>
                                  <Btn
                                    size="xs"
                                    variant="ghost"
                                    title={sub.status === "running" ? "对话运行中，不能删除" : "删除并移入回收站（30 天内可恢复）"}
                                    disabled={!sub.online || subBusy || sub.status === "running"}
                                    onClick={() => void removeThread(sub.nodeId, sub.threadId, sub.title)}
                                    className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                                  >
                                    <Trash2 size={11} />
                                    删除
                                  </Btn>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </Card>
            )
          ) : tab === "rooms" ? (
            <>
              {roomsError && (
                <AlertBanner variant="warning" compact>
                  读取已归档讨论组时出错：{roomsError}
                </AlertBanner>
              )}
              {roomsLoading && archivedRooms.length === 0 ? (
                <p className="text-xs text-muted-foreground">正在读取已归档讨论组…</p>
              ) : archivedRooms.length === 0 ? (
                <Card>
                  <EmptyState
                    icon={<Users size={22} />}
                    title="还没有已归档的讨论组"
                    hint="归档后的多智能体讨论组会集中保存在这里，随时可恢复到助手列表。"
                  />
                </Card>
              ) : visibleRooms.length === 0 ? (
                <Card>
                  <EmptyState
                    title="没有找到匹配的已归档讨论组"
                    action={
                      <Btn
                        variant="outline"
                        onClick={() => {
                          setQuery("");
                          setNodeFilter("all");
                        }}
                      >
                        清除筛选
                      </Btn>
                    }
                  />
                </Card>
              ) : (
                <Card className="divide-y">
                  {visibleRooms.map(({ nodeId, nodeLabel, online, room }) => {
                    const rowKey = "r:" + nodeId + ":" + room.roomId;
                    const isBusy = busyIds.has(rowKey);
                    return (
                      <div
                        key={rowKey}
                        data-archived-room={room.roomId}
                        className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3 transition-colors hover:bg-accent/35"
                      >
                        <div className="flex min-w-0 flex-1 items-start gap-2.5">
                          <div className="grid size-7 shrink-0 place-items-center rounded-lg border bg-secondary/60 text-muted-foreground">
                            <Users size={14} aria-hidden />
                          </div>
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate font-medium">{room.title}</span>
                              <Tag>{room.mode === "blind" ? "盲审" : "点名"}</Tag>
                              <Tag className="num">{room.members.length} 成员 · {room.messageCount} 条消息</Tag>
                              {multiNode && <Tag>{nodeLabel}</Tag>}
                            </div>
                            {room.topic && (
                              <p className="truncate text-xs text-muted-foreground">{room.topic}</p>
                            )}
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                              {room.members.map((m) => (
                                <span key={m.memberId} className="rounded bg-secondary/70 px-1.5 py-0.5 text-foreground/85">
                                  {m.label}
                                </span>
                              ))}
                              <span title={formatTime(room.updatedAt)}>· 归档于 {formatRelativeTime(room.updatedAt)}</span>
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          <Btn
                            size="xs"
                            variant="outline"
                            loading={isBusy}
                            disabled={!online || isBusy}
                            data-testid={`restore-room-${room.roomId}`}
                            onClick={() => void restoreRoom(nodeId, room)}
                          >
                            <ArchiveRestore size={12} />
                            恢复
                          </Btn>
                        </div>
                      </div>
                    );
                  })}
                </Card>
              )}
            </>
          ) : tab === "bots" ? (
            archivedBots.length === 0 ? (
              <Card>
                <EmptyState
                  icon={<Bot size={22} />}
                  title="还没有已归档的助手"
                  hint="归档后的助手会集中收进这里，随时可以一键恢复。"
                />
              </Card>
            ) : visibleBots.length === 0 ? (
              <Card>
                <EmptyState
                  title="没有找到匹配的已归档助手"
                  action={
                    <Btn
                      variant="outline"
                      onClick={() => {
                        setQuery("");
                        setNodeFilter("all");
                      }}
                    >
                      清除筛选
                    </Btn>
                  }
                />
              </Card>
            ) : (
              <Card className="divide-y">
                {visibleBots.map((item) => {
                  const rowKey = "b:" + item.nodeId + ":" + item.bot.botId;
                  const isBusy = busyIds.has(rowKey);
                  return (
                    <div
                      key={rowKey}
                      data-archived-bot={item.bot.botId}
                      className="flex flex-wrap items-center gap-2.5 px-3.5 py-2.5 transition-colors hover:bg-accent/35"
                    >
                      <Bot size={15} className="shrink-0 text-muted-foreground" />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5 font-medium">
                          <span className="truncate">{item.bot.name}</span>
                          <Tag>{item.bot.mode === "persistent" ? "持续陪伴" : "单次"}</Tag>
                          <Tag>{item.entryLabel}</Tag>
                          {multiNode && <Tag>{item.nodeLabel}</Tag>}
                        </div>
                        <p className="mt-0.5 text-[11px] text-muted-foreground">
                          归档于 {formatRelativeTime(item.bot.updatedAt)}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {!item.online && <Tag>机器离线</Tag>}
                        <Btn
                          size="xs"
                          variant="outline"
                          loading={isBusy}
                          disabled={!item.online || isBusy}
                          data-testid={`restore-bot-${item.bot.botId}`}
                          onClick={() => void restoreBot(item.nodeId, item.bot)}
                        >
                          <ArchiveRestore size={12} />
                          恢复
                        </Btn>
                      </div>
                    </div>
                  );
                })}
              </Card>
            )
          ) : archivedProjects.length === 0 ? (
            <Card>
              <EmptyState
                icon={<Folder size={22} />}
                title="还没有已归档的项目"
                hint="归档后的项目会统一收进这里，本地文件夹不会被删除，随时可以恢复。"
              />
            </Card>
          ) : visibleProjects.length === 0 ? (
            <Card>
              <EmptyState
                title="没有找到匹配的已归档项目"
                action={
                  <Btn
                    variant="outline"
                    onClick={() => {
                      setQuery("");
                      setNodeFilter("all");
                    }}
                  >
                    清除筛选
                  </Btn>
                }
              />
            </Card>
          ) : (
            <Card className="divide-y">
              {visibleProjects.map((item) => {
                const rowKey = "p:" + item.nodeId + ":" + item.project.projectId;
                const isBusy = busyIds.has(rowKey);
                return (
                  <div
                    key={rowKey}
                    data-archived-project={item.project.projectId}
                    className="flex flex-wrap items-center gap-2.5 px-3.5 py-2.5 transition-colors hover:bg-accent/35"
                  >
                    <Folder size={15} className="shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 font-medium">
                        <span className="truncate">{item.project.name}</span>
                        {multiNode && <Tag>{item.nodeLabel}</Tag>}
                        <span className="num text-[11px] font-normal text-muted-foreground">
                          {item.threadCount} 条关联对话（恢复项目将一并恢复）
                        </span>
                      </div>
                      <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">{item.project.cwd}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {!item.online && <Tag>机器离线</Tag>}
                      <Btn
                        size="xs"
                        variant="ghost"
                        disabled={!item.online}
                        onClick={() => setProjectSettings({ nodeId: item.nodeId, project: item.project })}
                      >
                        <Settings size={12} />
                        设置
                      </Btn>
                      <Btn
                        size="xs"
                        variant="outline"
                        loading={isBusy}
                        disabled={!item.online || isBusy}
                        title="恢复项目并同步恢复其关联的已归档对话"
                        onClick={() => void restoreProject(item.nodeId, item.project)}
                      >
                        <ArchiveRestore size={12} />
                        恢复
                      </Btn>
                    </div>
                  </div>
                );
              })}
            </Card>
          )}
        </div>
      </PageShell>

      {projectSettings && (
        <ProjectSettingsModal
          nodeId={projectSettings.nodeId}
          project={projectSettings.project}
          close={() => setProjectSettings(undefined)}
        />
      )}
    </main>
  );
}
