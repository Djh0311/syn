import { InstallReviewNotice } from "./InstallReviewNotice";
import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Play,
  Plus,
  Radar,
  RefreshCw,
  ScrollText,
  Sparkles,
  Square,
  Wrench,
} from "lucide-react";
import { toast } from "sonner";
import { formatDuration } from "../../../shared/format";
import type { ToolRecord } from "../../../shared/protocol";
import { reviewToolInstall } from "../../../shared/externalInstallReview";
import { liveTail } from "../../store/liveTail";
import { NodePicker } from "../../widgets/NodePicker";
import {
  changedFields,
  createThread,
  createTool,
  deleteTool,
  errorLabel,
  readToolLogs,
  runTool,
  setThreadDraft,
  startTool,
  stopTool,
  subscribeToolLogs,
  updateTool,
  usePageNode,
  useWorkbench,
  type NodeView,
} from "../../store/workbenchStore";
import {
  Btn,
  Card,
  Dot,
  EmptyState,
  Modal,
  PageHeader,
  PageShell,
  SearchInput,
  Seg,
  SelectMenu,
  SideDrawer,
  Tag,
  cn,
  useUiPersistedState,
} from "../../ui";
import { AlertBanner } from "../../ui/AlertBanner";
import { ToolboxDiscovery, ToolCardMenu } from "./ToolboxDiscovery";
import { wslDefaultBrowsePath, wslPath } from "../../widgets/MachineModal";
import { Field, NodeForm, ProjectField, field, useNodeFormValidation } from "../../widgets/NodeForm";

const fail = (e: unknown) => toast.error(errorLabel(e));
const kindLabel = { oneshot: "一键脚本", daemon: "常驻脚本" } as const;
type ToolboxFilter = "all" | ToolRecord["kind"];
const isToolboxFilter = (v: unknown): v is ToolboxFilter =>
  v === "all" || v === "oneshot" || v === "daemon";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";

/** Plain-language self-evident summary of what clicking run does. */
export function describeToolOutcome(tool: ToolRecord): string {
  const purpose = tool.purpose?.trim();
  if (purpose) return purpose;
  if (tool.kind === "daemon") {
    return `在后台启动「${tool.name}」并持续运行，可随时查看实时日志或手动停止。`;
  }
  return `在本机工作目录运行一次「${tool.name}」并记录执行输出，跑完自动结束。`;
}

/** Self-evident metadata chips shown on the closed script card (never leaking raw filesystem cwd). */
export function deriveToolChips(tool: ToolRecord): string[] {
  const chips: string[] = [];
  if (typeof tool.lastDurationMs === "number" && tool.lastDurationMs > 0) {
    chips.push(`上次耗时 ${formatDuration(tool.lastDurationMs)}`);
  }
  if (/只读|不改|不修改|核验|检查|巡检|查询|只查看/.test(tool.purpose ?? "")) {
    chips.push("只读");
  }
  chips.push(kindLabel[tool.kind]);
  return chips;
}

async function openDirectory(node: NodeView, cwd: string) {
  const desktop = window.synDesktop;
  if (!desktop || !node.config.isLocal) return;
  if (desktop.platform === "win32" && node.snapshot?.machine.osKind === "wsl") {
    const drive = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(cwd);
    if (drive) return desktop.openDirectoryPath(drive[1] + ":\\" + (drive[2] ?? "").replaceAll("/", "\\"));
    const distro = node.snapshot.machine.wslDistro;
    if (!distro || !/^[\w.-]+$/.test(distro) || !cwd.startsWith("/")) throw new Error("无法定位 WSL 目录");
    return desktop.openDirectoryPath("\\\\wsl.localhost\\" + distro + cwd.replaceAll("/", "\\"));
  }
  return desktop.openDirectoryPath(cwd);
}

function ToolFields({ node, tool }: { node: NodeView; tool?: ToolRecord }) {
  const [kind, setKind] = useState<string>(tool?.kind ?? "oneshot");
  const [cwd, setCwd] = useState(tool?.cwd ?? "");
  const [command, setCommand] = useState(tool?.command ?? "");
  const reviewNeeded = !tool || command !== tool.command || cwd !== tool.cwd;
  const review = command.trim() ? reviewToolInstall({ command, cwd, source: tool ? "existing" : "manual" }) : null;
  const blockerMessage = review?.blockers.length ? review.blockers.join("；") : null;
  useNodeFormValidation(blockerMessage);
  return (
    <>
      <Field label="名称">
        <input required name="name" className="field" defaultValue={tool?.name} />
      </Field>
      <Field label="运行后会（一句自明性说明：做什么 / 动不动数据 / 约几秒）">
        <input
          name="purpose"
          className="field"
          placeholder="例如：只读检查本地构建与依赖状态并输出摘要（约 5 秒，不改代码）"
          defaultValue={tool?.purpose}
        />
      </Field>
      <Field label="类型">
        <SelectMenu
          ariaLabel="类型"
          name="kind"
          value={kind}
          onChange={setKind}
          options={[
            { value: "oneshot", label: kindLabel.oneshot, description: "点一次跑一次，跑完自动结束" },
            { value: "daemon", label: kindLabel.daemon, description: "启动后一直在后台运行，需要时手动停止" },
          ]}
        />
      </Field>
      <Field label="工作目录">
        <input required name="cwd" className="field" value={cwd} onChange={(e) => setCwd(e.target.value)} />
      </Field>
      {node.config.isLocal && (
        <Btn
          onClick={async () => {
            try {
              const path = await window.synDesktop?.selectDirectory(wslDefaultBrowsePath(node));
              if (path) setCwd(node.snapshot?.machine.osKind === "wsl" ? wslPath(path) : path);
            } catch (e) {
              fail(e);
            }
          }}
        >
          选择目录
        </Btn>
      )}
      <Field label="底层启动命令">
        <input name="command" required className="field font-mono" value={command} onChange={(e) => setCommand(e.target.value)} />
      </Field>
      {review && (reviewNeeded || review.blockers.length > 0) && <InstallReviewNotice review={review} />}
      <ProjectField node={node} optional value={tool?.projectId} />
    </>
  );
}

function toolSettings(data: FormData) {
  return {
    name: field(data, "name"),
    purpose: field(data, "purpose"),
    kind: field(data, "kind") as ToolRecord["kind"],
    cwd: field(data, "cwd"),
    command: field(data, "command"),
    projectId: field(data, "projectId") || null,
  };
}

type Row = { node: NodeView; tool: ToolRecord };

function Logs({ node, tool, close }: { close: () => void } & Row) {
  const [lines, setLines] = useState<string[]>([]);
  const [autoFollow, setAutoFollow] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const id = node.config.nodeId;
  const toolId = tool.toolId;

  useEffect(() => {
    setAutoFollow(true);
  }, [id, toolId]);

  useEffect(
    () =>
      liveTail(
        id,
        (cb) => subscribeToolLogs(toolId, cb),
        () => readToolLogs(id, toolId),
        (r) => setLines(r.lines),
        (line) => setLines((prev) => [...prev.slice(-999), line]),
        fail,
      ),
    [id, toolId, node.snapshot?.seq, node.snapshot?.epoch],
  );

  useEffect(() => {
    if (autoFollow) bottom.current?.scrollIntoView?.({ block: "nearest" });
  }, [lines, autoFollow]);

  return (
    <SideDrawer open onClose={close} title={"日志 · " + tool.name}>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          data-testid="toolbox-logs-scroll"
          onScroll={(e) => {
            const el = e.currentTarget;
            setAutoFollow(el.scrollHeight - el.scrollTop - el.clientHeight <= 40);
          }}
          className="flex-1 overflow-y-auto whitespace-pre-wrap break-all bg-term p-4 font-mono text-[11.5px] leading-6 text-zinc-300"
        >
          {lines.length ? (
            lines.join("\n")
          ) : (
            <span className="text-zinc-500">还没有日志输出。工具运行后，输出会实时出现在这里。</span>
          )}
          <div ref={bottom} className="animate-pulse">
            ▍
          </div>
        </div>
        {!autoFollow && (
          <button
            type="button"
            data-testid="logs-scroll-bottom"
            onClick={() => {
              setAutoFollow(true);
              const el = scrollRef.current;
              if (el) el.scrollTop = el.scrollHeight;
              bottom.current?.scrollIntoView?.({ block: "nearest" });
            }}
            className="absolute bottom-4 right-5 rounded-full border border-border/50 bg-card/95 px-3 py-1 text-xs font-medium text-foreground shadow-lg backdrop-blur-sm transition-colors hover:bg-accent"
          >
            ↓ 回到底部
          </button>
        )}
      </div>
    </SideDrawer>
  );
}

export function ToolboxView({
  openChat,
  onOpenOps,
  embedded = false,
  hideSearch = false,
  createSeq = 0,
}: {
  openChat: () => void;
  onOpenOps?: () => void;
  embedded?: boolean;
  hideSearch?: boolean;
  createSeq?: number;
}) {
  const allNodes = useWorkbench((s) => s.nodes);
  const selected = useWorkbench((s) => s.selected);
  const page = usePageNode();
  const nodes = Object.values(allNodes).filter((n) => n.status === "online");
  const activeNode = page.nodeId ? nodes.find((n) => n.config.nodeId === page.nodeId) : nodes[0];
  const scopedNodes = activeNode ? [activeNode] : [];
  const rows = scopedNodes.flatMap((node) => (node.snapshot?.tools ?? []).map((tool) => ({ node, tool })));

  const [filter, setFilter] = useUiPersistedState<ToolboxFilter>(
    "syn-ui:toolbox-filter",
    "all",
    isToolboxFilter,
  );
  const [guideDismissed, setGuideDismissed] = useUiPersistedState<boolean>(
    "syn-ui:toolbox-guide-dismissed",
    false,
    isBool,
  );
  const [query, setQuery] = useState("");
  const [expandedCmds, setExpandedCmds] = useState<Record<string, boolean>>({});
  const [edit, setEdit] = useState<Row | "new">();
  const [log, setLog] = useState<Row>();
  const [scanning, setScanning] = useState(false);
  const [pending, setPending] = useState<string>();
  const [runErrors, setRunErrors] = useState<Record<string, string>>({});
  const busyKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (createSeq > 0) setEdit("new");
  }, [createSeq]);

  const daemon = rows.filter((r) => r.tool.kind === "daemon").length;
  const keyOf = ({ node, tool }: Row) => node.config.nodeId + ":" + tool.toolId;

  async function busy(key: string, task: () => Promise<unknown>, errKey?: string) {
    if (busyKeysRef.current.has(key)) return;
    busyKeysRef.current.add(key);
    setPending(key);
    if (errKey) {
      setRunErrors((prev) => {
        if (!prev[errKey]) return prev;
        const next = { ...prev };
        delete next[errKey];
        return next;
      });
    }
    try {
      await task();
    } catch (e) {
      if (errKey) {
        setRunErrors((prev) => ({ ...prev, [errKey]: errorLabel(e) }));
      }
      fail(e);
    } finally {
      busyKeysRef.current.delete(key);
      setPending(undefined);
    }
  }

  async function startAiThread(
    node: NodeView,
    title: string,
    draft: string,
    preferredProjectId?: string | null,
  ) {
    const projects = (node.snapshot?.projects ?? []).filter((p) => !p.isSystem);
    const activeThreadProjectId =
      selected?.nodeId === node.config.nodeId
        ? node.snapshot?.threads.find((t) => t.threadId === selected.threadId)?.projectId
        : undefined;
    const project =
      (preferredProjectId ? projects.find((p) => p.projectId === preferredProjectId) : undefined) ??
      (activeThreadProjectId ? projects.find((p) => p.projectId === activeThreadProjectId) : undefined) ??
      projects[0];
    const entry = (node.snapshot?.entries ?? []).find((e) => e.installed);
    if (!project || !entry) {
      toast.error("请先添加项目，并在这台机器上安装一个智能体（如 Claude Code）");
      return;
    }
    const thread = await createThread(node.config.nodeId, {
      projectId: project.projectId,
      entryId: entry.id,
      title,
    });
    if (thread) {
      setThreadDraft(node.config.nodeId + ":" + thread.threadId, draft);
      openChat();
    }
  }

  async function invokeByAi({ node, tool }: Row) {
    const actionHint = tool.kind === "daemon" ? "检查状态或启动" : "运行";
    const mcpHint =
      tool.kind === "daemon"
        ? "可通过 syn MCP 的 invoke_capability 调用 start_tool 启动（或调用 read_tool_logs 查看日志）"
        : "可直接使用 syn MCP 的 run_tool 工具（或通过 invoke_capability 调用 read_tool_logs 查看日志）";
    await startAiThread(
      node,
      "调用 " + tool.name,
      `请帮我通过工具箱${actionHint}「${tool.name}」（toolId: ${tool.toolId}，${mcpHint}），完成后把关键结果总结给我。`,
      tool.projectId,
    );
  }

  async function chat({ node, tool }: Row) {
    await startAiThread(
      node,
      "修改 " + tool.name,
      `请帮我修改工具「${tool.name}」。工作目录：${tool.cwd}，启动命令：${tool.command}`,
      tool.projectId,
    );
  }

  async function toggleRun(row: Row) {
    const { node, tool: t } = row;
    const id = node.config.nodeId;
    const rowKey = keyOf(row);
    if (t.kind === "oneshot") {
      return busy(
        rowKey + ":run",
        async () => {
          await runTool(id, t.toolId);
          toast.success(`「${t.name}」已开始运行`, { description: "点「日志」可以看实时输出" });
        },
        rowKey,
      );
    }
    if (t.status === "running") {
      return busy(
        rowKey + ":run",
        async () => {
          await stopTool(id, t.toolId);
          toast.success(`已停止「${t.name}」`);
        },
        rowKey,
      );
    }
    return busy(
      rowKey + ":run",
      async () => {
        await startTool(id, t.toolId);
        toast.success(`已启动「${t.name}」`);
      },
      rowKey,
    );
  }

  async function remove(row: Row) {
    const { node, tool: t } = row;
    await busy(keyOf(row) + ":delete", async () => {
      await deleteTool(node.config.nodeId, t.toolId);
      toast.success(`已从工具箱移除「${t.name}」`, {
        description: "脚本文件与目录未被删除，可随时重新添加",
      });
    });
  }

  const q = query.trim().toLowerCase();
  const visible = rows.filter((r) => {
    if (filter !== "all" && r.tool.kind !== filter) return false;
    if (!q) return true;
    const projectName = r.tool.projectId
      ? r.node.snapshot?.projects.find((p) => p.projectId === r.tool.projectId)?.name ?? ""
      : "全局工具";
    return [r.tool.name, r.tool.purpose, r.tool.command, r.tool.cwd, projectName].some((s) =>
      s.toLowerCase().includes(q),
    );
  });

  const filterControl =
    !!daemon && daemon < rows.length ? (
      <Seg
        value={filter}
        onChange={setFilter}
        options={[
          { v: "all" as const, l: `全部 (${rows.length})` },
          { v: "oneshot" as const, l: `${kindLabel.oneshot} (${rows.length - daemon})` },
          { v: "daemon" as const, l: `${kindLabel.daemon} (${daemon})` },
        ]}
      />
    ) : undefined;

  const content = (
    <div data-testid="toolbox-view" className="w-full space-y-4">
      {!guideDismissed && (
        <AlertBanner
          variant="info"
          compact
          showIcon
          onDismiss={() => setGuideDismissed(true)}
          action={
            onOpenOps ? (
              <Btn size="xs" variant="outline" data-testid="toolbox-go-ops-btn" onClick={onOpenOps}>
                去设备页看 →
              </Btn>
            ) : undefined
          }
        >
          <strong>工具箱只保留本机个人脚本：</strong>
          远端服务器与算力服务统一归入「设备」页；底层命令默认折叠，出错才亮红点。
        </AlertBanner>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[13.5px] font-semibold text-foreground">
            本机个人脚本 <span className="num font-normal text-muted-foreground">({rows.length})</span>
          </h2>
          {filterControl}
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {!embedded && <NodePicker page={page} />}
          {!hideSearch && rows.length > 0 && (
            <SearchInput
              value={query}
              onChange={setQuery}
              placeholder="搜索脚本名称或用途…"
              aria-label="搜索工具箱脚本"
              className="w-44 sm:w-52"
            />
          )}
          {rows.length > 0 && (
            <>
              <Btn
                size="sm"
                variant="outline"
                disabled={!nodes.length}
                onClick={() => setScanning(true)}
              >
                <Radar size={13} aria-hidden="true" />
                自动发现本机脚本
              </Btn>
              <Btn
                size="sm"
                variant="solid"
                data-testid="toolbox-add-btn"
                disabled={!nodes.length}
                onClick={() => setEdit("new")}
              >
                <Plus size={13} aria-hidden="true" />
                手动添加工具
              </Btn>
            </>
          )}
        </div>
      </div>

      {!rows.length ? (
        <Card>
          <EmptyState
            icon={<Wrench size={22} />}
            title="暂无已登记的本机个人脚本"
            hint={
              nodes.length
                ? "把常用个人脚本收进工具箱：一眼看清运行后果、按需折叠命令行、支持一键跑与对话调用。"
                : "先连接一台机器，即可扫描并登记本机脚本。"
            }
            action={
              nodes.length ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Btn size="sm" variant="outline" onClick={() => setScanning(true)}>
                    <Radar size={13} aria-hidden="true" />
                    自动发现本机脚本
                  </Btn>
                  <Btn size="sm" variant="solid" onClick={() => setEdit("new")}>
                    <Plus size={13} aria-hidden="true" />
                    手动添加工具
                  </Btn>
                </div>
              ) : undefined
            }
          />
        </Card>
      ) : !visible.length ? (
        <Card>
          <EmptyState
            title="没有匹配当前筛选条件的脚本"
            action={
              <Btn
                size="sm"
                variant="outline"
                onClick={() => {
                  setFilter("all");
                  setQuery("");
                }}
              >
                清除筛选
              </Btn>
            }
          />
        </Card>
      ) : (
        <div
          data-testid="toolbox-cards-grid"
          className="grid grid-cols-1 gap-3 md:grid-cols-2"
        >
          {visible.map((row) => {
            const { node, tool: t } = row;
            const key = keyOf(row);
            const running = t.status === "running";
            const localErr = runErrors[key];
            const isErr = t.status === "error" || Boolean(localErr);
            const errDetail =
              localErr ||
              t.errorMessage?.trim() ||
              (typeof t.lastExitCode === "number" && t.lastExitCode !== 0
                ? `上次运行退出码 ${t.lastExitCode} · 点击下方「日志」排查`
                : "上次运行出错 · 点击下方「日志」排查");
            const cmdOpen = !!expandedCmds[key];
            const outcome = describeToolOutcome(t);
            const projectName = t.projectId
              ? node.snapshot?.projects.find((p) => p.projectId === t.projectId)?.name
              : undefined;

            return (
              <article
                key={key}
                data-testid="toolbox-tool-card"
                data-tool-id={t.toolId}
                className={cn(
                  "flex h-full flex-col gap-3 rounded-xl border bg-card p-4 shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors hover:border-border dark:shadow-none",
                  isErr ? "border-destructive/40" : "border-border/80",
                )}
              >
                {/* Head */}
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {isErr && <Dot c="bg-destructive" />}
                      <h3 title={t.name} className="truncate text-[14px] font-semibold text-foreground">{t.name}</h3>
                      <Tag className={projectName || t.projectId ? "bg-primary/10 text-primary" : undefined}>
                        {projectName ? `项目工具 · ${projectName}` : t.projectId ? "项目工具" : "全局工具"}
                      </Tag>
                      {running && (
                        <Tag className="bg-primary/10 text-primary">运行中…</Tag>
                      )}
                    </div>
                  </div>
                  <ToolCardMenu
                    node={node}
                    disabled={!!pending}
                    onEdit={() => setEdit(row)}
                    onOpenDir={() => void openDirectory(node, t.cwd).catch(fail)}
                    onAiEdit={() => void busy(key + ":chat", () => chat(row))}
                    onDelete={() => void remove(row)}
                  />
                </div>

                {/* Error banner only when failed */}
                {isErr && (
                  <div
                    role="alert"
                    className="flex items-center gap-2 rounded-lg bg-destructive/10 px-2.5 py-1.5 text-[11.5px] font-medium text-destructive"
                  >
                    <Dot c="bg-destructive" />
                    <span className="min-w-0 flex-1 break-words">{errDetail}</span>
                  </div>
                )}

                {/* Self-evident outcome box */}
                <div
                  data-testid={`tool-outcome-${t.toolId}`}
                  className="space-y-1 rounded-lg border border-border/70 bg-secondary/45 px-3 py-2.5"
                >
                  <div className="text-[10.5px] font-semibold tracking-wide text-muted-foreground">
                    运行后会
                  </div>
                  <p className="text-[12.5px] leading-5 text-foreground">{outcome}</p>
                </div>

                {/* Self-evident chips & Collapsible raw command */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div
                    data-testid={`tool-chips-${t.toolId}`}
                    className="flex min-w-0 flex-wrap items-center gap-1.5"
                  >
                    {deriveToolChips(t).map((chip) => (
                      <Tag key={chip}>{chip}</Tag>
                    ))}
                  </div>
                  <button
                    type="button"
                    data-testid={`tool-cmd-toggle-${t.toolId}`}
                    aria-expanded={cmdOpen}
                    onClick={() =>
                      setExpandedCmds((prev) => ({ ...prev, [key]: !prev[key] }))
                    }
                    className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                  >
                    {cmdOpen ? (
                      <ChevronDown size={12} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={12} aria-hidden="true" />
                    )}
                    <span>{cmdOpen ? "收起底层命令" : "查看底层命令"}</span>
                  </button>
                </div>

                {cmdOpen && (
                  <pre
                    data-testid={`tool-cmd-preview-${t.toolId}`}
                    className="overflow-x-auto rounded-lg border bg-secondary/70 px-3 py-2 font-mono text-[11.2px] text-foreground"
                  >
                    {`$ ${t.command}\n# 工作目录：${t.cwd}`}
                  </pre>
                )}

                {/* Foot Actions */}
                <div className="mt-auto flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2.5">
                  <Btn
                    variant="solid"
                    size="xs"
                    disabled={!!pending || (t.kind === "oneshot" && running)}
                    loading={pending === key + ":run" || (t.kind === "oneshot" && running)}
                    onClick={() => void toggleRun(row)}
                  >
                    {!(pending === key + ":run" || (t.kind === "oneshot" && running)) &&
                      (running ? <Square size={11} aria-hidden="true" /> : <Play size={11} aria-hidden="true" />)}
                    {t.kind === "oneshot"
                      ? running
                        ? "运行中…"
                        : "立即运行"
                      : running
                        ? "停止"
                        : "启动"}
                  </Btn>
                  <Btn
                    size="xs"
                    variant="outline"
                    pressed={log && keyOf(log) === key}
                    onClick={() => setLog((cur) => (cur && keyOf(cur) === key ? undefined : row))}
                  >
                    <ScrollText size={11} aria-hidden="true" />
                    日志
                  </Btn>
                  <Btn
                    size="xs"
                    variant="ghost"
                    disabled={pending === key + ":ai"}
                    loading={pending === key + ":ai"}
                    onClick={() => void busy(key + ":ai", () => invokeByAi(row))}
                  >
                    {pending !== key + ":ai" && <Sparkles size={11} aria-hidden="true" />}
                    让 AI 调用
                  </Btn>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );

  const overlays = (
    <>
      {scanning && (
        <ToolboxDiscovery
          nodes={scopedNodes}
          close={() => setScanning(false)}
          manual={() => {
            setScanning(false);
            setEdit("new");
          }}
        />
      )}
      {log && (
        <Logs
          node={nodes.find((n) => n.config.nodeId === log.node.config.nodeId) ?? log.node}
          tool={log.tool}
          close={() => setLog(undefined)}
        />
      )}
      {edit && (
        <NodeForm
          title={edit === "new" ? "添加本机个人脚本" : "编辑本机个人脚本"}
          nodeId={edit === "new" ? activeNode?.config.nodeId : edit.node.config.nodeId}
          close={() => setEdit(undefined)}
          save={async (id, data, initial) => {
            const settings = toolSettings(data);
            if (edit === "new") return createTool(id, settings);
            const patch = changedFields(toolSettings(initial), settings);
            if (Object.keys(patch).length) await updateTool(id, edit.tool.toolId, patch);
          }}
        >
          {(node) => <ToolFields node={node} tool={edit === "new" ? undefined : edit.tool} />}
        </NodeForm>
      )}
    </>
  );

  if (embedded) {
    return (
      <>
        {content}
        {overlays}
      </>
    );
  }

  return (
    <main className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden text-[13px]">
      <PageShell
        header={
          <PageHeader
            title="工具箱"
            right={
              <>
                <Btn size="xs" variant="outline" disabled={!nodes.length} onClick={() => setScanning(true)}>
                  <RefreshCw size={11} aria-hidden="true" />
                  自动发现
                </Btn>
                <Btn size="xs" variant="solid" disabled={!nodes.length} onClick={() => setEdit("new")}>
                  <Plus size={12} aria-hidden="true" />
                  添加工具
                </Btn>
              </>
            }
          />
        }
      >
        {content}
        {overlays}
      </PageShell>
    </main>
  );
}
