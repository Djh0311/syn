import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Pencil, Plus, Users, X } from "lucide-react";
import { toast } from "sonner";
import { ROOM_MAX_MEMBERS, ROOM_MIN_MEMBERS, type RoomMemberInput, type RoomMode } from "../../../../shared/contracts/rooms";
import type { AcpEntryDescriptor } from "../../../../shared/protocol";
import { writePersisted } from "../../../store/persistedState";
import { createRoom, ROOMS_VIEW_MODE_KEY, selectDiscussionRoom } from "../../../store/roomsClient";
import { applyRoomSummaryUpsert } from "../../../store/roomsStore";
import { errorLabel, useWorkbench, type NodeView } from "../../../store/workbenchStore";
import { ThreadBrandIcon } from "../../../widgets/BrandIcons";
import { entryDisplayName } from "../../../widgets/ChatCore/ModelPicker";
import { Btn, Seg, SelectMenu, Switch, cn, isWindowsDesktop } from "../../../ui";
import { roomModelEffort, formatEffortLabel, shortModelLabel } from "./RoomGroupAvatar";
import { RoomInlineModelPicker } from "./RoomInlineModelPicker";

interface DraftMember {
  key: string;
  label: string;
  entryId: string;
  modelId: string;
  effort?: string;
  botId?: string;
}

function buildInitialMembers(node?: NodeView): DraftMember[] {
  const bots = (node?.snapshot?.bots ?? []).filter(b => b.enabled !== false);
  const entries = (node?.snapshot?.entries ?? []).filter((e) => e.installed && e.automationAllowed !== false);
  if (bots.length >= 2) {
    return bots.slice(0, 2).map((b, i) => ({
      key: `init-bot-${i}`,
      label: b.name,
      entryId: b.entryId,
      modelId: b.modelId ?? "",
      ...(b.effort ? { effort: b.effort } : {}),
      botId: b.botId,
    }));
  }
  if (bots.length === 1 && entries.length >= 1) {
    const b = bots[0];
    const e = entries.find((x) => x.id !== b.entryId) ?? entries[0];
    return [
      { key: "init-bot-0", label: b.name, entryId: b.entryId, modelId: b.modelId ?? "", ...(b.effort ? { effort: b.effort } : {}), botId: b.botId },
      { key: "init-entry-1", label: entryDisplayName(e), entryId: e.id, modelId: e.defaultModelId ?? e.models[0]?.modelId ?? "" },
    ];
  }
  if (!entries.length) return [];
  if (entries.length >= 2) {
    return entries.slice(0, 2).map((e, i) => ({
      key: `init-${i}`,
      label: e.label || e.id,
      entryId: e.id,
      modelId: e.defaultModelId ?? e.models[0]?.modelId ?? "",
    }));
  }
  const sole = entries[0];
  const m1 = sole.defaultModelId ?? sole.models[0]?.modelId ?? "";
  const m2 = sole.models.find((m) => m.modelId !== m1)?.modelId ?? m1;
  return [
    { key: "init-0", label: `${sole.label || sole.id}-A`, entryId: sole.id, modelId: m1 },
    { key: "init-1", label: `${sole.label || sole.id}-B`, entryId: sole.id, modelId: m2 },
  ];
}

export function buildDistinctMemberBaseName(
  entryName: string,
  entryObj: AcpEntryDescriptor | undefined,
  modelId: string,
  displayName?: string,
): string {
  const modelPart = (displayName?.trim() || shortModelLabel(entryObj, modelId) || modelId).trim();
  if (!modelPart || modelPart === entryName) return entryName;
  return `${entryName} · ${modelPart}`;
}

export function CreateRoomModal({ open, onClose, defaultNodeId }: { open: boolean; onClose: () => void; defaultNodeId?: string }) {
  const allNodes = useWorkbench((s) => s.nodes);
  const onlineNodes = useMemo(() => Object.values(allNodes).filter((n) => n.status === "online" && n.snapshot), [allNodes]);
  const [nodeId, setNodeId] = useState("");
  const [title, setTitle] = useState("");
  const [mode, setMode] = useState<RoomMode>("blind");
  const [evalMode, setEvalMode] = useState(false);
  const [stewardEnabled, setStewardEnabled] = useState(false);
  const [members, setMembers] = useState<DraftMember[]>([]);
  const [editingMemberKey, setEditingMemberKey] = useState<string | null>(null);
  const [editingMemberLabel, setEditingMemberLabel] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const dialogRef = useRef<HTMLDivElement>(null);
  const backdropDown = useRef(false);

  const activeNode = useMemo(() => onlineNodes.find((n) => n.config.nodeId === nodeId) ?? onlineNodes[0], [onlineNodes, nodeId]);
  const entries = useMemo(() => (activeNode?.snapshot?.entries ?? []).filter((e) => e.installed && e.automationAllowed !== false), [activeNode]);
  const entriesById = useMemo(() => new Map(entries.map((e) => [e.id, e])), [entries]);
  const bots = activeNode?.snapshot?.bots ?? [];

  useEffect(() => {
    if (!open) return;
    const preferred = onlineNodes.find((n) => n.config.nodeId === defaultNodeId) ?? onlineNodes[0];
    setNodeId(preferred?.config.nodeId ?? "");
    setTitle("");
    setMode("blind");
    setEvalMode(false);
    setStewardEnabled(false);
    setMembers(buildInitialMembers(preferred));
    setEditingMemberKey(null);
    setEditingMemberLabel("");
    setError(undefined);
  }, [open, defaultNodeId]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[aria-modal="true"]');
      if (e.key !== "Escape" || e.isComposing || e.keyCode === 229 || e.defaultPrevented || dialogs[dialogs.length - 1] !== dialogRef.current) return;
      if (submitting) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, submitting, onClose]);

  function uniqueLabel(base: string, list: readonly DraftMember[]): string {
    let candidate = base.trim() || "成员";
    let idx = 2;
    while (list.some((m) => m.label.trim().toLowerCase() === candidate.toLowerCase())) {
      candidate = `${base}-${idx++}`;
    }
    return candidate;
  }

  function handleToggleBot(botId: string) {
    const bot = bots.find((b) => b.botId === botId);
    if (!bot) return;
    const existingIdx = members.findIndex((m) => m.botId === bot.botId);
    if (existingIdx >= 0) {
      setMembers((prev) => prev.filter((_, i) => i !== existingIdx));
      return;
    }
    if (members.length >= ROOM_MAX_MEMBERS) {
      toast.warning(`讨论组最多 ${ROOM_MAX_MEMBERS} 位成员`);
      return;
    }
    setMembers((prev) => [
      ...prev,
      {
        key: `bot-${bot.botId}-${Date.now()}`,
        label: uniqueLabel(bot.name, prev),
        entryId: bot.entryId,
        modelId: bot.modelId ?? "",
        ...(bot.effort ? { effort: bot.effort } : {}),
        botId: bot.botId,
      },
    ]);
  }

  function handlePickFromModelPicker(pick: { entryId: string; modelId: string; effort?: string; displayName: string }) {
    if (members.length >= ROOM_MAX_MEMBERS) {
      toast.warning(`讨论组最多 ${ROOM_MAX_MEMBERS} 位成员`);
      return;
    }
    const entryObj = entriesById.get(pick.entryId);
    const entryName = entryDisplayName(entryObj ?? { id: pick.entryId, label: pick.entryId });
    const baseName = buildDistinctMemberBaseName(entryName, entryObj, pick.modelId, pick.displayName);
    setMembers((prev) => [
      ...prev,
      {
        key: `mp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        label: uniqueLabel(baseName, prev),
        entryId: pick.entryId,
        modelId: pick.modelId,
        ...(pick.effort ? { effort: pick.effort } : {}),
      },
    ]);
    toast.success(`已加入 ${entryName}（${shortModelLabel(entryObj, pick.modelId)} · ${formatEffortLabel(roomModelEffort(entryObj, pick.modelId, pick.effort))}）`);
  }

  function startEditMemberLabel(member: DraftMember) {
    setEditingMemberKey(member.key);
    setEditingMemberLabel(member.label);
  }

  function commitEditMemberLabel(memberKey: string) {
    const trimmed = editingMemberLabel.trim();
    if (!trimmed) {
      toast.warning("成员名称不能为空");
      return;
    }
    const duplicate = members.some(
      (m) => m.key !== memberKey && m.label.trim().toLowerCase() === trimmed.toLowerCase(),
    );
    if (duplicate) {
      toast.warning(`成员名称重复：${trimmed}`);
      return;
    }
    setMembers((prev) => prev.map((m) => (m.key === memberKey ? { ...m, label: trimmed } : m)));
    setEditingMemberKey(null);
    setEditingMemberLabel("");
  }

  async function handleSubmit() {
    if (!activeNode) return setError("没有在线节点");
    if (members.some(m => m.botId && bots.some(b => b.botId === m.botId && b.enabled === false))) {
      return setError("所选助手已停用，请取消勾选后再建组");
    }
    if (members.length < ROOM_MIN_MEMBERS || members.length > ROOM_MAX_MEMBERS) {
      return setError(`讨论组需配置 ${ROOM_MIN_MEMBERS}–${ROOM_MAX_MEMBERS} 名成员`);
    }
    const labels = new Set<string>();
    const payloadMembers: RoomMemberInput[] = [];
    for (let i = 0; i < members.length; i++) {
      const m = members[i];
      const lbl = m.label.trim();
      if (!lbl) return setError(`第 ${i + 1} 位成员名称不能为空`);
      if (labels.has(lbl.toLowerCase())) return setError(`成员名称重复：${lbl}`);
      labels.add(lbl.toLowerCase());
      if (!m.entryId.trim()) return setError(`请为「${lbl}」选择执行入口`);
      payloadMembers.push({
        memberId: `m${i + 1}`,
        label: lbl,
        entryId: m.entryId.trim(),
        ...(m.modelId.trim() ? { modelId: m.modelId.trim() } : {}),
        ...(m.effort?.trim() ? { effort: m.effort.trim() } : {}),
        ...(m.botId ? { botId: m.botId } : {}),
        enabled: true,
      });
    }
    const cleanTitle = title.trim() || `${payloadMembers.slice(0, 2).map((m) => m.label).join(" × ")} 讨论组`;
    setSubmitting(true);
    setError(undefined);
    try {
      const created = await createRoom(activeNode.config.nodeId, {
        title: cleanTitle,
        mode,
        ...(evalMode ? { evalMode: true } : {}),
        stewardEnabled,
        members: payloadMembers,
      });
      applyRoomSummaryUpsert(activeNode.config.nodeId, created);
      writePersisted(ROOMS_VIEW_MODE_KEY, created.mode);
      selectDiscussionRoom({ nodeId: activeNode.config.nodeId, roomId: created.roomId });
      toast.success(`已创建讨论组「${created.title}」`);
      onClose();
    } catch (e) {
      setError(errorLabel(e));
    } finally {
      setSubmitting(false);
    }
  }

  if (!open) return null;
  const win = isWindowsDesktop();
  const modalNode = (
    <div
      className={cn(
        "fixed z-50 flex items-center justify-center bg-background/75 p-4 syn-backdrop-in",
        win ? "inset-x-0 bottom-0 top-10" : "inset-0",
      )}
      onPointerDown={(e) => { backdropDown.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (!submitting && backdropDown.current && e.target === e.currentTarget) onClose(); }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="新建讨论组"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-[840px] max-w-[96vw] flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-2xl syn-modal-in"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border px-5 py-3.5">
          <div>
            <h2 className="text-sm font-semibold text-foreground">新建讨论组</h2>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              上方勾选现有助手，下方直接用三栏模型选择器加入（已内建预测锥保护，斜移选思考档位不误触邻行）
            </p>
          </div>
          <button type="button" aria-label="关闭" disabled={submitting} onClick={onClose} className="rounded-lg p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
            <X className="size-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-5 py-3 text-xs">
          <div className={cn("grid gap-2.5", onlineNodes.length > 1 ? "sm:grid-cols-[1fr_186px_156px]" : "sm:grid-cols-[1fr_196px]")}>
            <div className="space-y-1">
              <label htmlFor="room-title-input" className="block text-[11px] font-medium text-muted-foreground">讨论组名称</label>
              <input
                id="room-title-input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="留空自动生成：例如 总控助理 × 架构审查官 讨论组"
                className="h-8 w-full rounded-lg border border-border bg-secondary px-2.5 text-xs text-foreground outline-none focus:border-ring"
              />
            </div>
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-muted-foreground">默认模式</label>
              <Seg<RoomMode>
                value={mode}
                onChange={setMode}
                options={[{ v: "blind", l: "并行盲评" }, { v: "mention", l: "自由 @ 追问" }]}
                className="grid w-full grid-cols-2"
              />
            </div>
            {onlineNodes.length > 1 && (
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-muted-foreground">所在节点</label>
                <SelectMenu
                  ariaLabel="所在节点"
                  value={activeNode?.config.nodeId ?? ""}
                  onChange={(next) => {
                    setNodeId(next);
                    setMembers(buildInitialMembers(onlineNodes.find((n) => n.config.nodeId === next)));
                    setError(undefined);
                  }}
                  options={onlineNodes.map((n) => ({ value: n.config.nodeId, label: n.config.label }))}
                />
              </div>
            )}
          </div>

          <div
            data-testid="create-room-eval-mode-row"
            className="flex items-center justify-between gap-3 rounded-xl border border-border bg-sidebar/70 px-3 py-1.5"
          >
            <div className="min-w-0">
              <div className="text-[11.5px] font-medium text-foreground">考场/评测模式（跳过回写助手个人记忆）</div>
              <div className="text-[10.5px] text-muted-foreground">开启后仅在讨论组内保留记录，不把结论回写进助手个人长期记忆</div>
            </div>
            <Switch
              checked={evalMode}
              disabled={submitting}
              label="考场/评测模式（跳过回写助手个人记忆）"
              data-testid="create-room-eval-mode-switch"
              onCheckedChange={setEvalMode}
            />
          </div>

          <div
            data-testid="create-room-steward-row"
            className="flex items-center justify-between gap-3 rounded-xl border border-border bg-sidebar/70 px-3 py-1.5"
          >
            <div className="min-w-0">
              <div className="text-[11.5px] font-medium text-foreground">AI 大管家</div>
              <div className="text-[10.5px] text-muted-foreground">
                开启后作为群成员待命，仅手动 @AI大管家 或点击总结时上场，不会每轮自动插嘴
              </div>
            </div>
            <Switch
              checked={stewardEnabled}
              disabled={submitting}
              label="AI 大管家"
              data-testid="create-room-steward-switch"
              onCheckedChange={setStewardEnabled}
            />
          </div>

          {/* Selected Members Strip */}
          <div data-testid="create-room-selected-strip" className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border bg-sidebar px-3 py-2">
            <span className="text-[11px] font-semibold text-muted-foreground">
              已选成员（<span className="num">{members.length}</span>/{ROOM_MAX_MEMBERS}）：
            </span>
            {members.length === 0 ? (
              <span className="text-[11px] text-muted-foreground">请点选现有助手或用下方三栏模型选择器加入成员</span>
            ) : (
              members.map((m) => {
                const entryObj = entriesById.get(m.entryId);
                const isEditing = editingMemberKey === m.key;
                return (
                  <span key={m.key} data-testid={`selected-member-chip-${m.label}`} className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-2 py-1 text-[11.5px]">
                    <ThreadBrandIcon entryId={m.entryId} modelId={m.modelId || undefined} className="size-3.5 shrink-0" />
                    {isEditing ? (
                      <span className="inline-flex items-center gap-1">
                        <input
                          type="text"
                          autoFocus
                          data-testid={`draft-member-name-input-${m.key}`}
                          aria-label={`编辑成员 ${m.label} 名称`}
                          value={editingMemberLabel}
                          onChange={(e) => setEditingMemberLabel(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              commitEditMemberLabel(m.key);
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              e.stopPropagation();
                              setEditingMemberKey(null);
                              setEditingMemberLabel("");
                            }
                          }}
                          className="h-5 w-28 rounded border border-ring bg-background px-1.5 text-[11.5px] font-medium text-foreground outline-none"
                        />
                        <button
                          type="button"
                          aria-label="保存成员名称"
                          data-testid={`draft-member-name-save-${m.key}`}
                          onClick={() => commitEditMemberLabel(m.key)}
                          className="rounded p-0.5 text-ok hover:bg-ok/15"
                        >
                          <Check size={11} />
                        </button>
                      </span>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => startEditMemberLabel(m)}
                          title="点击修改成员显示名称"
                          className="font-medium text-foreground hover:underline"
                        >
                          {m.label}
                        </button>
                        <button
                          type="button"
                          aria-label={`编辑成员 ${m.label} 名称`}
                          data-testid={`edit-draft-member-${m.key}`}
                          onClick={() => startEditMemberLabel(m)}
                          className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          <Pencil size={10} />
                        </button>
                      </>
                    )}
                    <span className="text-[10.5px] text-muted-foreground">
                      {shortModelLabel(entryObj, m.modelId)} · {formatEffortLabel(roomModelEffort(entryObj, m.modelId, m.effort))}
                    </span>
                    <button
                      type="button"
                      aria-label={`移除成员 ${m.label}`}
                      onClick={() => {
                        if (editingMemberKey === m.key) {
                          setEditingMemberKey(null);
                          setEditingMemberLabel("");
                        }
                        setMembers((prev) => prev.filter((x) => x.key !== m.key));
                      }}
                      className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <X size={11} />
                    </button>
                  </span>
                );
              })
            )}
          </div>

          {/* Zone 1: Existing Assistants Grid */}
          <div className="space-y-1.5">
            <div className="text-[11.5px] font-semibold text-muted-foreground">
              ① 从现有助手勾选（保留原模型与思考程度）
            </div>
            {bots.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border bg-sidebar/60 px-3 py-2.5 text-[11px] text-muted-foreground">
                当前节点暂无现有助手，可直接在下方三栏模型选择器中加入成员。
              </div>
            ) : (
              <div data-testid="create-room-bots-grid" className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {bots.map((bot) => {
                  const picked = members.some((m) => m.botId === bot.botId);
                  const entryObj = entriesById.get(bot.entryId);
                  return (
                    <button
                      key={bot.botId}
                      type="button"
                      aria-pressed={picked}
                      disabled={bot.enabled === false && !picked}
                      data-testid={`pick-bot-${bot.botId}`}
                      onClick={() => handleToggleBot(bot.botId)}
                      className={cn(
                        "flex flex-col gap-1 rounded-xl border px-2.5 py-2 text-left transition-colors",
                        picked ? "border-ok bg-ok/10" : "border-border bg-sidebar hover:bg-accent/60",
                      )}
                    >
                      <div className="flex items-center gap-1.5">
                        <ThreadBrandIcon entryId={bot.entryId} modelId={bot.modelId} className="size-4 shrink-0" />
                        <span className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">{bot.name}</span>
                        <span className={cn("shrink-0", picked ? "text-ok" : "text-muted-foreground")}>
                          {bot.enabled === false && !picked ? "已停用" : picked ? <Check size={12} /> : <Plus size={12} />}
                        </span>
                      </div>
                      <div className="truncate text-[10.5px] text-muted-foreground">
                        {entryDisplayName(entryObj ?? { id: bot.entryId, label: bot.entryId })} · {shortModelLabel(entryObj, bot.modelId)} · {formatEffortLabel(roomModelEffort(entryObj, bot.modelId, bot.effort))}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Zone 2: Inline 3-Column Syn ModelPicker */}
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11.5px] font-semibold text-muted-foreground">
                ② 直接选模型加入（与新建对话 / 新建助手同款三栏选择器）
              </span>
              <span className="text-[10.5px] text-ok">● 预测锥保护已启用：悬停模型斜移至右侧思考列不串行</span>
            </div>
            <RoomInlineModelPicker entries={entries} open={open} disabled={submitting} onPickMember={handlePickFromModelPicker} />
          </div>

          {error && <div role="alert" className="rounded-lg bg-destructive/12 px-3 py-2 text-xs text-destructive">{error}</div>}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border bg-sidebar px-5 py-3">
          <span className="text-[11px] text-muted-foreground">至少 2 位成员；建群后可在右侧「群成员」面板随时调整发言开关与思考程度</span>
          <div className="flex shrink-0 items-center gap-2">
            <Btn variant="outline" disabled={submitting} onClick={onClose}>取消</Btn>
            <Btn variant="solid" loading={submitting} disabled={!activeNode} onClick={() => void handleSubmit()}>
              <Users size={13} />
              创建讨论组
            </Btn>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" && document.body ? createPortal(modalNode, document.body) : modalNode;
}
