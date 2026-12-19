import { useMemo, useState } from "react";
import { MessageSquarePlus, Workflow } from "lucide-react";
import type { WorkflowItem } from "../../../shared/protocol";
import * as wb from "../../store/workbenchStore";
import { refreshWorkflows, useWorkflows } from "../../store/useWorkflows";
import { NodePicker } from "../../widgets/NodePicker";
import MarkdownBody from "../../widgets/ChatCore/MarkdownBody";
import {
  Btn,
  EmptyState,
  Modal,
  PageHeader,
  PageShell,
  SearchInput,
  Tag,
  cn,
} from "../../ui";

const steps = (body: string) => body.replace(/^来源[：:][^\n]*\n?/, "").trim();

const READONLY_MAINTENANCE_HINT =
  "正本在知识库 工作流/ 或对应项目 docs/harness/workflows/ 维护";

/** Pure generic helper mapping workflow provenance/content to a short clean category label (≤10 chars). */
export function deriveWorkflowCategory(item: Pick<WorkflowItem, "title" | "source" | "body">): string {
  const src = (item.source ?? "").trim();
  const isCleanShortLabel =
    src.length > 0 &&
    src.length <= 10 &&
    !/https?:\/\//i.test(src) &&
    !/[()（）\[\]@:/：,，]/.test(src);
  if (isCleanShortLabel) return src;

  const matchKeywords = (text: string): string | null => {
    if (/提示词|论证|审查|审视|反思|拆解|提问|prompt/i.test(text)) return "思维提示词";
    if (/验收|测试|封板|巡检|回归|质检|\bqa\b/i.test(text)) return "产品验收";
    if (/视频|出片|教学|情报|日报|写作|内容|选题|剪辑|配音|播客/.test(text)) return "内容与情报";
    if (/开发|架构|重构|工程|研发|发布|部署|代码|交付|迭代/.test(text)) return "研发交付";
    return null;
  };

  const fromTitle = matchKeywords(item.title ?? "");
  if (fromTitle) return fromTitle;

  const fromSource = matchKeywords(src);
  if (fromSource) return fromSource;

  const fromBody = matchKeywords((item.body ?? "").slice(0, 400));
  if (fromBody) return fromBody;

  if (src) {
    const cleaned = src
      .replace(/https?:\/\/\S+/gi, "")
      .split(/[()（）:：、,，@]/)[0]
      ?.replace(/^[\s"'“”‘’【】\[\]]+|[\s"'“”‘’【】\[\]]+$/g, "")
      .trim();
    if (cleaned) return cleaned.length > 10 ? cleaned.slice(0, 10) : cleaned;
  }

  return "通用工作流";
}

const WORKFLOW_CATEGORY_ORDER = ["研发交付", "产品验收", "内容与情报", "思维提示词"];

/** First one or two meaningful lines of the steps, stripped of list and emphasis markers, for the card blurb. */
export function workflowBlurb(body: string) {
  return steps(body)
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[-*+>#]+|\d+[.)、])\s*/, "").replace(/[*_`]/g, "").trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(" · ");
}

type StartChat = (target: { nodeId: string; workflowIds: string[]; projectId?: string }) => void;
type WorkflowScopeFilter = "all" | "global" | "project";

const isProjectWorkflow = (item: WorkflowItem) => item.scope === "project" || item.readonly === true;

export default function WorkflowsView({
  onNewChat,
  embedded = false,
  hideSearch = false,
}: {
  onNewChat: StartChat;
  embedded?: boolean;
  hideSearch?: boolean;
  createSeq?: number;
}) {
  const page = wb.usePageNode();
  return (
    <WorkflowPage
      key={page.nodeId}
      page={page}
      onNewChat={onNewChat}
      embedded={embedded}
      hideSearch={hideSearch}
    />
  );
}

function WorkflowPage({
  page,
  onNewChat,
  embedded,
  hideSearch,
}: {
  page: ReturnType<typeof wb.usePageNode>;
  onNewChat: StartChat;
  embedded: boolean;
  hideSearch: boolean;
}) {
  const { nodeId } = page;
  const result = useWorkflows(nodeId);
  const [query, setQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<WorkflowScopeFilter>("all");
  const [sourceTag, setSourceTag] = useState<string>("all");
  const [viewing, setViewing] = useState<string>();

  const all = result?.data?.items;
  const scopeCounts = useMemo(() => {
    let global = 0;
    let project = 0;
    for (const item of all ?? []) {
      if (isProjectWorkflow(item)) project++;
      else global++;
    }
    return { all: (all ?? []).length, global, project };
  }, [all]);

  const categoryById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of all ?? []) {
      map.set(item.id, deriveWorkflowCategory(item));
    }
    return map;
  }, [all]);

  const availableCategories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of all ?? []) {
      if (scopeFilter === "global" && isProjectWorkflow(item)) continue;
      if (scopeFilter === "project" && !isProjectWorkflow(item)) continue;
      const cat = categoryById.get(item.id) ?? deriveWorkflowCategory(item);
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort(([a], [b]) => {
        const ia = WORKFLOW_CATEGORY_ORDER.indexOf(a);
        const ib = WORKFLOW_CATEGORY_ORDER.indexOf(b);
        if (ia !== -1 && ib !== -1) return ia - ib;
        if (ia !== -1) return -1;
        if (ib !== -1) return 1;
        return a.localeCompare(b, "zh-CN");
      })
      .map(([label, count]) => ({ label, count }));
  }, [all, categoryById, scopeFilter]);

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all?.filter((i) => {
      if (scopeFilter === "global" && isProjectWorkflow(i)) return false;
      if (scopeFilter === "project" && !isProjectWorkflow(i)) return false;
      const cat = categoryById.get(i.id) ?? deriveWorkflowCategory(i);
      if (sourceTag !== "all" && cat !== sourceTag) return false;
      if (!q) return true;
      return [i.title, i.source, cat, i.body, i.projectName ?? "", i.filePath ?? ""].some((v) =>
        v.toLowerCase().includes(q),
      );
    });
  }, [all, categoryById, scopeFilter, sourceTag, query]);

  const shown = all?.find((i) => i.id === viewing);

  const carry = (i: WorkflowItem) => {
    setViewing(undefined);
    onNewChat(
      i.scope === "project" && i.projectId
        ? { nodeId, workflowIds: [i.id], projectId: i.projectId }
        : { nodeId, workflowIds: [i.id] },
    );
  };

  const total = all?.length ?? 0;

  const toolbar = (
    <div className="flex flex-wrap items-center justify-between gap-2.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {total > 0 && (
          <div
            role="group"
            aria-label="工作流来源范围"
            data-testid="workflow-scope-pills"
            className="flex shrink-0 items-center gap-1 rounded-full bg-secondary/60 p-0.5"
          >
            {(
              [
                ["all", "全部", scopeCounts.all],
                ["global", "通用", scopeCounts.global],
                ["project", "项目", scopeCounts.project],
              ] as const
            ).map(([key, label, count]) => {
              const active = scopeFilter === key;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={active}
                  data-workflow-scope={key}
                  onClick={() => {
                    setScopeFilter(key);
                    setSourceTag("all");
                  }}
                  className={cn(
                    "inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-full px-2.5 text-[11.5px] transition-colors",
                    active
                      ? "bg-card font-semibold text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span>{label}</span>
                  <span className="num ml-1 text-[10.5px] opacity-70">({count})</span>
                </button>
              );
            })}
          </div>
        )}
        <div
          data-testid="workflow-category-pills"
          className="flex min-w-0 flex-wrap items-center gap-1.5"
        >
          {availableCategories.length > 0 ? (
            <>
              <button
                type="button"
                data-workflow-category="all"
                onClick={() => setSourceTag("all")}
                className={cn(
                  "inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-full px-2.5 text-xs transition-colors",
                  sourceTag === "all"
                    ? "hairline bg-card font-semibold text-foreground shadow-xs"
                    : "text-muted-foreground hover:bg-secondary hover:text-foreground",
                )}
              >
                全部{" "}
                <span className="num ml-1 text-[11px] opacity-70">
                  ({scopeFilter === "all" ? total : scopeFilter === "global" ? scopeCounts.global : scopeCounts.project})
                </span>
              </button>
              {availableCategories.map(({ label, count }) => (
                <button
                  key={label}
                  type="button"
                  data-workflow-category={label}
                  onClick={() => setSourceTag(label)}
                  className={cn(
                    "inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-full px-2.5 text-xs transition-colors",
                    sourceTag === label
                      ? "hairline bg-card font-semibold text-foreground shadow-xs"
                      : "text-muted-foreground hover:bg-secondary hover:text-foreground",
                  )}
                >
                  <span>{label}</span>
                  <span className="num ml-1 text-[11px] opacity-70">({count})</span>
                </button>
              ))}
            </>
          ) : (
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-semibold text-foreground">工作流</span>
              {!!total && <span className="num text-xs text-muted-foreground">共 {total} 个 · 只读汇聚</span>}
            </div>
          )}
        </div>
      </div>

      <div className="ml-auto flex shrink-0 flex-wrap items-center gap-2">
        {!hideSearch && total > 0 && (
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="搜索工作流标题、项目或正文…"
            aria-label="搜索工作流"
            className="w-48 sm:w-52"
          />
        )}
      </div>
    </div>
  );

  const body = (
    <div className="w-full min-w-0 space-y-4 overflow-x-hidden">
      {toolbar}

      {result?.error ? (
        <EmptyState
          title="工作流暂时读不出来"
          hint={result.error}
          action={
            <Btn variant="outline" onClick={refreshWorkflows}>
              重试
            </Btn>
          }
        />
      ) : !nodeId ? (
        <EmptyState icon={<Workflow size={22} />} title="没有在线的机器" hint="机器连上后自动显示" />
      ) : !items ? (
        <p className="text-xs text-muted-foreground">正在读取工作流…</p>
      ) : !items.length ? (
        query || sourceTag !== "all" || scopeFilter !== "all" ? (
          <EmptyState
            title="没有匹配的工作流"
            action={
              <Btn
                variant="outline"
                onClick={() => {
                  setQuery("");
                  setSourceTag("all");
                  setScopeFilter("all");
                }}
              >
                清除筛选
              </Btn>
            }
          />
        ) : (
          <EmptyState
            icon={<Workflow size={22} />}
            title="还没有工作流"
            hint={READONLY_MAINTENANCE_HINT}
          />
        )
      ) : (
        <div
          data-testid="workflow-grid"
          className="grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2"
        >
          {items.map((i) => {
            const blurb = workflowBlurb(i.body);
            const lines = i.body ? i.body.split("\n").length : 0;
            const category = categoryById.get(i.id) ?? deriveWorkflowCategory(i);
            const isProject = isProjectWorkflow(i);
            const scopeLabel =
              i.scope === "project" ? `项目（${i.projectName || "项目专属"}）` : "通用";
            return (
              <article
                key={i.id}
                data-workflow-card={i.id}
                data-workflow-scope-kind={isProject ? "project" : "global"}
                onClick={() => setViewing(i.id)}
                className="group flex min-h-[124px] min-w-0 cursor-pointer flex-col overflow-hidden rounded-xl border border-border/80 bg-card p-4 shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors hover:border-border hover:bg-accent/25 dark:shadow-none"
              >
                <div className="flex min-w-0 items-start justify-between gap-2.5">
                  <button
                    type="button"
                    aria-label={"查看工作流 " + i.title}
                    title={i.title}
                    onClick={(e) => {
                      e.stopPropagation();
                      setViewing(i.id);
                    }}
                    className="line-clamp-2 min-w-0 flex-1 text-left text-[13.5px] font-semibold leading-snug text-foreground"
                  >
                    {i.title}
                  </button>
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                    <span data-testid={`workflow-card-scope-${i.id}`} className="shrink-0">
                      <Tag
                        className={cn(
                          "whitespace-nowrap",
                          isProject
                            ? "bg-primary/10 text-primary"
                            : "bg-secondary text-muted-foreground",
                        )}
                      >
                        {scopeLabel}
                      </Tag>
                    </span>
                    <span data-testid={`workflow-card-readonly-${i.id}`} className="shrink-0">
                      <Tag className="whitespace-nowrap bg-secondary/75 text-muted-foreground">只读</Tag>
                    </span>
                    <span
                      title={i.source || category}
                      data-testid={`workflow-card-category-${i.id}`}
                      className="shrink-0"
                    >
                      <Tag className="whitespace-nowrap">{category}</Tag>
                    </span>
                  </div>
                </div>

                <p className="mt-2 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                  {blurb || "还没有写步骤"}
                </p>

                <div
                  className="mt-auto flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground">
                    <span className="num shrink-0">{lines} 行</span>
                    {i.filePath && (
                      <span
                        title={i.filePath}
                        data-testid={`workflow-card-filepath-${i.id}`}
                        className="min-w-0 truncate font-mono opacity-80"
                      >
                        {i.filePath}
                      </span>
                    )}
                  </div>
                  <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
                    <Btn
                      size="xs"
                      variant="solid"
                      title="新建一个对话，并自动带上这个工作流的步骤"
                      onClick={() => carry(i)}
                    >
                      带入新对话
                    </Btn>
                    <Btn size="xs" variant="outline" onClick={() => setViewing(i.id)}>
                      查看
                    </Btn>
                  </div>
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
      {shown && (
        <Modal
          open
          wide
          onClose={() => setViewing(undefined)}
          title={shown.title}
          footer={
            <>
              <div
                data-testid="workflow-detail-readonly-hint"
                className="mr-auto flex min-w-0 flex-col gap-0.5 text-left text-xs text-muted-foreground"
              >
                <span>只读汇聚 · {READONLY_MAINTENANCE_HINT}</span>
                {shown.filePath && (
                  <span
                    data-testid="workflow-detail-filepath"
                    className="truncate font-mono text-[11px] opacity-85"
                  >
                    正本路径：{shown.filePath}
                  </span>
                )}
              </div>
              <Btn variant="solid" onClick={() => carry(shown)}>
                <MessageSquarePlus size={13} aria-hidden="true" />
                带入新对话
              </Btn>
            </>
          }
        >
          <div className="mb-3 flex flex-wrap items-center gap-1.5">
            <Tag
              className={
                isProjectWorkflow(shown) ? "bg-primary/10 text-primary" : "bg-secondary text-muted-foreground"
              }
            >
              {shown.scope === "project" ? `项目（${shown.projectName || "项目专属"}）` : "通用"}
            </Tag>
            <Tag className="bg-secondary/75 text-muted-foreground">只读</Tag>
            {shown.source && <Tag>来源 · {shown.source}</Tag>}
            {shown.filePath && (
              <span className="ml-auto font-mono text-[11px] text-muted-foreground">{shown.filePath}</span>
            )}
          </div>
          {steps(shown.body) ? (
            <MarkdownBody text={steps(shown.body)} />
          ) : (
            <p className="text-xs text-muted-foreground">还没有写步骤</p>
          )}
        </Modal>
      )}
    </>
  );

  if (embedded) {
    return (
      <div className="@container min-w-0">
        {body}
        {overlays}
      </div>
    );
  }

  return (
    <main className="@container flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden text-[13px]">
      <PageShell
        header={<PageHeader title="工作流" right={<NodePicker page={page} />} />}
      >
        {body}
        {overlays}
      </PageShell>
    </main>
  );
}
