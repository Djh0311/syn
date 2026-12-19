import { sessionHistoryClient, type HistoryHit } from "../../store/sessionHistoryClient";
import { parseFileReference } from "../../../shared/fileLinkProtocol";
import { governanceClient, errorLabel, openFilePreview, requestTranscriptJump } from "../../store/workbenchStore";
import { toast } from "sonner";
import type { KbSearchHit, WorkflowItem } from "../../../shared/protocol";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CornerDownLeft, FileText, FolderOpen, History, MessageSquare, MessageSquarePlus, Moon, PanelRight, Server, FolderPlus, ArrowRight, Bot, Wrench, Workflow, SlidersHorizontal, Split, Sun, ArrowUpCircle } from "lucide-react";
import { openBotChat, usePageNode, useWorkbench } from "../../store/workbenchStore";
import { Modal, cn } from "../../ui";
import { viewNames, viewHints, type ViewId, type DialogName } from "./Sidebar";

interface Props {
  openHistory?: () => void;
  openKnowledge?: (nodeId: string, relPath: string, meta?: { line?: number; query?: string; snippet?: string }) => void;
  close: () => void;
  jumpAttention?: () => void;
  showShortcuts?: () => void;
  openThread: (nodeId: string, threadId: string) => void;
  newChat: (target?: { nodeId: string; projectId: string }) => void;
  setView?: (view: ViewId) => void;
  openUsageTab?: (tab: "usage" | "routing" | "models") => void;
  openOpsUpgrades?: () => void;
  openMorningReport?: () => void;
  toggleTheme?: () => void;
  toggleBot?: () => void;
  openDialog?: (dialog: DialogName) => void;
}

type Result = { key: string; group: string; title: string; detail?: string; shortcut?: string; icon: ReactNode; open: () => void };
const pageOrder: ViewId[] = ["chat", "bots", "schedules", "usage", "archived", "todo", "capabilities", "memory", "ops", "audit", "settings"];

type AnyWorkflowShape = Partial<WorkflowItem> & { workflowId?: string; name?: string; description?: string };

export function CommandPalette({ openHistory, openKnowledge, jumpAttention, showShortcuts, close, openThread, newChat, setView, openUsageTab, openOpsUpgrades, openMorningReport, toggleTheme, toggleBot, openDialog }: Props) {
  const nodes = useWorkbench(s => s.nodes);
  const page = usePageNode();
  const [query, setQuery] = useState("");
  const [activeKey, setActiveKey] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  // The modal attaches its portal in a layout effect. React's earlier autoFocus runs while detached.
  useLayoutEffect(() => { searchField.current?.focus(); }, []);
  const needle = query.trim().toLowerCase();
  const matches = (...texts: (string | undefined)[]) => !needle || texts.some(t => t?.toLowerCase().includes(needle));
  const multiNode = Object.keys(nodes).length > 1;
  const results: Result[] = [];
  const [fulltext,setFulltext] = useState<{nodeId:string;hit:HistoryHit}[]>([]);
  const [knowledge,setKnowledge] = useState<{nodeId:string;hit:KbSearchHit}[]>([]);
  const [remoteWorkflows, setRemoteWorkflows] = useState<Record<string, WorkflowItem[]>>({});
  const [searchError,setSearchError] = useState('');
  const [searching,setSearching] = useState(false);
  const onlineKey = Object.values(nodes).filter(n=>n.status==='online').map(n=>n.config.nodeId).sort().join('\n');
  const [scanRevision,setScanRevision] = useState(0);
  const scannedKeyRef = useRef("");
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    const ids = onlineKey.split("\n").filter(Boolean);
    if (!ids.length) {
      setRemoteWorkflows({});
      return;
    }
    let live = true;
    void Promise.allSettled(
      ids.map(async (nodeId) => {
        const api = governanceClient(nodeId);
        if (typeof api?.getWorkflows !== "function") return null;
        const res = await api.getWorkflows();
        return { nodeId, items: res.items ?? [] };
      }),
    ).then((settled) => {
      if (!live) return;
      const next: Record<string, WorkflowItem[]> = {};
      for (const r of settled) {
        if (r.status === "fulfilled" && r.value) next[r.value.nodeId] = r.value.items;
      }
      setRemoteWorkflows(next);
    });
    return () => {
      live = false;
    };
  }, [onlineKey]);
  useEffect(() => {
    if (!needle || !onlineKey || scannedKeyRef.current === onlineKey) return;
    const scanKey = onlineKey;
    scannedKeyRef.current = scanKey;
    void Promise.allSettled(scanKey.split("\n").filter(Boolean).map((id) => sessionHistoryClient(id).scan())).then(() => {
      if (mountedRef.current && scannedKeyRef.current === scanKey) {
        setScanRevision((v) => v + 1);
      }
    });
  }, [needle, onlineKey]);
  useEffect(()=>{
    setFulltext([]);setKnowledge([]);setSearchError('');
    if (!needle) { setSearching(false); return; }
    setSearching(true);
    const controller=new AbortController();
    const timer=setTimeout(()=>{
      const ids=onlineKey.split('\n').filter(Boolean);
      if (!ids.length) { setSearching(false); return; }
      void Promise.all(ids.map(async nodeId=>{
        const [history,kb]=await Promise.allSettled([sessionHistoryClient(nodeId).search(query,controller.signal),Promise.resolve().then(()=>governanceClient(nodeId).searchKb(query,controller.signal))]);
        if(controller.signal.aborted)return;
        if(history.status==='fulfilled')setFulltext(v=>[...v,...history.value.items.map(hit=>({nodeId,hit}))]);
        if(kb.status==='fulfilled')setKnowledge(v=>[...v,...kb.value.map(hit=>({nodeId,hit}))]);
        if(history.status==='rejected'||kb.status==='rejected')setSearchError('部分搜索来源暂时不可用');
      })).then(()=>{if(!controller.signal.aborted)setSearching(false);});
    },180);
    return()=>{clearTimeout(timer);controller.abort();};
  },[query,onlineKey,scanRevision]);


  const mod=window.synDesktop?.platform==="darwin"?"⌘":"Ctrl+";
  const actions: Omit<Result, "group">[] = [
    { key: "new", shortcut: (window.synDesktop?.platform === "darwin" ? "⌘N" : "Ctrl+N"), title: "新建对话", icon: <MessageSquarePlus size={14}/>, open: () => newChat() },
    ...(jumpAttention?[{key:"attention",title:"下一个待处理",shortcut:mod+"Shift+U",icon:<ArrowRight size={14}/>,open:jumpAttention}]:[]),
    ...(toggleBot ? [{ key: "bot", title: "打开 / 收起总控助理", icon: <PanelRight size={14}/>, open: toggleBot }] : []),
    ...(openHistory ? [{key:"history",title:"全文搜索历史对话",detail:"含外部终端历史",icon:<MessageSquare size={14}/>,open:openHistory}] : []),
    ...(setView ? [{ key: "history-undo", title: "历史与撤销", detail: "查看审计记录与回收站恢复", icon: <History size={14}/>, open: () => setView("audit") }] : []),
    ...(openUsageTab || setView ? [
      { key: "jump-usage-workbench", title: "用量总览", detail: "一屏总览、全渠道额度与号池管理", icon: <ArrowRight size={14}/>, open: () => (openUsageTab ? openUsageTab("usage") : setView?.("usage")) },
      { key: "jump-usage-routing", title: "跨渠道全局规则", detail: "会话保持、选号策略、实时流向与插件诊断", icon: <Split size={14}/>, open: () => (openUsageTab ? openUsageTab("routing") : setView?.("usage")) },
      { key: "jump-usage-models", title: "全部模型", detail: "账号网关与纯 API Key 按厂商模型总控", icon: <SlidersHorizontal size={14}/>, open: () => (openUsageTab ? openUsageTab("models") : setView?.("usage")) },
    ] : []),
    ...(openOpsUpgrades || setView ? [{ key: "jump-ops-upgrades", title: "设备 → 版本升级", detail: "主机组件、Agent 与客户端版本升级", icon: <ArrowUpCircle size={14}/>, open: () => (openOpsUpgrades ? openOpsUpgrades() : setView?.("ops")) }] : []),
    ...(openMorningReport || setView ? [{ key: "jump-memory-morning", title: "知识 → 晨报", detail: "查看今日系统与工作流晨报", icon: <Sun size={14}/>, open: () => (openMorningReport ? openMorningReport() : setView?.("memory")) }] : []),
    ...(toggleTheme ? [{ key: "theme", title: "切换深色 / 浅色主题", icon: <Moon size={14}/>, open: toggleTheme }] : []),
    ...(openDialog ? [
      { key: "project", title: "添加项目", icon: <FolderPlus size={14}/>, open: () => openDialog("project") },
      { key: "machine", title: "添加或管理机器", icon: <Server size={14}/>, open: () => openDialog("machine") },
    ] : []),
    ...(showShortcuts?[{key:"shortcuts",title:"快捷键速查",shortcut:mod+"/",icon:<CornerDownLeft size={14}/>,open:showShortcuts}]:[]),
  ];

  const recent4 = useMemo(() => {
    const top: {
      nodeId: string;
      nodeLabel: string;
      threadId: string;
      title: string;
      projectName: string;
      archived: boolean;
      at: string;
    }[] = [];
    for (const { config, snapshot, status } of Object.values(nodes)) {
      if (status !== "online" || !snapshot) continue;
      const { nodeId, label } = config;
      const projects = new Map(snapshot.projects.map((p) => [p.projectId, p]));
      for (const { threadId, title, projectId, archived, lastActivityAt, status: st } of snapshot.threads) {
        if (archived) continue;
        const project = projects.get(projectId);
        if (!project || project.isSystem || (project.archived && !["running", "waiting_approval"].includes(st))) continue;
        if (top.length < 4 || lastActivityAt > top[top.length - 1].at) {
          top.push({ nodeId, nodeLabel: label, threadId, title, projectName: project.name, archived, at: lastActivityAt });
          top.sort((a, b) => (b.at > a.at ? 1 : b.at < a.at ? -1 : 0));
          if (top.length > 4) top.length = 4;
        }
      }
    }
    return top;
  }, [nodes]);

  const indexedThreads = useMemo(() => {
    if (!needle) return [];
    const threadEntries: {
      nodeId: string;
      nodeLabel: string;
      threadId: string;
      title: string;
      titleLower: string;
      projectId: string;
      projectName: string;
      projectLower: string;
      archived: boolean;
      at: string;
    }[] = [];
    for (const { config, snapshot, status } of Object.values(nodes)) {
      if (status !== "online" || !snapshot) continue;
      const { nodeId, label } = config;
      const projects = new Map(snapshot.projects.map((p) => [p.projectId, p]));
      for (const { threadId, title, projectId, archived, lastActivityAt, status: st } of snapshot.threads) {
        const project = projects.get(projectId);
        if (!project || project.isSystem || (project.archived && !["running", "waiting_approval"].includes(st))) continue;
        threadEntries.push({
          nodeId,
          nodeLabel: label,
          threadId,
          title,
          titleLower: title.toLowerCase(),
          projectId,
          projectName: project.name,
          projectLower: project.name.toLowerCase(),
          archived,
          at: lastActivityAt,
        });
      }
    }
    threadEntries.sort((a, b) => (b.at > a.at ? 1 : b.at < a.at ? -1 : 0));
    return threadEntries;
  }, [nodes, Boolean(needle)]);

  const assetMatches: Result[] = [];
  if (needle) {
    for (const { config, snapshot, status } of Object.values(nodes)) {
      if (status !== "online" || !snapshot) continue;
      const { nodeId, label } = config;
      for (const { projectId, name, isSystem, archived } of snapshot.projects) {
        if (!isSystem && !archived && name.toLowerCase().includes(needle)) {
          assetMatches.push({
            key: JSON.stringify([nodeId, "project", projectId]),
            group: "在项目里新建对话",
            title: name,
            detail: multiNode ? label : undefined,
            icon: <FolderOpen size={14} />,
            open: () => newChat({ nodeId, projectId }),
          });
        }
      }
      for (const bot of snapshot.bots ?? []) {
        if (matches(bot.name, bot.recipeFile)) {
          assetMatches.push({
            key: JSON.stringify([nodeId, "bot", bot.botId]),
            group: "助手",
            title: bot.name,
            detail: [multiNode ? label : undefined, bot.mode === "persistent" ? "持续陪伴" : "单次独立"].filter(Boolean).join(" · "),
            icon: <Bot size={14} />,
            open: () => void openBotChat(nodeId, bot.botId),
          });
        }
      }
      if (setView) {
        for (const tool of snapshot.tools ?? []) {
          if (matches(tool.name, tool.purpose, tool.command)) {
            assetMatches.push({
              key: JSON.stringify([nodeId, "tool", tool.toolId]),
              group: "工具箱",
              title: tool.name,
              detail: [multiNode ? label : undefined, tool.purpose].filter(Boolean).join(" · "),
              icon: <Wrench size={14} />,
              open: () => {
                page.choose(nodeId);
                setView("toolbox");
              },
            });
          }
        }
        const seenWf = new Set<string>();
        const snapWorkflows = (snapshot as { workflows?: AnyWorkflowShape[] }).workflows ?? [];
        const fetchedWorkflows = (remoteWorkflows[nodeId] ?? []) as AnyWorkflowShape[];
        for (const raw of [...snapWorkflows, ...fetchedWorkflows]) {
          const id = raw.id ?? raw.workflowId ?? "";
          const title = raw.title ?? raw.name ?? id;
          const summary = raw.summary ?? raw.description ?? "";
          if (!id || seenWf.has(id)) continue;
          seenWf.add(id);
          if (matches(title, summary, id, raw.source)) {
            assetMatches.push({
              key: JSON.stringify([nodeId, "workflow", id]),
              group: "工作流",
              title,
              detail: [multiNode ? label : undefined, summary].filter(Boolean).join(" · "),
              icon: <Workflow size={14} />,
              open: () => {
                page.choose(nodeId);
                setView("workflows");
              },
            });
          }
        }
      }
    }
  }
  const toThreadResult = (entry: (typeof recent4)[number], group: string): Result => ({
    key: JSON.stringify([entry.nodeId, "thread", entry.threadId]),
    group,
    title: entry.title,
    detail: [multiNode ? entry.nodeLabel : undefined, entry.projectName, entry.archived ? "已归档" : undefined].filter(Boolean).join(" · "),
    icon: <MessageSquare size={14} />,
    open: () => openThread(entry.nodeId, entry.threadId),
  });
  if (!needle) {
    // Empty state: top 4 recent conversations first, then core actions, then pages.
    for (const entry of recent4) results.push(toThreadResult(entry, "最近对话"));
    for (const a of actions) results.push({ ...a, group: "常用操作" });
    if (setView) for (const v of pageOrder)
      results.push({ key: "view:" + v, group: "跳转到页面", title: viewNames[v], detail: viewHints[v], icon: <ArrowRight size={14}/>, open: () => setView(v) });
  } else {
    for (const a of actions) if (matches(a.title, a.detail, a.key === "history" ? "代理会话历史" : undefined)) results.push({ ...a, group: "常用操作" });
    if (setView) for (const v of pageOrder) if (matches(viewNames[v], viewHints[v]))
      results.push({ key: "view:" + v, group: "跳转到页面", title: viewNames[v], detail: viewHints[v], icon: <ArrowRight size={14}/>, open: () => setView(v) });
    results.push(...assetMatches.slice(0, 20));
    const reference = parseFileReference(query.trim());
    const fileNeedle = reference?.file.replace(/^\.\//, "").toLowerCase();
    if (fileNeedle && reference) {
      let count = 0;
      files: for (const { nodeId, nodeLabel, projectId, projectName, threadId, title, archived } of indexedThreads) {
        const touched = nodes[nodeId].snapshot?.touchedFilesByThread?.[threadId] ?? [];
        for (const { relPath } of touched) {
          if (!relPath.replaceAll("\\", "/").toLowerCase().includes(fileNeedle)) continue;
          results.push({
            key: JSON.stringify([nodeId, "file", threadId, relPath]),
            group: "对话中的文件",
            title: relPath,
            detail: [multiNode ? nodeLabel : undefined, projectName, title, archived ? "已归档" : undefined].filter(Boolean).join(" · "),
            icon: <FileText size={14} />,
            open: () => {
              openThread(nodeId, threadId);
              openFilePreview({ nodeId, projectId, threadId, relPath, line: reference.line });
            },
          });
          if (++count >= 20) break files;
        }
      }
    }
    let matchedThreads = 0;
    for (const entry of indexedThreads) {
      if (entry.titleLower.includes(needle) || entry.projectLower.includes(needle)) {
        results.push(toThreadResult(entry, "对话"));
        if (++matchedThreads >= 30) break;
      }
    }
  }

  const searchQuery = query.trim();
  for (const {nodeId,hit} of fulltext) results.push({key:`history:${nodeId}:${hit.id}`,group:'历史正文',title:hit.title,detail:hit.preview,shortcut:'↵',icon:<MessageSquare size={14}/>,open:()=>{
    if(hit.source==='syn') {
      void sessionHistoryClient(nodeId)
        .restore(hit.id,'resume')
        .then(t => {
          openThread(nodeId, t.threadId);
          if (searchQuery) {
            requestTranscriptJump({
              nodeId,
              threadId: t.threadId,
              itemId: hit.matchedItemId,
              query: searchQuery,
            });
          }
        })
        .catch(e=>toast.error(errorLabel(e)));
    } else {
      const snap=nodes[nodeId]?.snapshot;
      const selected=useWorkbench.getState().selected;
      const current=snap?.threads.find(t=>selected?.nodeId===nodeId && t.threadId===selected.threadId);
      const project=snap?.projects.find(p=>p.cwd===hit.cwd && !p.isSystem) ?? snap?.projects.find(p=>p.projectId===current?.projectId && !p.isSystem);
      if(!project){toast.error('请先选中目标项目的对话');return;}
      const entry=snap?.entries.find(e=>e.installed);
      void sessionHistoryClient(nodeId).restore(hit.id,hit.source==='claude'?'resume':'summary',project.projectId,entry?.id).then(t=>openThread(nodeId,t.threadId)).catch(e=>toast.error(errorLabel(e)));
    }
  }});
  const kbQuery = query.trim();
  for (const {nodeId,hit} of knowledge) results.push({key:`kb:${nodeId}:${hit.relPath}:${hit.line}`,group:'知识库',title:hit.title,detail:hit.snippet,shortcut:'↵',icon:<FolderOpen size={14}/>,open:()=>openKnowledge?.(nodeId,hit.relPath,{line:hit.line,query:kbQuery,snippet:hit.snippet})});
  const activeIndex = results.findIndex(r => r.key === activeKey);
  const active = activeIndex >= 0 ? activeIndex : 0;
  const effectiveActiveKey = results[active]?.key;
  useEffect(() => {
    if (activeKey !== effectiveActiveKey) setActiveKey(effectiveActiveKey);
  }, [activeKey, effectiveActiveKey]);
  useEffect(() => {
    if (active === 0 && !query) return;
    list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [active, activeKey, query, results.length]);

  function pick(i: number) {
    if (!results[i]) return;
    close();
    results[i].open();
  }
  return (
    <Modal open wide title="搜索与跳转" onClose={close}>
      <input className="field" ref={searchField} aria-label="搜索对话、项目或页面" placeholder="搜索对话、文件、工作流、助手、工具箱、知识库或页面…"
        value={query} onChange={e => { setQuery(e.target.value); setActiveKey(undefined); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Enter") {
            e.preventDefault();
            pick(active);
          }
          if (results.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            const step = e.key === "ArrowDown" ? 1 : -1;
            setActiveKey(results[(active + step + results.length) % results.length]?.key);
          }
        }}
      />
      {searching && <p role="status" className="text-xs">正在搜索历史与知识库…</p>}
      {searchError && <p role="status" className="text-xs">{searchError}</p>}
      <div ref={list} role="listbox" aria-label="搜索结果" className="mt-2 max-h-[58vh] overflow-auto">
        {results.map((r, i) => (
          <div key={r.key}>
            {results[i - 1]?.group !== r.group && <div className="px-2 pb-1 pt-2 text-[11px] text-muted-foreground">{r.group}</div>}
            <button type="button" role="option" data-index={i} aria-selected={active === i} onClick={() => pick(i)} onMouseMove={() => setActiveKey(r.key)}
              className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm", active === i && "bg-accent")}>
              <span className="shrink-0 text-muted-foreground">{r.icon}</span>
              <span title={r.title} className="min-w-0 truncate">{r.title}</span>
              {r.detail && <small title={r.detail} className="min-w-0 truncate text-muted-foreground">{r.detail}</small>}
              {r.shortcut && <kbd className="ml-auto text-xs text-muted-foreground">{r.shortcut}</kbd>}
              {active === i && <CornerDownLeft size={12} className="ml-auto shrink-0 text-muted-foreground"/>}
            </button>
          </div>
        ))}
        {!results.length && !searching && <p className="px-2 py-6 text-center text-sm text-muted-foreground">没有找到「{query.trim()}」相关的对话、项目或页面</p>}
      </div>
      <p className="mt-2 border-t pt-2 text-[11px] text-muted-foreground">↑↓ 选择 · 回车打开 · Esc 关闭</p>
    </Modal>
  );
}
