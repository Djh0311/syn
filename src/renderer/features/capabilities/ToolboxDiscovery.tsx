import { InstallReviewNotice } from "./InstallReviewNotice";
import { useEffect, useRef, useState } from "react";
import { FolderOpen, MoreHorizontal, Sparkles, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { DiscoveredToolCandidate } from "../../../shared/protocol";
import { reviewToolInstall } from "../../../shared/externalInstallReview";
import { createTool, discoverTools, errorLabel, type NodeView } from "../../store/workbenchStore";
import { Btn, EmptyState, Modal, SelectMenu, Tag, useDismiss, useUiPersistedState } from "../../ui";

const HIDDEN_CANDIDATES_KEY = "syn-toolbox-hidden-candidates-v1";
function candidateStorageKey(nodeId: string, r: DiscoveredToolCandidate): string {
  return `${nodeId}:${r.candidateId || `${r.source}:${r.name}:${r.command}`}`;
}
function loadHiddenCandidates(): Set<string> {
  try {
    const raw = localStorage.getItem(HIDDEN_CANDIDATES_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? new Set(parsed.filter((x): x is string => typeof x === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}
function saveHiddenCandidates(keys: Set<string>) {
  try {
    localStorage.setItem(HIDDEN_CANDIDATES_KEY, JSON.stringify([...keys]));
  } catch {
    console.warn("保存脚本隐藏记录失败，本次选择只在当前窗口生效");
  }
}

export function ToolboxDiscovery({ nodes, close, manual }: { nodes: NodeView[]; close: () => void; manual: () => void }) {
  const [choice, setChoice] = useUiPersistedState<string>(
    "syn-ui:toolbox-scan-machine",
    nodes.find((n) => n.config.isLocal)?.config.nodeId ?? nodes[0]?.config.nodeId ?? "",
  );
  const node = nodes.find((n) => n.config.nodeId === choice) ?? nodes[0];
  const id = node?.config.nodeId;
  const [batch, setBatch] = useState<{ id: string; rows: DiscoveredToolCandidate[] }>();
  const [picked, setPicked] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [attempt, retry] = useState(0);
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(() => loadHiddenCandidates());
  const [showHidden, setShowHidden] = useState(false);
  const lock = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    setBatch(undefined);
    setPicked([]);
    setError("");
    if (id) {
      void discoverTools(id, controller.signal)
        .then((rows) => {
          if (!controller.signal.aborted) setBatch({ id, rows });
        })
        .catch((e) => {
          if (!controller.signal.aborted) setError(errorLabel(e));
        });
    }
    return () => controller.abort();
  }, [id, attempt]);

  const rows = batch?.id === id ? batch?.rows : undefined;
  const visibleRows =
    rows && id ? rows.filter((r) => !hiddenKeys.has(candidateStorageKey(id, r))) : undefined;
  const hiddenRows =
    rows && id ? rows.filter((r) => hiddenKeys.has(candidateStorageKey(id, r))) : [];
  const selected = (visibleRows ?? []).filter(
    (r) => !r.alreadyRegistered && picked.includes(r.candidateId),
  );

  function updateHidden(updater: (next: Set<string>) => void) {
    setHiddenKeys((prev) => {
      const next = new Set(prev);
      updater(next);
      saveHiddenCandidates(next);
      return next;
    });
  }

  const reviewOf = (row: DiscoveredToolCandidate) => reviewToolInstall({
    command: row.command, cwd: row.cwd,
    source: row.source === "kb" ? "kb" : "script",
  });
  const blocked = selected.some(row => reviewOf(row).blockers.length > 0);

  async function register() {
    if (blocked || !id || !selected.length || lock.current) return;
    lock.current = true;
    setBusy(true);
    let count = 0;
    try {
      for (const r of selected) {
        const { name, purpose, kind, cwd, command } = r;
        await createTool(id, { name, purpose, kind, cwd, command });
        count++;
        setBatch((prev) =>
          prev?.id === id
            ? {
                ...prev,
                rows: prev.rows.map((item) =>
                  item.candidateId === r.candidateId ? { ...item, alreadyRegistered: true } : item,
                ),
              }
            : prev,
        );
      }
      toast.success(`已添加 ${count} 个本机脚本`);
      close();
    } catch (e) {
      toast.error(`已添加 ${count} 个，剩下的可以再点一次重试 · ${errorLabel(e)}`);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      wide
      title="自动发现本机脚本"
      onClose={() => {
        if (!lock.current) close();
      }}
      footer={
        <>
          <Btn variant="outline" disabled={busy} onClick={close}>
            取消
          </Btn>
          <Btn variant="solid" loading={busy} disabled={blocked || !selected.length} onClick={register}>
            添加所选 ({selected.length})
          </Btn>
        </>
      }
    >
      {nodes.length > 1 && (
        <SelectMenu
          ariaLabel="扫描哪台机器"
          disabled={busy}
          value={id ?? ""}
          onChange={setChoice}
          options={nodes.map((n) => ({ value: n.config.nodeId, label: n.config.label }))}
        />
      )}
      {!id ? (
        <p className="text-xs text-muted-foreground">请先添加一台机器</p>
      ) : error ? (
        <EmptyState
          title="扫描没有完成"
          hint={error}
          action={
            <Btn variant="outline" onClick={() => retry((v) => v + 1)}>
              重新扫描
            </Btn>
          }
        />
      ) : !rows ? (
        <p className="py-4 text-sm text-muted-foreground">正在扫描本机个人脚本与知识库…</p>
      ) : !rows.length ? (
        <EmptyState
          title="没有发现可添加的本机脚本"
          hint="已扫描个人脚本目录与知识库；也可手动添加"
          action={
            <Btn variant="outline" onClick={manual}>
              手动添加
            </Btn>
          }
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>灰色为已登记</span>
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              {visibleRows && visibleRows.some((r) => r.alreadyRegistered) && (
                <Btn
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    if (!id || !visibleRows) return;
                    const stale = visibleRows.filter((r) => r.alreadyRegistered);
                    if (!stale.length) return;
                    updateHidden((next) => {
                      for (const r of stale) next.add(candidateStorageKey(id, r));
                    });
                  }}
                >
                  隐藏过时候选
                </Btn>
              )}
              {hiddenRows.length > 0 && (
                <Btn
                  size="xs"
                  variant="ghost"
                  aria-expanded={showHidden}
                  disabled={busy}
                  onClick={() => setShowHidden((v) => !v)}
                >
                  显示已隐藏 ({hiddenRows.length})
                </Btn>
              )}
            </div>
          </div>
          {visibleRows && visibleRows.length > 0 ? (
            <div className="mt-3 divide-y rounded-lg border border-border/50">
              {Array.from(new Set(visibleRows.map((r) => r.category ?? "个人脚本"))).map((category) => (
                <section key={category}>
                  <h3 className="px-3 pt-3 text-xs font-medium">{category}</h3>
                  {visibleRows
                    .filter((r) => (r.category ?? "个人脚本") === category)
                    .map((r) => (
                      <div key={r.candidateId} className="flex flex-wrap items-start gap-3 p-3 text-xs">
                        <label className="flex min-w-0 flex-1 items-start gap-3">
                          <input
                            type="checkbox"
                            disabled={busy || r.alreadyRegistered}
                            checked={!r.alreadyRegistered && picked.includes(r.candidateId)}
                            onChange={(e) =>
                              setPicked(
                                e.target.checked
                                  ? [...picked, r.candidateId]
                                  : picked.filter((v) => v !== r.candidateId),
                              )
                            }
                          />
                          <span className="min-w-0 space-y-1">
                            <strong>{r.name}</strong>{" "}
                            <Tag>{r.source === "kb" ? "来自知识库" : "来自脚本目录"}</Tag>{" "}
                            {r.alreadyRegistered && <Tag>已登记</Tag>}
                            <span className="block">{r.purpose}</span>
                            <code className="block break-all">{r.command}</code>
                            <span className="block break-all text-muted-foreground">{r.cwd}</span>
                          </span>
                        </label>
                        <Btn
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => {
                            if (!id) return;
                            updateHidden((next) => next.add(candidateStorageKey(id, r)));
                            setPicked((prev) => prev.filter((v) => v !== r.candidateId));
                          }}
                        >
                          隐藏
                        </Btn>
                        {!r.alreadyRegistered && picked.includes(r.candidateId) && (
                          <div className="basis-full"><InstallReviewNotice review={reviewOf(r)} /></div>
                        )}
                      </div>
                    ))}
                </section>
              ))}
            </div>
          ) : (
            <p className="mt-3 rounded-lg border border-dashed border-border/50 p-4 text-center text-xs text-muted-foreground">
              所有候选项都已隐藏，点上方「显示已隐藏 ({hiddenRows.length})」可恢复。
            </p>
          )}
          {showHidden && hiddenRows.length > 0 && (
            <div
              data-testid="discovery-hidden-list"
              className="mt-3 divide-y rounded-lg border border-border/50 bg-secondary/40"
            >
              <div className="px-3 py-2 text-[11px] text-muted-foreground">已隐藏候选项</div>
              {hiddenRows.map((r) => (
                <div
                  key={r.candidateId}
                  className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground"
                >
                  <div className="min-w-0">
                    <span className="font-medium text-foreground/80">{r.name}</span>
                    <span className="ml-2 truncate">{r.command}</span>
                  </div>
                  <Btn
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      if (!id) return;
                      updateHidden((next) => next.delete(candidateStorageKey(id, r)));
                    }}
                  >
                    恢复显示
                  </Btn>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

export function ToolCardMenu({
  node,
  onEdit,
  onOpenDir,
  onAiEdit,
  onDelete,
  disabled,
}: {
  node: NodeView;
  onEdit: () => void;
  onOpenDir: () => void;
  onAiEdit: () => void;
  onDelete: () => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(open, () => setOpen(false), [ref]);

  return (
    <div ref={ref} className="relative">
      <Btn
        size="xs"
        variant="ghost"
        aria-label="更多工具操作"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <MoreHorizontal size={13} aria-hidden="true" />
      </Btn>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full z-40 mt-1 w-40 rounded-xl border bg-popover p-1 text-xs shadow-lg"
        >
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-accent"
            onClick={() => {
              setOpen(false);
              onEdit();
            }}
          >
            编辑配置
          </button>
          {node.config.isLocal && (
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-accent"
              onClick={() => {
                setOpen(false);
                onOpenDir();
              }}
            >
              <FolderOpen size={12} className="text-muted-foreground" aria-hidden="true" />
              打开所在目录
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-accent"
            onClick={() => {
              setOpen(false);
              onAiEdit();
            }}
          >
            <Sparkles size={12} className="text-muted-foreground" aria-hidden="true" />
            让 AI 改脚本
          </button>
          <div className="my-1 h-px bg-border" />
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-destructive hover:bg-destructive/10"
            onClick={() => {
              setOpen(false);
              onDelete();
            }}
          >
            <Trash2 size={12} aria-hidden="true" />
            删除工具
          </button>
        </div>
      )}
    </div>
  );
}
