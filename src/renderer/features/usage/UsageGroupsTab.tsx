import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Pencil, Plus, Save, Shield, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import type { PermissionGroup, PermissionsDomain } from "../../../shared/contracts/unifiedConfig";
import { errorLabel, governanceClient, useNodeRead, useWorkbench } from "../../store/workbenchStore";
import { AlertBanner, Btn, Card, EmptyState, Switch, Tag, cn } from "../../ui";
import { entryDisplayName } from "../../widgets/ChatCore/ModelPicker";

const ROLE_OPTIONS = [
  { value: "main", label: "主对话" },
  { value: "subagent", label: "子代理" },
  { value: "schedule", label: "定时任务" },
  { value: "room", label: "讨论组" },
] as const;

const ROLE_LABELS: Record<string, string> = {
  main: "主对话",
  subagent: "子代理",
  schedule: "定时任务",
  room: "讨论组",
  "*": "全部成员",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function makeGroupId(name: string): string {
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28);
  return slug ? `${slug}-${Date.now().toString(36).slice(-4)}` : `group-${Date.now().toString(36).slice(-6)}`;
}

function toggleItem(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((x) => x !== value) : [...list, value];
}

interface GroupDraft {
  id: string;
  name: string;
  note: string;
  allMembers: boolean;
  hadAllMembers: boolean;
  roles: string[];
  allProjects: boolean;
  hadAllProjects: boolean;
  projectIds: string[];
  allBots: boolean;
  hadAllBots: boolean;
  botIds: string[];
  extraMembers: string[];
  entryIds: string[];
  allEntries: boolean;
  mcpIds: string[];
  allMcps: boolean;
  allResources: boolean;
  hadAllResources: boolean;
  extraResources: string[];
  allowRead: boolean;
  allowWrite: boolean;
  allowAutomation: boolean;
}

function emptyDraft(): GroupDraft {
  return {
    id: "",
    name: "",
    note: "",
    allMembers: false,
    hadAllMembers: false,
    roles: ["subagent"],
    allProjects: false,
    hadAllProjects: false,
    projectIds: [],
    allBots: false,
    hadAllBots: false,
    botIds: [],
    extraMembers: [],
    entryIds: [],
    allEntries: true,
    mcpIds: [],
    allMcps: false,
    allResources: false,
    hadAllResources: false,
    extraResources: [],
    allowRead: true,
    allowWrite: false,
    allowAutomation: false,
  };
}

function toDraft(g: PermissionGroup): GroupDraft {
  const knownRoles = new Set<string>(ROLE_OPTIONS.map((r) => r.value));
  const roles: string[] = [];
  const projectIds: string[] = [];
  const botIds: string[] = [];
  const extraMembers: string[] = [];
  let allMembers = false;
  let allProjects = false;
  let allBots = false;
  for (const rawM of g.members) {
    const m = rawM.trim();
    if (!m) continue;
    if (m === "*") allMembers = true;
    else if (m === "project:*") allProjects = true;
    else if (m === "bot:*") allBots = true;
    else if (knownRoles.has(m)) roles.push(m);
    else if (m.startsWith("project:")) projectIds.push(m.slice(8));
    else if (m.startsWith("bot:")) botIds.push(m.slice(4));
    else extraMembers.push(m);
  }
  const entryIds: string[] = [];
  const mcpIds: string[] = [];
  const extraResources: string[] = [];
  let allEntries = false;
  let allMcps = false;
  let allResources = false;
  for (const rawR of g.resources) {
    const r = rawR.trim();
    if (!r) continue;
    if (r === "*") allResources = true;
    else if (r === "entry:*") allEntries = true;
    else if (r === "mcp:*") allMcps = true;
    else if (r.startsWith("entry:")) entryIds.push(r.slice(6));
    else if (r.startsWith("mcp:")) mcpIds.push(r.slice(4));
    else extraResources.push(r);
  }
  return {
    id: g.id,
    name: g.name,
    note: g.note ?? "",
    allMembers,
    hadAllMembers: allMembers,
    roles,
    allProjects,
    hadAllProjects: allProjects,
    projectIds,
    allBots,
    hadAllBots: allBots,
    botIds,
    extraMembers,
    entryIds,
    allEntries,
    mcpIds,
    allMcps,
    allResources,
    hadAllResources: allResources,
    extraResources,
    allowRead: g.allowRead !== false,
    allowWrite: Boolean(g.allowWrite),
    allowAutomation: Boolean(g.allowAutomation),
  };
}

function PillToggle({ active, label, disabled, onClick }: { active: boolean; label: string; disabled?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={active}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors disabled:opacity-50",
        active
          ? "border-primary/50 bg-primary/12 font-medium text-foreground"
          : "border-border bg-background text-muted-foreground hover:bg-secondary/70 hover:text-foreground",
      )}
    >
      <span className="text-[11px]">{active ? "✓" : "+"}</span>
      <span className="max-w-[180px] truncate">{label}</span>
    </button>
  );
}

export function UsageGroupsTab({
  nodeId,
  nodeSwitcher,
  refreshKey = 0,
}: {
  nodeId: string;
  nodeSwitcher?: ReactNode;
  refreshKey?: number;
}) {
  const node = useWorkbench((s) => (nodeId ? s.nodes[nodeId] : undefined));
  const online = Boolean(node && node.status === "online");
  const snap = node?.snapshot;

  const [revTick, setRevTick] = useState(0);
  const [editing, setEditing] = useState<GroupDraft | null>(null);
  const [saving, setSaving] = useState(false);

  const configRead = useNodeRead(
    nodeId ? `${nodeId}:usage-groups` : "",
    refreshKey + revTick,
    useCallback(
      () => governanceClient(nodeId).getUnifiedConfig({ includeRevisions: false, includeGlobalRules: false }),
      [nodeId],
    ),
  );
  const mcpRead = useNodeRead(
    nodeId ? `${nodeId}:usage-groups-mcp` : "",
    refreshKey + revTick,
    useCallback((signal: AbortSignal) => governanceClient(nodeId).listMcpConnectionRecords(signal), [nodeId]),
  );

  useEffect(() => {
    setEditing(null);
  }, [nodeId]);

  const parsed = useMemo(() => {
    const raw = isRecord(configRead?.data) ? configRead.data : null;
    if (!raw) return null;
    const current = isRecord(raw.current) ? raw.current : null;
    const domains = isRecord(raw.domains) ? raw.domains : {};
    const perm = isRecord(domains.permissions) ? (domains.permissions as PermissionsDomain) : { allowWrite: {}, codeModeWriteExceptions: [], globalConfigWriteRoles: ["main"] as const, rolePolicies: {}, groups: [] };
    return {
      currentRev: typeof current?.currentRev === "number" ? current.currentRev : 0,
      permissions: {
        ...perm,
        groups: Array.isArray(perm.groups) ? perm.groups : [],
      } as PermissionsDomain,
      isPrimaryWriter: Boolean(raw.isPrimaryWriter),
      primaryWriterOnline: Boolean(raw.primaryWriterOnline),
    };
  }, [configRead?.data]);

  const projects = useMemo(
    () => (snap?.projects ?? []).filter((p) => !p.archived && !p.isSystem),
    [snap?.projects],
  );
  const bots = useMemo(
    () => (snap?.bots ?? []).filter((b) => !b.archived),
    [snap?.bots],
  );
  const entries = useMemo(
    () => (snap?.entries ?? []).filter((e) => e.installed && e.id !== "lenny" && !/^hermes(?:[:-]|$)/i.test(e.id)),
    [snap?.entries],
  );
  const mcps = useMemo(() => {
    const seen = new Set<string>();
    const out: { id: string; name: string }[] = [];
    for (const item of mcpRead?.data ?? []) {
      const id = item.id.trim();
      if (!id || seen.has(id.toLowerCase())) continue;
      seen.add(id.toLowerCase());
      out.push({ id, name: item.name?.trim() || id });
    }
    return out;
  }, [mcpRead?.data]);

  const projectNames = useMemo(() => new Map(projects.map((p) => [p.projectId, p.name])), [projects]);
  const botNames = useMemo(() => new Map(bots.map((b) => [b.botId, b.name])), [bots]);
  const entryNames = useMemo(() => new Map(entries.map((e) => [e.id, entryDisplayName(e)])), [entries]);
  const mcpNames = useMemo(() => new Map(mcps.map((m) => [m.id, m.name])), [mcps]);

  const formatMember = (raw: string) => {
    if (ROLE_LABELS[raw]) return ROLE_LABELS[raw];
    if (raw === "project:*") return "全部项目";
    if (raw === "bot:*") return "全部助手";
    if (raw.startsWith("project:")) return `项目：${projectNames.get(raw.slice(8)) ?? "已归档项目"}`;
    if (raw.startsWith("bot:")) return `助手：${botNames.get(raw.slice(4)) ?? "已归档助手"}`;
    if (UUID_RE.test(raw)) return "已归档成员";
    return raw;
  };

  const formatResource = (raw: string) => {
    if (raw === "*") return "全部能力";
    if (raw === "entry:*") return "全部模型渠道";
    if (raw === "mcp:*") return "全部外部工具";
    if (raw === "syn-local:*") return "本机基础工具";
    if (raw === "account:*") return "全部账号";
    if (raw.startsWith("entry:")) return `模型：${entryNames.get(raw.slice(6)) ?? raw.slice(6)}`;
    if (raw.startsWith("mcp:")) return `工具：${mcpNames.get(raw.slice(4)) ?? raw.slice(4)}`;
    if (raw.startsWith("account:")) return `账号：${raw.slice(8)}`;
    return raw;
  };

  const canSave = Boolean(online && parsed && (parsed.isPrimaryWriter || parsed.primaryWriterOnline));
  const groups = parsed?.permissions.groups ?? [];

  async function saveGroups(nextGroups: PermissionGroup[], summary: string) {
    if (!parsed) return;
    setSaving(true);
    try {
      await governanceClient(nodeId).commitUnifiedConfig({
        baseRev: parsed.currentRev,
        domains: {
          permissions: {
            ...parsed.permissions,
            groups: nextGroups,
          },
        },
        summary,
      });
      toast.success(summary);
      setEditing(null);
      setRevTick((v) => v + 1);
    } catch (err) {
      toast.error(`保存分组失败：${errorLabel(err)}`);
    } finally {
      setSaving(false);
    }
  }

  function handleSubmit() {
    if (!editing) return;
    const name = editing.name.trim();
    if (!name) {
      toast.error("请填写分组名称");
      return;
    }
    const members = Array.from(new Set([
      ...(editing.allMembers ? ["*"] : []),
      ...editing.roles,
      ...(editing.allProjects ? ["project:*"] : editing.projectIds.map((id) => `project:${id}`)),
      ...(editing.allBots ? ["bot:*"] : editing.botIds.map((id) => `bot:${id}`)),
      ...editing.extraMembers,
    ]));
    const resources = Array.from(new Set([
      ...(editing.allResources ? ["*"] : []),
      ...(editing.allEntries ? ["entry:*"] : editing.entryIds.map((id) => `entry:${id}`)),
      ...(editing.allMcps ? ["mcp:*"] : editing.mcpIds.map((id) => `mcp:${id}`)),
      ...editing.extraResources,
    ]));
    if (!members.length) {
      toast.error("请至少点选一个适用对象（角色、项目或助手）");
      return;
    }
    if (!resources.length) {
      toast.error("请至少点选一项可用模型或外部工具");
      return;
    }
    const id = editing.id || makeGroupId(name);
    const nextItem: PermissionGroup = {
      id,
      name,
      members,
      resources,
      allowRead: editing.allowRead,
      allowWrite: editing.allowWrite,
      allowAutomation: editing.allowAutomation,
      ...(editing.note.trim() ? { note: editing.note.trim() } : {}),
    };
    const exists = groups.some((g) => g.id === id);
    const nextGroups = exists ? groups.map((g) => (g.id === id ? nextItem : g)) : [...groups, nextItem];
    void saveGroups(nextGroups, exists ? `已更新分组「${name}」` : `已新建分组「${name}」`);
  }

  if (!nodeId || !online) {
    return (
      <div className="space-y-3" data-testid="usage-groups-tab">
        {nodeSwitcher}
        <EmptyState title="当前机器离线" hint="连上机器后，可按项目、助手与模型/工具范围管理权限分组。" />
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="usage-groups-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Shield size={15} className="text-muted-foreground" aria-hidden />
          <h2 className="text-[13.5px] font-semibold text-foreground">模型与工具分组</h2>
          <Tag>{groups.length} 个分组</Tag>
          <span className="text-xs text-muted-foreground">把项目、助手和可用模型/外部工具绑定成独立边界，点选即可生效。</span>
        </div>
        <div className="flex items-center gap-2">
          {nodeSwitcher}
          {!editing && (
            <Btn size="xs" variant="solid" data-testid="usage-group-add-btn" disabled={!canSave || saving} onClick={() => setEditing(emptyDraft())}>
              <Plus size={12} />新建分组
            </Btn>
          )}
        </div>
      </div>

      {configRead?.error && <AlertBanner variant="warning">读取分组失败：{configRead.error}</AlertBanner>}
      {parsed && !parsed.isPrimaryWriter && !parsed.primaryWriterOnline && (
        <AlertBanner variant="warning">当前主配置机器离线，请等待主机器在线后再修改共享分组。</AlertBanner>
      )}

      {editing && (
        <Card data-testid="usage-group-editor" className="space-y-4 border-primary/35 p-4">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-foreground">{editing.id ? "编辑分组" : "新建分组"}</h3>
            <Btn size="xs" variant="ghost" disabled={saving} onClick={() => setEditing(null)}>
              <X size={12} />取消
            </Btn>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-xs">
              <span className="font-medium text-foreground">分组名称</span>
              <input
                data-testid="usage-group-name-input"
                className="field"
                placeholder="例如：内容创作组、研发只读组"
                value={editing.name}
                onChange={(e) => setEditing((prev) => (prev ? { ...prev, name: e.target.value } : prev))}
              />
            </label>
            <label className="grid gap-1 text-xs">
              <span className="font-medium text-foreground">用途说明（可选）</span>
              <input
                className="field"
                placeholder="写一句人话说明，方便日后辨认"
                value={editing.note}
                onChange={(e) => setEditing((prev) => (prev ? { ...prev, note: e.target.value } : prev))}
              />
            </label>
          </div>

          <div className="space-y-2 border-t pt-3">
            <span className="block text-xs font-medium text-foreground">适用角色</span>
            <div className="flex flex-wrap gap-1.5">
              {(editing.allMembers || editing.hadAllMembers) && (
                <PillToggle active={editing.allMembers} label="全部成员" disabled={saving}
                  onClick={() => setEditing((p) => (p ? { ...p, allMembers: !p.allMembers } : p))} />
              )}
              {ROLE_OPTIONS.map((r) => (
                <PillToggle key={r.value} active={editing.roles.includes(r.value)} label={r.label} disabled={saving}
                  onClick={() => setEditing((p) => (p ? { ...p, roles: toggleItem(p.roles, r.value) } : p))} />
              ))}
            </div>
          </div>

          {(projects.length > 0 || editing.allProjects || editing.hadAllProjects || editing.projectIds.length > 0) && (
            <div className="space-y-2">
              <span className="block text-xs font-medium text-foreground">绑定项目</span>
              <div className="flex flex-wrap gap-1.5">
                <PillToggle active={editing.allProjects} label="全部项目" disabled={saving}
                  onClick={() => setEditing((p) => (p ? { ...p, allProjects: !p.allProjects } : p))} />
                {!editing.allProjects && projects.map((proj) => (
                  <PillToggle key={proj.projectId} active={editing.projectIds.includes(proj.projectId)} label={proj.name} disabled={saving}
                    onClick={() => setEditing((p) => (p ? { ...p, projectIds: toggleItem(p.projectIds, proj.projectId) } : p))} />
                ))}
                {!editing.allProjects && editing.projectIds.filter((id) => !projectNames.has(id)).map((id) => (
                  <PillToggle key={id} active label={formatMember(`project:${id}`)} disabled={saving}
                    onClick={() => setEditing((p) => (p ? { ...p, projectIds: toggleItem(p.projectIds, id) } : p))} />
                ))}
              </div>
            </div>
          )}

          {(bots.length > 0 || editing.allBots || editing.hadAllBots || editing.botIds.length > 0) && (
            <div className="space-y-2">
              <span className="block text-xs font-medium text-foreground">绑定助手</span>
              <div className="flex flex-wrap gap-1.5">
                <PillToggle active={editing.allBots} label="全部助手" disabled={saving}
                  onClick={() => setEditing((p) => (p ? { ...p, allBots: !p.allBots } : p))} />
                {!editing.allBots && bots.map((bot) => (
                  <PillToggle key={bot.botId} active={editing.botIds.includes(bot.botId)} label={bot.name} disabled={saving}
                    onClick={() => setEditing((p) => (p ? { ...p, botIds: toggleItem(p.botIds, bot.botId) } : p))} />
                ))}
                {!editing.allBots && editing.botIds.filter((id) => !botNames.has(id)).map((id) => (
                  <PillToggle key={id} active label={formatMember(`bot:${id}`)} disabled={saving}
                    onClick={() => setEditing((p) => (p ? { ...p, botIds: toggleItem(p.botIds, id) } : p))} />
                ))}
              </div>
            </div>
          )}

          {editing.extraMembers.length > 0 && (
            <div className="space-y-2">
              <span className="block text-xs font-medium text-foreground">其他适用对象</span>
              <div className="flex flex-wrap gap-1.5">
                {editing.extraMembers.map((m) => (
                  <PillToggle key={m} active label={formatMember(m)} disabled={saving}
                    onClick={() => setEditing((p) => (p ? { ...p, extraMembers: toggleItem(p.extraMembers, m) } : p))} />
                ))}
              </div>
            </div>
          )}

          {(editing.allResources || editing.hadAllResources) && (
            <div className="space-y-2 border-t pt-3">
              <span className="block text-xs font-medium text-foreground">全量能力通配</span>
              <div className="flex flex-wrap gap-1.5">
                <PillToggle active={editing.allResources} label="全部能力" disabled={saving}
                  onClick={() => setEditing((p) => (p ? { ...p, allResources: !p.allResources } : p))} />
              </div>
            </div>
          )}

          <div className="space-y-2 border-t pt-3">
            <span className="block text-xs font-medium text-foreground">可用模型渠道</span>
            <div className="flex flex-wrap gap-1.5">
              <PillToggle active={editing.allEntries} label="全部模型渠道" disabled={saving}
                onClick={() => setEditing((p) => (p ? { ...p, allEntries: !p.allEntries } : p))} />
              {!editing.allEntries && entries.map((e) => (
                <PillToggle key={e.id} active={editing.entryIds.includes(e.id)} label={entryDisplayName(e)} disabled={saving}
                  onClick={() => setEditing((p) => (p ? { ...p, entryIds: toggleItem(p.entryIds, e.id) } : p))} />
              ))}
              {!editing.allEntries && editing.entryIds.filter((id) => !entryNames.has(id)).map((id) => (
                <PillToggle key={id} active label={formatResource(`entry:${id}`)} disabled={saving}
                  onClick={() => setEditing((p) => (p ? { ...p, entryIds: toggleItem(p.entryIds, id) } : p))} />
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <span className="block text-xs font-medium text-foreground">可用外部工具与本机工具</span>
            <div className="flex flex-wrap gap-1.5">
              <PillToggle active={editing.allMcps} label="全部外部工具" disabled={saving}
                onClick={() => setEditing((p) => (p ? { ...p, allMcps: !p.allMcps } : p))} />
              <PillToggle
                active={editing.extraResources.includes("syn-local:*")}
                label="本机基础工具"
                disabled={saving}
                onClick={() =>
                  setEditing((p) => (p ? { ...p, extraResources: toggleItem(p.extraResources, "syn-local:*") } : p))
                }
              />
              {!editing.allMcps && mcps.map((m) => (
                <PillToggle key={m.id} active={editing.mcpIds.includes(m.id)} label={m.name} disabled={saving}
                  onClick={() => setEditing((p) => (p ? { ...p, mcpIds: toggleItem(p.mcpIds, m.id) } : p))} />
              ))}
              {!editing.allMcps && editing.mcpIds.filter((id) => !mcpNames.has(id)).map((id) => (
                <PillToggle key={id} active label={formatResource(`mcp:${id}`)} disabled={saving}
                  onClick={() => setEditing((p) => (p ? { ...p, mcpIds: toggleItem(p.mcpIds, id) } : p))} />
              ))}
              {editing.extraResources.filter((r) => r !== "syn-local:*").map((r) => (
                <PillToggle key={r} active label={formatResource(r)} disabled={saving}
                  onClick={() => setEditing((p) => (p ? { ...p, extraResources: toggleItem(p.extraResources, r) } : p))} />
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-5 border-t pt-3 text-xs">
            <div className="flex items-center gap-2">
              <Switch label="允许读取与查询" checked={editing.allowRead} disabled={saving}
                onCheckedChange={(v) => setEditing((p) => (p ? { ...p, allowRead: v } : p))} />
              <span>允许读取与查询</span>
            </div>
            <div className="flex items-center gap-2">
              <Switch label="允许写入操作" checked={editing.allowWrite} disabled={saving}
                onCheckedChange={(v) => setEditing((p) => (p ? { ...p, allowWrite: v } : p))} />
              <span>允许写入操作</span>
            </div>
            <div className="flex items-center gap-2">
              <Switch label="允许定时任务运行" checked={editing.allowAutomation} disabled={saving}
                onCheckedChange={(v) => setEditing((p) => (p ? { ...p, allowAutomation: v } : p))} />
              <span>允许定时任务运行</span>
            </div>
          </div>

          <div className="flex justify-end gap-2">
            <Btn size="xs" variant="solid" data-testid="usage-group-save-btn" loading={saving} disabled={!canSave} onClick={handleSubmit}>
              <Save size={12} />保存分组
            </Btn>
          </div>
        </Card>
      )}

      {!configRead?.data && !configRead?.error ? (
        <p className="text-xs text-muted-foreground">正在读取分组配置…</p>
      ) : groups.length === 0 && !editing ? (
        <Card>
          <EmptyState
            icon={<Shield size={22} />}
            title="还没有设置分组"
            hint="未分组时，各项目与助手按默认规则使用模型和工具；需要隔离工作区或只读限制时可新建分组。"
            action={
              <Btn size="xs" variant="solid" disabled={!canSave} onClick={() => setEditing(emptyDraft())}>
                <Plus size={12} />新建分组
              </Btn>
            }
          />
        </Card>
      ) : (
        <div className="space-y-2.5">
          {groups.map((g) => (
            <Card key={g.id} data-testid={`usage-group-row-${g.id}`} className="flex flex-wrap items-start justify-between gap-3 p-3.5">
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[13px] font-semibold text-foreground">{g.name}</span>
                  {g.allowRead !== false && <Tag>可读</Tag>}
                  <Tag className={g.allowWrite ? "bg-ok/12 text-ok" : "bg-warn/12 text-warn"}>
                    {g.allowWrite ? "可写入" : "仅只读"}
                  </Tag>
                  {g.allowAutomation && <Tag className="bg-primary/12 text-primary">允许定时</Tag>}
                </div>
                <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                  <span className="font-medium text-foreground/80">适用对象：</span>
                  {g.members.map((m) => <Tag key={m}>{formatMember(m)}</Tag>)}
                </div>
                <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                  <span className="font-medium text-foreground/80">可用范围：</span>
                  {g.resources.map((r) => <Tag key={r}>{formatResource(r)}</Tag>)}
                </div>
                {g.note && <p className="text-[11px] text-muted-foreground">{g.note}</p>}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Btn size="xs" variant="outline" disabled={!canSave || saving} onClick={() => setEditing(toDraft(g))}>
                  <Pencil size={12} />编辑
                </Btn>
                <Btn size="xs" variant="danger" disabled={!canSave || saving}
                  onClick={() => void saveGroups(groups.filter((x) => x.id !== g.id), `已删除分组「${g.name}」`)}>
                  <Trash2 size={12} />删除
                </Btn>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
