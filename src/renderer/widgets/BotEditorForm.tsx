import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { formatRelativeTime } from "../../shared/format";
import { MASCOT_BOT_TEMPLATE } from "../../shared/contracts/mascot";
import { DEFAULT_RECOMMENDED_SCHEDULE_ENTRY, DEFAULT_RECOMMENDED_SCHEDULE_MODEL, type BotRecord, type BotRecipeResponse, type ScheduleRecord } from "../../shared/protocol";
import { changedFields, createBot, updateBot, getBotRecipe, saveBotRecipe, createSchedule, updateSchedule,
  refreshModels, useWorkbench, errorLabel, type NodeView } from "../store/workbenchStore";
import { isPlainObject, readPersisted, usePersistedState, writePersisted } from "../store/persistedState";
import { Field, field, NodeForm, EntryFields } from "./NodeForm";
import { SelectMenu, Switch, Tag, cn } from "../ui";
import { ModelPicker, resolveTriggerModelDisplay } from "./ChatCore/ModelPicker";

import { ScheduleFrequencyPicker, describeScheduleUi, estimateNextCronRun, parseCronToScheduleUi } from "./ScheduleFrequencyPicker";

/** Shared node-OS filter for the bots directory and the schedules list (lives here so sibling features never import each other). */
export type BotNodeFilter = "all" | "mac" | "wsl";
export const isBotNodeFilter = (v: unknown): v is BotNodeFilter => v === "all" || v === "mac" || v === "wsl";

export function matchesBotNodeFilter(node: NodeView, filter: BotNodeFilter): boolean {
  if (filter === "all") return true;
  const os = node.snapshot?.machine.osKind;
  const label = node.config.label ?? "";
  if (filter === "mac") return os === "mac" || (!os && /\bmac\b|darwin/i.test(label));
  return os === "wsl" || (!os && /\bwsl\b/i.test(label));
}

/** Short display label for a bot (name, falling back to its id). */
export function botLabel(bot: Pick<BotRecord, "botId" | "name"> | null | undefined): string {
  if (!bot) return "";
  return bot.name?.trim() || bot.botId;
}
export { ScheduleFrequencyPicker, buildCronExpression, describeScheduleUi, estimateNextCronRun, parseCronToScheduleUi } from "./ScheduleFrequencyPicker";

export type BotEditor = {kind:"bot";nodeId?:string;bot?:BotRecord} | {kind:"schedule";nodeId?:string;job?:ScheduleRecord};
type Editor = BotEditor;
const fail = (e:unknown) => toast.error(errorLabel(e));

/** The bot's model, picked from the same dropdown as the chat composer; a pick takes effect at once. */
/** Auto-generated recipe files are named by id; show 「配方」 instead of a raw UUID. */
const recipeName = (file: string) => {
  const name = file.split(/[\\/]/).pop() ?? file;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(name) ? "配方" : name;
};

/** Built-in quick-pick recipe templates (general helpers; no unsolicited domain presets). */
export const BOT_RECIPE_TEMPLATES: { key: string; name: string; mode: BotRecord["mode"]; recipe: string }[] = [
  { key: "master-assistant", name: "总控助理", mode: "persistent", recipe: "梳理用户的目标与约束，按轻重缓急安排事项。记录责任人、待确认问题与下一步，持续跟进。" },
  { ...MASCOT_BOT_TEMPLATE },
  { key: "daily-summarizer", name: "每日总结员", mode: "oneshot", recipe: "按今日进展、遇到的问题和明日安排整理用户提供的记录。保留关键决定和未完事项。" },
  { key: "code-reviewer", name: "代码审查助手", mode: "oneshot", recipe: "审查近期提交或指定目录的代码改动，按严重程度列出潜在 Bug、边界条件和可维护性建议。" },
];
const templateRecipeText = (t: { name: string; recipe: string }) => `# ${t.name}\n\n${t.recipe}\n`;

export interface SavedBotRecipe {
  id: string;
  name: string;
  mode: BotRecord["mode"];
  content: string;
  savedAt: number;
}
const SAVED_RECIPES_KEY = "syn-ui:bot-saved-recipes";
const SAVED_RECIPES_CAP = 20;

export function readSavedBotRecipes(): SavedBotRecipe[] {
  return readPersisted<unknown[]>(SAVED_RECIPES_KEY, [], Array.isArray).filter(
    (r): r is SavedBotRecipe =>
      isPlainObject(r) && typeof r.id === "string" && typeof r.name === "string" && typeof r.content === "string" && typeof r.savedAt === "number",
  );
}

/** Locally snapshot a bot's recipe so deleting a bot never strands a custom recipe. */
export function rememberBotRecipe(entry: Omit<SavedBotRecipe, "savedAt"> & { savedAt?: number }) {
  if (!entry.content.trim()) return;
  const next = readSavedBotRecipes().filter((r) => r.id !== entry.id);
  next.unshift({ ...entry, savedAt: entry.savedAt ?? Date.now() });
  writePersisted(SAVED_RECIPES_KEY, next.slice(0, SAVED_RECIPES_CAP));
}

/** Best-effort recipe snapshot before deleting a bot: fetch the current recipe and stash it locally. */
export async function snapshotBotRecipeBeforeDelete(nodeId: string, bot: BotRecord) {
  try {
    const recipe = await getBotRecipe(nodeId, bot.botId);
    rememberBotRecipe({ id: bot.botId, name: bot.name, mode: bot.mode, content: recipe.content });
  } catch { /* Deletion proceeds even when the recipe cannot be read first. */ }
}

export { usePersistedState };

export function BotModelPicker({ node, bot, className }: { node: NodeView; bot: BotRecord; className?: string }) {
  const entries = (node.snapshot?.entries ?? []).filter(e => e.installed);
  const [choice, setChoice] = useState<{ entryId: string; modelId: string; effort?: string }>();
  const [refreshing, setRefreshing] = useState(false);
  const queue = useRef(Promise.resolve());
  const refreshInFlight = useRef(false);
  useEffect(() => {
    if (
      choice &&
      bot.entryId === choice.entryId &&
      (bot.modelId ?? "") === choice.modelId &&
      (bot.effort ?? "") === (choice.effort ?? "")
    ) {
      setChoice(undefined);
    }
  }, [bot.entryId, bot.modelId, bot.effort, choice]);
  if (!entries.length) return null;
  const entryId = choice?.entryId ?? bot.entryId, modelId = choice?.modelId ?? bot.modelId ?? "";
  const effort = choice ? choice.effort : (bot.effort ?? undefined);
  function select(nextEntryId: string, nextModelId: string, nextEffort?: string) {
    if (nextEntryId === entryId && nextModelId === modelId && (nextEffort ?? "") === (effort ?? "")) return;
    setChoice({ entryId: nextEntryId, modelId: nextModelId, effort: nextEffort });
    const display = resolveTriggerModelDisplay(entries.find(e => e.id === nextEntryId), nextModelId, nextEffort);
    const label = display.name + (display.effort ? " · " + display.effort : "");
    const effortPatch = nextEffort ? { effort: nextEffort } : (bot.effort != null ? { effort: null } : {});
    // Family then effort can fire twice in a row: save in order, and let the second toast replace the first.
    queue.current = queue.current.then(() => updateBot(node.config.nodeId, bot.botId, { entryId: nextEntryId, modelId: nextModelId || null, ...effortPatch }))
      .then(() => { toast.success("「" + bot.name + "」已切换到 " + label, { id: "bot-model:" + bot.botId }); },
        e => { setChoice(undefined); fail(e); });
  }
  async function handleRefresh(targetEntryId: string) {
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    setRefreshing(true);
    try {
      const r = await refreshModels(node.config.nodeId, targetEntryId);
      if (!r?.models.length) toast("这个智能体暂时没有返回模型列表，可稍后再刷新");
      else toast.success("已刷新模型清单");
    } catch (e) {
      fail(e);
    } finally {
      refreshInFlight.current = false;
      setRefreshing(false);
    }
  }
  return (
    <ModelPicker
      entries={entries}
      entryId={entryId}
      modelId={modelId}
      effort={effort}
      refreshing={refreshing}
      onRefreshEntry={handleRefresh}
      onSelect={select}
      className={className}
    />
  );
}

type BotWithProject = BotRecord & { projectId?: string | null; useWorktree?: boolean };

function entrySettings(data: FormData) {
  return {name:field(data,"name"), entryId:field(data,"entryId"), modelId:field(data,"modelId") || null};
}
function botTargetSettings(data: FormData) {
  return {
    ...entrySettings(data),
    effort: field(data, "effort") || null,
    projectId: field(data, "projectId") || null,
    useWorktree: data.has("useWorktree"),
  };
}
function scheduleSettings(data: FormData) {
  return {...entrySettings(data), projectId:field(data,"projectId"), cron:field(data,"cron"),
    prompt:field(data,"prompt"), autoArchiveOnSuccess:data.has("autoArchive")};
}

function BotProjectFields({ node, projectId, useWorktree }: { node: NodeView; projectId?: string | null; useWorktree?: boolean }) {
  const projects = (node.snapshot?.projects ?? []).filter(p => !p.isSystem);
  const [project, setProject] = useState(projectId ?? "");
  const [worktreeEnabled, setWorktreeEnabled] = useState(Boolean(useWorktree));
  return (
    <div className="space-y-2">
      {projects.length > 0 && (
        <Field label="绑定项目（可选，默认使用系统工作区）">
          <SelectMenu
            searchable
            ariaLabel="绑定项目"
            name="projectId"
            value={project}
            onChange={setProject}
            options={[
              { value: "", label: "不绑定项目（使用默认工作区）" },
              ...projects.map(p => ({ value: p.projectId, label: p.name })),
            ]}
          />
        </Field>
      )}
      <div className="flex items-center justify-between gap-2 rounded-lg hairline bg-background/50 px-3 py-2 text-xs">
        <span>默认在独立工作副本（worktree）运行</span>
        <Switch on={worktreeEnabled} onChange={setWorktreeEnabled} label="默认在独立工作副本运行" />
        {worktreeEnabled && <input type="hidden" name="useWorktree" value="1" />}
      </div>
    </div>
  );
}

/** Same data as ProjectField, labeled for what a schedule actually targets. */
function ScheduleProjectField({node,value}:{node:NodeView;value?:string|null}) {
  const projects=node.snapshot!.projects.filter(p=>!p.isSystem);
  const [project,setProject]=useState(value ?? projects[0]?.projectId ?? "");
  return <Field label="目标项目"><SelectMenu searchable required ariaLabel="目标项目" name="projectId" value={project} onChange={setProject}
    options={projects.map(p=>({value:p.projectId,label:p.name}))}/></Field>;
}

/** Schedule prefill follows the configurable recommended entry/model constants, while user/machine settings still win. */
function ScheduleEntryFields({node,entryId,modelId}:{node:NodeView;entryId?:string;modelId?:string|null}) {
  const entries = node.snapshot!.entries.filter(e => e.id === entryId || (e.installed && e.automationAllowed !== false));
  const settings = node.snapshot?.settings;
  const preferredEntry = settings?.defaultScheduleEntryId && entries.some(e => e.id === settings.defaultScheduleEntryId)
    ? settings.defaultScheduleEntryId
    : entries.some(e => e.id === DEFAULT_RECOMMENDED_SCHEDULE_ENTRY) ? DEFAULT_RECOMMENDED_SCHEDULE_ENTRY : undefined;
  const initialEntry = entryId ?? preferredEntry ?? entries[0]?.id ?? "";
  const initialEntryRecord = entries.find(e => e.id === initialEntry);
  const preferredModel = settings?.defaultScheduleModelId && initialEntryRecord?.models.some(m => m.modelId === settings.defaultScheduleModelId)
    ? settings.defaultScheduleModelId
    : initialEntryRecord?.models.some(m => m.modelId === DEFAULT_RECOMMENDED_SCHEDULE_MODEL) ? DEFAULT_RECOMMENDED_SCHEDULE_MODEL : "";
  return <EntryFields automationOnly node={node} entryId={initialEntry} modelId={modelId ?? preferredModel}/>;
}

const scheduleTemplates = [
  ["第二大脑刷新","0 8 * * *","汇总昨日任务与项目进展，列出今天需要跟进的事项。"],
  ["知识库体检","0 20 * * 0","检查知识库重复、过时和长期未更新的条目，按小节汇总体检结果。"],
  ["情报雷达早报","0 8 * * *","读取情报雷达收件箱的最新日报，整理来源、关键变化和待跟进事项。"],
  ["续费与限时额度日检","0 9 * * *","核对续费台账及限时额度，列出临近到期、额度重置与缺少日期的项目。"],
] as const;

export function BotEditorForm({editor,close}:{editor:Editor;close:()=>void}) {
  const bot = editor.kind === "bot" ? editor.bot : undefined;
  const job = editor.kind === "schedule" ? editor.job : undefined;
  const [name,setName]=useState(bot?.name ?? job?.name ?? "");
  const [prompt,setPrompt]=useState(job?.prompt ?? "");
  const [frequency,setFrequency]=useState({cron:job?.cron,revision:0});
  const [autoArchive,setAutoArchive]=useState(job?.autoArchiveOnSuccess ?? true);
  const [mode,setMode]=useState<BotRecord["mode"]>("persistent");
  const [recipe,setRecipe] = useState<BotRecipeResponse>();
  const [recipeText,setRecipeText] = useState("");
  const [templateName,setTemplateName] = useState<string>();
  const [savedRecipes] = useState(readSavedBotRecipes);
  const [cloning,setCloning] = useState(false);
  const [failed,setFailed] = useState(false);
  const allNodes = useWorkbench(s => s.nodes);
  const clonableBots = Object.values(allNodes)
    .filter(n => n.status === "online" && n.snapshot)
    .flatMap(n => (n.snapshot?.bots ?? []).map(b => ({ node: n, bot: b })));
  useEffect(() => {
    let alive = true;
    if (bot && editor.nodeId) void getBotRecipe(editor.nodeId,bot.botId).then(r => {if (alive) setRecipe(r);})
      .catch(() => {if (alive) setFailed(true);});
    return () => {alive=false;};
  },[editor.nodeId,bot]);
  useEffect(() => {
    if (recipe) setRecipeText(recipe.content);
  },[recipe]);
  function applyRecipePick(pick: { name: string; mode: BotRecord["mode"]; content: string }) {
    if (!name.trim() || name === templateName) setName(pick.name);
    setTemplateName(pick.name);
    setMode(pick.mode);
    setRecipeText(pick.content);
  }
  async function cloneRecipe(nodeId: string, botId: string) {
    if (cloning) return;
    setCloning(true);
    try {
      const r = await getBotRecipe(nodeId, botId);
      if (!name.trim() || name === templateName) setName(r.bot.name);
      setTemplateName(r.bot.name);
      setMode(r.bot.mode);
      setRecipeText(r.content);
      toast.success("已复制「" + r.bot.name + "」的配方，可继续修改");
    } catch (e) {
      fail(e);
    } finally {
      setCloning(false);
    }
  }
  async function save(id:string,d:FormData,initial:FormData) {
    if (editor.kind === "schedule") {
      const settings = scheduleSettings(d);
      if (job) {
        const patch = changedFields(scheduleSettings(initial),settings);
        if (Object.keys(patch).length) await updateSchedule(id,job.scheduleId,patch);
      } else await createSchedule(id,settings);
    } else {
      const settings = botTargetSettings(d);
      const content = recipeText;
      if (bot) {
        await updateBot(id,bot.botId,settings as Parameters<typeof updateBot>[2]);
        if (content !== recipe?.content) await saveBotRecipe(id,bot.botId,content);
        rememberBotRecipe({ id: bot.botId, name: settings.name || bot.name, mode: bot.mode, content });
      } else {
        const created = await createBot(id,{...settings,mode:field(d,"mode") as BotRecord["mode"],recipeContent:content} as Parameters<typeof createBot>[1]);
        rememberBotRecipe({ id: created.botId, name: settings.name || created.name, mode: created.mode, content });
      }
    }
  }
  const title = editor.kind === "schedule" ? job ? "编辑定时任务" : "新建定时任务" : bot ? "编辑助手 · " + bot.name : "新建助手";
  const quickPick = editor.kind === "bot" && !bot;
  return <NodeForm wide title={title} nodeId={editor.nodeId} close={close} save={save} disabled={!!bot && !recipe}>
    {node => <>
      {quickPick && (
        <section className="space-y-2.5 rounded-xl hairline bg-accent/35 p-3.5">
          <p className="text-xs font-medium text-foreground/85">快速选择配方模板</p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {BOT_RECIPE_TEMPLATES.map(t => (
              <button
                type="button"
                key={t.key}
                aria-pressed={templateName === t.name}
                onClick={() => applyRecipePick({ name: t.name, mode: t.mode, content: templateRecipeText(t) })}
                className="flex min-w-0 flex-col gap-1 rounded-lg hairline bg-card px-2.5 py-2 text-left transition-colors hover:bg-accent/70 aria-pressed:border-primary/50 aria-pressed:bg-accent"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="min-w-0 truncate text-[12px] font-medium text-foreground/90">{t.name}</span>
                  <Tag className="ml-auto">{t.mode === "persistent" ? "持续" : "单次"}</Tag>
                </span>
                <span className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">{t.recipe}</span>
              </button>
            ))}
          </div>
          {clonableBots.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <SelectMenu
                size="xs"
                ariaLabel="从已有机器人复制配方"
                value=""
                placeholder={cloning ? "正在复制…" : "从已有机器人复制配方"}
                disabled={cloning}
                searchable
                onChange={(v) => {
                  const sep = v.indexOf(":");
                  if (sep > 0) void cloneRecipe(v.slice(0, sep), v.slice(sep + 1));
                }}
                options={clonableBots.map(({ node: n, bot: b }) => ({
                  value: `${n.config.nodeId}:${b.botId}`,
                  label: b.name,
                  description: b.mode === "persistent" ? "持续陪伴型" : "单次独立型",
                  group: n.config.label,
                }))}
              />
              <span className="text-[11px] text-muted-foreground">把任何现有机器人的配方一键克隆进来</span>
            </div>
          )}
          {savedRecipes.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-[11px] text-muted-foreground">最近保存 / 删除的配方（点击恢复）</p>
              <div className="max-h-32 space-y-1 overflow-y-auto pr-0.5">
                {savedRecipes.map(r => (
                  <button
                    type="button"
                    key={r.id + ":" + r.savedAt}
                    onClick={() => applyRecipePick({ name: r.name, mode: r.mode, content: r.content })}
                    className="flex w-full min-w-0 items-center gap-2 rounded-lg hairline bg-card px-2.5 py-1.5 text-left transition-colors hover:bg-accent/70"
                  >
                    <span className="min-w-0 truncate text-[12px] text-foreground/85">{r.name}</span>
                    <Tag>{r.mode === "persistent" ? "持续" : "单次"}</Tag>
                    <span className="ml-auto shrink-0 text-[10.5px] text-muted-foreground/80">{formatRelativeTime(r.savedAt)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>
      )}
      {editor.kind==="schedule" && !job && (
        <section className="space-y-1.5">
          <p className="text-xs font-medium text-foreground/85">常用模板</p>
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            {scheduleTemplates.map(([title,cron,instruction]) => (
              <button
                type="button"
                key={title}
                title={instruction}
                aria-pressed={name===title}
                className="flex min-w-0 items-center gap-2 rounded-lg hairline bg-card px-2.5 py-1.5 text-left transition-colors hover:bg-accent/70 aria-pressed:border-primary/50 aria-pressed:bg-accent"
                onClick={()=>{setName(title);setPrompt(instruction);setFrequency(f=>({cron,revision:f.revision+1}));}}
              >
                <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-foreground/90">{title}</span>
                <Tag className="num shrink-0">{describeScheduleUi(parseCronToScheduleUi(cron))}</Tag>
              </button>
            ))}
          </div>
        </section>
      )}
      {editor.kind === "schedule" ? (
        <>
          <section className="space-y-2.5 rounded-xl hairline bg-card/60 p-3">
            <p className="text-xs font-medium text-foreground/85">基本配置</p>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <Field label="名称"><input name="name" className="field" required autoFocus={!job} value={name} onChange={e=>setName(e.target.value)}/></Field>
              <ScheduleProjectField node={node} value={job?.projectId}/>
            </div>
            <ScheduleEntryFields node={node} entryId={job?.entryId} modelId={job?.modelId}/>
          </section>
          <section className="space-y-1.5">
            <p className="text-xs font-medium text-foreground/85">执行频率</p>
            <ScheduleFrequencyPicker key={frequency.revision} initial={frequency.cron}/>
          </section>
          <section className="space-y-2">
            <p className="text-xs font-medium text-foreground/85">执行指令</p>
            <textarea
              rows={3}
              required
              name="prompt"
              className="field"
              placeholder="描述到点后要 AI 做什么，例如检查日志、生成汇总或同步台账…"
              value={prompt}
              onChange={e=>setPrompt(e.target.value)}
            />
            <div className="flex items-center justify-between gap-2 rounded-xl hairline bg-card/60 px-3 py-2 text-xs">
              <span>成功后自动归档<span className="text-muted-foreground">（出错的保留在对话列表）</span></span>
              <Switch on={autoArchive} onChange={setAutoArchive} label="成功后自动归档" />
              {autoArchive && <input type="hidden" name="autoArchive" value="1" />}
            </div>
          </section>
        </>
      ) : (
        <>
          <section className="space-y-3 rounded-xl hairline bg-card/60 p-3.5">
            <p className="text-xs font-medium text-foreground/85">基本配置</p>
            <div className={cn("grid grid-cols-1 gap-3", !bot && "sm:grid-cols-2")}>
              <Field label="名称"><input name="name" className="field" required autoFocus={!bot} value={name} onChange={e=>setName(e.target.value)}/></Field>
              {!bot && <Field label="类型"><SelectMenu ariaLabel="类型" name="mode" value={mode} onChange={v => setMode(v as BotRecord["mode"])} options={[
                {value:"persistent",label:"持续陪伴型",description:"记得上下文"},
                {value:"oneshot",label:"单次独立型",description:"每次独立运行"}]}/></Field>}
            </div>
            <EntryFields node={node} entryId={bot?.entryId} modelId={bot?.modelId} effort={bot?.effort}/>
            <BotProjectFields node={node} projectId={(bot as BotWithProject | undefined)?.projectId} useWorktree={(bot as BotWithProject | undefined)?.useWorktree} />
          </section>
          {(!bot || recipe) ? (
            <Field label="配方（Markdown）">
              <textarea rows={8} name="recipe" className="field font-mono" placeholder="写下机器人的职责、工作步骤与输出要求…" value={recipeText} onChange={e=>setRecipeText(e.target.value)}/>
            </Field>
          ) : <p className="text-xs">{failed ? "配方读取失败，请关闭后重试" : "正在读取配方…"}</p>}
          {bot && <details className="text-xs"><summary className="text-muted-foreground">最近一次交接单</summary><pre className="whitespace-pre-wrap">{recipe?.handoffContent || "暂无交接单"}</pre></details>}
        </>
      )}
    </>}
  </NodeForm>;
}
