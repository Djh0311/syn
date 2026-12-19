import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, ExternalLink, FileArchive, MessageSquare, Search } from "lucide-react";
import type { HarnessTaskPacketSummary, ProjectSourceLink } from "../../../shared/contracts/projectHarnessPlan";
import {
  loadProjectTaskPacketDetail,
  loadProjectTaskPackets,
  setProjectPanelViewState,
  type PacketDetailEntry,
} from "../../store/projectHarnessStore";
import { openFilePreview } from "../../store/workbenchStore";
import { Tag, cn } from "../../ui";

const CATEGORY_LABELS: Record<HarnessTaskPacketSummary["category"], string> = {
  leaf: "任务包",
  handoff: "交接",
  stage: "阶段",
  next: "规划",
  done: "归档",
};

export interface ProjectTaskPacketsSectionProps {
  nodeId: string;
  projectId: string;
  nodeOnline: boolean;
  expanded: boolean;
  expandedPacketRelPath: string | null;
  packetsStatus: "idle" | "loading" | "ready" | "error";
  packets: HarnessTaskPacketSummary[];
  packetsError: string | null;
  packetDetails: Record<string, PacketDetailEntry>;
  onOpenSource: (source: ProjectSourceLink) => void;
  onOpenThread: (nodeId: string, threadId: string) => void;
}

export function ProjectTaskPacketsSection({
  nodeId,
  projectId,
  nodeOnline,
  expanded,
  expandedPacketRelPath,
  packetsStatus,
  packets,
  packetsError,
  packetDetails,
  onOpenSource,
  onOpenThread,
}: ProjectTaskPacketsSectionProps) {
  const [filter, setFilter] = useState("");
  const [showAll, setShowAll] = useState(false);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return packets;
    return packets.filter(
      (p) =>
        p.title.toLowerCase().includes(q) ||
        p.relPath.toLowerCase().includes(q) ||
        CATEGORY_LABELS[p.category].includes(q),
    );
  }, [packets, filter]);

  const visible = showAll || filter.trim() ? filtered : filtered.slice(0, 12);
  const hiddenCount = Math.max(0, filtered.length - visible.length);

  function handleToggleSection() {
    const next = !expanded;
    setProjectPanelViewState(nodeId, projectId, { packetsExpanded: next });
    if (next && packetsStatus === "idle" && nodeOnline) {
      void loadProjectTaskPackets(nodeId, projectId);
    }
  }

  function handleSelectPacket(packet: HarnessTaskPacketSummary) {
    if (expandedPacketRelPath === packet.relPath) {
      setProjectPanelViewState(nodeId, projectId, { expandedPacketRelPath: null });
      return;
    }
    setProjectPanelViewState(nodeId, projectId, { expandedPacketRelPath: packet.relPath });
    const cur = packetDetails[packet.relPath];
    if ((!cur || cur.status === "error") && nodeOnline) {
      void loadProjectTaskPacketDetail(nodeId, projectId, packet.relPath);
    }
  }

  return (
    <div
      data-testid="project-task-packets-section"
      className="mx-1 mt-3 rounded-xl border border-border/75 bg-card/60"
    >
      <button
        type="button"
        data-testid="project-task-packets-toggle"
        aria-expanded={expanded}
        onClick={handleToggleSection}
        className="flex w-full items-center gap-1.5 rounded-xl px-2.5 py-2 text-left text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-card hover:text-foreground"
      >
        {expanded ? <ChevronDown size={13} className="shrink-0" /> : <ChevronRight size={13} className="shrink-0" />}
        <FileArchive size={12} className="shrink-0" />
        <span>任务包与交接档案</span>
        {packetsStatus === "ready" && (
          <span className="num ml-auto text-[10.5px] text-muted-foreground/80">{packets.length}</span>
        )}
      </button>

      {expanded && (
        <div className="space-y-2 border-t border-border/60 px-2 pb-2.5 pt-2 text-[11px]">
          {packetsStatus === "loading" && packets.length === 0 ? (
            <p className="px-1 py-2 text-center text-muted-foreground">正在读取任务包列表…</p>
          ) : packetsStatus === "error" ? (
            <div className="flex items-center justify-between gap-2 rounded-lg bg-destructive/10 px-2 py-1.5 text-destructive">
              <span className="truncate">{packetsError || "读取失败"}</span>
              <button
                type="button"
                onClick={() => void loadProjectTaskPackets(nodeId, projectId)}
                className="shrink-0 underline"
              >
                重试
              </button>
            </div>
          ) : packets.length === 0 ? (
            <p className="px-1 py-2 text-center text-muted-foreground">暂无任务包或交接文档</p>
          ) : (
            <>
              {packets.length > 8 && (
                <div className="flex items-center gap-1.5 rounded-lg border border-border bg-background/70 px-2 py-1">
                  <Search size={11} className="shrink-0 text-muted-foreground" />
                  <input
                    type="text"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                    placeholder={`筛选 ${packets.length} 份档案…`}
                    aria-label="筛选任务包与交接档案"
                    className="w-full min-w-0 bg-transparent text-[11px] text-foreground outline-none placeholder:text-muted-foreground"
                  />
                </div>
              )}

              <div className="space-y-1">
                {visible.map((pkt) => {
                  const isOpen = expandedPacketRelPath === pkt.relPath;
                  const detailEntry = packetDetails[pkt.relPath];
                  return (
                    <div key={pkt.relPath} className="rounded-lg border border-border/60 bg-background/60">
                      <button
                        type="button"
                        data-testid={`project-packet-item-${pkt.relPath}`}
                        aria-expanded={isOpen}
                        onClick={() => handleSelectPacket(pkt)}
                        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left transition-colors hover:bg-card"
                      >
                        <Tag className="shrink-0 bg-secondary px-1 py-0 text-[9.5px] text-muted-foreground">
                          {CATEGORY_LABELS[pkt.category]}
                        </Tag>
                        <span className="min-w-0 flex-1 truncate font-medium text-foreground" title={pkt.relPath}>
                          {pkt.title}
                        </span>
                        {pkt.linkedThreadId && (
                          <MessageSquare size={11} className="shrink-0 text-primary/75" aria-label="关联对话" />
                        )}
                      </button>

                      {isOpen && (
                        <div className="space-y-2 border-t border-border/60 px-2 py-2 text-[10.5px]">
                          <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                            <code className="min-w-0 flex-1 truncate font-mono text-[10px]" title={pkt.relPath}>
                              {pkt.relPath}
                            </code>
                            <button
                              type="button"
                              onClick={() =>
                                openFilePreview({
                                  nodeId,
                                  projectId,
                                  threadId: null,
                                  relPath: pkt.relPath,
                                  preserveMainSelection: true,
                                })
                              }
                              className="inline-flex shrink-0 items-center gap-0.5 text-primary hover:underline"
                            >
                              <ExternalLink size={10} />
                              打开全文
                            </button>
                            {pkt.linkedThreadId && (
                              <button
                                type="button"
                                onClick={() => onOpenThread(nodeId, pkt.linkedThreadId!)}
                                className="inline-flex shrink-0 items-center gap-0.5 text-primary hover:underline"
                              >
                                <MessageSquare size={10} />
                                打开对话
                              </button>
                            )}
                          </div>

                          {detailEntry?.status === "loading" ? (
                            <p className="text-muted-foreground">正在读取正文…</p>
                          ) : detailEntry?.status === "error" ? (
                            <p className="text-destructive">{detailEntry.error || "正文读取失败"}</p>
                          ) : detailEntry?.detail ? (
                            <>
                              {detailEntry.detail.links.length > 0 && (
                                <div className="flex flex-wrap gap-1">
                                  {detailEntry.detail.links.map((link, idx) => (
                                    <button
                                      key={`${link.href}-${idx}`}
                                      type="button"
                                      onClick={() => onOpenSource(link)}
                                      title={link.href}
                                      className="rounded border border-border bg-card px-1.5 py-0.5 text-[10px] text-primary hover:bg-accent"
                                    >
                                      {link.label || link.href}
                                    </button>
                                  ))}
                                </div>
                              )}
                              <div
                                className={cn(
                                  "max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md bg-sidebar/80 p-2 font-mono text-[10px] leading-relaxed text-foreground/90",
                                )}
                              >
                                {detailEntry.detail.content || "（空文件）"}
                              </div>
                            </>
                          ) : null}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {hiddenCount > 0 && (
                <button
                  type="button"
                  onClick={() => setShowAll(true)}
                  className="block px-1 text-[11px] text-primary hover:underline"
                >
                  展开其余 {hiddenCount} 份档案 ›
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
