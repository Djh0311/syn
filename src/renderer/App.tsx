import { inboxBadgeTotals } from "../shared/inboxAttention";
import { workbenchAttention, nextAttention, ConversationHistory, shortcutBlocked, composerPermissionKey, nextPermission, focusNext } from "./store/keyboardFlow";
import { useUiMeta } from "./store/uiMetaClient";
import { useP0BlockerSummary, useSiteAttentionSummary } from "./store/useSiteAttentionCount";
import { createChimeGate, playChime } from "./store/audioChimes";
import { bindMessageFileView, subscribeSpotlightOpenFile } from "./store/messageFiles";
import { draftDefaults, updateThreadPermissionMode } from "./store/workbenchStore";
import { CommandPalette } from "./widgets/AppShell/CommandPalette";
import { TelemetryErrorBoundary } from "./telemetry/TelemetryErrorBoundary";
import { configureRendererSentry, installRendererCrashListeners } from "./telemetry/sentryRenderer";
import { hydrateTelemetryConfig, subscribeTelemetryConfig, getTelemetryConfig } from "./telemetry/telemetryState";
import { Activity, useEffect, useLayoutEffect, useRef, useState } from "react";
import { MessagesSquare } from "lucide-react";
import { Toaster, toast } from "sonner";
import { BotsView, type BotEditor } from "./features/bots/BotsView";
import { BotScheduleRibbon, BotScheduleStage, ScheduleSidebarPane, SchedulesEmptyStage, type SelectedSchedule } from "./features/schedules/SchedulesView";
import { BotSidebarPane } from "./features/bots/BotSidebarPane";
import { DiscussionRoomView } from "./features/bots/rooms/DiscussionRoomView";
import { clearDiscussionRoom, parseRoomDeepLink, selectDiscussionRoom, useSelectedRoom } from "./store/roomsClient";
import type { CapabilitiesTab } from "./features/capabilities/CapabilitiesView";
import type { KbDoc, ThreadRecord } from "../shared/protocol";
import type { TelemetryConfig } from "../shared/telemetrySchema";
import { parseInboxDeepLink } from "../shared/evolutionProtocol";
import type { TodoInboxTarget } from "./features/todo/UnifiedInboxPane";
import {
  governanceClient, applyWorkbenchEvent, errorLabel, usePageNode, WorkbenchInputError,
  bootstrap,
  clearDraftBotChat,
  clearDraftChat,
  createThread,
  openBotChat,
  selectThread,
  setPendingDocRef,
  startNewChat,
  useWorkbench,
} from "./store/workbenchStore";
import { QuotaProvider } from "./widgets/AppShell/SidebarQuotaStrip";
import { Sidebar, type DialogName, type ViewId } from "./widgets/AppShell/Sidebar";
import { SafeSettings } from "../shared/protocol";
import { BottomTerminalDrawer } from "./widgets/AppShell/BottomTerminalDrawer";
import { GavelModal } from "./widgets/GavelModal";
import { MachineModal } from "./widgets/MachineModal";
import type { UsageTab } from "./features/usage/UsageView";
import { BotDraftChatView, ChatView, DraftChatView } from "./features/chat/ChatView";
import { isExpertSubagentBot } from "../shared/contracts/botLifecycle";
import { deriveActiveExpertContext, usePendingExpertProposalCount } from "./widgets/AppShell/expertHelpers";
import { deriveRightDockThreadMeta, useRightProjectContext } from "./widgets/AppShell/useRightProjectContext";
import type { KbJumpTarget } from "./features/memory/MemoryView";
import { FloatingActionCard } from "./widgets/AppShell/FloatingActionCard";
import { CollapsedThreadTray } from "./widgets/AppShell/CollapsedThreadTray";
import { openHandoff } from "./store/handoffDraft";
import { ULTRA_NARROW_VIEWPORT_PX, useViewportWidth, useWorkbenchPaneWidths } from "./widgets/AppShell/useWorkbenchPaneWidths";
import { AppRightCompanionDock } from "./widgets/AppShell/AppRightCompanionDock";
import { MorningReturnBar } from "./widgets/AppShell/MorningReturnBar";
import { AppSecondaryViews } from "./AppSecondaryViews";
import { ShortcutsHelpModal } from "./widgets/ShortcutsHelpModal";
import { isMacDesktop, isWindowsDesktop, RightPanelContext, type RightPanelMode, Btn, PageHeader } from "./ui";
import { useMacWindowState } from "./ui/MacTrafficLights";
import { usePersistedState, writePersisted } from "./store/persistedState";
import { readUpgradeResume } from "./store/upgradeResume";
import {
  collectBotThreads, collectUserThreads, isBotThread, resolveRestoredBotThread,
  resolveRestoredChatThread, sameThreadPointer, useViewThreadMemory,
} from "./store/viewThreadMemory";

export function App() {
  useEffect(() => {
    function apply(config: TelemetryConfig) {
      configureRendererSentry({ enabled: config.sentryEnabled, dsn: config.sentryDsn });
    }
    const removeListeners = installRendererCrashListeners();
    const unsubscribe = subscribeTelemetryConfig(apply);
    apply(getTelemetryConfig());
    void hydrateTelemetryConfig().catch((err) => {
      console.warn("[telemetry] hydrate failed:", err);
    });
    return () => {
      unsubscribe();
      removeListeners();
      configureRendererSentry({ enabled: false });
    };
  }, []);
  return <TelemetryErrorBoundary><Workbench /></TelemetryErrorBoundary>;
}

function Workbench() {
  const [termOpen,setTermOpen]=useState(false);
  const [trashFirst,setTrashFirst]=useState(false);
  const [opsDevice,setOpsDevice]=useState<string>();
  const [view, setView] = usePersistedState<ViewId>(
    "syn-ui:active-view",
    "chat",
    (v): v is ViewId =>
      typeof v === "string" &&
      ["chat", "bots", "schedules", "usage", "archived", "todo", "capabilities", "memory", "ops", "settings", "audit", "workflows", "toolbox", "mcp", "renewals"].includes(v),
  );
  useLayoutEffect(() => bindMessageFileView(view), [view]);
  const [capabilitiesInitialTab, setCapabilitiesInitialTab] = useState<{ tab: CapabilitiesTab; seq: number } | undefined>(undefined);
  const [selectedSchedule, setSelectedSchedule] = useState<SelectedSchedule | undefined>(undefined);
  const selectedRoom = useSelectedRoom();
  const [botEditorTrigger, setBotEditorTrigger] = useState<{ seq: number; editor: BotEditor } | undefined>(undefined);
  const [kbJumpTarget, setKbJumpTarget] = useState<KbJumpTarget>();
  const [morningJumpSeq, setMorningJumpSeq] = useState(0);
  const [pendingNewChatInit, setPendingNewChatInit] = useState<{ fresh?: boolean; workflowIds?: string[]; nodeId?: string; projectId?: string }>();
  const [usageInitialTab, setUsageInitialTab] = useState<{ tab: UsageTab; seq: number } | undefined>(undefined);
  const [inboxFocusSeq, setInboxFocusSeq] = useState(0);
  const [inboxTarget, setInboxTarget] = useState<TodoInboxTarget>();
  const [palette,setPalette]=useState(false);
  const paletteTrigger = useRef<HTMLElement | null>(null);
  function openPalette() {
    paletteTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPalette(true);
  }
  useEffect(() => {
    if (!palette && paletteTrigger.current) {
      // Return focus to the trigger only if the chosen result didn't move focus somewhere useful (e.g. the composer).
      const idle = !document.activeElement || document.activeElement === document.body;
      if (paletteTrigger.current.isConnected && idle) paletteTrigger.current.focus();
      paletteTrigger.current = null;
    }
  }, [palette]);
  const [notification,setNotification]=useState<{nodeId?:string;threadId?:string}>();
  useEffect(()=>window.synDesktop?.onNotificationClick?.(setNotification),[]);
  useEffect(()=>subscribeSpotlightOpenFile(),[]);
  const [dialog, setDialog] = useState<DialogName>();
  const [light, setLight] = useState(()=>window.matchMedia?.("(prefers-color-scheme: light)")?.matches ?? false);
  const viewportWidth = useViewportWidth();
  const isUltraNarrow = viewportWidth > 0 && viewportWidth < ULTRA_NARROW_VIEWPORT_PX;
  const [narrowSidebarOverride, setNarrowSidebarOverride] = useState<boolean | null>(null);
  const [narrowFloatingOverride, setNarrowFloatingOverride] = useState<boolean | null>(null);
  const [narrowRightOpenOverride, setNarrowRightOpenOverride] = useState<boolean | null>(null);
  useEffect(() => {
    setNarrowSidebarOverride(null);
    setNarrowFloatingOverride(null);
    setNarrowRightOpenOverride(null);
  }, [isUltraNarrow]);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return localStorage.getItem("syn-sidebar-collapsed") === "true"; } catch { return false; }
  });
  const [sidebarViewOverride, setSidebarViewOverride] = useState<{ view: ViewId; collapsed: boolean } | null>(null);
  const isListView = view === "chat" || view === "bots" || view === "schedules";
  const [chatView, setChatView] = useState<ViewId | null>(isListView ? view : null);
  if (isListView && chatView !== view) setChatView(view);
  const effectiveSidebarCollapsed = isUltraNarrow
    ? (narrowSidebarOverride ?? true)
    : sidebarViewOverride?.view === view ? sidebarViewOverride.collapsed : isListView ? sidebarCollapsed : true;
  function handleSidebarCollapsedChange(next: boolean) {
    if (isUltraNarrow) {
      setNarrowSidebarOverride(next);
      return;
    }
    if (isListView) {
      setSidebarViewOverride(null);
      setSidebarCollapsed(next);
      try { localStorage.setItem("syn-sidebar-collapsed", String(next)); } catch {}
    } else {
      setSidebarViewOverride({ view, collapsed: next });
    }
  }
  const [rightOpen, setRightOpen] = useState(() => localStorage.getItem("syn-right-panel") === "true");
  const [expandedRightMode, setExpandedRightMode] = useState<"files" | "browser" | null>(null);
  const effectiveRightOpen = isUltraNarrow ? (narrowRightOpenOverride ?? false) : rightOpen;
  function setEffectiveRightOpen(next: boolean | ((prev: boolean) => boolean)) {
    if (isUltraNarrow) {
      setNarrowRightOpenOverride((prev) => {
        const cur = prev ?? false;
        return typeof next === "function" ? next(cur) : next;
      });
      return;
    }
    setRightOpen(next);
  }
  const [roomDockHost, setRoomDockHost] = useState<HTMLDivElement | null>(null);
  const [roomDockOpen, setRoomDockOpen] = useState(false);
  const closeRoomDockRef = useRef<(() => void) | null>(null);
  const [terminalTarget,setTerminalTarget] = useState<{nodeId:string;projectId:string;selection:string}>();
  const [rightMode, setRightMode] = usePersistedState<RightPanelMode>(
    "syn-ui:right-mode",
    "experts",
    (v): v is RightPanelMode =>
      v === "files" || v === "experts" || v === "bot" || v === "project" || v === "subagent" || v === "browser" || v === "sidechat",
  );
  const [visitedModes, setVisitedModes] = useState<Set<RightPanelMode>>(() =>
    rightOpen ? new Set<RightPanelMode>([rightMode]) : new Set<RightPanelMode>(),
  );
  const [floatingPrefCollapsed, setFloatingPrefCollapsed] = usePersistedState(
    "syn-ui:floating-card-collapsed",
    false,
    (v): v is boolean => typeof v === "boolean",
  );
  const [override, setOverride] = useState<{ nodeId: string; projectId: string; selection: string }>();

  useEffect(() => {
    const readQuery = (raw: string) => {
      const q = raw.indexOf("?");
      if (q < 0) return null;
      const h = raw.indexOf("#", q);
      return new URLSearchParams(h >= 0 ? raw.slice(q + 1, h) : raw.slice(q + 1));
    };
    const applyDeepLink = (raw?: string, explicitNodeId?: string) => {
      const candidate = raw ?? window.location.href;
      const qs = readQuery(candidate);
      const preferredNodeId = explicitNodeId?.trim() || qs?.get("nodeId")?.trim() || undefined;
      const curNodes = useWorkbench.getState().nodes;
      const roomLink = parseRoomDeepLink(candidate);
      if (roomLink) {
        const targetNodeId =
          (preferredNodeId && curNodes[preferredNodeId] ? preferredNodeId : undefined) ??
          Object.values(curNodes).find((n) => n.status === "online")?.config.nodeId ??
          page.nodeId;
        if (targetNodeId) { selectDiscussionRoom({ nodeId: targetNodeId, roomId: roomLink.roomId, roundId: roomLink.roundId }); setView("bots"); }
        return;
      }
      const parsed = parseInboxDeepLink(candidate);
      if (!parsed.isInbox) return;
      if (preferredNodeId && curNodes[preferredNodeId]) page.choose(preferredNodeId);
      setView("todo");
      setInboxTarget({
        seq: Date.now(),
        alertKey: parsed.alertKey,
        itemId: parsed.itemId ?? qs?.get("itemId")?.trim() ?? undefined,
      });
    };
    applyDeepLink();
    const onHash = () => applyDeepLink();
    const onDeepLink = (event: Event) => {
      const detail = (event as CustomEvent<{ url?: string; nodeId?: string }>).detail;
      if (typeof detail?.url === "string") applyDeepLink(detail.url, typeof detail.nodeId === "string" ? detail.nodeId : undefined);
    };
    const offDesktopDeepLink = window.synDesktop?.onDeepLink?.((url) => applyDeepLink(url));
    window.addEventListener("hashchange", onHash);
    window.addEventListener("popstate", onHash);
    window.addEventListener("syn:deep-link", onDeepLink);
    return () => {
      offDesktopDeepLink?.();
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("popstate", onHash);
      window.removeEventListener("syn:deep-link", onDeepLink);
    };
  }, []);

  useEffect(() => {
    const onHandoffThread = (event: Event) => {
      const detail = (event as CustomEvent<{ nodeId?: unknown; thread?: unknown }>).detail;
      const thread = detail?.thread as ThreadRecord | undefined;
      if (typeof detail?.nodeId !== "string" || !thread || typeof thread.threadId !== "string") return;
      openHandoff(detail.nodeId + ":" + thread.threadId);
      openThreadRef.current(detail.nodeId, thread.threadId);
    };
    const onOpenView = (event: Event) => {
      const targetView = (event as CustomEvent<{ view?: unknown }>).detail?.view;
      if (typeof targetView === "string" && targetView !== "overview") {
        handleSetViewRef.current(targetView as ViewId);
      }
    };
    const onOpenTrash = () => {
      handleSetViewRef.current("audit");
      setTrashFirst(true);
    };
    window.addEventListener("syn:handoff-thread", onHandoffThread);
    window.addEventListener("syn:open-view", onOpenView);
    window.addEventListener("syn:open-trash", onOpenTrash);
    return () => {
      window.removeEventListener("syn:handoff-thread", onHandoffThread);
      window.removeEventListener("syn:open-view", onOpenView);
      window.removeEventListener("syn:open-trash", onOpenTrash);
    };
  }, []);

  function toggleTerminalDrawer() {
    setTerminalTarget(undefined);
    setTermOpen((v) => !v);
  }

  useEffect(() => {
    const capture = (e: KeyboardEvent) => {
      if (e.repeat || e.isComposing || e.keyCode === 229 || document.querySelector('[aria-modal="true"]')) return;
      const backquote = e.ctrlKey && !e.altKey && !e.metaKey && (e.code === "Backquote" || e.key === "`" || (e.key === "·" && e.code === "Backquote"));
      if ((view === "chat" || view === "bots" || view === "schedules") && backquote) {
        e.preventDefault();
        e.stopPropagation();
        toggleTerminalDrawer();
        return;
      }
      if (e.key === "F6" && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        const mainRegion = isListView
          ? document.querySelector<HTMLElement>('[data-testid="chat-shell"]')
          : Array.from(document.querySelectorAll<HTMLElement>("main")).find((el) => !el.closest("[hidden], [inert]")) ?? null;
        const regions=[document.querySelector<HTMLElement>('[data-f1-sidebar]'),mainRegion,
          document.querySelector<HTMLElement>('[data-chat-composer] textarea'),termOpen?document.querySelector<HTMLElement>('[data-terminal-pane] textarea,[data-terminal-pane]'):null].filter((x):x is HTMLElement=>!!x && !x.closest("[hidden], [inert]"));
        if (!regions.length) return;
        const active=document.activeElement;
        const index=regions.findLastIndex(r=>r===active || r.contains(active));
        const delta=e.shiftKey?-1:1;
        const next=regions[(Math.max(0,index)+delta+regions.length)%regions.length];
        if (!next.matches("input,textarea,button,[tabindex]")) next.tabIndex=-1;
        next.focus();
      }
    };
    window.addEventListener("keydown", capture, true);
    return () => window.removeEventListener("keydown", capture, true);
  }, [view, termOpen, toggleTerminalDrawer]);

  useEffect(() => {
    localStorage.setItem("syn-right-panel", String(rightOpen));
  }, [rightOpen]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (shortcutBlocked(e, e.target instanceof Element ? e.target : null, document.activeElement)) return;
      if (e.ctrlKey !== e.metaKey && e.key.toLowerCase() === "k" && !e.repeat) {
        if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.altKey || e.shiftKey) return;
        const localShortcuts = ".xterm, [data-terminal-pane], .monaco-editor, .cm-editor, .CodeMirror, .ace_editor, [data-code-editor]";
        if ((e.target instanceof Element && e.target.closest(localShortcuts)) || document.activeElement?.closest(localShortcuts)) return;
        e.preventDefault();
        if (palette) setPalette(false);
        else openPalette();
      }
      if ((view==="chat" || view==="bots" || view==="schedules") && e.ctrlKey && !e.metaKey && (e.code==="Backquote" || e.key==="`") && !e.repeat && !e.defaultPrevented && !e.isComposing && e.keyCode!==229 && !e.altKey && !e.shiftKey &&
          !document.querySelector('[aria-modal="true"]') && ![e.target,document.activeElement].some(el=>el instanceof Element && el.closest(".xterm,[data-terminal-pane],.monaco-editor,.cm-editor,.CodeMirror,.ace_editor,[data-code-editor]"))) {
        e.preventDefault(); setTermOpen(open=>!open);
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "\\" && !e.repeat) {
        e.preventDefault();
        setEffectiveRightOpen((v) => !v);
      }
      if (e.ctrlKey !== e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "b" && !e.repeat) {
        const localShortcuts = ".xterm, [data-terminal-pane], .monaco-editor, .cm-editor, .CodeMirror, .ace_editor, [data-code-editor]";
        if ((e.target instanceof Element && e.target.closest(localShortcuts)) || document.activeElement?.closest(localShortcuts)) return;
        e.preventDefault();
        handleSidebarCollapsedChange(!effectiveSidebarCollapsed);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [palette, view, effectiveSidebarCollapsed, isListView, isUltraNarrow]);

  const terminal = useWorkbench((s) => s.pendingTerminalId);
  useEffect(() => {
    if (terminal) {
      clearDraftChat({preserveUnsent:true});
      clearDiscussionRoom();
      clearDraftBotChat();
      setSelectedSchedule(undefined);
      setView("chat");
      setTermOpen(true);
      const state=useWorkbench.getState();
      const owner=state.nodes[terminal.nodeId]?.snapshot?.terminals.find(t=>t.terminalId===terminal.terminalId)?.threadId;
      if(owner && (state.selected?.nodeId!==terminal.nodeId || state.selected.threadId!==owner)) {
        void selectThread(terminal.nodeId,owner);
      }
      setTerminalTarget({ ...terminal, selection: JSON.stringify(useWorkbench.getState().selected) ?? "" });
    }
  }, [terminal]);

  const pending = useWorkbench((s) => s.pendingFilePreview);
  const mainOpenSeq = useWorkbench((s) => s.mainOpenSeq);
  const mainOpenTarget = useWorkbench((s) => s.mainOpenTarget);
  useEffect(() => {
    if (mainOpenSeq) {
      threadMemory.markHydrated();
      if (mainOpenTarget !== "draft") clearDraftChat({ preserveUnsent: true });
      clearDiscussionRoom();
      setSelectedSchedule(undefined);
      setSidebarViewOverride(null);
      setView(mainOpenTarget === "draft" ? "chat" : mainOpenTarget ?? "chat");
      setOverride(undefined);
      setTerminalTarget(undefined);
    }
  }, [mainOpenSeq, mainOpenTarget]);

  useEffect(() => {
    if (!pending) return;
    if (pending.preserveMainSelection) {
      if (view !== "chat" && view !== "bots" && view !== "schedules") setView("chat");
      setRightMode("files"); setEffectiveRightOpen(true);
      setOverride({ nodeId: pending.nodeId, projectId: pending.projectId, selection: JSON.stringify(useWorkbench.getState().selected) ?? "" });
      return;
    }
    clearDraftChat({preserveUnsent:true}); clearDiscussionRoom(); clearDraftBotChat();
    setSelectedSchedule(undefined); setView("chat"); setRightMode("files"); setEffectiveRightOpen(true);
    const { nodes, selected } = useWorkbench.getState();
    const threads = nodes[pending.nodeId]?.snapshot?.threads.filter((t) => t.projectId === pending.projectId) ?? [];
    const current = selected?.nodeId === pending.nodeId ? threads.find((t) => t.threadId === selected.threadId) : undefined;
    const target = threads.find((t) => t.threadId === pending.threadId) ?? current ?? threads.find((t) => !t.archived) ?? threads[0];
    if (target && current !== target) void selectThread(pending.nodeId, target.threadId);
    setOverride(target ? undefined : { ...pending, selection: JSON.stringify(selected) ?? "" });
  }, [pending]);

  const nodes = useWorkbench((s) => s.nodes);
  const selected = useWorkbench((s) => s.selected);
  const draftChat = useWorkbench((s) => s.draftChat);
  const draftBotChat = useWorkbench((s) => s.draftBotChat);
  const threadMemory = useViewThreadMemory({
    nodes, selected, view,
    draftActive: Boolean(draftChat || draftBotChat),
    hydrationBlocked: Boolean(draftChat || pending || terminal),
    hasUpgradeResume: () => Boolean(readUpgradeResume()?.selectedThreadId),
    onSelectThread: (nId, tId) => void selectThread(nId, tId),
  });
  const node = nodes[selected?.nodeId ?? ""] ?? Object.values(nodes)[0];
  const page = usePageNode();
  const themeNode = (view === "chat" || view === "bots" || view === "schedules") ? nodes[draftChat?.nodeId ?? draftBotChat?.nodeId ?? selected?.nodeId ?? page.nodeId] : nodes[page.nodeId];
  const theme = themeNode?.snapshot?.settings?.theme ?? "system";
  useEffect(()=>{
    const media=window.matchMedia?.("(prefers-color-scheme: light)");
    const update=()=>setLight(theme==="light" || (theme==="system" && !!media?.matches));
    update(); media?.addEventListener("change",update);
    return ()=>media?.removeEventListener("change",update);
  },[theme]);
  async function toggleTheme() {
    // Without a connected machine there is nowhere to persist the choice yet; still switch instantly.
    if(!themeNode) { setLight(v=>!v); return; }
    const id=themeNode.config.nodeId;
    try {const result=await governanceClient(id).updateSettings({theme:light?"dark":"light"});applyWorkbenchEvent(id,{type:"settings-updated",settings:SafeSettings.parse(result)});}
    catch(e){toast.error(errorLabel(e));}
  }
  const [help, setHelp] = useState(false);
  const history = useRef(new ConversationHistory());
  const chime = useRef(createChimeGate(playChime));
  const previous = useRef(new Map<string,string>());
  const [focusRevision, refreshFocus] = useState(0);
  useEffect(()=>{const refresh=()=>refreshFocus(v=>v+1);window.addEventListener("focus",refresh);document.addEventListener("visibilitychange",refresh);return()=>{window.removeEventListener("focus",refresh);document.removeEventListener("visibilitychange",refresh);};},[]);
  const [unread, setUnread] = useState<Set<string>>(new Set());
  const [uxSettings, setUxSettings] = useState<Record<string, {audioChimes?:boolean;preventSleepWhileWorking?:boolean;projectDefaultAgents?:Record<string,string>}>>({});
  const onlineKey = Object.values(nodes).filter(n=>n.status==="online").map(n=>n.config.nodeId).sort().join("|");
  useEffect(()=>{
    let live=true;
    const refresh=()=>{ for(const id of onlineKey.split("|").filter(Boolean)) {
      try {
        const api = governanceClient(id);
        if (typeof api?.getSettings !== "function") continue;
        void api.getSettings().then(value=>{if(live && value) setUxSettings(old=>({...old,[id]: {
          projectDefaultAgents: value.projectDefaultAgents as Record<string,string> | undefined,
          audioChimes:value.audioChimes !== false, preventSleepWhileWorking:value.preventSleepWhileWorking !== false,
        }}));}).catch((err)=>{
          console.warn("[app] getSettings failed for node", id, err);
        });
      } catch (err) {
        console.warn("[app] governanceClient failed for node", id, err);
      }
    }};
    refresh(); window.addEventListener("syn:ux-settings",refresh);
    return ()=>{live=false;window.removeEventListener("syn:ux-settings",refresh);};
  },[onlineKey]);
  const selectionKey = selected ? JSON.stringify([selected.nodeId,selected.threadId]) : undefined;
  useEffect(()=>{if(selectionKey && (view==="chat" || view==="bots" || view==="schedules") && !draftChat && !draftBotChat) history.current.visit(selectionKey);},[selectionKey,view,draftChat,draftBotChat]);
  useEffect(()=>{
    const next = new Map<string,string>(), completed: string[] = [], viewed: string[] = [];
    for(const n of Object.values(nodes)) {
      if(n.status!=="online") continue;
      for(const t of n.snapshot?.threads ?? []) {
        if (t.originKind === "room") continue;
        const key=JSON.stringify([n.config.nodeId,t.threadId]), before=previous.current.get(key);
        const state=n.snapshot?.pendingApprovals.some(a=>a.threadId===t.threadId)?"waiting_approval":t.status;
        next.set(key,state);
        const viewing=key===selectionKey && (view==="chat" || view==="bots" || view==="schedules") && !draftChat && !draftBotChat && !expandedRightMode;
        if(before && before!==state) {
          const outcome = n.snapshot?.threadRuntimeByThread?.[t.threadId]?.lastOutcome;
          if(state==="idle" && before==="running" && outcome !== "cancelled" && outcome !== "error") completed.push(key);
          if((state==="idle" && before==="running") || ["waiting_approval","error","load_error"].includes(state))
            chime.current(key,state==="idle"?"complete":"attention",uxSettings[n.config.nodeId]?.audioChimes===true,
              viewing,document.visibilityState==="visible",document.hasFocus());
        }
        if(viewing && document.visibilityState==="visible" && document.hasFocus()) viewed.push(key);
      }
      for(const g of n.snapshot?.pendingGavels??[]) {
        if (g.status !== "pending" || g.expiresAt <= Date.now()) continue;
        const key=n.config.nodeId+":"+g.id;
        next.set(key,g.status);
        if(previous.current.size && !previous.current.has(key))
          chime.current(key,"attention",uxSettings[n.config.nodeId]?.audioChimes===true,view==="audit" && page.nodeId===n.config.nodeId,
            document.visibilityState==="visible",document.hasFocus());
      }
    }
    previous.current=next;
    setUnread(old=>{
      const updated=new Set([...old].filter(key=>next.has(key)));
      completed.forEach(key=>updated.add(key));viewed.forEach(key=>updated.delete(key));
      return updated.size === old.size && [...updated].every(key => old.has(key)) ? old : updated;
    });
  },[nodes,selectionKey,view,draftChat,draftBotChat,expandedRightMode,uxSettings,focusRevision,page.nodeId]);
  const runningCount=Object.values(nodes).filter(n=>n.status==="online").reduce((sum,n)=>sum+(n.snapshot?.threads.filter(t=>t.status==="running").length??0),0);
  const terminalRunningCount=Object.values(nodes).filter(n=>n.status==="online").reduce((sum,n)=>sum+(n.snapshot?.terminals.filter(t=>t.status==="running").length??0),0);
  const sleepEnabled=Object.values(uxSettings).every(settings=>settings.preventSleepWhileWorking!==false);
  useEffect(()=>{void window.synDesktop?.setSleepBlocker?.(runningCount,sleepEnabled)?.catch?.((e)=>{console.warn("[app] setSleepBlocker failed:", e);});},[runningCount,sleepEnabled]);
  useEffect(()=>()=>{void window.synDesktop?.setSleepBlocker?.(0,false)?.catch?.((e)=>{console.warn("[app] clear setSleepBlocker failed:", e);});},[]);
  const meta = useUiMeta(Object.values(nodes).filter(n => n.status === "online").map(n => n.config.nodeId));
  const siteAttention = useSiteAttentionSummary(nodes);
  const p0Summary = useP0BlockerSummary(nodes);
  const attention = workbenchAttention(nodes, unread, meta, p0Summary.items);
  function openAttentionCenter() {
    setInboxFocusSeq((n) => n + 1);
    handleSetView("todo");
  }
  function jumpAttention() {
    const target=nextAttention(attention,selectionKey);
    if(!target) {
      if (topAttentionCount > 0) openAttentionCenter();
      return;
    }
    if(target.threadId) openThread(target.nodeId,target.threadId);
    else {page.choose(target.nodeId);openAttentionCenter();}
  }
  const { totalBlockedCount, totalDecisionsCount, todoAlertCount, topAttentionCount } =
    inboxBadgeTotals(siteAttention, p0Summary);
  const attentionDetailParts = [
    totalBlockedCount > 0 ? `${totalBlockedCount} 项阻塞` : "",
    totalDecisionsCount > 0 ? `${totalDecisionsCount} 项待拍板` : "",
  ].filter(Boolean);
  const backgroundNoteCount = siteAttention.reminders;
  const attentionDetail = topAttentionCount > 0
    ? `${attentionDetailParts.join(" · ") || `${topAttentionCount} 项待处理`}（点击前往「待办」处理${backgroundNoteCount > 0 ? `，另有 ${backgroundNoteCount} 项提醒` : ""}）`
    : undefined;
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      if(shortcutBlocked(e,e.target instanceof Element?e.target:null,document.activeElement) || e.repeat || e.altKey || document.querySelector('[aria-modal="true"]')) return;
      const mod=e.metaKey!==e.ctrlKey, k=e.key.toLowerCase();
      if(composerPermissionKey(e,document.activeElement)) {
        if(selected && !draftChat && !draftBotChat) {e.preventDefault();void updateThreadPermissionMode(selected.nodeId,selected.threadId,nextPermission(
          nodes[selected.nodeId]?.snapshot?.threads.find(t=>t.threadId===selected.threadId)?.effectivePermissionMode ?? nodes[selected.nodeId]?.snapshot?.threads.find(t=>t.threadId===selected.threadId)?.permissionMode ?? "ask"
        )).catch(err=>toast.error(errorLabel(err)));}
      } else if(e.key==="F6" && !mod && !e.shiftKey) {
        e.preventDefault();
        const mainRegion = isListView
          ? document.querySelector<HTMLElement>('[data-testid="chat-shell"]')
          : Array.from(document.querySelectorAll<HTMLElement>("main")).find((el) => !el.closest("[hidden], [inert]")) ?? null;
        const regions=[document.querySelector<HTMLElement>('[data-f1-sidebar]'),mainRegion,
          document.querySelector<HTMLElement>('[data-chat-composer] textarea'),termOpen?document.querySelector<HTMLElement>('[data-terminal-pane] textarea,[data-terminal-pane]'):null].filter((x):x is HTMLElement=>!!x && !x.closest("[hidden], [inert]"));
        // Composer is inside the main region; prefer the most specific region.
        const active=document.activeElement;
        const exact=regions.findLast(r=>r===active || r.contains(active));
        focusNext(regions,exact??active);
      } else if(mod && e.shiftKey && k==="u"){e.preventDefault();jumpAttention();}
      else if(mod && !e.shiftKey) {
        if(k==="n"){e.preventDefault();handleNewChat({fresh:true});requestAnimationFrame(()=>document.querySelector<HTMLTextAreaElement>('[data-chat-composer] textarea')?.focus());}
        else if(k==="/"){e.preventDefault();setHelp(true);}
        else if(k==="[" || k==="]"){e.preventDefault();const entry=history.current.move(k==="["?-1:1);if(entry){const [n,t]=JSON.parse(entry);openThread(n,t);}}
        else if(/^[1-9]$/.test(k)){
          const buttons=Array.from(document.querySelectorAll<HTMLElement>('[data-thread-id], [data-collapsed-thread]'));
          const button=buttons[Number(k)-1];if(button){e.preventDefault();button.click();}
        }
      }
    };
    window.addEventListener("keydown",key);return()=>window.removeEventListener("keydown",key);
  });
  const preview = override?.selection === (JSON.stringify(selected) ?? "") ? override : undefined;
  const thread = node?.snapshot?.threads.find((t) => t.threadId === selected?.threadId);

  useEffect(() => {
    void bootstrap().catch(() => toast.error("读取机器列表失败，请重新打开 Syn 再试"));
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("light", light);
    document.documentElement.classList.toggle("dark", !light);
    // Frameless desktop window: keep the system window buttons legible on the current theme.
    window.synDesktop?.setTitleBarTheme?.(light);
  }, [light]);

  const hasOnlineProject = Object.values(nodes).some(
    (n) => n.status === "online" && n.snapshot?.projects.some((p) => !p.isSystem),
  );
  const firstAction: DialogName = !node || node.status !== "online" ? "machine" : hasOnlineProject ? "thread" : "project";
  const nextLabel = { machine: "添加机器", project: "添加项目", thread: "新建对话" }[firstAction];
  const nextHint = { machine: node ? "这台机器目前没连上，重新连接后就能继续工作" : "先连上一台机器，Syn 才能在上面帮你写代码、跑任务", project: "添加一个项目文件夹，对话会在里面读写文件", thread: "或者从左侧选一个已有对话继续" }[firstAction];

  function applyDraftDefaults() {
    const draft = useWorkbench.getState().draftChat;
    const entry = draft && uxSettings[draft.nodeId]?.projectDefaultAgents?.[draft.projectId];
    if (draft && entry && nodes[draft.nodeId]?.snapshot?.entries.some(e => e.id === entry && e.installed))
      useWorkbench.setState({ draftChat: { ...draft, ...draftDefaults(nodes[draft.nodeId].snapshot!, undefined, entry, draft.nodeId) } });
  }

  function handleNewChat(target?: { fresh?: boolean; workflowIds?: string[]; nodeId?: string; projectId?: string }) {
    if (target?.nodeId && nodes[target.nodeId]?.status !== "online") {
      toast.error("这台机器目前离线，重新连上后才能新建对话");
      return;
    }
    threadMemory.markHydrated();
    clearDiscussionRoom();
    clearDraftBotChat();
    setSelectedSchedule(undefined);
    setView("chat");
    setOverride(undefined);
    if (startNewChat(target)) {
      setPendingNewChatInit(undefined);
      applyDraftDefaults();
      return;
    }
    setPendingNewChatInit(target);
    setDialog(!node || node.status !== "online" ? "machine" : "project");
  }

  useEffect(()=>{
    const id = notification?.nodeId ?? Object.values(nodes).find(n =>
      n.snapshot?.threads.some(t => t.threadId === notification?.threadId))?.config.nodeId;
    if(!id || !notification?.threadId || nodes[id]?.status!=="online") return;
    openThread(id,notification.threadId);
    setNotification(undefined);
  },[notification,nodes]);
  useEffect(()=>{useWorkbench.setState({visibleChat:(view==="chat" || view==="bots" || view==="schedules") && !draftChat && !draftBotChat});},[view,draftChat,draftBotChat]);
  function openThread(nodeId: string, threadId: string) {
    if (!nodes[nodeId] || nodes[nodeId].status !== "online") {
      toast.error("这个对话所在的机器目前离线，连上后就能打开");
      return;
    }
    threadMemory.markHydrated();
    setOverride(undefined);
    clearDiscussionRoom();
    setSelectedSchedule(undefined);
    setSidebarViewOverride(null);
    clearDraftBotChat();
    setExpandedRightMode(null);
    const targetThread = nodes[nodeId]?.snapshot?.threads.find((t) => t.threadId === threadId);
    setView(isBotThread(targetThread) ? "bots" : "chat");
    void selectThread(nodeId, threadId);
  }

  function handleSelectBot(nodeId: string, botId: string) {
    clearDiscussionRoom();
    setSelectedSchedule(undefined);
    setOverride(undefined);
    void openBotChat(nodeId, botId);
  }

  function handleSelectSchedule(nodeId: string, scheduleId: string) {
    clearDiscussionRoom();
    setSelectedSchedule({ nodeId, scheduleId });
    setOverride(undefined);
    clearDraftChat({ preserveUnsent: true });
    clearDraftBotChat();
    setView("schedules");
    const job = nodes[nodeId]?.snapshot?.schedules.find((j) => j.scheduleId === scheduleId);
    if (job?.lastThreadId && nodes[nodeId]?.snapshot?.threads.some((t) => t.threadId === job.lastThreadId)) {
      void selectThread(nodeId, job.lastThreadId);
    }
  }

  useEffect(() => {
    if (view === "schedules") {
      if (selectedSchedule) return;
      const first = Object.values(nodes).filter((n) => n.status === "online" && n.snapshot).flatMap((n) => (n.snapshot?.schedules ?? []).map((j) => ({ nodeId: n.config.nodeId, scheduleId: j.scheduleId })))[0];
      if (first) handleSelectSchedule(first.nodeId, first.scheduleId);
      return;
    }
    if (view !== "bots" || selectedRoom || draftBotChat) return;
    const curThread = selected ? nodes[selected.nodeId]?.snapshot?.threads.find((t) => t.threadId === selected.threadId) : undefined;
    if (curThread && isBotThread(curThread)) return;
    const restoredBot = resolveRestoredBotThread(threadMemory.current(), selected, collectBotThreads(nodes));
    if (restoredBot) { void selectThread(restoredBot.nodeId, restoredBot.threadId); return; }
    const allBots = Object.values(nodes)
      .filter((n) => n.status === "online" && n.snapshot)
      .flatMap((n) => (n.snapshot?.bots ?? []).filter((b) => !b.archived && !isExpertSubagentBot(b)).map((b) => ({ nodeId: n.config.nodeId, bot: b })));
    const firstBot = allBots.find((r) => r.bot.mode === "persistent") ?? allBots[0];
    if (firstBot) void openBotChat(firstBot.nodeId, firstBot.bot.botId);
  }, [view, nodes, selected, draftBotChat, selectedSchedule, selectedRoom]);

  async function askWithDoc(nodeId: string, doc: KbDoc) {
    const snap = nodes[nodeId]?.snapshot;
    const projects = snap?.projects.filter((p) => !p.isSystem && !p.archived) ?? [];
    const project = projects.find((p) => nodeId === selected?.nodeId && p.projectId === thread?.projectId) ?? projects[0];
    const entry = snap?.entries.find((e) => e.installed && e.id === thread?.entryId) ?? snap?.entries.find((e) => e.installed);
    if (!project || !entry) throw new WorkbenchInputError("请先添加项目，并在机器上安装至少一个智能体（如 Claude Code）");
    const created = await createThread(nodeId, { projectId: project.projectId, entryId: entry.id, title: doc.title });
    const current = useWorkbench.getState().selected;
    if (!created || current?.nodeId !== nodeId || current.threadId !== created.threadId)
      throw new WorkbenchInputError("你已切到别的对话，请重新发起");
    setPendingDocRef({ nodeId, title: doc.title, relPath: doc.relPath });
    setOverride(undefined);
    setView("chat");
  }

  const target = !draftChat && !draftBotChat && terminalTarget?.selection === (JSON.stringify(selected) ?? "") ? terminalTarget : undefined;
  const botDraftNode = draftBotChat ? nodes[draftBotChat.nodeId] : undefined;
  const botDraftBot = draftBotChat ? botDraftNode?.snapshot?.bots.find((b) => b.botId === draftBotChat.botId) : undefined;
  const botDraftProjectId =
    (botDraftBot?.projectId && botDraftNode?.snapshot?.projects.some((p) => p.projectId === botDraftBot.projectId && !p.isSystem && !p.archived)
      ? botDraftBot.projectId
      : undefined) ??
    botDraftNode?.snapshot?.projects.find((p) => !p.isSystem && !p.archived)?.projectId ??
    botDraftNode?.snapshot?.projects.find((p) => p.isSystem)?.projectId;
  const terminalNode = draftChat ? nodes[draftChat.nodeId] : draftBotChat ? botDraftNode : target ? nodes[target.nodeId] : node;
  const terminalProject = draftChat?.projectId ?? (draftBotChat ? botDraftProjectId : undefined) ?? target?.projectId ?? thread?.projectId;
  const terminalThread = !draftChat && !draftBotChat && thread && terminalNode===node && thread.projectId===terminalProject ? thread : undefined;
  const terminalAvailable = (view === "chat" || view === "bots" || view === "schedules") && Boolean(terminalProject && terminalNode);
  const viewBlockedForFiles =
    (view === "chat" && Boolean(draftChat || draftBotChat)) ||
    (view === "bots" && Boolean(selectedRoom || draftBotChat)) ||
    (view === "schedules" && Boolean(selectedSchedule));
  const filesAvailable = (view === "chat" || view === "bots" || view === "schedules") && (Boolean(preview) || (!viewBlockedForFiles && Boolean(node && thread)));
  const shownMode = rightMode === "files" && !filesAvailable ? "experts" : rightMode;
  const activeExpertContext = deriveActiveExpertContext({ nodes, node, thread, draftBotChat });
  const pendingExpertProposals = usePendingExpertProposalCount(activeExpertContext.nodeId, activeExpertContext.parentBot?.botId, Boolean(activeExpertContext.nodeId && nodes[activeExpertContext.nodeId]?.status === "online"), `${activeExpertContext.parentBot?.updatedAt ?? ""}:${activeExpertContext.projectId ?? ""}:${activeExpertContext.bindingEpoch ?? ""}:${activeExpertContext.experts.map((e) => `${e.botId}:${e.updatedAt}`).join(",")}`, activeExpertContext.parentBot ? { projectId: activeExpertContext.projectId, bindingEpoch: activeExpertContext.bindingEpoch } : undefined);
  const sideChatAvailable = Boolean((view === "chat" || view === "bots") && !(view === "bots" && selectedRoom) && activeExpertContext.nodeId && activeExpertContext.parentBot);
  const showingSideChat = effectiveRightOpen && shownMode === "sidechat";
  const toggleSideChat = () => { if (!sideChatAvailable) return; if (floatingPrefCollapsed) setFloatingPrefCollapsed(false); openRightMode("sidechat"); };
  const showingFiles = effectiveRightOpen && shownMode === "files";
  const showingBot = effectiveRightOpen && shownMode === "bot";
  const activeTab = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!effectiveRightOpen) return;
    setVisitedModes((prev) => (prev.has(shownMode) ? prev : new Set(prev).add(shownMode)));
    activeTab.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [shownMode, effectiveRightOpen]);
  const botRunning = Object.values(nodes).some(
    (n) =>
      n.status === "online" &&
      n.snapshot?.threads.some((t) => !!t.botId && t.originKind !== "room" && (t.status === "running" || t.status === "waiting_approval")),
  );

  function openRightMode(mode: RightPanelMode) {
    if (mode === "files" && !filesAvailable) return;
    if (effectiveRightOpen && shownMode === mode) {
      setEffectiveRightOpen(false);
    } else {
      setRightMode(mode);
      setEffectiveRightOpen(true);
    }
  }

  function toggleFilesDrawer() {
    openRightMode("files");
  }

  function toggleBotDrawer() {
    openRightMode("bot");
  }

  function openGatewaySettings() {
    setUsageInitialTab({ tab: "accounts", seq: Date.now() });
    setView("usage");
  }

  function openModelsSwitchboard() {
    setUsageInitialTab({ tab: "models", seq: Date.now() });
    setView("usage");
  }

  function openQuotaView() {
    setEffectiveRightOpen(false);
    setUsageInitialTab({ tab: "quota", seq: Date.now() });
    setView("usage");
  }

  function handleSetView(next: ViewId) {
    const resolvedNext: ViewId = (next as string) === "overview" ? "chat" : next;
    setOpsDevice(undefined);
    setSidebarViewOverride(null);
    if (resolvedNext === "settings" && (view === "chat" || view === "bots") && themeNode) page.choose(themeNode.config.nodeId);
    if (resolvedNext !== "usage") setUsageInitialTab(undefined);
    if (resolvedNext !== "memory") setKbJumpTarget(undefined);
    setTrashFirst(false);
    if (resolvedNext === "workflows" || resolvedNext === "toolbox" || resolvedNext === "mcp" || resolvedNext === "renewals") {
      setCapabilitiesInitialTab({ tab: resolvedNext, seq: Date.now() });
      setView("capabilities");
      return;
    }
    if (resolvedNext === "capabilities") {
      setCapabilitiesInitialTab(view === "capabilities" ? { tab: "mcp", seq: Date.now() } : undefined);
      setView("capabilities");
      return;
    }
    if (resolvedNext === "chat") {
      threadMemory.markHydrated();
      clearDiscussionRoom();
      setSelectedSchedule(undefined);
      const hadDraftBotChat = Boolean(useWorkbench.getState().draftBotChat);
      clearDraftBotChat();
      if (!useWorkbench.getState().draftChat) {
        const restored = resolveRestoredChatThread(threadMemory.current(), selected, collectUserThreads(nodes));
        if (restored) {
          if (!sameThreadPointer(selected, restored)) void selectThread(restored.nodeId, restored.threadId);
        } else if ((selected || hadDraftBotChat) && Object.values(nodes).some((n) => n.status === "online" && n.snapshot)) {
          useWorkbench.setState({ selected: undefined, items: [], userPrompts: [], loading: false, detailError: false, rebuildError: false });
          startNewChat();
        }
      }
    } else if (resolvedNext === "bots") {
      threadMemory.markHydrated();
      setSelectedSchedule(undefined);
      if (!selectedRoom && !draftBotChat) {
        const restoredBot = resolveRestoredBotThread(threadMemory.current(), selected, collectBotThreads(nodes));
        if (restoredBot) {
          if (!sameThreadPointer(selected, restoredBot)) void selectThread(restoredBot.nodeId, restoredBot.threadId);
        } else if (selected) {
          const selThread = nodes[selected.nodeId]?.snapshot?.threads.find((t) => t.threadId === selected.threadId);
          const selArchived = Boolean(selThread?.archived || useWorkbench.getState().optimisticArchivedIds[`${selected.nodeId}:${selected.threadId}`]);
          if (selThread && isBotThread(selThread) && selArchived) {
            if (selThread.botId && nodes[selected.nodeId]?.snapshot?.bots.some((b) => b.botId === selThread.botId && !isExpertSubagentBot(b))) {
              void openBotChat(selected.nodeId, selThread.botId, { targetView: "bots" });
            } else {
              useWorkbench.setState({ selected: undefined, items: [], userPrompts: [], loading: false, detailError: false, rebuildError: false });
            }
          }
        }
      }
    } else if (resolvedNext === "schedules") {
      clearDiscussionRoom();
      clearDraftChat({ preserveUnsent: true });
      clearDraftBotChat();
    }
    setView(resolvedNext);
  }
  const openThreadRef = useRef(openThread);
  openThreadRef.current = openThread;
  const handleSetViewRef = useRef(handleSetView);
  handleSetViewRef.current = handleSetView;

  function jumpP0Blocker() {
    const first = p0Summary.items[0];
    if (!first) return;
    if (first.kind === "thread_error" || first.kind === "approval") {
      if (first.threadId) openThread(first.nodeId, first.threadId);
      else openAttentionCenter();
      return;
    }
    if (first.nodeId) page.choose(first.nodeId);
    handleSetView(first.kind === "gavel" ? "audit" : "renewals");
  }

  const mac = isMacDesktop();
  const windowsDesktop = isWindowsDesktop();
  const activeScheduleNode = chatView === "schedules" && selectedSchedule ? nodes[selectedSchedule.nodeId] : undefined;
  const activeScheduleJob = activeScheduleNode?.snapshot?.schedules.find((j) => j.scheduleId === selectedSchedule?.scheduleId);
  const showingScheduleThread =
    Boolean(activeScheduleNode && activeScheduleJob?.lastThreadId && selected?.nodeId === activeScheduleNode.config.nodeId && selected?.threadId === activeScheduleJob.lastThreadId && node && thread);
  const editActiveSchedule = () => activeScheduleNode && activeScheduleJob && setBotEditorTrigger({ seq: Date.now(), editor: { kind: "schedule", nodeId: activeScheduleNode.config.nodeId, job: activeScheduleJob } });
  const activeItems = useWorkbench((s) => s.items);
  const isChatView = view === "chat" || view === "bots" || view === "schedules";
  const showingRoomDock =
    view === "bots" &&
    Boolean(selectedRoom) &&
    roomDockOpen &&
    !effectiveRightOpen &&
    (!isUltraNarrow || narrowFloatingOverride === false || narrowRightOpenOverride === true);
  const baseFloatingCollapsed = isUltraNarrow ? (narrowFloatingOverride ?? true) : floatingPrefCollapsed;
  const floatingCollapsed = baseFloatingCollapsed && !effectiveRightOpen && !showingRoomDock;
  const rightDockVisible = isChatView && (!floatingCollapsed || effectiveRightOpen || showingRoomDock);
  const effectiveFilesExpanded = expandedRightMode === "files" && rightDockVisible && showingFiles;
  const effectiveBrowserExpanded = expandedRightMode === "browser" && rightDockVisible && effectiveRightOpen && shownMode === "browser";
  const effectiveRightExpanded = effectiveFilesExpanded || effectiveBrowserExpanded;
  useEffect(() => {
    if (!rightDockVisible || !effectiveRightOpen || (expandedRightMode && expandedRightMode !== shownMode)) {
      setExpandedRightMode(null);
    }
  }, [rightDockVisible, effectiveRightOpen, shownMode, expandedRightMode]);
  useEffect(() => { setExpandedRightMode(null); }, [selected?.nodeId, selected?.threadId]);
  const { rightWidth, sidebarLimit } = useWorkbenchPaneWidths(effectiveSidebarCollapsed, rightDockVisible, viewportWidth);
  const floatingCardState: "expanded" | "collapsed" | "hidden" = !isChatView
    ? "hidden"
    : floatingCollapsed
      ? "collapsed"
      : "expanded";
  function handleRoomDockOpenChange(open: boolean) {
    setRoomDockOpen(open);
    if (isUltraNarrow && open) setNarrowFloatingOverride(false);
  }
  function handleFloatingCollapsedChange(nextCollapsed: boolean) {
    if (isUltraNarrow) {
      setNarrowFloatingOverride(nextCollapsed);
      if (nextCollapsed) {
        setNarrowRightOpenOverride(false);
        if (showingRoomDock || roomDockOpen) {
          closeRoomDockRef.current?.();
          setRoomDockOpen(false);
        }
      }
      return;
    }
    setFloatingPrefCollapsed(nextCollapsed);
    if (nextCollapsed) {
      if (rightOpen) setRightOpen(false);
      if (showingRoomDock || roomDockOpen) {
        closeRoomDockRef.current?.();
        setRoomDockOpen(false);
      }
    }
  }
  const macWindowState = useMacWindowState();
  const rightProjectContext = useRightProjectContext({
    view, nodes, selected, node, thread, draftChat, draftBotChat, selectedRoom, selectedSchedule,
  });
  const { activeThreadInfo, subagentCount, subagentRunning, subagentError } = deriveRightDockThreadMeta({
    isChatView: isChatView && !(view === "bots" && selectedRoom), draftChat, draftBotChat, selectedSchedule, nodes, node, pageNodeId: page.nodeId, thread, activeItems,
  });
  const chatAlertCount = p0Summary.threadErrors + p0Summary.approvals;

  return (
    <QuotaProvider><RightPanelContext.Provider
      value={{
        open: effectiveRightOpen,
        toggle: () => setEffectiveRightOpen((v) => !v),
        leftInset: mac && macWindowState.isFullScreen && effectiveSidebarCollapsed,
        rightMode: shownMode,
        filesAvailable,
        openRightMode,
        openSearch: openPalette,
        openHistoryUndo: () => handleSetView("audit"),
        historyActive: view === "audit",
        onNewChat: () => handleNewChat({ fresh: true }),
        toggleBot: toggleBotDrawer,
        botOpen: showingBot,
        botRunning,
        expertCount: activeExpertContext.expertCount,
        expertRunning: activeExpertContext.expertRunning,
        pendingExpertProposals,
        sideChatOpen: showingSideChat,
        sideChatAvailable,
        toggleSideChat,
        subagentCount,
        subagentRunning,
        subagentError,
        attentionCount: topAttentionCount,
        attentionDetail,
        jumpAttention: openAttentionCenter,
        terminalOpen: termOpen,
        toggleTerminal: toggleTerminalDrawer,
        terminalAvailable,
        runningCount,
        floatingCardState,
        rightDockOpen: rightDockVisible,
        roomDockContainer: roomDockHost,
        onRoomDockOpenChange: handleRoomDockOpenChange,
        closeRoomDockRef,
        closeRightPanel: () => setEffectiveRightOpen(false),
        collapsedTray: effectiveSidebarCollapsed ? (
          <CollapsedThreadTray openThread={openThread} unreadKeys={unread} />
        ) : undefined,
      }}
    >
      <div className="flex h-dvh overflow-clip bg-background text-foreground">
        <div data-f1-sidebar className="flex shrink-0">
        <Sidebar
          view={view}
          setView={handleSetView}
          theme={light ? "light" : "dark"}
          toggleTheme={toggleTheme}
          openDialog={setDialog}
          openSearch={openPalette}
          onNewChat={handleNewChat}
          quotaOpen={view === "usage"}
          onOpenQuota={openQuotaView}
          botOpen={showingBot}
          toggleBot={toggleBotDrawer}
          botRunning={botRunning}
          collapsed={effectiveSidebarCollapsed}
          compactBrowserStrip={effectiveBrowserExpanded}
          onExitBrowserExpanded={() => setExpandedRightMode(null)}
          sidebarLimit={sidebarLimit}
          onCollapsedChange={handleSidebarCollapsedChange}
          selectedSchedule={selectedSchedule}
          onSelectBot={handleSelectBot}
          onSelectSchedule={handleSelectSchedule}
          botEditorTrigger={botEditorTrigger}
          botSidebarPane={
            <BotSidebarPane
              mac={mac}
              collapsed={effectiveSidebarCollapsed}
              onCollapse={() => handleSidebarCollapsedChange(true)}
              selectedSchedule={selectedSchedule}
              onSelectBot={handleSelectBot}
              onSelectSchedule={handleSelectSchedule}
              onEditExternal={botEditorTrigger?.editor.kind === "bot" ? botEditorTrigger : undefined}
            />
          }
          scheduleSidebarPane={
            <ScheduleSidebarPane
              mac={mac}
              collapsed={effectiveSidebarCollapsed}
              onCollapse={() => handleSidebarCollapsedChange(true)}
              selectedSchedule={selectedSchedule}
              onSelectSchedule={handleSelectSchedule}
              onEditExternal={botEditorTrigger?.editor.kind === "schedule" ? botEditorTrigger : undefined}
            />
          }
          unreadKeys={unread}
          chatAlertCount={chatAlertCount}
          todoAlertCount={todoAlertCount}
          onOpenTrash={() => {
            handleSetView("audit");
            setTrashFirst(true);
          }}
        />

        </div>

        {help && <ShortcutsHelpModal mac={mac} onClose={() => setHelp(false)} />}
        <div
          hidden={effectiveRightExpanded}
          className={effectiveRightExpanded ? "hidden" : "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip"}
        >
        <MorningReturnBar
          view={view}
          onReturnToMorning={(nid) => {
            if (nid) page.choose(nid);
            writePersisted("syn-ui:memory-tab", "morning");
            setMorningJumpSeq(Date.now());
            handleSetView("memory");
          }}
        />
        {chatView && <Activity mode={isChatView && !effectiveRightExpanded ? "visible" : "hidden"}><TelemetryErrorBoundary>
          <div data-testid="chat-shell" hidden={!isChatView} className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-chat">
            {floatingCollapsed && (
              <FloatingActionCard
                collapsed={true}
                onCollapsedChange={handleFloatingCollapsedChange}
                runningCount={runningCount}
                p0Summary={p0Summary}
                onJumpP0={jumpP0Blocker}
                onOpenUsage={() => handleSetView("usage")}
                threadInfo={activeThreadInfo}
              />
            )}
            {(
            chatView === "bots" && selectedRoom ? (
              <DiscussionRoomView key={`${selectedRoom.nodeId}:${selectedRoom.roomId}`} nodeId={selectedRoom.nodeId} roomId={selectedRoom.roomId} onOpenThread={openThread} />
            ) : chatView === "schedules" && activeScheduleNode && activeScheduleJob && !showingScheduleThread ? (
              <BotScheduleStage node={activeScheduleNode} job={activeScheduleJob} onEdit={editActiveSchedule} onOpenThread={openThread} />
            ) : chatView === "schedules" && !(showingScheduleThread && node && thread) ? (
              <SchedulesEmptyStage onCreateSchedule={() => setBotEditorTrigger({ seq: Date.now(), editor: { kind: "schedule" } })} />
            ) : (chatView === "chat" || chatView === "bots") && draftBotChat ? (
              <BotDraftChatView
                draft={draftBotChat}
                openBots={chatView === "bots" ? undefined : () => handleSetView("bots")}
                terminalOpen={termOpen}
                toggleTerminal={toggleTerminalDrawer}
                onOpenGatewaySettings={openGatewaySettings}
                onManageWorkflows={(nodeId) => {
                  page.choose(nodeId);
                  handleSetView("workflows");
                }}
              />
            ) : chatView === "chat" && draftChat ? (
              <DraftChatView
                draft={draftChat}
                terminalOpen={termOpen}
                toggleTerminal={toggleTerminalDrawer}
                onManageWorkflows={(nodeId) => {
                  page.choose(nodeId);
                  handleSetView("workflows");
                }}
                onOpenGatewaySettings={openGatewaySettings}
                onOpenModels={openModelsSwitchboard}
              />
            ) : node && thread ? (
              <>
                {chatView === "schedules" && showingScheduleThread && activeScheduleNode && activeScheduleJob && (
                  <BotScheduleRibbon node={activeScheduleNode} job={activeScheduleJob} onEdit={editActiveSchedule} />
                )}
                <ChatView
                  key={JSON.stringify(selected)}
                  node={node}
                  thread={thread}
                  terminalOpen={termOpen}
                  toggleTerminal={toggleTerminalDrawer}
                  drawer={showingFiles}
                  toggleDrawer={toggleFilesDrawer}
                  onManageWorkflows={(nodeId) => {
                    page.choose(nodeId);
                    handleSetView("workflows");
                  }}
                  onManageMcp={() => handleSetView("mcp")}
                  onBackArchived={() => handleSetView("archived")}
                  onOpenGatewaySettings={openGatewaySettings}
                  onOpenModels={openModelsSwitchboard}
                />
              </>
            ) : chatView === "bots" ? (
              <BotsView
                onSelectBot={handleSelectBot}
                onSelectSchedule={handleSelectSchedule}
                onCreateBot={() => setBotEditorTrigger({ seq: Date.now(), editor: { kind: "bot" } })}
                onCreateSchedule={() => setBotEditorTrigger({ seq: Date.now(), editor: { kind: "schedule" } })}
              />
            ) : (
              <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                <PageHeader title="对话" />
                <div className="m-auto flex flex-col items-center gap-3 text-center">
                  <MessagesSquare size={24} className="text-muted-foreground" />
                  <p className="max-w-xs text-sm text-muted-foreground">{nextHint}</p>
                  <Btn
                    variant="solid"
                    onClick={() => (firstAction === "thread" ? handleNewChat() : setDialog(firstAction))}
                  >
                    {nextLabel}
                  </Btn>
                </div>
              </main>
            )
          )}{termOpen && terminalProject && terminalNode && <BottomTerminalDrawer key={JSON.stringify([terminalNode.config.nodeId,terminalProject])} node={terminalNode} projectId={terminalProject} threadId={terminalThread?.threadId} close={()=>setTermOpen(false)}/>}</div>
          </TelemetryErrorBoundary></Activity>}
        {!isChatView && <TelemetryErrorBoundary key={view}>
            <AppSecondaryViews
              view={view}
              opsDevice={opsDevice}
              trashFirst={trashFirst}
              capabilitiesInitialTab={capabilitiesInitialTab}
              usageInitialTab={usageInitialTab}
              inboxFocusSeq={inboxFocusSeq}
              inboxTarget={inboxTarget}
              kbJumpTarget={kbJumpTarget}
              morningJumpSeq={morningJumpSeq}
              handleSetView={handleSetView}
              openMachineDialog={() => setDialog("machine")}
              openTrash={() => {
                handleSetView("audit");
                setTrashFirst(true);
              }}
              openThread={openThread}
              handleNewChat={handleNewChat}
              choosePageNode={page.choose}
              setKbJumpTarget={setKbJumpTarget}
              setUsageInitialTab={setUsageInitialTab}
              setOpsDevice={setOpsDevice}
              askWithDoc={askWithDoc}
            />
        </TelemetryErrorBoundary>}
        </div>

        {/* Unified Right Companion Column (Chat/Bots only): Floating Action Card on top (with concentric quota rings), Expanded Panel directly underneath */}
        <AppRightCompanionDock
          rightDockVisible={rightDockVisible}
          windowsDesktop={windowsDesktop}
          rightWidth={rightWidth}
          rightOpen={effectiveRightOpen}
          showingRoomDock={showingRoomDock}
          floatingCollapsed={floatingCollapsed}
          runningCount={runningCount}
          p0Summary={p0Summary}
          activeThreadInfo={activeThreadInfo}
          onFloatingCollapsedChange={handleFloatingCollapsedChange}
          onJumpP0={jumpP0Blocker}
          onOpenUsage={openQuotaView}
          setRoomDockHost={setRoomDockHost}
          shownMode={shownMode}
          unreadKeys={unread}
          setRightOpen={setEffectiveRightOpen}
          onEnsureRightMode={(mode) => {
            setRightMode(mode);
            setEffectiveRightOpen(true);
          }}
          filesExpanded={effectiveFilesExpanded}
          onToggleFilesExpanded={() => setExpandedRightMode((m) => (m === "files" ? null : "files"))}
          browserExpanded={effectiveBrowserExpanded}
          onBrowserExpandedChange={(next) => setExpandedRightMode(next ? "browser" : null)}
          visitedModes={visitedModes}
          preview={preview}
          selected={selected}
          nodes={nodes}
          node={node}
          thread={thread}
          showingBot={rightDockVisible && showingBot}
          draftActive={Boolean(draftChat || draftBotChat || selectedSchedule)}
          onOpenBots={() => handleSetView("bots")}
          onManageWorkflows={(nodeId) => {
            page.choose(nodeId);
            handleSetView("workflows");
          }}
          onOpenThread={openThread}
          rightProjectContext={rightProjectContext}
          activeExpertContext={activeExpertContext}
          pendingExpertProposals={pendingExpertProposals}
        />

        {palette && <CommandPalette close={()=>setPalette(false)} openThread={openThread} newChat={handleNewChat}
          openKnowledge={(nodeId,relPath,meta)=>{page.choose(nodeId);setKbJumpTarget({nodeId,relPath,line:meta?.line,query:meta?.query,snippet:meta?.snippet,seq:Date.now()});setView("memory");}}
          openUsageTab={(tab)=>{setUsageInitialTab({tab,seq:Date.now()});setView("usage");}}
          openOpsUpgrades={()=>{writePersisted("syn-ui:ops-tab","机器与算力");useWorkbench.setState({pendingOpsTab:"机器与算力"});handleSetView("ops");}}
          openMorningReport={()=>{writePersisted("syn-ui:memory-tab","morning");setMorningJumpSeq(Date.now());handleSetView("memory");}}
          jumpAttention={jumpAttention} showShortcuts={()=>setHelp(true)} setView={handleSetView} toggleTheme={()=>void toggleTheme()} toggleBot={toggleBotDrawer} openDialog={setDialog}/>}
        {dialog && (
          <MachineModal
            kind={dialog}
            close={() => {
              if (dialog === "thread") setView("chat");
              const pendingInit = pendingNewChatInit;
              setPendingNewChatInit(undefined);
              setDialog(undefined);
              if (pendingInit && (dialog === "project" || dialog === "machine")) {
                if (startNewChat(pendingInit)) {
                  setView("chat");
                  setOverride(undefined);
                  applyDraftDefaults();
                }
              }
            }}
          />
        )}
        <GavelModal/>
        <Toaster position="top-center" offset={{ top: 56 }} theme={light ? "light" : "dark"} />
      </div>
    </RightPanelContext.Provider></QuotaProvider>
  );
}
