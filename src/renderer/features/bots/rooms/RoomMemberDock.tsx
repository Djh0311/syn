import { useEffect, useMemo, useState } from "react";
import { Check, ChevronDown, ChevronRight, Pencil, Plus, Sparkles, Trash2, UserPlus, X } from "lucide-react";
import { toast } from "sonner";
import { isExpertSubagentBot } from "../../../../shared/contracts/botLifecycle";
import { ROOM_MAX_MEMBERS, ROOM_MIN_MEMBERS, type RoomMember } from "../../../../shared/contracts/rooms";
import { OfficialAccountList } from "../../../../shared/contracts/officialAccounts";
import { isClaudeTeamProvider } from "../../../../shared/gatewayProviderPolicy";
import { LENNY_SOURCES } from "../../../../shared/gatewayVaultProtocol";
import type { AcpEntryDescriptor, BotRecord, QuotaAccount, QuotaSource } from "../../../../shared/protocol";
import { groupVisibleModelFamilies } from "../../../store/apiKeyModelGrouping";
import { publishNodeQuota, useQuotaStore } from "../../../store/quotaStore";
import { invokeCapability, loadGatewayQuotas } from "../../../store/workbenchStore";
import { ThreadBrandIcon } from "../../../widgets/BrandIcons";
import { entryDisplayName, groupEntryModelFamilies } from "../../../widgets/ChatCore/ModelPicker";
import { isPureLaborModelBlocked, useProjectSensitivity } from "../../../widgets/ChatCore/ModelPickerLennyToggles";
import { Btn, Modal, SelectMenu, Switch, Tag, cn } from "../../../ui";
import { DEFAULT_EFFORT_OPTIONS, roomModelEffort, formatEffortLabel, shortModelLabel } from "./RoomGroupAvatar";
import { RoomInlineModelPicker } from "./RoomInlineModelPicker";

const LENNY_SOURCE_SET = new Set<string>(LENNY_SOURCES);
const PER_SEAT_POOL_ENTRIES = new Set(["agy", "antigravity", "codex", "cursor", "devin", "devin-cli", "factory", "lenny", "omp"]);

function maskSeatAccount(raw?: string | null): string {
  const clean = raw?.trim();
  if (!clean) return "跟随网关自动选号";
  const at = clean.indexOf("@");
  if (at > 0) {
    const local = clean.slice(0, at);
    const domain = clean.slice(at);
    return local.length <= 2 ? `${local[0]}***${domain}` : `${local.slice(0, 2)}***${local.slice(-1)}${domain}`;
  }
  return clean.length > 16 ? `${clean.slice(0, 4)}***${clean.slice(-3)}` : clean;
}

function accountQuotaText(acc: QuotaAccount): string {
  const pct = acc.servablePct ?? acc.primaryRemainingPct ?? acc.bottleneckPct;
  if (pct != null && Number.isFinite(pct)) return `${Math.max(0, Math.min(100, Math.round(pct)))}%`;
  if (acc.state === "exhausted") return "已用尽";
  if (acc.state === "needsLogin") return "需重登";
  if (acc.state === "cooldown") return "冷却中";
  if (acc.state === "off") return "已停用";
  return acc.available ? "可用" : "不可用";
}

function sourceMatchesEntry(source: QuotaSource, entryId: string): boolean {
  const norm = entryId.trim().toLowerCase();
  const id = source.id.toLowerCase();
  const brand = (source.canonicalBrandId ?? "").toLowerCase();
  if (norm === "agy" || norm === "antigravity") return id === "agy" || id === "antigravity" || brand === "agy";
  if (norm === "codex") return id === "codex" || brand === "codex";
  if (norm === "cursor") return id === "cursor" || brand === "cursor";
  if (norm === "devin" || norm === "devin-cli") return id === "devin" || brand === "devin";
  if (norm === "factory") return id === "factory" || brand === "factory";
  if (norm === "lenny") return source.kind === "lenny" || LENNY_SOURCE_SET.has(id);
  return id === norm || brand === norm;
}

function nextMemberId(members: readonly RoomMember[]): string {
  let maxNum = members.length;
  for (const m of members) {
    const match = /^m(\d+)$/.exec(m.memberId);
    if (match) maxNum = Math.max(maxNum, Number(match[1]));
  }
  let candidate = `m${maxNum + 1}`;
  let step = 1;
  while (members.some((m) => m.memberId === candidate)) {
    candidate = `m${maxNum + 1 + step}`;
    step += 1;
  }
  return candidate;
}

function uniqueMemberLabel(base: string, members: readonly RoomMember[]): string {
  const clean = base.trim() || "新成员";
  let candidate = clean;
  let idx = 2;
  while (members.some((m) => m.label.trim().toLowerCase() === candidate.toLowerCase())) {
    candidate = `${clean}-${idx++}`;
  }
  return candidate;
}

interface RoomMemberDockProps {
  nodeId?: string;
  open: boolean;
  embedded?: boolean;
  members: readonly RoomMember[];
  entries: readonly AcpEntryDescriptor[];
  bots?: readonly BotRecord[];
  evalMode?: boolean;
  stewardEnabled?: boolean;
  stewardMemberId?: string | null;
  targetProjectId?: string | null;
  expandedMemberId: string | null;
  hasActiveStreams: boolean;
  hasPendingDraft: boolean;
  archived: boolean;
  onClose: () => void;
  onToggleExpand: (memberId: string) => void;
  onUpdateMembers: (nextMembers: RoomMember[]) => void | boolean | Promise<unknown>;
  onSwitchMemberAccount?: (memberId: string, account: string | null) => void;
  onToggleEvalMode?: (evalMode: boolean) => void;
  onToggleStewardEnabled?: (enabled: boolean) => void;
  onChangeStewardMember?: (memberId: string | null) => void;
  onMentionSteward?: () => void;
}

export function RoomMemberDock({
  nodeId = "",
  open,
  embedded = false,
  members,
  entries,
  bots = [],
  evalMode = false,
  stewardEnabled = false,
  stewardMemberId = null,
  targetProjectId = null,
  expandedMemberId,
  hasActiveStreams,
  hasPendingDraft,
  archived,
  onClose,
  onToggleExpand,
  onUpdateMembers,
  onSwitchMemberAccount,
  onToggleEvalMode,
  onToggleStewardEnabled,
  onChangeStewardMember,
  onMentionSteward,
}: RoomMemberDockProps) {
  const projectSensitivity = useProjectSensitivity(targetProjectId);
  const [editingMemberId, setEditingMemberId] = useState<string | null>(null);
  const [editingLabel, setEditingLabel] = useState("");
  const [stewardExpanded, setStewardExpanded] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [pickerModalOpen, setPickerModalOpen] = useState(false);
  const [newEntryId, setNewEntryId] = useState("");
  const [newModelId, setNewModelId] = useState("");
  const [newEffort, setNewEffort] = useState<string | undefined>(undefined);
  const [newLabel, setNewLabel] = useState("");
  const [newRoleHint, setNewRoleHint] = useState("");
  const [removingMemberId, setRemovingMemberId] = useState<string | null>(null);
  const [ompAccounts, setOmpAccounts] = useState<Array<{ id: string; label: string; detail: string; selectable: boolean }>>([]);

  const nodeQuota = useQuotaStore((s) => s.byNode[nodeId]?.quota);

  const selectableEntries = useMemo(
    () => entries.filter((e) => e.installed && e.automationAllowed !== false),
    [entries],
  );
  const entryById = useMemo(() => new Map(entries.map((e) => [e.id, e])), [entries]);
  const isFull = members.length >= ROOM_MAX_MEMBERS;
  const stewardHostMember = useMemo(() => {
    return (
      (stewardMemberId ? members.find((m) => m.memberId === stewardMemberId) : undefined) ??
      members.find((m) => m.enabled !== false) ??
      members[0]
    );
  }, [members, stewardMemberId]);
  const stewardHostEntry = stewardHostMember ? entryById.get(stewardHostMember.entryId) : undefined;
  const stewardHostEffort = stewardHostMember
    ? roomModelEffort(stewardHostEntry, stewardHostMember.modelId, stewardHostMember.effort)
    : undefined;

  const expandedMember = members.find((m) => m.memberId === expandedMemberId);
  useEffect(() => {
    if (!open || !expandedMember || !nodeId) return;
    const norm = expandedMember.entryId.trim().toLowerCase();
    if (isClaudeTeamProvider(norm) || norm === "opencode") return;
    if (norm === "omp") {
      let alive = true;
      void invokeCapability(nodeId, "official_accounts", { entryId: "omp" })
        .then(({ result }) => {
          if (!alive) return;
          const parsed = OfficialAccountList.safeParse(result);
          if (parsed.success) setOmpAccounts(parsed.data.items);
        })
        .catch(() => {});
      return () => { alive = false; };
    }
    if (!nodeQuota) {
      void loadGatewayQuotas(nodeId)
        .then((q) => publishNodeQuota(nodeId, "dock", q))
        .catch(() => {});
    }
  }, [open, expandedMember?.memberId, expandedMember?.entryId, nodeId, nodeQuota]);

  function pickFirstAllowedModel(entry?: AcpEntryDescriptor): string {
    if (!entry) return "";
    const isAllowed = (modelId?: string | null): boolean => {
      if (!modelId) return false;
      const raw = entry.models.find((mod) => mod.modelId === modelId);
      return !isPureLaborModelBlocked(raw ?? { modelId }, projectSensitivity.sensitive);
    };
    if (entry.defaultModelId && isAllowed(entry.defaultModelId)) {
      return entry.defaultModelId;
    }
    for (const fam of groupEntryModelFamilies(entry)) {
      for (const variant of fam.variants) {
        if (isAllowed(variant.modelId)) return variant.modelId;
      }
    }
    for (const mod of entry.models) {
      if (isAllowed(mod.modelId)) return mod.modelId;
    }
    return "";
  }

  useEffect(() => {
    if (!addOpen) return;
    const fallbackEntry = selectableEntries[0];
    if (!fallbackEntry) return;
    if (!newEntryId || !selectableEntries.some((e) => e.id === newEntryId)) {
      const model = pickFirstAllowedModel(fallbackEntry);
      setNewEntryId(fallbackEntry.id);
      setNewModelId(model);
      setNewEffort(roomModelEffort(fallbackEntry, model, undefined) ?? undefined);
    }
  }, [addOpen, selectableEntries, newEntryId, projectSensitivity.sensitive]);

  const availableBots = useMemo(() => {
    const usedBotIds = new Set(members.map((m) => m.botId).filter(Boolean));
    return bots.filter((b) => b.enabled !== false && !isExpertSubagentBot(b) && !usedBotIds.has(b.botId));
  }, [bots, members]);

  function isBotBlockedBySensitivity(bot: BotRecord): boolean {
    if (!projectSensitivity.sensitive) return false;
    const botEntry = entryById.get(bot.entryId);
    const effectiveModelId = bot.modelId?.trim() || botEntry?.defaultModelId?.trim() || "";
    if (!effectiveModelId) return false;
    const rawModel = botEntry?.models.find((mod) => mod.modelId === effectiveModelId);
    return isPureLaborModelBlocked(rawModel ?? { modelId: effectiveModelId }, true);
  }

  function patchMember(memberId: string, updater: (m: RoomMember) => RoomMember) {
    onUpdateMembers(members.map((m) => (m.memberId === memberId ? updater(m) : m)));
  }

  function startRename(member: RoomMember) {
    setEditingMemberId(member.memberId);
    setEditingLabel(member.label);
  }

  function cancelRename() {
    setEditingMemberId(null);
    setEditingLabel("");
  }

  function saveRename(member: RoomMember) {
    const trimmed = editingLabel.trim();
    if (!trimmed) {
      toast.warning("成员名称不能为空");
      return;
    }
    const duplicate = members.some(
      (other) => other.memberId !== member.memberId && other.label.trim().toLowerCase() === trimmed.toLowerCase(),
    );
    if (duplicate) {
      toast.warning(`成员名称重复：${trimmed}`);
      return;
    }
    if (trimmed !== member.label) {
      patchMember(member.memberId, (prev) => ({ ...prev, label: trimmed }));
    }
    cancelRename();
  }

  function appendMember(input: Omit<RoomMember, "memberId">) {
    if (members.length >= ROOM_MAX_MEMBERS) {
      toast.warning(`已满 ${ROOM_MAX_MEMBERS} 席`);
      return;
    }
    const next: RoomMember = {
      ...input,
      memberId: nextMemberId(members),
      label: uniqueMemberLabel(input.label, members),
      enabled: true,
    };
    onUpdateMembers([...members, next]);
    setAddOpen(false);
    setNewLabel("");
    setNewRoleHint("");
    toast.success(`已添加成员「${next.label}」`);
  }

  function handleAddBot(bot: BotRecord) {
    if (isBotBlockedBySensitivity(bot)) {
      toast.warning(projectSensitivity.reason ?? "敏感项目已禁用外部高危纯苦力模型");
      return;
    }
    appendMember({
      label: bot.name,
      entryId: bot.entryId,
      ...(bot.modelId ? { modelId: bot.modelId } : {}),
      ...(bot.effort ? { effort: bot.effort } : {}),
      botId: bot.botId,
    });
  }

  function handleAddCustom() {
    if (!newEntryId) {
      toast.warning("请先选择执行入口");
      return;
    }
    const entryObj = entryById.get(newEntryId);
    const trimmedModelId = newModelId.trim();
    if (trimmedModelId) {
      const rawModel = entryObj?.models.find((mod) => mod.modelId === trimmedModelId);
      if (isPureLaborModelBlocked(rawModel ?? { modelId: trimmedModelId }, projectSensitivity.sensitive)) {
        toast.warning(projectSensitivity.reason ?? "敏感项目已禁用外部高危纯苦力模型");
        return;
      }
    }
    const defaultLabel = `${entryDisplayName(entryObj ?? { id: newEntryId, label: newEntryId })} · ${shortModelLabel(entryObj, newModelId)}`;
    appendMember({
      label: newLabel.trim() || defaultLabel,
      entryId: newEntryId,
      ...(trimmedModelId ? { modelId: trimmedModelId } : {}),
      ...(newEffort?.trim() ? { effort: newEffort.trim() } : {}),
      ...(newRoleHint.trim() ? { roleHint: newRoleHint.trim() } : {}),
    });
  }

  const newEntryObj = entryById.get(newEntryId);
  const newFamilies = newEntryObj
    ? [...groupVisibleModelFamilies(groupEntryModelFamilies(newEntryObj), { byEntry: false }).values()].flat()
    : [];
  const newSelectedFamily = newFamilies.find((f) => f.variants.some((v) => v.modelId === newModelId));
  const newEffortChoices = (() => {
    if (newSelectedFamily && newSelectedFamily.variants.length > 1) {
      const list = newSelectedFamily.variants.map((v) => v.effort?.id).filter((id): id is string => Boolean(id));
      if (list.length > 0) return Array.from(new Set(list));
    }
    const raw = newEntryObj?.models.find((m) => m.modelId === newModelId);
    if (raw?.efforts?.length) return Array.from(new Set(raw.efforts));
    return [...DEFAULT_EFFORT_OPTIONS];
  })();

  function renderAccountControl(m: RoomMember) {
    const norm = m.entryId.trim().toLowerCase();
    if (isClaudeTeamProvider(norm)) return null;
    if (norm === "opencode") {
      return (
        <div
          data-testid={`seat-account-hint-${m.memberId}`}
          className="rounded-md border border-border/70 bg-secondary/60 px-2 py-1 text-[10.5px] text-muted-foreground"
        >
          OpenCode 仅支持整机切号
        </div>
      );
    }
    const supportsPool =
      PER_SEAT_POOL_ENTRIES.has(norm) ||
      Boolean(nodeQuota?.sources.some((src) => sourceMatchesEntry(src, m.entryId)));
    if (!supportsPool && !m.accountOverride && !m.lastAccount) return null;

    const options: Array<{ value: string; label: string; description?: string; disabled?: boolean }> = [
      { value: "__auto__", label: "跟随网关自动选号" },
    ];
    if (norm === "omp") {
      for (const item of ompAccounts) {
        options.push({ value: item.id, label: item.label, description: item.detail, disabled: !item.selectable });
      }
    } else {
      const matchedSources = (nodeQuota?.sources ?? []).filter((src) => sourceMatchesEntry(src, m.entryId));
      for (const src of matchedSources) {
        for (const acc of src.accounts) {
          options.push({
            value: acc.id,
            label: maskSeatAccount(acc.label || acc.id),
            description: accountQuotaText(acc),
            disabled: acc.state === "off" || acc.state === "needsLogin",
          });
        }
      }
    }
    if (m.accountOverride && !options.some((o) => o.value === m.accountOverride)) {
      options.push({ value: m.accountOverride, label: maskSeatAccount(m.accountOverride) });
    }

    const currentBadge = m.accountOverride
      ? `固定 ${maskSeatAccount(m.accountOverride)}`
      : m.lastAccount
        ? `最近 ${maskSeatAccount(m.lastAccount)}`
        : "自动路由";

    return (
      <div data-testid={`seat-account-control-${m.memberId}`} className="space-y-1">
        <div className="flex items-center justify-between gap-1 text-[10.5px]">
          <span className="text-muted-foreground">独立账号</span>
          <span data-testid={`seat-account-badge-${m.memberId}`}>
            <Tag className="max-w-[160px] truncate text-[10px]">{currentBadge}</Tag>
          </span>
        </div>
        <SelectMenu
          ariaLabel={`${m.label} 独立账号`}
          disabled={archived || !onSwitchMemberAccount}
          size="sm"
          variant="ghost"
          className="w-full rounded-md border border-border bg-secondary text-[11px] text-foreground"
          value={m.accountOverride ?? "__auto__"}
          options={options}
          onChange={(val) => onSwitchMemberAccount?.(m.memberId, val === "__auto__" ? null : val)}
        />
      </div>
    );
  }

  return (
    <aside
      data-testid="room-member-dock"
      data-dock-mode={embedded ? "embedded" : "standalone"}
      aria-hidden={!open}
      className={cn(
        embedded
          ? open
            ? "flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background/85 ring-1 ring-border/80 shadow-[0_1px_4px_rgba(0,0,0,0.03)] dark:bg-card dark:shadow-none"
            : "hidden"
          : cn(
              "flex min-h-0 shrink-0 flex-col overflow-hidden bg-sidebar transition-[width] duration-150",
              open ? "w-[288px] border-l border-border" : "w-0 border-l-0",
            ),
      )}
    >
      <div className={cn("flex shrink-0 items-center justify-between border-b border-border", embedded ? "h-9 bg-secondary/45 px-3" : "h-[52px] px-3.5")}>
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-semibold text-foreground">
            群成员（{members.length}/{ROOM_MAX_MEMBERS}）
          </span>
          {hasPendingDraft && hasActiveStreams && (
            <span className="shrink-0 rounded bg-warn/15 px-1.5 py-0.5 text-[10px] text-warn">待同步</span>
          )}
        </div>
        <button
          type="button"
          aria-label="关闭群成员面板"
          onClick={onClose}
          className="grid size-7 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X size={14} />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3">
        <p className="px-0.5 text-[11px] leading-relaxed text-muted-foreground">
          点击成员调整模型、思考程度与独立账号，右侧开关控制本轮是否发言。
        </p>

        <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2">
          <div className="min-w-0">
            <div className="text-[11.5px] font-medium text-foreground">考场模式 · 不写记忆</div>
            <div className="text-[10px] text-muted-foreground">跳过回写助手个人长期记忆</div>
          </div>
          <Switch
            checked={evalMode}
            disabled={archived || !onToggleEvalMode}
            label="考场模式 · 不写记忆"
            data-testid="dock-eval-mode-switch"
            onCheckedChange={(next) => onToggleEvalMode?.(next)}
          />
        </div>

        {hasActiveStreams && (
          <div className="rounded-lg border border-border bg-card/70 px-2.5 py-1.5 text-[10.5px] text-muted-foreground">
            当前轮正在输出，配置调整将在本轮结算后自动落盘。
          </div>
        )}

        <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          {stewardEnabled && (
            <div data-testid="dock-member-steward" className="bg-ok/[0.04] px-3 py-2.5">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={archived || !onMentionSteward}
                  data-testid="dock-member-steward-mention"
                  title="点击在输入框插入 @AI大管家"
                  onClick={() => onMentionSteward?.()}
                  className="flex min-w-0 flex-1 items-center gap-2.5 text-left transition-opacity hover:opacity-90 disabled:cursor-default"
                >
                  <span className="grid size-7 shrink-0 place-items-center rounded-lg border border-ok/35 bg-ok/10 text-ok">
                    <Sparkles size={14} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <span className="truncate">AI 大管家</span>
                      <Tag className="shrink-0 bg-ok/12 text-[10px] text-ok">待命</Tag>
                    </div>
                    <div className="mt-0.5 truncate text-[10.5px] text-muted-foreground">
                      手动 @ 才上场
                      {stewardHostMember
                        ? ` · ${shortModelLabel(stewardHostEntry, stewardHostMember.modelId)} · ${formatEffortLabel(stewardHostEffort)}`
                        : ""}
                    </div>
                  </div>
                </button>
                <button
                  type="button"
                  aria-expanded={stewardExpanded}
                  aria-label="配置 AI 大管家总结模型"
                  data-testid="dock-steward-config-btn"
                  title="查看或切换总结模型"
                  onClick={() => setStewardExpanded((v) => !v)}
                  className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  {stewardExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                </button>
              </div>

              {stewardExpanded && (
                <div
                  data-testid="dock-steward-editor"
                  className="mt-2.5 space-y-1.5 border-t border-dashed border-border pt-2.5"
                >
                  <div className="flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground">
                    <span>总结模型绑定</span>
                    {stewardHostMember && (
                      <span className="truncate text-foreground/80">
                        {entryDisplayName(stewardHostEntry ?? { id: stewardHostMember.entryId, label: stewardHostMember.entryId })}
                        {" · "}
                        {shortModelLabel(stewardHostEntry, stewardHostMember.modelId)}
                        {" · "}
                        {formatEffortLabel(stewardHostEffort)}
                      </span>
                    )}
                  </div>
                  <SelectMenu
                    ariaLabel="AI 大管家总结模型绑定"
                    disabled={archived || !onChangeStewardMember}
                    size="sm"
                    variant="ghost"
                    className="w-full rounded-md border border-border bg-secondary text-[11px] text-foreground"
                    value={stewardMemberId ?? "__auto__"}
                    options={[
                      {
                        value: "__auto__",
                        label: `自动跟随首位成员${members.find((m) => m.enabled !== false) ? `（${members.find((m) => m.enabled !== false)!.label}）` : ""}`,
                      },
                      ...members.map((m) => {
                        const eObj = entryById.get(m.entryId);
                        const ef = roomModelEffort(eObj, m.modelId, m.effort);
                        return {
                          value: m.memberId,
                          label: m.label,
                          description: `${shortModelLabel(eObj, m.modelId)} · ${formatEffortLabel(ef)}`,
                        };
                      }),
                    ]}
                    onChange={(val) => onChangeStewardMember?.(val === "__auto__" ? null : val)}
                  />
                </div>
              )}
            </div>
          )}
          {members.map((m) => {
            const isEnabled = m.enabled !== false;
            const isExpanded = expandedMemberId === m.memberId;
            const entryObj = entryById.get(m.entryId);
            const entryOptions = selectableEntries.some((e) => e.id === m.entryId)
              ? selectableEntries
              : entryObj
                ? [entryObj, ...selectableEntries]
                : [{ id: m.entryId, label: m.entryId } as AcpEntryDescriptor, ...selectableEntries];
            const families = entryObj
              ? [...groupVisibleModelFamilies(groupEntryModelFamilies(entryObj), { byEntry: false }).values()].flat()
              : [];
            const selectedFamily = families.find((f) => f.variants.some((v) => v.modelId === m.modelId));
            const rawModel = entryObj?.models.find((mod) => mod.modelId === m.modelId);
            const effort = roomModelEffort(entryObj, m.modelId, m.effort);
            const effortChoices = (() => {
              const base = (() => {
                if (selectedFamily && selectedFamily.variants.length > 1) {
                  const list = selectedFamily.variants.map((v) => v.effort?.id).filter((id): id is string => Boolean(id));
                  if (list.length > 0) return Array.from(new Set(list));
                }
                if (rawModel?.efforts?.length) return Array.from(new Set(rawModel.efforts));
                return [...DEFAULT_EFFORT_OPTIONS];
              })();
              return effort && !base.includes(effort) ? [...base, effort] : base;
            })();

            const entryTitle = entryDisplayName(entryObj ?? { id: m.entryId, label: m.entryId });
            const modelTitle = shortModelLabel(entryObj, m.modelId);

            return (
              <div
                key={m.memberId}
                data-testid={`dock-member-${m.memberId}`}
                className={cn("px-3 py-2.5 transition-opacity", !isEnabled && "opacity-55")}
              >
                <div className="flex items-center gap-2">
                  {editingMemberId === m.memberId ? (
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span className="grid size-7 shrink-0 place-items-center rounded-lg border border-border bg-secondary">
                        <ThreadBrandIcon entryId={m.entryId} modelId={m.modelId} className="size-4" />
                      </span>
                      <input
                        type="text"
                        autoFocus
                        data-testid={`rename-member-input-${m.memberId}`}
                        aria-label={`重命名 ${m.label}`}
                        value={editingLabel}
                        onChange={(e) => setEditingLabel(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            saveRename(m);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            cancelRename();
                          }
                        }}
                        className="h-7 min-w-0 flex-1 rounded-md border border-ring bg-background px-2 text-xs font-semibold text-foreground outline-none"
                      />
                      <button
                        type="button"
                        data-testid={`rename-member-save-${m.memberId}`}
                        aria-label="保存成员名称"
                        onClick={() => saveRename(m)}
                        className="grid size-6 shrink-0 place-items-center rounded-md text-ok hover:bg-ok/15"
                      >
                        <Check size={13} />
                      </button>
                      <button
                        type="button"
                        aria-label="取消重命名"
                        onClick={cancelRename}
                        className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        <X size={13} />
                      </button>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        onClick={() => onToggleExpand(m.memberId)}
                        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                      >
                        <span className="grid size-7 shrink-0 place-items-center rounded-lg border border-border bg-secondary">
                          <ThreadBrandIcon entryId={m.entryId} modelId={m.modelId} className="size-4" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1 text-xs font-semibold text-foreground">
                            <span className="truncate">{m.label}</span>
                            {isExpanded ? (
                              <ChevronDown size={12} className="shrink-0 text-muted-foreground" />
                            ) : (
                              <ChevronRight size={12} className="shrink-0 text-muted-foreground" />
                            )}
                          </div>
                          <div className="mt-0.5 truncate text-[10.5px] text-muted-foreground">
                            {entryTitle} · {modelTitle} · {formatEffortLabel(effort)}
                          </div>
                        </div>
                      </button>
                      {!archived && (
                        <button
                          type="button"
                          data-testid={`rename-member-btn-${m.memberId}`}
                          aria-label={`重命名 ${m.label}`}
                          title={`修改「${m.label}」名称`}
                          onClick={(e) => {
                            e.stopPropagation();
                            startRename(m);
                          }}
                          className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          <Pencil size={11} />
                        </button>
                      )}
                    </>
                  )}
                  <Switch
                    on={isEnabled}
                    disabled={archived}
                    label={`${m.label} 本轮发言开关`}
                    onChange={(nextEnabled) =>
                      patchMember(m.memberId, (prev) => ({ ...prev, enabled: nextEnabled }))
                    }
                  />
                </div>

                {isExpanded && (
                  <div
                    data-testid={`dock-editor-${m.memberId}`}
                    className="mt-2.5 space-y-2 border-t border-dashed border-border pt-2.5"
                  >
                    <div className="grid grid-cols-[92px_minmax(0,1fr)] gap-1.5">
                      <SelectMenu
                        ariaLabel={`${m.label} 入口`}
                        disabled={archived}
                        size="sm"
                        variant="ghost"
                        className="w-full rounded-md border border-border bg-secondary text-[11px] text-foreground"
                        value={m.entryId}
                        options={entryOptions.map((opt) => ({
                          value: opt.id,
                          label: entryDisplayName(opt),
                        }))}
                        onChange={(nextEntryId) => {
                          const nextEntry = entryById.get(nextEntryId);
                          const nextFamilies = nextEntry ? groupEntryModelFamilies(nextEntry) : [];
                          const firstModel = pickFirstAllowedModel(nextEntry);
                          const firstRaw = nextEntry?.models.find((mod) => mod.modelId === firstModel);
                          const nextEffort =
                            firstRaw?.variantEffort ??
                            firstRaw?.defaultEffort ??
                            nextFamilies.flatMap((f) => f.variants).find((v) => v.modelId === firstModel)?.effort?.id ??
                            m.effort;
                          patchMember(m.memberId, (prev) => ({
                            ...prev,
                            entryId: nextEntryId,
                            modelId: firstModel || undefined,
                            ...(nextEffort ? { effort: nextEffort } : {}),
                          }));
                        }}
                      />

                      <SelectMenu
                        ariaLabel={`${m.label} 模型`}
                        disabled={archived}
                        size="sm"
                        variant="ghost"
                        searchable={families.length > 6}
                        className="w-full rounded-md border border-border bg-secondary text-[11px] text-foreground"
                        menuClassName={
                          projectSensitivity.sensitive
                            ? "[&_[role=option][aria-disabled=true]]:line-through [&_[role=option][aria-disabled=true]]:cursor-not-allowed [&_[role=option][aria-disabled=true]]:text-muted-foreground [&_[role=option][aria-disabled=true]]:opacity-60"
                            : undefined
                        }
                        value={m.modelId ?? ""}
                        options={[
                          ...(!families.length && m.modelId
                            ? [{ value: m.modelId, label: shortModelLabel(entryObj, m.modelId) }]
                            : []),
                          ...(!families.length && !m.modelId ? [{ value: "", label: "默认模型" }] : []),
                          ...families.map((fam) => {
                            const primaryId = fam.variants[0]?.modelId ?? "";
                            const activeVariant = fam.variants.find((v) => v.modelId === m.modelId);
                            const blocked = projectSensitivity.sensitive && fam.variants.some((v) => {
                              const raw = entryObj?.models.find((mod) => mod.modelId === v.modelId);
                              return isPureLaborModelBlocked(raw ?? { modelId: v.modelId }, true);
                            });
                            return {
                              value: activeVariant?.modelId ?? primaryId,
                              label: fam.baseName,
                              disabled: blocked,
                              ...(blocked
                                ? {
                                    description: projectSensitivity.reason ?? "敏感项目禁用外部高危纯苦力模型",
                                    badge: (
                                      <span
                                        data-sensitive-disabled="true"
                                        className="shrink-0 rounded bg-secondary px-1 py-px text-[10px] text-muted-foreground line-through"
                                      >
                                        敏感禁用
                                      </span>
                                    ),
                                  }
                                : {}),
                            };
                          }),
                          ...(m.modelId &&
                          families.length > 0 &&
                          !families.some((f) => f.variants.some((v) => v.modelId === m.modelId))
                            ? [{ value: m.modelId, label: shortModelLabel(entryObj, m.modelId) }]
                            : []),
                        ]}
                        onChange={(nextModelId) => {
                          const nextRawModel = entryObj?.models.find((mod) => mod.modelId === nextModelId);
                          if (isPureLaborModelBlocked(nextRawModel ?? { modelId: nextModelId }, projectSensitivity.sensitive)) return;
                          const nextFamily = families.find((f) =>
                            f.variants.some((v) => v.modelId === nextModelId),
                          );
                          const nextRaw = entryObj?.models.find((mod) => mod.modelId === nextModelId);
                          const validEfforts = nextFamily?.variants
                            .map((v) => v.effort?.id)
                            .filter((id): id is string => Boolean(id));
                          const nextEffort =
                            validEfforts && validEfforts.length > 0
                              ? effort && validEfforts.includes(effort)
                                ? effort
                                : nextRaw?.defaultEffort ?? validEfforts[0]
                              : nextRaw?.defaultEffort ?? m.effort;
                          const variant = nextFamily?.variants.find((v) => v.effort?.id === nextEffort);
                          patchMember(m.memberId, (prev) => ({
                            ...prev,
                            modelId: variant?.modelId || nextModelId || undefined,
                            ...(nextEffort ? { effort: nextEffort } : {}),
                          }));
                        }}
                      />
                    </div>

                    <div className="flex items-center gap-1.5">
                      <span className="shrink-0 text-[10.5px] text-muted-foreground">思考</span>
                      <div className="flex min-w-0 flex-1 flex-wrap gap-1">
                        {effortChoices.map((ef) => {
                          const active = (effort ?? "default") === ef;
                          return (
                            <button
                              key={ef}
                              type="button"
                              disabled={archived}
                              aria-pressed={active}
                              onClick={() => {
                                const matchedVariant = selectedFamily?.variants.find((v) => v.effort?.id === ef);
                                patchMember(m.memberId, (prev) => ({
                                  ...prev,
                                  effort: ef,
                                  ...(matchedVariant ? { modelId: matchedVariant.modelId } : {}),
                                }));
                              }}
                              className={cn(
                                "rounded-md border px-2 py-0.5 text-[10.5px] transition-colors",
                                active
                                  ? "border-transparent bg-primary font-semibold text-primary-foreground"
                                  : "border-border bg-secondary text-muted-foreground hover:text-foreground",
                              )}
                            >
                              {formatEffortLabel(ef)}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {renderAccountControl(m)}

                    {!archived && (
                      <div className="flex items-center justify-end border-t border-dashed border-border/70 pt-2">
                        <Btn
                          size="xs"
                          variant="ghost"
                          data-testid={`remove-member-btn-${m.memberId}`}
                          disabled={members.length <= ROOM_MIN_MEMBERS || removingMemberId === m.memberId}
                          title={
                            members.length <= ROOM_MIN_MEMBERS
                              ? `讨论组至少保留 ${ROOM_MIN_MEMBERS} 名成员`
                              : `将「${m.label}」移出讨论组`
                          }
                          onClick={async () => {
                            if (members.length <= ROOM_MIN_MEMBERS) {
                              toast.warning(`讨论组至少需要 ${ROOM_MIN_MEMBERS} 名成员`);
                              return;
                            }
                            const nextMembers = members.filter((x) => x.memberId !== m.memberId);
                            if (hasActiveStreams) {
                              onUpdateMembers(nextMembers);
                              if (expandedMemberId === m.memberId) onToggleExpand(m.memberId);
                              return;
                            }
                            setRemovingMemberId(m.memberId);
                            try {
                              const result = await onUpdateMembers(nextMembers);
                              if (result === false) return;
                              if (expandedMemberId === m.memberId) onToggleExpand(m.memberId);
                              toast.success(`已将「${m.label}」移出讨论组`);
                            } catch (err) {
                              // Caller handles error toast when wired to store; log for diagnostics without faking success.
                              console.warn("[RoomMemberDock] remove member failed:", err);
                            } finally {
                              setRemovingMemberId((cur) => (cur === m.memberId ? null : cur));
                            }
                          }}
                          className="text-destructive hover:bg-destructive/10 hover:text-destructive disabled:text-muted-foreground"
                        >
                          <Trash2 size={11} />
                          移出讨论组
                        </Btn>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {!archived && (
          <div className="space-y-2">
            {isFull ? (
              <div data-testid="dock-members-full" className="rounded-xl border border-dashed border-border bg-card/60 px-3 py-2 text-center text-[11px] text-muted-foreground">
                已满 {ROOM_MAX_MEMBERS} 席
              </div>
            ) : !addOpen ? (
              <Btn
                size="sm"
                variant="outline"
                data-testid="dock-add-member-btn"
                onClick={() => setAddOpen(true)}
                className="w-full justify-center"
              >
                <Plus size={12} />
                添加成员
              </Btn>
            ) : (
              <div data-testid="dock-add-member-panel" className="space-y-2.5 rounded-xl border border-border bg-card p-3">
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1 text-[11.5px] font-semibold text-foreground">
                    <UserPlus size={12} />添加群成员（{members.length}/{ROOM_MAX_MEMBERS}）
                  </span>
                  <button
                    type="button"
                    aria-label="收起添加成员"
                    onClick={() => setAddOpen(false)}
                    className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <X size={12} />
                  </button>
                </div>

                {availableBots.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[10.5px] font-medium text-muted-foreground">从现有助手一键加入</div>
                    <div className="flex flex-wrap gap-1.5">
                      {availableBots.map((bot) => {
                        const blocked = isBotBlockedBySensitivity(bot);
                        return (
                          <button
                            key={bot.botId}
                            type="button"
                            disabled={blocked}
                            aria-disabled={blocked ? "true" : undefined}
                            data-sensitive-disabled={blocked ? "true" : undefined}
                            title={blocked ? (projectSensitivity.reason ?? "敏感项目已禁用外部高危纯苦力模型") : undefined}
                            data-testid={`dock-pick-bot-${bot.botId}`}
                            onClick={() => handleAddBot(bot)}
                            className={cn(
                              "inline-flex max-w-full items-center gap-1 rounded-lg border border-border bg-secondary px-2 py-1 text-[11px]",
                              blocked
                                ? "cursor-not-allowed text-muted-foreground opacity-60 line-through"
                                : "text-foreground hover:bg-accent",
                            )}
                          >
                            <ThreadBrandIcon entryId={bot.entryId} modelId={bot.modelId} className="size-3 shrink-0" />
                            <span className="truncate">{bot.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="space-y-1.5 border-t border-dashed border-border pt-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[10.5px] font-medium text-muted-foreground">自定义入口与模型</span>
                    <button
                      type="button"
                      onClick={() => setPickerModalOpen(true)}
                      className="text-[10.5px] text-primary hover:underline"
                    >
                      三栏选模型
                    </button>
                  </div>

                  <div className="grid grid-cols-[92px_minmax(0,1fr)] gap-1.5">
                    <SelectMenu
                      ariaLabel="新成员入口"
                      size="sm"
                      variant="ghost"
                      className="w-full rounded-md border border-border bg-secondary text-[11px]"
                      value={newEntryId}
                        options={selectableEntries.map((e) => ({ value: e.id, label: entryDisplayName(e) }))}
                      onChange={(nextId) => {
                        const nextE = entryById.get(nextId);
                        const firstModel = pickFirstAllowedModel(nextE);
                        setNewEntryId(nextId);
                        setNewModelId(firstModel);
                        setNewEffort(roomModelEffort(nextE, firstModel, undefined) ?? undefined);
                      }}
                    />
                    <SelectMenu
                      ariaLabel="新成员模型"
                      size="sm"
                      variant="ghost"
                      searchable={newFamilies.length > 6}
                      className="w-full rounded-md border border-border bg-secondary text-[11px]"
                      menuClassName={
                        projectSensitivity.sensitive
                          ? "[&_[role=option][aria-disabled=true]]:line-through [&_[role=option][aria-disabled=true]]:cursor-not-allowed [&_[role=option][aria-disabled=true]]:text-muted-foreground [&_[role=option][aria-disabled=true]]:opacity-60"
                          : undefined
                      }
                      value={newModelId}
                      options={[
                        ...(!newFamilies.length ? [{ value: newModelId || "", label: newModelId ? shortModelLabel(newEntryObj, newModelId) : "默认模型" }] : []),
                        ...newFamilies.map((fam) => {
                          const activeVar = fam.variants.find((v) => v.modelId === newModelId);
                          const blocked = projectSensitivity.sensitive && fam.variants.some((v) => {
                            const raw = newEntryObj?.models.find((mod) => mod.modelId === v.modelId);
                            return isPureLaborModelBlocked(raw ?? { modelId: v.modelId }, true);
                          });
                          return {
                            value: activeVar?.modelId ?? fam.variants[0]?.modelId ?? "",
                            label: fam.baseName,
                            disabled: blocked,
                            ...(blocked
                              ? {
                                  description: projectSensitivity.reason ?? "敏感项目禁用外部高危纯苦力模型",
                                  badge: (
                                    <span
                                      data-sensitive-disabled="true"
                                      className="shrink-0 rounded bg-secondary px-1 py-px text-[10px] text-muted-foreground line-through"
                                    >
                                      敏感禁用
                                    </span>
                                  ),
                                }
                              : {}),
                          };
                        }),
                      ]}
                      onChange={(nextModel) => {
                        const nextRaw = newEntryObj?.models.find((mod) => mod.modelId === nextModel);
                        if (isPureLaborModelBlocked(nextRaw ?? { modelId: nextModel }, projectSensitivity.sensitive)) return;
                        setNewModelId(nextModel);
                        setNewEffort(roomModelEffort(newEntryObj, nextModel, newEffort) ?? undefined);
                      }}
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-1">
                    {newEffortChoices.map((ef) => {
                      const active = (newEffort ?? "default") === ef;
                      return (
                        <button
                          key={ef}
                          type="button"
                          onClick={() => {
                            const matched = newSelectedFamily?.variants.find((v) => v.effort?.id === ef);
                            setNewEffort(ef);
                            if (matched) setNewModelId(matched.modelId);
                          }}
                          className={cn(
                            "rounded-md border px-2 py-0.5 text-[10.5px]",
                            active
                              ? "border-transparent bg-primary font-semibold text-primary-foreground"
                              : "border-border bg-secondary text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {formatEffortLabel(ef)}
                        </button>
                      );
                    })}
                  </div>

                  <input
                    type="text"
                    value={newLabel}
                    onChange={(e) => setNewLabel(e.target.value)}
                    placeholder="成员名称（留空自动生成）"
                    data-testid="dock-add-member-label"
                    className="h-7 w-full rounded-md border border-border bg-secondary px-2 text-[11px] text-foreground outline-none focus:border-ring"
                  />
                  <input
                    type="text"
                    value={newRoleHint}
                    onChange={(e) => setNewRoleHint(e.target.value)}
                    placeholder="角色侧重点（可选，如：专盯安全边界）"
                    data-testid="dock-add-member-role"
                    className="h-7 w-full rounded-md border border-border bg-secondary px-2 text-[11px] text-foreground outline-none focus:border-ring"
                  />
                  <div className="flex justify-end gap-1.5 pt-1">
                    <Btn size="xs" variant="ghost" onClick={() => setAddOpen(false)}>取消</Btn>
                    <Btn size="xs" variant="solid" data-testid="dock-add-member-confirm-btn" onClick={handleAddCustom}>
                      加入席位
                    </Btn>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <Modal wide open={pickerModalOpen} onClose={() => setPickerModalOpen(false)} title="选择新成员模型">
        <RoomInlineModelPicker
          entries={entries}
          projectId={targetProjectId}
          open={pickerModalOpen}
          onPickMember={(pick) => {
            const entryObj = entryById.get(pick.entryId);
            const base = `${entryDisplayName(entryObj ?? { id: pick.entryId, label: pick.entryId })} · ${pick.displayName || shortModelLabel(entryObj, pick.modelId)}`;
            appendMember({
              label: base,
              entryId: pick.entryId,
              ...(pick.modelId ? { modelId: pick.modelId } : {}),
              ...(pick.effort ? { effort: pick.effort } : {}),
            });
            setPickerModalOpen(false);
          }}
        />
      </Modal>
    </aside>
  );
}
