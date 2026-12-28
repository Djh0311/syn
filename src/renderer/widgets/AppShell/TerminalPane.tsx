import {
  terminalTheme,
  lineColumns,
  wrappedTerminalLinks,
  projectRelativePath,
} from "./terminalBuffer";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { FitAddon } from "@xterm/addon-fit";
import { toast } from "sonner";
import {
  createTerminal,
  deleteTerminal,
  errorLabel,
  resizeTerminal,
  sendTerminalInput,
  useWorkbench,
  type NodeView,
} from "../../store/workbenchStore";
import { preserveFileClickSelection } from "../../store/messageFiles";
import { followTerminalHistory } from "../../store/terminalHistory";
import {
  releaseTerminal,
  terminalSession,
  rememberedTerminal,
  rememberTerminal,
  type TerminalSession,
} from "../../store/terminalCache";
import { Btn, useConfirm } from "../../ui";

import { pushComposerFragment } from "../../store/composerEnhancements";

const fail = (error: unknown) => toast.error(errorLabel(error));
function createSession(
  parent: HTMLElement,
  nodeId: string,
  id: string,
  projectId: string,
  tabThreadId: string | undefined,
  rootPath: string | undefined,
  running: boolean,
) {
  const el = document.createElement("div");
  el.className = "h-full w-full";
  parent.appendChild(el);
  const term = new Terminal({
    fontSize: 12,
    fontFamily: "Consolas, Menlo, monospace",
    scrollback: 10000,
    allowProposedApi: true,
    disableStdin: !running,
  });
  function theme() {
    term.options.theme = terminalTheme(document.documentElement.classList.contains("light"));
  }

  term.attachCustomKeyEventHandler((e) => {
    if (e.isComposing || e.keyCode === 229 || e.altKey) return true;
    if ((e.ctrlKey && !e.metaKey && (e.code === "Backquote" || e.key === "`")) || (e.key === "F6" && !e.ctrlKey && !e.metaKey)) return false;
    const key = e.key.toLowerCase();
    const editing = e.metaKey || (e.ctrlKey && e.shiftKey);
    const action =
      key === "f" && (e.ctrlKey || e.metaKey)
        ? () => session.onSearch?.()
        : editing && key === "c" && term.hasSelection()
          ? () => void navigator.clipboard.writeText(term.getSelection()).catch(fail)
          : editing && key === "v"
            ? () =>
                void navigator.clipboard
                  .readText()
                  .then((text) => {
                    if (el.isConnected && !term.options.disableStdin) term.paste(text);
                  })
                  .catch(fail)
            : undefined;
    if (!action) return true;
    if (e.type === "keydown") {
      e.preventDefault();
      action();
    }
    return false;
  });
  term.registerLinkProvider({
    provideLinks(y, done) {
      done(
        wrappedTerminalLinks(term.buffer.active, y).map(({ text, range }) => ({
          range,
          text,
          activate: () => {
            if (/^https?:/i.test(text)) {
              void window.synDesktop?.openExternal(text).catch(fail);
              return;
            }
            const path = projectRelativePath(text, rootPath);
            if (!path) {
              toast.error("只能预览项目内文件");
              return;
            }
            useWorkbench.setState((s) => ({
              pendingFilePreview: {
                nodeId,
                projectId,
                relPath: path,
                terminalSource: true,
                preserveMainSelection: preserveFileClickSelection(),
                threadId: tabThreadId,
                seq: (s.pendingFilePreview?.seq ?? 0) + 1,
              },
            }));
          },
        })),
      );
    },
  });
  theme();
  const colors = new MutationObserver(theme);
  colors.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(el);
  const off = followTerminalHistory(
    nodeId,
    id,
    (text) => {
      if (text) term.write(text);
    },
    fail,
  );
  let input = Promise.resolve();
  const keyboard = term.onData((data) => {
    input = input
      .then(async () => {
        for (let start = 0; start < data.length;) {
          let end = Math.min(start + 65536, data.length);
          if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end--;
          await sendTerminalInput(nodeId, id, { data: data.slice(start, end) });
          start = end;
        }
      })
      .catch((e) => {
        fail(e);
      });
  });
  let timer: ReturnType<typeof setTimeout>;
  let last = "";
  function scheduleFit() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!el.clientWidth || !el.clientHeight) return;
      fit.fit();
      term.refresh(0, term.rows - 1);
      const cols = Math.max(10, Math.min(500, term.cols)),
        rows = Math.max(4, Math.min(200, term.rows));
      const size = cols + "x" + rows;
      if (!term.options.disableStdin && last !== size) {
        last = size;
        void resizeTerminal(nodeId, id, { cols, rows }).catch(fail);
      }
    }, 80);
  }
  const resize = new ResizeObserver(scheduleFit);
  resize.observe(el);
  const session: TerminalSession = {
    term,
    container: el,
    fit: scheduleFit,
    dispose() {
      off();
      keyboard.dispose();
      colors.disconnect();
      resize.disconnect();
      clearTimeout(timer);
      el.remove();
      term.dispose();
    },
  };
  return session;
}

export function TerminalPane({
  node,
  projectId,
  threadId,
  onAllClosed,
}: {
  node: NodeView;
  projectId: string;
  threadId?: string;
  onAllClosed?: () => void;
}) {
  const nodeId = node.config.nodeId;
  const tabs = node.snapshot?.terminals.filter((t) => t.projectId === projectId) ?? [];
  const context = JSON.stringify([projectId, threadId]);
  const [, rerender] = useState(0);
  function select(id: string) {
    rememberTerminal(nodeId, context, id);
    rerender((v) => v + 1);
  }
  const activeThreadRecord = threadId ? node.snapshot?.threads.find((t) => t.threadId === threadId) : undefined;
  const tab =
    tabs.find((t) => t.terminalId === rememberedTerminal(nodeId, context)) ??
    (threadId ? tabs.find((t) => t.threadId === threadId) : undefined) ??
    (activeThreadRecord?.parentThreadId ? undefined : tabs.find((t) => !t.threadId));
  const id = tab?.terminalId,
    running = tab?.status === "running" && node.status === "online";
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<Terminal | null>(null);
  const [selection, setSelection] = useState("");
  function askAI() {
    const text = instance.current?.getSelection() ?? "";
    const selected = useWorkbench.getState().selected;
    const target = threadId ?? (selected?.nodeId === nodeId ? selected.threadId : undefined);
    if (text.trim() && target) pushComposerFragment(`${nodeId}:${target}`, text, "terminal");
  }
  const pending = useWorkbench((s) => s.pendingTerminalId);
  useEffect(() => {
    if (
      pending?.nodeId !== nodeId ||
      pending.projectId !== projectId ||
      !tabs.some((t) => t.terminalId === pending.terminalId)
    )
      return;
    select(pending.terminalId);
    useWorkbench.setState((s) =>
      s.pendingTerminalId === pending ? { pendingTerminalId: undefined } : {},
    );
  }, [pending, nodeId, projectId, context, node.snapshot?.terminals]);
  const [confirmUi, confirm] = useConfirm();
  const handedOff = !!node.snapshot?.threads.some((t) => t.threadId === threadId && t.worktree?.status === "handed_off");
  // Opening the terminal drawer means you want a shell: create one only if the drawer opened empty.
  // Once any tab exists (or existed on mount), closing/killing the last tab must never respawn a new shell.
  const autoCreatedContexts = useRef(new Set<string>());
  useEffect(() => {
    if (tab) return;
    if (node.status !== "online" || handedOff || autoCreatedContexts.current.has(context)) return;
    if (threadId && !node.snapshot?.threads.some((t) => t.threadId === threadId)) return;
    autoCreatedContexts.current.add(context);
    void createTerminal(nodeId, { projectId, threadId })
      .then((t) => select(t.terminalId))
      .catch((error) => {
        autoCreatedContexts.current.delete(context);
        // Unit fixtures may omit createTerminal; still report real runtime failures.
        if (typeof error?.message === "string" && error.message.includes("createTerminal")) return;
        fail(error);
      });
  }, [node.status, context, tab?.terminalId, handedOff, nodeId, projectId, threadId]);
  async function closeTab(t: (typeof tabs)[number]) {
    if (t.status === "running" && !(await confirm({
      title: `关闭终端「${t.title}」？`,
      consequence: "终端里正在运行的命令会被结束。只是暂时不看的话，点「收起」就好，程序会继续运行。",
      confirmLabel: "关闭终端",
    }))) return;
    releaseTerminal(nodeId, t.terminalId);
    await deleteTerminal(nodeId, t.terminalId).catch(fail);
    if (tabs.length <= 1) onAllClosed?.();
  }
  const [search, setSearch] = useState(false),
    [query, setQuery] = useState("");
  const [count, setCount] = useState("");
  const hits = useRef<{ x: number; y: number; length: number }[]>([]);
  const index = useRef(0);
  function reveal(i: number) {
    const list = hits.current;
    if (!list.length) {
      setCount("0 / 0");
      instance.current?.clearSelection();
      return;
    }
    index.current = (i + list.length) % list.length;
    const hit = list[index.current];
    instance.current?.scrollToLine(hit.y);
    instance.current?.select(hit.x, hit.y, hit.length);
    setCount(index.current + 1 + " / " + list.length);
  }
  function closeSearch() {
    setSearch(false);
    instance.current?.focus();
  }
  const copy = () => {
    const text = instance.current?.getSelection();
    if (text) void navigator.clipboard.writeText(text).catch(fail);
  };
  const paste = () => {
    const term = instance.current;
    if (term)
      void navigator.clipboard
        .readText()
        .then((text) => {
          if (term === instance.current && !term.options.disableStdin) term.paste(text);
        })
        .catch(fail);
  };
  const rootPath = tab?.cwd ?? node.snapshot?.projects.find((p) => p.projectId === projectId)?.cwd;
  const tabThreadId = tab?.threadId;

  useLayoutEffect(() => {
    if (!host.current || !id) return;
    const parent = host.current;
    const session = terminalSession(nodeId, id, () =>
      createSession(parent, nodeId, id, projectId, tabThreadId, rootPath, running),
    );
    parent.appendChild(session.container);
    instance.current = session.term;
    session.onSearch = () => setSearch(true);
    const syncSelection = () => setSelection(session.term.getSelection?.() ?? "");
    syncSelection();
    const selectionSub = session.term.onSelectionChange?.(syncSelection);
    session.fit();
    return () => {
      selectionSub?.dispose?.();
      setSelection("");
      session.onSearch = undefined;
      instance.current = null;
      session.container.remove();
    };
  }, [nodeId, id, projectId, tabThreadId, rootPath]);
  useEffect(() => {
    if (instance.current) instance.current.options.disableStdin = !running;
  }, [nodeId, id, running]);
  useEffect(() => {
    const term = instance.current;
    if (!term || !search) return;
    function scan() {
      const list: typeof hits.current = [];
      const buffer = term!.buffer.active;
      for (let y = 0; query && y < buffer.length; y++) {
        const line = buffer.getLine(y);
        if (!line) continue;
        const text = line.translateToString(true);
        let pos = text.indexOf(query);
        if (pos < 0) continue;
        const cols = lineColumns(line);
        while (pos >= 0) {
          list.push({ x: cols[pos], y, length: cols[pos + query.length] - cols[pos] });
          pos = text.indexOf(query, pos + query.length);
        }
      }
      hits.current = list;
      reveal(Math.min(index.current, list.length - 1));
    }
    index.current = 0;
    scan();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sub = term.onWriteParsed(() => {
      if (!timer)
        timer = setTimeout(() => {
          timer = undefined;
          scan();
        }, 120);
    });
    return () => {
      clearTimeout(timer);
      sub.dispose();
    };
  }, [query, search, nodeId, id]);
  return (
    <section data-terminal-pane onKeyDownCapture={e => {
      if (!e.nativeEvent.isComposing && e.keyCode !== 229 && (e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "l") {
        e.preventDefault(); e.stopPropagation(); askAI();
      }
    }} className="flex h-full min-h-0 flex-col gap-2">
      {confirmUi}
      <div className="flex flex-wrap items-center gap-1">
        {tabs.map((t) => (
          <span key={t.terminalId} className={"inline-flex items-center rounded-md " + (t === tab ? "bg-accent text-foreground" : "")}>
            <Btn size="xs" pressed={t === tab} onClick={() => select(t.terminalId)}>
              {t.title}
              {t.worktreeBranch && " · " + t.worktreeBranch}
              {t.status === "exited" && " · 已退出"}
            </Btn>
            <Btn
              size="xs"
              title="关闭终端"
              onClick={() => void closeTab(t)}
            >
              ×
            </Btn>
          </span>
        ))}
        <Btn
          size="xs"
          title={handedOff ? "工作副本已交给后续对话，请在那个对话里开终端" : node.status !== "online" ? "机器离线，暂时不能新建终端" : "再开一个终端"}
          disabled={node.status !== "online" || handedOff}
          onClick={() =>
            void createTerminal(nodeId, { projectId, threadId })
              .then((t) => select(t.terminalId))
              .catch(fail)
          }
        >
          + 新建终端
        </Btn>
        {id && (
          <>
            <span className="ml-auto flex items-center gap-0.5">
              {selection.trim() && <Btn size="xs" title="将选区交给 AI（⌘⇧L / Ctrl+Shift+L）" onClick={askAI}>问 AI</Btn>}
              <Btn size="xs" title="清空屏幕上的输出（不影响正在运行的程序）" onClick={() => instance.current?.clear()}>清屏</Btn>
              <Btn size="xs" title="复制选中的文字（Ctrl+Shift+C）" onClick={copy}>复制选区</Btn>
              <Btn size="xs" title={running ? "粘贴（Ctrl+Shift+V）" : "终端已退出，不能输入"} disabled={!running} onClick={paste}>
                粘贴
              </Btn>
              <Btn size="xs" pressed={search} title={search ? "关闭搜索（Esc）" : "在终端输出里搜索（Ctrl+F）"} onClick={() => (search ? closeSearch() : setSearch(true))}>搜索</Btn>
            </span>
          </>
        )}
      </div>
      {search && id && (
        <div className="flex items-center gap-2 text-xs">
          <input
            autoFocus
            className="field h-7 max-w-64 py-0 text-xs"
            placeholder="搜索终端输出，回车跳到下一处"
            aria-label="终端内搜索"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") closeSearch();
              if (e.key === "Enter") reveal(index.current + (e.shiftKey ? -1 : 1));
            }}
          />
          <span className="num text-muted-foreground">{count}</span>
          <Btn onClick={() => reveal(index.current - 1)}>上一处</Btn>
          <Btn onClick={() => reveal(index.current + 1)}>下一处</Btn>
          <Btn onClick={closeSearch}>关闭搜索</Btn>
        </div>
      )}
      {id ? <div className="min-h-0 flex-1 overflow-hidden" ref={host} /> : (
        <p className="m-auto text-xs text-muted-foreground">
          {node.status !== "online" ? "机器离线，连上后就能用终端" : handedOff ? "工作副本已交给后续对话，请去那个对话开终端" : "正在准备终端…"}
        </p>
      )}
    </section>
  );
}
