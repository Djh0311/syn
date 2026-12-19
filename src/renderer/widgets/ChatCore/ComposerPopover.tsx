import { useRef, useState, type ComponentProps } from "react";
import { Bot, FileText } from "lucide-react";
import { toast } from "sonner";
import { formatRelativeTime } from "../../../shared/format";
import type { KernelSnapshot, WorkflowItem } from "../../../shared/protocol";
import { useWorkbench, type NodeView } from "../../store/workbenchStore";
import { AnchoredPopover } from "../../ui";
import { ThreadBrandIcon } from "../BrandIcons";
import { cn } from "../../ui";

const commands = {
  btw: "旁白快问：基于当前上下文临时答疑，不写入对话记录",
  new: "新建对话",
  fork: "分叉对话",
  compact: "压缩上下文",
  handoff: "生成交接单，换新对话继续",
};

export interface TriggerToken {
  kind: "/" | "@";
  index: number;
  rawQuery: string;
  query: string;
}

export function detectTriggerToken(beforeCaret: string): TriggerToken | null {
  const slash = /((?<!\S)\/)([^\s]*)$/u.exec(beforeCaret);
  if (slash) {
    return {
      kind: "/",
      index: slash.index,
      rawQuery: slash[2],
      query: slash[2].toLowerCase(),
    };
  }
  const at = /(?:^|(?<=[\s(\[{"'‘“，。！？、；：])|(?<=[^\x00-\x7f]))@([^\n@，。！？、；：]{0,60})$/u.exec(
    beforeCaret,
  );
  if (at && !/^\s/.test(at[1])) {
    return {
      kind: "@",
      index: at.index,
      rawQuery: at[1],
      query: at[1].toLowerCase(),
    };
  }
  return null;
}

export interface MentionThreadCandidate {
  nodeId: string;
  nodeLabel: string;
  isCrossNode: boolean;
  thread: KernelSnapshot["threads"][number];
  projectName: string;
  isBot: boolean;
  botName?: string;
  isCurrentProject: boolean;
}

function matchesAllTerms(query: string, fields: Array<string | undefined | null>): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const haystack = fields.filter(Boolean).join(" ").toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function collectMentionThreads(params: {
  snapshot?: KernelSnapshot;
  allNodes?: Record<string, NodeView>;
  currentNodeId?: string;
  currentProjectId?: string;
  threadId?: string;
  refs: readonly string[];
  includeArchived: boolean;
  includeCrossNode: boolean;
  query: string;
}): MentionThreadCandidate[] {
  const {
    snapshot,
    allNodes = {},
    currentNodeId,
    currentProjectId,
    threadId,
    refs,
    includeArchived,
    includeCrossNode,
    query,
  } = params;

  const localNodeId = currentNodeId ?? snapshot?.machine?.machineId ?? "__local__";
  const resolvedProjectId =
    currentProjectId ?? snapshot?.threads.find((t) => t.threadId === threadId)?.projectId;

  const sources: Array<{
    nodeId: string;
    nodeLabel: string;
    snapshot: KernelSnapshot;
    isCrossNode: boolean;
  }> = [];
  const seenNodes = new Set<string>();

  const pushSource = (nodeId: string, nodeLabel: string, snap: KernelSnapshot) => {
    if (seenNodes.has(nodeId)) return;
    seenNodes.add(nodeId);
    sources.push({
      nodeId,
      nodeLabel,
      snapshot: snap,
      isCrossNode: nodeId !== localNodeId,
    });
  };

  if (snapshot) {
    const localLabel =
      allNodes[localNodeId]?.config.label ??
      (snapshot.machine.displayName || snapshot.machine.hostname || localNodeId);
    pushSource(localNodeId, localLabel, snapshot);
  } else if (allNodes[localNodeId]?.snapshot) {
    const localNode = allNodes[localNodeId];
    pushSource(localNodeId, localNode.config.label, localNode.snapshot!);
  }

  if (includeCrossNode) {
    for (const node of Object.values(allNodes)) {
      if (node.status === "online" && node.snapshot) {
        pushSource(node.config.nodeId, node.config.label, node.snapshot);
      }
    }
  }

  const candidates: MentionThreadCandidate[] = [];
  for (const src of sources) {
    const projectsById = new Map(src.snapshot.projects.map((p) => [p.projectId, p]));
    const botsById = new Map(src.snapshot.bots.map((b) => [b.botId, b]));
    for (const t of src.snapshot.threads) {
      if (t.originKind === "room") continue;
      if (!src.isCrossNode && t.threadId === threadId) continue;
      if (!src.isCrossNode && refs.includes(t.threadId)) continue;
      if (!includeArchived && t.archived) continue;

      const project = projectsById.get(t.projectId);
      const isBot = t.originKind === "bot" || Boolean(t.botId);
      if (!project || (project.isSystem && !isBot)) continue;

      const bot = t.botId ? botsById.get(t.botId) : undefined;
      const projectName = project.isSystem ? (bot?.name ?? "助手工作区") : project.name;
      const isCurrentProject =
        !src.isCrossNode && Boolean(resolvedProjectId) && t.projectId === resolvedProjectId;

      if (
        !matchesAllTerms(query, [
          t.title,
          projectName,
          src.nodeLabel,
          bot?.name,
          t.entryId,
          t.modelId,
        ])
      ) {
        continue;
      }

      candidates.push({
        nodeId: src.nodeId,
        nodeLabel: src.nodeLabel,
        isCrossNode: src.isCrossNode,
        thread: t,
        projectName,
        isBot,
        botName: bot?.name,
        isCurrentProject,
      });
    }
  }

  candidates.sort((a, b) => {
    if (a.isCurrentProject !== b.isCurrentProject) return a.isCurrentProject ? -1 : 1;
    const ta = a.thread.lastActivityAt || a.thread.updatedAt || a.thread.createdAt || "";
    const tb = b.thread.lastActivityAt || b.thread.updatedAt || b.thread.createdAt || "";
    const cmp = tb.localeCompare(ta);
    if (cmp !== 0) return cmp;
    if (a.isCrossNode !== b.isCrossNode) return a.isCrossNode ? 1 : -1;
    return a.thread.title.localeCompare(b.thread.title);
  });

  return candidates;
}

type Props = Omit<ComponentProps<"textarea">, "value"> & {
  value: string;
  snapshot?: KernelSnapshot;
  nodeId?: string;
  projectId?: string;
  threadId?: string;
  refs: string[];
  workflows?: WorkflowItem[];
  workflowIds?: string[];
  onChangeWorkflows?: (ids: string[]) => void;
  changeRefs: (ids: string[]) => void;
  changeText: (text: string) => void;
  command: (name: string) => void;
  hideThreadLifecycleSlashCommands?: boolean;
  disabledSlashCommands?: readonly string[];
};

type ChoiceItem =
  | {
      kind: "command";
      group: string;
      label: string;
      detail?: string;
      badge?: string;
      badgeTone?: "project" | "global";
      searchExtra?: string;
      pick: () => void;
    }
  | { kind: "thread"; group: string; candidate: MentionThreadCandidate; pick: () => void }
  | { kind: "file"; group: string; label: string; pick: () => void };

export function ComposerPopover({
  snapshot,
  nodeId,
  projectId,
  threadId,
  refs,
  workflows,
  workflowIds,
  onChangeWorkflows,
  changeRefs,
  changeText,
  command,
  hideThreadLifecycleSlashCommands,
  disabledSlashCommands,
  value,
  onKeyDown,
  ...props
}: Props) {
  const allNodes = useWorkbench((s) => s.nodes);
  const [caret, setCaret] = useState(value.length);
  const [index, setIndex] = useState(0);
  const [closed, setClosed] = useState(false);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [includeCrossNode, setIncludeCrossNode] = useState(false);
  const field = useRef<HTMLTextAreaElement | null>(null);

  const token = !closed ? detectTriggerToken(value.slice(0, caret)) : null;
  const query = token?.query ?? "";

  function replace(text: string) {
    if (!token) return;
    const start = token.index;
    changeText(value.slice(0, start) + text + value.slice(caret));
    requestAnimationFrame(() => {
      field.current?.focus();
      field.current?.setSelectionRange(start + text.length, start + text.length);
    });
  }

  const matches: ChoiceItem[] = [];
  if (token?.kind === "/") {
    const slashChoices: ChoiceItem[] = [];
    if (token.index === 0 && !hideThreadLifecycleSlashCommands) {
      for (const [name, detail] of Object.entries(commands)) {
        if (!threadId && name !== "new") continue;
        if (disabledSlashCommands?.includes(name)) continue;
        slashChoices.push({
          kind: "command",
          group: "Syn 命令",
          label: "/" + name,
          detail,
          pick: () => {
            if (name === "btw") replace("/btw ");
            else if (caret < value.length) replace("/" + name);
            else command(name);
          },
        });
      }
    }
    for (const cmd of snapshot?.threadRuntimeByThread?.[threadId ?? ""]?.availableCommands ?? []) {
      const name = cmd.name.replace(/^\/+/, "");
      if (name) {
        slashChoices.push({
          kind: "command",
          group: "当前智能体命令",
          label: "/" + name,
          detail: [cmd.description, cmd.inputHint].filter(Boolean).join(" · "),
          pick: () => replace("/" + name + " "),
        });
      }
    }
    const sortedWorkflows = [...(workflows ?? [])].sort((a, b) => {
      const rank = (wf: WorkflowItem) => {
        if (wf.scope === "project" && projectId && wf.projectId === projectId) return 0;
        if (wf.scope !== "project") return 1;
        return 2;
      };
      return rank(a) - rank(b) || a.title.localeCompare(b.title, "zh-CN");
    });
    for (const wf of sortedWorkflows) {
      const attached = (workflowIds ?? []).includes(wf.id);
      const isProject = wf.scope === "project";
      const isCurrentProject = isProject && Boolean(projectId) && wf.projectId === projectId;
      const scopeBadge = isProject ? `项目（${wf.projectName || "项目专属"}）` : "通用";
      slashChoices.push({
        kind: "command",
        group: isCurrentProject
          ? `当前项目工作流 · ${wf.projectName || "当前项目"}`
          : isProject
            ? `项目工作流 · ${wf.projectName || "项目专属"}`
            : "通用工作流",
        label: wf.title,
        badge: scopeBadge,
        badgeTone: isProject ? "project" : "global",
        detail: [wf.summary, attached ? "已挂载" : ""].filter(Boolean).join(" · ") || undefined,
        searchExtra: [wf.source, wf.projectName, wf.filePath, scopeBadge].filter(Boolean).join(" "),
        pick: () => {
          if (attached) {
            toast.info(`工作流「${wf.title}」已在当前对话中`);
          } else {
            onChangeWorkflows?.([...(workflowIds ?? []), wf.id]);
          }
          replace("");
        },
      });
    }
    for (const c of slashChoices) {
      if (
        matchesAllTerms(query, [
          c.kind === "command" ? c.label : "",
          c.kind === "command" ? c.detail : "",
          c.kind === "command" ? c.searchExtra : "",
        ])
      ) {
        matches.push(c);
      }
    }
  } else if (token?.kind === "@") {
    const threadCandidates = collectMentionThreads({
      snapshot,
      allNodes,
      currentNodeId: nodeId,
      currentProjectId: projectId,
      threadId,
      refs,
      includeArchived,
      includeCrossNode,
      query,
    });
    for (const candidate of threadCandidates) {
      matches.push({
        kind: "thread",
        group: candidate.isCurrentProject ? "当前项目对话" : includeCrossNode ? "全部对话" : "其他项目对话",
        candidate,
        pick: () => {
          if (candidate.isCrossNode) {
            replace(
              `【跨机引用：${candidate.nodeLabel} · ${candidate.projectName} / ${candidate.thread.title} (threadId: ${candidate.thread.threadId})】 `,
            );
            return;
          }
          if (refs.length >= 5) {
            toast.info("最多引用 5 个对话");
            return;
          }
          changeRefs([...refs, candidate.thread.threadId]);
          replace("");
        },
      });
    }
    for (const file of snapshot?.touchedFilesByThread[threadId ?? ""] ?? []) {
      if (matchesAllTerms(query, [file.relPath])) {
        matches.push({
          kind: "file",
          group: "改动文件",
          label: file.relPath,
          pick: () => replace("@" + file.relPath + " "),
        });
      }
    }
  }

  const active = Math.min(index, Math.max(0, matches.length - 1));
  function pick(i: number) {
    matches[i]?.pick();
    setClosed(true);
  }

  const resolvedRefThread = (id: string) => {
    const local = snapshot?.threads.find((t) => t.threadId === id);
    if (local) return local.title;
    for (const n of Object.values(allNodes)) {
      const hit = n.snapshot?.threads.find((t) => t.threadId === id);
      if (hit) return hit.title;
    }
    return id;
  };

  return (
    <div className="relative">
      {refs.map((id) => (
        <button
          type="button"
          className="mb-1.5 mr-1 rounded-full bg-accent px-2 py-0.5 text-xs hover:bg-accent/70"
          key={id}
          title="移除对话引用"
          onClick={() => changeRefs(refs.filter((v) => v !== id))}
        >
          @{resolvedRefThread(id)} ×
        </button>
      ))}
      <AnchoredPopover
        open={Boolean(token && (token.kind === "@" || matches.length > 0))}
        onClose={() => setClosed(true)}
        anchorRef={field}
        placement="top"
        align="start"
        gap={6}
        topSafeInset={40}
        closeOnEscape={false}
        closeOnOutside={false}
        role="listbox"
        className="max-h-72 w-[420px] max-w-[calc(100vw-32px)] overflow-y-auto rounded-xl border bg-card p-2 shadow-xl"
      >
        {token?.kind === "@" && (
          <div
            data-testid="mention-popover-toolbar"
            className="mb-1.5 flex items-center justify-between gap-2 border-b border-border/60 px-1.5 pb-1.5 text-[11px] text-muted-foreground"
          >
            <span className="truncate">引用对话或文件（支持空格多词搜索）</span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                data-testid="mention-toggle-archived"
                aria-pressed={includeArchived}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setIncludeArchived((v) => !v);
                  setIndex(0);
                }}
                className={cn(
                  "rounded-md px-2 py-0.5 transition-colors",
                  includeArchived
                    ? "bg-primary text-primary-foreground"
                    : "bg-secondary/80 text-muted-foreground hover:text-foreground",
                )}
              >
                含归档
              </button>
              <button
                type="button"
                data-testid="mention-toggle-cross-node"
                aria-pressed={includeCrossNode}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setIncludeCrossNode((v) => !v);
                  setIndex(0);
                }}
                className={cn(
                  "rounded-md px-2 py-0.5 transition-colors",
                  includeCrossNode
                    ? "bg-primary text-primary-foreground"
                    : "bg-secondary/80 text-muted-foreground hover:text-foreground",
                )}
              >
                跨机
              </button>
            </div>
          </div>
        )}
        {!matches.length && (
          <span className="block px-2 py-1.5 text-xs text-muted-foreground">
            {refs.length >= 5 && token?.kind === "@"
              ? "最多引用 5 个对话"
              : token?.kind === "@"
                ? "没有匹配的对话或改动文件"
                : "没有匹配的命令"}
          </span>
        )}
        {matches.map((c, i) => {
          const itemKey =
            c.kind === "thread"
              ? `${c.candidate.nodeId}:${c.candidate.thread.threadId}`
              : `${c.group}:${c.label}:${i}`;
          const prevGroup = matches[i - 1]?.group;
          return (
            <div key={itemKey}>
              {prevGroup !== c.group && (
                <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground/80">
                  {c.group}
                </div>
              )}
              <button
                type="button"
                role="option"
                aria-selected={active === i}
                data-mention-kind={c.kind}
                data-thread-id={c.kind === "thread" ? c.candidate.thread.threadId : undefined}
                className={cn(
                  "block w-full rounded-lg px-2.5 py-1.5 text-left transition-colors",
                  active === i ? "bg-accent" : "hover:bg-accent/55",
                )}
                ref={(el) => {
                  if (active === i) el?.scrollIntoView?.({ block: "nearest" });
                }}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(i)}
              >
                {c.kind === "thread" ? (
                  <div className="min-w-0">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <ThreadBrandIcon
                        entryId={c.candidate.thread.entryId}
                        modelId={c.candidate.thread.modelId}
                        className="size-3.5 shrink-0 opacity-85"
                      />
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                        {c.candidate.thread.title}
                      </span>
                      {c.candidate.isBot && (
                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          <Bot size={10} aria-hidden />
                          助手
                        </span>
                      )}
                      {c.candidate.thread.archived && (
                        <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          已归档
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex min-w-0 items-center gap-1.5 pl-5 text-[11px] text-muted-foreground">
                      <span className="min-w-0 truncate">{c.candidate.projectName}</span>
                      <span className="shrink-0">
                        · {formatRelativeTime(c.candidate.thread.lastActivityAt)}
                      </span>
                      {(includeCrossNode || c.candidate.isCrossNode) && (
                        <span className="shrink-0 text-foreground/75">· {c.candidate.nodeLabel}</span>
                      )}
                    </div>
                  </div>
                ) : c.kind === "file" ? (
                  <div className="flex min-w-0 items-center gap-1.5 text-xs">
                    <FileText size={12} className="shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate font-mono text-foreground">{c.label}</span>
                  </div>
                ) : (
                  <div className="flex min-w-0 items-center gap-2 text-sm">
                    <span className="shrink-0 font-medium text-foreground">{c.label}</span>
                    {c.badge && (
                      <span
                        className={cn(
                          "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium",
                          c.badgeTone === "project"
                            ? "bg-primary/10 text-primary"
                            : "bg-secondary text-muted-foreground",
                        )}
                      >
                        {c.badge}
                      </span>
                    )}
                    {c.detail && <small className="min-w-0 truncate text-muted-foreground">{c.detail}</small>}
                  </div>
                )}
              </button>
            </div>
          );
        })}
      </AnchoredPopover>
      <textarea
        {...props}
        value={value}
        ref={(el) => {
          field.current = el;
          if (typeof props.ref === "object" && props.ref) props.ref.current = el;
        }}
        onBlur={() => setClosed(true)}
        onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
        onChange={(e) => {
          changeText(e.target.value);
          setCaret(e.target.selectionStart);
          setIndex(0);
          setClosed(false);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (token && e.key === "Escape") {
            e.preventDefault();
            setClosed(true);
            return;
          }
          if (matches.length && !e.shiftKey && ["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(e.key)) {
            e.preventDefault();
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              setIndex((active + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
            } else {
              pick(active);
            }
            return;
          }
          if (token && ["ArrowUp", "ArrowDown"].includes(e.key)) {
            e.preventDefault();
            return;
          }
          onKeyDown?.(e);
        }}
      />
    </div>
  );
}
