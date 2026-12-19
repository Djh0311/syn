import { lazy, Suspense, useState } from "react";
import { ChevronDown, Maximize2, Minimize2, X } from "lucide-react";
import { toast } from "sonner";
import { deleteTerminal, errorLabel, useWorkbench, type NodeView } from "../../store/workbenchStore";
import { releaseTerminal } from "../../store/terminalCache";
import { Btn } from "../../ui";

const TerminalPane = lazy(() =>
  import("./TerminalPane").then((m) => ({ default: m.TerminalPane })),
);

export function BottomTerminalDrawer({
  node,
  projectId,
  threadId,
  close,
}: {
  node: NodeView;
  projectId: string;
  threadId?: string;
  close: () => void;
}) {
  const [height, setHeight] = useState(() =>
    Math.max(160, Number(localStorage.getItem("syn-terminal-height")) || 260),
  );
  const [max, setMax] = useState(false);
  const [closing, setClosing] = useState(false);

  async function killAndClose() {
    if (closing) return;
    setClosing(true);
    const nodeId = node.config.nodeId;
    const seen = new Map<string, (typeof node.snapshot extends undefined ? never : NonNullable<typeof node.snapshot>["terminals"][number])>();
    for (const t of useWorkbench.getState().nodes[nodeId]?.snapshot?.terminals ?? []) seen.set(t.terminalId, t);
    for (const t of node.snapshot?.terminals ?? []) seen.set(t.terminalId, t);
    const projectTerms = [...seen.values()].filter((t) => t.projectId === projectId && (threadId === undefined || t.threadId === threadId));
    // Unmount the drawer immediately so TerminalPane cannot auto-respawn while terminals are being deleted.
    close();
    try {
      await Promise.all(
        projectTerms.map(async (t) => {
          releaseTerminal(nodeId, t.terminalId);
          await deleteTerminal(nodeId, t.terminalId);
        }),
      );
    } catch (e) {
      toast.error(errorLabel(e));
    } finally {
      setClosing(false);
    }
  }

  return (
    <aside
      data-testid="bottom-terminal-drawer"
      aria-label="底部终端"
      className="relative flex shrink-0 flex-col overflow-hidden bg-card px-2.5 pb-2 shadow-[0_-2px_10px_rgba(0,0,0,0.04)] dark:shadow-none"
      style={{ height: max ? "75vh" : height, maxHeight: "75vh" }}
    >
      <div
        role="separator"
        aria-label="调整终端高度"
        title="拖动调整终端高度"
        className="h-2 shrink-0 cursor-ns-resize touch-none hover:bg-accent"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          setMax(false);
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            const h = Math.round(
              Math.max(
                160,
                Math.min(
                  window.innerHeight * 0.75,
                  e.currentTarget.parentElement!.getBoundingClientRect().bottom - e.clientY,
                ),
              ),
            );
            setHeight(h);
          }
        }}
        onPointerUp={(e) => {
          e.currentTarget.releasePointerCapture(e.pointerId);
          localStorage.setItem("syn-terminal-height", String(height));
        }}
      />
      <div className="flex items-center justify-between pb-1.5 text-xs">
        <strong className="font-medium text-foreground">
          终端 · {node.snapshot?.projects.find((p) => p.projectId === projectId)?.name}
        </strong>
        <div className="flex items-center gap-0.5">
          <Btn
            size="xs"
            data-testid="terminal-drawer-maximize"
            pressed={max}
            aria-label={max ? "还原终端高度" : "最大化终端"}
            title={max ? "还原终端高度" : "最大化终端"}
            onClick={() => setMax(!max)}
            className="size-6 justify-center px-0"
          >
            {max ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </Btn>
          <Btn
            size="xs"
            data-testid="terminal-drawer-collapse"
            aria-label="收起终端"
            title="收起终端（后台继续运行，Ctrl+`）"
            onClick={close}
            className="size-6 justify-center px-0"
          >
            <ChevronDown size={14} />
          </Btn>
          <Btn
            size="xs"
            data-testid="terminal-drawer-kill"
            aria-label="关闭终端"
            title="关闭终端（彻底结束进程并释放占用）"
            disabled={closing}
            onClick={() => void killAndClose()}
            className="size-6 justify-center px-0 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
          >
            <X size={14} />
          </Btn>
        </div>
      </div>
      <Suspense fallback={<p className="p-2 text-xs text-muted-foreground">正在打开终端…</p>}>
        <TerminalPane node={node} projectId={projectId} threadId={threadId} onAllClosed={close} />
      </Suspense>
    </aside>
  );
}
