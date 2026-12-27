import { useMemo, useState } from "react";
import { Megaphone, Pencil, Plus, RefreshCw, Save, Shield, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import type {
  PermissionGroup,
  PermissionsDomain,
  RuntimeAndAutomationDomain,
  SharedFactRecord,
} from "../../../shared/contracts/unifiedConfig";
import { errorLabel, governanceClient, useWorkbench } from "../../store/workbenchStore";
import { AlertBanner, Btn, Card, Switch, Tag } from "../../ui";

const ROLE_OPTIONS = [
  { value: "main", label: "主对话" },
  { value: "subagent", label: "子代理" },
  { value: "schedule", label: "定时任务" },
  { value: "room", label: "讨论组" },
] as const;

const ROLE_LABEL_MAP: Record<string, string> = {
  main: "主对话",
  subagent: "子代理",
  schedule: "定时任务",
  room: "讨论组",
  "*": "全部成员",
};

const FACT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function formatMemberLabel(
  raw: string,
  botNameById: ReadonlyMap<string, string>,
  projectNameById: ReadonlyMap<string, string>,
): string {
  const clean = raw.trim();
  if (!clean) return "";
  if (ROLE_LABEL_MAP[clean]) return ROLE_LABEL_MAP[clean]!;
  if (clean.startsWith("bot:")) {
    const id = clean.slice(4);
    return botNameById.get(id)
      ? `助手：${botNameById.get(id)}`
      : UUID_RE.test(id)
        ? "助手（已归档或未知）"
        : `助手：${id}`;
  }
  if (clean.startsWith("project:")) {
    const id = clean.slice(8);
    return projectNameById.get(id)
      ? `项目：${projectNameById.get(id)}`
      : UUID_RE.test(id)
        ? "项目（已归档或未知）"
        : `项目：${id}`;
  }
  if (botNameById.get(clean)) return `助手：${botNameById.get(clean)}`;
  if (projectNameById.get(clean)) return `项目：${projectNameById.get(clean)}`;
  return UUID_RE.test(clean) ? "已归档或未知成员" : clean;
}

function formatResourceLabel(raw: string): string {
  const clean = raw.trim();
  if (!clean) return "";
  if (clean === "*") return "全部资源";
  if (clean === "entry:*") return "全部模型入口";
  if (clean === "mcp:*") return "全部外部工具";
  if (clean === "syn-local:*") return "全部本机工具";
  if (clean.startsWith("entry:")) return `入口：${clean.slice(6)}`;
  if (clean.startsWith("account:")) return `账号：${clean.slice(8)}`;
  if (clean.startsWith("mcp:")) return `工具：${clean.slice(4)}`;
  return clean;
}

function splitTokens(raw: string): string[] {
  return [...new Set(raw.split(/[,，、\n]+/).map((s) => s.trim()).filter(Boolean))];
}

function slugifyId(name: string, prefix: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return slug && FACT_ID_RE.test(slug) ? slug : `${prefix}-${Date.now().toString(36).slice(-5)}`;
}

interface GroupDraft {
  id: string;
  name: string;
  roles: string[];
  botIds: string[];
  projectIds: string[];
  extraMembers: string;
  resourcesText: string;
  allowRead: boolean;
  allowWrite: boolean;
  allowAutomation: boolean;
  note: string;
}

function emptyGroupDraft(): GroupDraft {
  return {
    id: "",
    name: "",
    roles: ["subagent"],
    botIds: [],
    projectIds: [],
    extraMembers: "",
    resourcesText: "",
    allowRead: true,
    allowWrite: false,
    allowAutomation: false,
    note: "",
  };
}

function groupToDraft(g: PermissionGroup): GroupDraft {
  const knownRoles = new Set<string>(ROLE_OPTIONS.map((r) => r.value));
  const roles: string[] = [];
  const botIds: string[] = [];
  const projectIds: string[] = [];
  const extras: string[] = [];
  for (const m of g.members) {
    if (knownRoles.has(m)) roles.push(m);
    else if (m.startsWith("bot:")) botIds.push(m.slice(4));
    else if (m.startsWith("project:")) projectIds.push(m.slice(8));
    else extras.push(m);
  }
  return {
    id: g.id,
    name: g.name,
    roles,
    botIds,
    projectIds,
    extraMembers: extras.join("，"),
    resourcesText: g.resources.join("，"),
    allowRead: g.allowRead !== false,
    allowWrite: Boolean(g.allowWrite),
    allowAutomation: Boolean(g.allowAutomation),
    note: g.note ?? "",
  };
}

export function PermissionGroupsCard(props: {
  nodeId: string;
  currentRev: number;
  permissions: PermissionsDomain;
  canMutateShared: boolean;
  onChanged: () => void;
}) {
  const { nodeId, currentRev, permissions, canMutateShared, onChanged } = props;
  const nodeSnapshot = useWorkbench((s) => s.nodes[nodeId]?.snapshot);
  const availableBots = useMemo(
    () => (nodeSnapshot?.bots ?? []).filter((b) => !b.archived).map((b) => ({ id: b.botId, name: b.name })),
    [nodeSnapshot?.bots],
  );
  const availableProjects = useMemo(
    () => (nodeSnapshot?.projects ?? []).filter((p) => !p.archived && !p.isSystem).map((p) => ({ id: p.projectId, name: p.name })),
    [nodeSnapshot?.projects],
  );
  const botNameById = useMemo(() => new Map(availableBots.map((b) => [b.id, b.name])), [availableBots]);
  const projectNameById = useMemo(() => new Map(availableProjects.map((p) => [p.id, p.name])), [availableProjects]);

  const groups = permissions.groups ?? [];
  const [editing, setEditing] = useState<GroupDraft | null>(null);
  const [saving, setSaving] = useState(false);

  async function saveGroups(nextGroups: PermissionGroup[], summary: string) {
    setSaving(true);
    try {
      await governanceClient(nodeId).commitUnifiedConfig({
        baseRev: currentRev,
        domains: {
          permissions: {
            ...permissions,
            groups: nextGroups,
          },
        },
        summary,
      });
      toast.success(summary);
      setEditing(null);
      onChanged();
    } catch (err) {
      toast.error(`保存权限分组失败：${errorLabel(err)}`);
    } finally {
      setSaving(false);
    }
  }

  function handleSubmitDraft() {
    if (!editing) return;
    const name = editing.name.trim();
    if (!name) {
      toast.error("请填写分组名称");
      return;
    }
    const members = [
      ...new Set([
        ...editing.roles,
        ...editing.botIds.map((id) => `bot:${id}`),
        ...editing.projectIds.map((id) => `project:${id}`),
        ...splitTokens(editing.extraMembers),
      ]),
    ];
    const resources = splitTokens(editing.resourcesText);
    if (members.length === 0) {
      toast.error("请至少选择一个绑定成员");
      return;
    }
    if (resources.length === 0) {
      toast.error("请至少填写一项可用资源");
      return;
    }
    const id = editing.id.trim() || slugifyId(name, "group");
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
    void saveGroups(nextGroups, exists ? `已更新权限分组「${name}」` : `已新建权限分组「${name}」`);
  }

  function handleDeleteGroup(group: PermissionGroup) {
    const nextGroups = groups.filter((g) => g.id !== group.id);
    void saveGroups(nextGroups, `已删除权限分组「${group.name}」`);
  }

  return (
    <Card data-testid="unified-config-permission-groups" className="space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Shield className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <h3 className="text-xs font-semibold text-foreground">分组权限隔离</h3>
          <Tag>{groups.length} 个分组</Tag>
          <Tag className="bg-primary/10 text-primary">全设备共享</Tag>
        </div>
        {!editing && (
          <Btn
            size="xs"
            variant="outline"
            data-testid="unified-config-group-add-btn"
            disabled={!canMutateShared || saving}
            onClick={() => setEditing(emptyGroupDraft())}
          >
            <Plus className="size-3" />
            新建分组
          </Btn>
        )}
      </div>

      <p className="text-[11px] text-muted-foreground">
        按业务线或角色隔离可用入口、账号与外部工具。同一成员可属于多个分组，但必须在同一分组内同时满足「成员 + 资源 + 操作」才会放行，绝不跨组混拼；全局禁写规则始终优先。
      </p>

      {groups.length === 0 && !editing ? (
        <div className="rounded-lg border border-dashed border-border bg-background/40 px-3 py-2.5 text-xs text-muted-foreground">
          当前尚未设置权限分组，各角色按默认规则直接放行（仅只读讨论组与显式禁写项受限）。
        </div>
      ) : (
        <div className="divide-y divide-border/60 rounded-lg border border-border bg-background/40">
          {groups.map((g) => (
            <div key={g.id} data-testid={`unified-config-group-row-${g.id}`} className="flex flex-wrap items-start justify-between gap-2.5 p-3">
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs font-semibold text-foreground">{g.name}</span>
                  {g.allowRead !== false && <Tag className="bg-secondary text-foreground">可读/可用</Tag>}
                  {g.allowWrite ? (
                    <Tag className="bg-ok/12 text-ok">允许写入</Tag>
                  ) : (
                    <Tag className="bg-warn/12 text-warn">仅只读</Tag>
                  )}
                  {g.allowAutomation && <Tag className="bg-primary/12 text-primary">允许定时自动化</Tag>}
                </div>
                <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                  <span className="shrink-0 font-medium text-foreground/80">成员：</span>
                  {g.members.map((m) => (
                    <Tag key={m}>{formatMemberLabel(m, botNameById, projectNameById)}</Tag>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                  <span className="shrink-0 font-medium text-foreground/80">可用资源：</span>
                  {g.resources.map((r) => (
                    <Tag key={r}>{formatResourceLabel(r)}</Tag>
                  ))}
                </div>
                {g.note && <p className="break-words text-[11px] text-muted-foreground">说明：{g.note}</p>}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Btn size="xs" variant="outline" disabled={!canMutateShared || saving} onClick={() => setEditing(groupToDraft(g))}>
                  <Pencil className="size-3" />
                  编辑
                </Btn>
                <Btn size="xs" variant="danger" disabled={!canMutateShared || saving} onClick={() => handleDeleteGroup(g)}>
                  <Trash2 className="size-3" />
                  删除
                </Btn>
              </div>
            </div>
          ))}
        </div>
      )}

      {editing && (
        <div data-testid="unified-config-group-editor" className="space-y-3 rounded-lg border border-primary/35 bg-background/70 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">{editing.id ? "编辑权限分组" : "新建权限分组"}</span>
            <Btn size="xs" variant="ghost" disabled={saving} onClick={() => setEditing(null)}>
              <X className="size-3" />
              取消
            </Btn>
          </div>
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">分组名称</span>
              <input
                data-testid="unified-config-group-name-input"
                className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
                placeholder="例如：内容创作组、研发只读组"
                value={editing.name}
                onChange={(e) => setEditing((prev) => (prev ? { ...prev, name: e.target.value } : prev))}
              />
            </label>
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">备注说明（可选）</span>
              <input
                className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
                placeholder="说明该分组的用途边界"
                value={editing.note}
                onChange={(e) => setEditing((prev) => (prev ? { ...prev, note: e.target.value } : prev))}
              />
            </label>
          </div>
          <div className="space-y-1.5 text-[11px]">
            <span className="text-muted-foreground">绑定角色</span>
            <div className="flex flex-wrap gap-2">
              {ROLE_OPTIONS.map((role) => {
                const checked = editing.roles.includes(role.value);
                return (
                  <button
                    key={role.value}
                    type="button"
                    role="switch"
                    aria-checked={checked}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors ${
                      checked
                        ? "border-primary/50 bg-primary/10 text-foreground"
                        : "border-border bg-background text-muted-foreground hover:text-foreground"
                    }`}
                    onClick={() => {
                      const on = !checked;
                      setEditing((prev) =>
                        prev
                          ? {
                              ...prev,
                              roles: on ? [...new Set([...prev.roles, role.value])] : prev.roles.filter((r) => r !== role.value),
                            }
                          : prev,
                      );
                    }}
                  >
                    <span>{checked ? "✓" : "+"}</span>
                    <span>{role.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
          {availableBots.length > 0 && (
            <div className="space-y-1.5 text-[11px]">
              <span className="text-muted-foreground">绑定助手（按真实助手自动关联）</span>
              <div className="flex flex-wrap gap-1.5">
                {availableBots.map((bot) => {
                  const checked = editing.botIds.includes(bot.id);
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      role="switch"
                      aria-checked={checked}
                      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors ${
                        checked
                          ? "border-primary/50 bg-primary/10 text-foreground"
                          : "border-border bg-background text-muted-foreground hover:text-foreground"
                      }`}
                      onClick={() => {
                        const on = !checked;
                        setEditing((prev) =>
                          prev
                            ? { ...prev, botIds: on ? [...new Set([...prev.botIds, bot.id])] : prev.botIds.filter((id) => id !== bot.id) }
                            : prev,
                        );
                      }}
                    >
                      <span>{checked ? "✓" : "+"}</span>
                      <span>{bot.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {availableProjects.length > 0 && (
            <div className="space-y-1.5 text-[11px]">
              <span className="text-muted-foreground">绑定项目（按真实项目自动关联）</span>
              <div className="flex flex-wrap gap-1.5">
                {availableProjects.map((proj) => {
                  const checked = editing.projectIds.includes(proj.id);
                  return (
                    <button
                      key={proj.id}
                      type="button"
                      role="switch"
                      aria-checked={checked}
                      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors ${
                        checked
                          ? "border-primary/50 bg-primary/10 text-foreground"
                          : "border-border bg-background text-muted-foreground hover:text-foreground"
                      }`}
                      onClick={() => {
                        const on = !checked;
                        setEditing((prev) =>
                          prev
                            ? { ...prev, projectIds: on ? [...new Set([...prev.projectIds, proj.id])] : prev.projectIds.filter((id) => id !== proj.id) }
                            : prev,
                        );
                      }}
                    >
                      <span>{checked ? "✓" : "+"}</span>
                      <span>{proj.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">允许访问的入口与工具（逗号分隔）</span>
              <input
                data-testid="unified-config-group-resources-input"
                className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
                placeholder="例如：entry:agy，mcp:notion，syn-local:*"
                value={editing.resourcesText}
                onChange={(e) => setEditing((prev) => (prev ? { ...prev, resourcesText: e.target.value } : prev))}
              />
            </label>
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">其他成员标识（可选，逗号分隔）</span>
              <input
                className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
                placeholder="留空即可，或填 * 表示全部成员"
                value={editing.extraMembers}
                onChange={(e) => setEditing((prev) => (prev ? { ...prev, extraMembers: e.target.value } : prev))}
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-4 text-xs text-foreground">
            <div className="inline-flex items-center gap-2">
              <Switch
                checked={editing.allowRead}
                label="允许读取与查询"
                onCheckedChange={(on) => setEditing((prev) => (prev ? { ...prev, allowRead: on } : prev))}
              />
              <span>允许读取与查询</span>
            </div>
            <div className="inline-flex items-center gap-2">
              <Switch
                data-testid="unified-config-group-allow-write"
                checked={editing.allowWrite}
                label="允许写入操作"
                onCheckedChange={(on) => setEditing((prev) => (prev ? { ...prev, allowWrite: on } : prev))}
              />
              <span>允许写入操作</span>
            </div>
            <div className="inline-flex items-center gap-2">
              <Switch
                checked={editing.allowAutomation}
                label="允许后台定时自动化"
                onCheckedChange={(on) => setEditing((prev) => (prev ? { ...prev, allowAutomation: on } : prev))}
              />
              <span>允许后台定时自动化</span>
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <Btn size="xs" variant="solid" data-testid="unified-config-group-save-btn" loading={saving} disabled={!canMutateShared} onClick={handleSubmitDraft}>
              <Save className="size-3" />
              保存分组
            </Btn>
          </div>
        </div>
      )}
    </Card>
  );
}

interface SharedFactSyncView {
  dryRun: boolean;
  affectedProjects: number;
  updatedProjects: number;
  items: Array<{
    projectId: string;
    projectName: string;
    docRelPath: string;
    matchedFactIds: string[];
    changed: boolean;
    updated: boolean;
    residualStaleTerms: Array<{ factId: string; factName: string; terms: string[] }>;
  }>;
}

export function SharedFactsSyncCard(props: {
  nodeId: string;
  nodeOnline: boolean;
  currentRev: number;
  runtimeDomain: RuntimeAndAutomationDomain;
  canMutateShared: boolean;
  onChanged: () => void;
}) {
  const { nodeId, nodeOnline, currentRev, runtimeDomain, canMutateShared, onChanged } = props;
  const facts = runtimeDomain.sharedFacts ?? [];
  const [editingOriginalId, setEditingOriginalId] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [factId, setFactId] = useState("");
  const [factName, setFactName] = useState("");
  const [currentFact, setCurrentFact] = useState("");
  const [staleTermsText, setStaleTermsText] = useState("");
  const [source, setSource] = useState("本人拍板");
  const [saving, setSaving] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncView, setSyncView] = useState<SharedFactSyncView | null>(null);
  const [syncError, setSyncError] = useState("");

  function openNewFact() {
    setEditingOriginalId(null);
    setFactId("");
    setFactName("");
    setCurrentFact("");
    setStaleTermsText("");
    setSource("本人拍板");
    setFormOpen(true);
  }

  function openEditFact(f: SharedFactRecord) {
    setEditingOriginalId(f.id);
    setFactId(f.id);
    setFactName(f.name);
    setCurrentFact(f.currentFact);
    setStaleTermsText((f.staleTerms ?? []).join("，"));
    setSource(f.source);
    setFormOpen(true);
  }

  async function saveFacts(nextFacts: SharedFactRecord[], actionLabel: string) {
    setSaving(true);
    try {
      const res = (await governanceClient(nodeId).commitUnifiedConfig({
        baseRev: currentRev,
        domains: {
          "runtime-and-automation": {
            ...runtimeDomain,
            sharedFacts: nextFacts,
          },
        },
        summary: actionLabel,
      })) as { sharedFactsSync?: { ok?: boolean; updatedProjects?: number; error?: string } } | undefined;
      const syncStatus = res?.sharedFactsSync;
      if (syncStatus && syncStatus.ok === false) {
        toast.warning(`${actionLabel}，但自动同步部分项目失败，请点击「同步提醒至项目」重试`);
      } else if (syncStatus && syncStatus.ok === true) {
        toast.success(`${actionLabel}（已同步 ${syncStatus.updatedProjects ?? 0} 个受影响项目）`);
      } else {
        toast.success(actionLabel);
      }
      setFormOpen(false);
      setEditingOriginalId(null);
      onChanged();
    } catch (err) {
      toast.error(`保存公共设施事实失败：${errorLabel(err)}`);
    } finally {
      setSaving(false);
    }
  }

  function handleSaveFact() {
    const cleanName = factName.trim();
    const cleanFact = currentFact.trim();
    if (!cleanName || !cleanFact) {
      toast.error("请填写公共设施名称和最新一句话事实");
      return;
    }
    const rawId = factId.trim() || editingOriginalId || slugifyId(cleanName, "fact");
    if (!FACT_ID_RE.test(rawId)) {
      toast.error("依赖标识仅支持英文字母、数字、点、下划线或短横线（例如 colab-a100）");
      return;
    }
    const staleTerms = splitTokens(staleTermsText);
    const today = new Date().toISOString().slice(0, 10);
    const nextItem: SharedFactRecord = {
      id: rawId,
      name: cleanName,
      currentFact: cleanFact,
      ...(staleTerms.length > 0 ? { staleTerms } : {}),
      updatedAt: today,
      source: source.trim() || "本人拍板",
    };
    const matchKey = editingOriginalId ?? rawId;
    const exists = facts.some((f) => f.id === matchKey);
    const nextFacts = exists
      ? facts.map((f) => (f.id === matchKey ? nextItem : f))
      : [...facts, nextItem];
    void saveFacts(nextFacts, exists ? `已更新公共设施「${cleanName}」` : `已记录公共设施「${cleanName}」`);
  }

  async function handleRunSync(dryRun: boolean) {
    if (!nodeOnline) return;
    setSyncBusy(true);
    setSyncError("");
    try {
      const raw = await governanceClient(nodeId).syncSharedFacts({ dryRun });
      const items = Array.isArray(raw.items) ? (raw.items as SharedFactSyncView["items"]) : [];
      const view: SharedFactSyncView = {
        dryRun: raw.dryRun !== false,
        affectedProjects: typeof raw.affectedProjects === "number" ? raw.affectedProjects : items.length,
        updatedProjects: typeof raw.updatedProjects === "number" ? raw.updatedProjects : 0,
        items,
      };
      setSyncView(view);
      toast.success(
        dryRun
          ? `预览完成：匹配到 ${view.affectedProjects} 个依赖项目`
          : `同步完成：已更新 ${view.updatedProjects} 个项目的提醒区块`,
      );
    } catch (err) {
      const msg = errorLabel(err);
      setSyncError(msg);
      toast.error(`公共设施同步失败：${msg}`);
    } finally {
      setSyncBusy(false);
    }
  }

  return (
    <Card data-testid="unified-config-shared-facts" className="space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Megaphone className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <h3 className="text-xs font-semibold text-foreground">公共设施变更提醒同步</h3>
          <Tag>{facts.length} 条正本</Tag>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Btn size="xs" variant="outline" disabled={!nodeOnline || syncBusy} loading={syncBusy} onClick={() => void handleRunSync(true)}>
            <RefreshCw className="size-3" />
            预览受影响项目
          </Btn>
          <Btn size="xs" variant="solid" disabled={!nodeOnline || !canMutateShared || syncBusy} loading={syncBusy} onClick={() => void handleRunSync(false)}>
            同步提醒至项目
          </Btn>
          {!formOpen && (
            <Btn size="xs" variant="outline" disabled={!canMutateShared || saving} onClick={openNewFact}>
              <Plus className="size-3" />
              新增设施事实
            </Btn>
          )}
        </div>
      </div>

      <p className="text-[11px] text-muted-foreground">
        维护共用算力、代理或底层设施的最新一句话事实。保存或回滚时会自动同步至活跃依赖项目；项目只需在计划文档里写一行「依赖设施：标识」即可自动接收更新。
      </p>

      {facts.length === 0 && !formOpen ? (
        <div className="rounded-lg border border-dashed border-border bg-background/40 px-3 py-2.5 text-xs text-muted-foreground">
          暂未登记公共设施正本。需要跨项目同步变更（例如算力切换、服务迁移）时可点击右上角新增。
        </div>
      ) : (
        <div className="divide-y divide-border/60 rounded-lg border border-border bg-background/40">
          {facts.map((f) => (
            <div key={f.id} className="flex flex-wrap items-start justify-between gap-2.5 p-3">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs font-semibold text-foreground">{f.name}</span>
                  <Tag>依赖设施：{f.id}</Tag>
                  <span className="text-[11px] text-muted-foreground">更新：{f.updatedAt} · 来源：{f.source}</span>
                </div>
                <p className="break-words text-xs text-foreground/90">{f.currentFact}</p>
                {f.staleTerms && f.staleTerms.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                    <span>旧写法关键词：</span>
                    {f.staleTerms.map((t) => (
                      <Tag key={t} className="bg-warn/12 text-warn">{t}</Tag>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Btn size="xs" variant="outline" disabled={!canMutateShared || saving} onClick={() => openEditFact(f)}>
                  <Pencil className="size-3" />
                  编辑
                </Btn>
                <Btn
                  size="xs"
                  variant="danger"
                  disabled={!canMutateShared || saving}
                  onClick={() => void saveFacts(facts.filter((x) => x.id !== f.id), `已删除公共设施「${f.name}」`)}
                >
                  <Trash2 className="size-3" />
                  删除
                </Btn>
              </div>
            </div>
          ))}
        </div>
      )}

      {formOpen && (
        <div className="space-y-2.5 rounded-lg border border-primary/35 bg-background/70 p-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-foreground">{editingOriginalId ? "编辑公共设施事实" : "新增公共设施事实"}</span>
            <Btn size="xs" variant="ghost" onClick={() => { setFormOpen(false); setEditingOriginalId(null); }}><X className="size-3" />取消</Btn>
          </div>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
            <input className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground" placeholder="设施名称（如 Colab A100）" value={factName} onChange={(e) => setFactName(e.target.value)} />
            <input
              className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
              placeholder="英文依赖标识（如 colab-a100）"
              value={factId}
              disabled={editingOriginalId !== null}
              onChange={(e) => setFactId(e.target.value)}
            />
            <input className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground" placeholder="出处（如 本人拍板）" value={source} onChange={(e) => setSource(e.target.value)} />
          </div>
          <input className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground" placeholder="最新一句话事实（如 12月26日起已切换为 Tela，旧 ComfyUI 启动方式失效）" value={currentFact} onChange={(e) => setCurrentFact(e.target.value)} />
          <input className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground" placeholder="需留意的旧写法关键词（可选，逗号分隔，如 ComfyUI）" value={staleTermsText} onChange={(e) => setStaleTermsText(e.target.value)} />
          <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span>项目文档声明写法示例：依赖设施：{factId.trim() || "colab-a100"}</span>
            <Btn size="xs" variant="solid" loading={saving} disabled={!canMutateShared} onClick={handleSaveFact}><Save className="size-3" />保存正本</Btn>
          </div>
        </div>
      )}

      {syncError && <AlertBanner variant="error" showIcon>{syncError}</AlertBanner>}
      {syncView && (
        <div className="space-y-1.5 rounded-lg border border-border bg-background/50 p-2.5 text-[11px]">
          <div className="flex flex-wrap items-center gap-2">
            <Tag className={syncView.dryRun ? "bg-primary/12 text-primary" : "bg-ok/12 text-ok"}>
              {syncView.dryRun ? "预览结果（未修改文件）" : "同步已完成"}
            </Tag>
            <span className="text-muted-foreground">匹配 {syncView.affectedProjects} 个活跃依赖项目{!syncView.dryRun ? ` · 已更新 ${syncView.updatedProjects} 个` : ""}</span>
          </div>
          {syncView.items.length === 0 ? (
            <p className="text-muted-foreground">暂无需要更新的活跃依赖项目。</p>
          ) : (
            <div className="space-y-1">
              {syncView.items.map((item) => (
                <div key={`${item.projectId}-${item.docRelPath}`} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/60 px-2 py-1">
                  <span className="text-foreground">{item.projectName}（{item.docRelPath}）</span>
                  <div className="flex flex-wrap items-center gap-1">
                    <Tag className={item.changed ? "bg-primary/12 text-primary" : "bg-secondary text-muted-foreground"}>
                      {item.updated ? (item.matchedFactIds.length === 0 ? "已清理旧提醒" : "已写入最新提醒") : item.changed ? "待更新提醒" : "已是最新"}
                    </Tag>
                    {item.residualStaleTerms.length > 0 && (
                      <Tag className="bg-warn/12 text-warn">
                        正文残留旧词：{item.residualStaleTerms.flatMap((r) => r.terms).join("、")}
                      </Tag>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
