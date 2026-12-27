import { useCallback, useEffect, useMemo, useState } from "react";
import { FileText, GitBranch, History, Link2, Plus, RefreshCw, RotateCcw, Save, Send, ShieldCheck, Terminal, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  UNIFIED_CONFIG_DOMAIN_NAMES,
  type UnifiedConfigCurrent, type UnifiedConfigDomainName, type UnifiedConfigDomains,
  type UnifiedConfigLocal, type UnifiedConfigRevisionMeta,
} from "../../../shared/contracts/unifiedConfig";
import { KB_DIRECT_WRITE_PROTECTED_DOCS } from "../../../shared/protocol";
import { errorLabel, governanceClient, useWorkbench, type NodeView } from "../../store/workbenchStore";
import { AlertBanner, Btn, Card, Tag, cn } from "../../ui";
import { PermissionGroupsCard, SharedFactsSyncCard } from "./UnifiedConfigPolicyCards";

interface UnifiedConfigPayload {
  initialized: boolean;
  current: UnifiedConfigCurrent | null;
  domains: UnifiedConfigDomains;
  globalRulesMd: string;
  local: UnifiedConfigLocal;
  revisions: UnifiedConfigRevisionMeta[];
  machineId: string;
  machineLabel?: string;
  machineLabels: Record<string, string>;
  machineHomeDir?: string;
  isPrimaryWriter: boolean;
  primaryWriterMachineId: string;
  primaryWriterMachineLabel?: string;
  primaryWriterOnline: boolean;
}

type RuleTargetAction = "create" | "update" | "unchanged" | "skip" | "error";
interface NormalizedLinkedPath { targetPath: string; targetId?: string; cli?: string; symlinkTarget?: string }
interface NormalizedRuleTargetRow { targetPath: string; action: RuleTargetAction; targetIds: string[]; error?: string; linkedPaths: NormalizedLinkedPath[] }
interface NormalizedRetiredAudit { matchedLines: number; autoStripLines: number; manualReviewLines: number; activeCodeRetentionCount?: number }
interface NormalizedDistributeView {
  ok: boolean; dryRun: boolean; totalTargets: number; uniqueCanonicalTargets: number;
  targets: NormalizedRuleTargetRow[]; deduplicatedCount: number; errorCount: number; error?: string; audit: NormalizedRetiredAudit | null;
}

const DOMAIN_LABELS: Record<UnifiedConfigDomainName, string> = {
  "entries-and-connections": "入口与连接",
  "roles-and-preferences": "默认模型与偏好",
  permissions: "权限边界",
  "runtime-and-automation": "自动化与定时",
};
const PERMISSION_MODE_LABELS: Record<string, string> = { ask: "执行前询问", auto: "自动放行常规操作", bypass: "完全放行" };
const ACTION_META: Record<RuleTargetAction, { label: string; className: string }> = {
  create: { label: "新增", className: "bg-ok/12 text-ok" },
  update: { label: "更新", className: "bg-primary/12 text-primary" },
  unchanged: { label: "无变化", className: "bg-secondary/85 text-muted-foreground" },
  skip: { label: "跳过", className: "bg-warn/12 text-warn" },
  error: { label: "错误", className: "bg-destructive/12 text-destructive" },
};
const SETTINGS_KEY_LABELS: Record<string, string> = {
  defaultAgent: "默认助手", defaultModel: "默认模型", defaultScheduleEntryId: "定时任务默认助手", defaultScheduleModelId: "定时任务默认模型",
  defaultPermissionMode: "默认执行权限", projectDefaultAgents: "项目默认助手", autoArchiveOnSuccess: "成功后自动归档",
  claudeThrottle: "Claude 节流保护", lennyAutoResume: "自动续跑", synHubCodeMode: "代码模式设置",
  kbDir: "知识库目录", kbWriteMode: "知识库写入模式", kbPublishRemote: "知识库远端同步", theme: "界面主题", locale: "界面语言",
  spotlightShortcut: "快捷唤起快捷键", spotlightEnabled: "快捷唤起开关", audioChimes: "提示音", preventSleepWhileWorking: "工作时防休眠",
  notifications: "通知设置", claudeOfficialStopped: "Claude 官方通道开关", gatewayPrimaryUrl: "主网关地址",
  gatewayRole: "网关角色", gatewayFallbackTimeoutMs: "网关切换超时", ops: "运维配置",
};

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuidLike = (v?: string | null) => Boolean(v && UUID_LIKE_RE.test(v.trim()));
const asRec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const asStrArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const asStrRec = (v: unknown): Record<string, string> => Object.fromEntries(Object.entries(asRec(v)).filter((e): e is [string, string] => typeof e[1] === "string"));

function osKindToLabel(osKind?: string | null): string | undefined {
  const norm = (osKind ?? "").trim().toLowerCase();
  return norm === "wsl" ? "WSL 主机" : norm === "mac" || norm === "macos" ? "Mac" : norm === "win" || norm === "windows" ? "Windows 电脑" : norm === "linux" ? "Linux 主机" : undefined;
}

function formatRuleTargetIdLabel(targetId: string): string {
  const c = targetId.trim();
  if (c === "claude-root" || c === "claude-global") return "Claude 规则";
  if (c === "codex-root") return "Codex 规则";
  if (c === "gemini-root") return "Gemini 规则";
  if (c.startsWith("agy-home:")) return "AGY 账号规则";
  return c.startsWith("agy-") ? "AGY 规则" : c;
}

function resolveFriendlyMachineName(
  rawId: string | undefined,
  data: Pick<UnifiedConfigPayload, "machineId" | "machineLabel" | "machineLabels" | "primaryWriterMachineId" | "primaryWriterMachineLabel">,
  nodes: Record<string, NodeView>,
  fallback = "未指定",
): string {
  const clean = (rawId ?? "").trim();
  if (!clean) return fallback;
  const fromMap = data.machineLabels[clean]?.trim();
  if (fromMap && !isUuidLike(fromMap)) return fromMap;
  for (const node of Object.values(nodes)) {
    const snap = node.snapshot?.machine;
    const health = node.health?.machine;
    if (node.config.nodeId !== clean && snap?.machineId !== clean && health?.machineId !== clean) continue;
    const cfgLabel = node.config.label?.trim();
    if (cfgLabel && cfgLabel.toLowerCase() !== "local" && !isUuidLike(cfgLabel)) return cfgLabel;
    const byOs = osKindToLabel(snap?.osKind ?? health?.osKind);
    if (byOs) return byOs;
    const disp = (snap?.displayName ?? health?.displayName)?.trim();
    if (disp && !isUuidLike(disp)) return disp;
  }
  if (clean === data.machineId) return data.machineLabel && !isUuidLike(data.machineLabel) ? data.machineLabel : "本机";
  if (clean === data.primaryWriterMachineId) return data.primaryWriterMachineLabel && !isUuidLike(data.primaryWriterMachineLabel) ? data.primaryWriterMachineLabel : "主写机";
  if (clean.toLowerCase() === "local") return "本机";
  return isUuidLike(clean) ? "已配对设备" : clean;
}

function parseUnifiedConfigPayload(raw: Record<string, unknown>): UnifiedConfigPayload {
  const domains = asRec(raw.domains);
  const eac = asRec(domains["entries-and-connections"]);
  const rap = asRec(domains["roles-and-preferences"]);
  const perm = asRec(domains.permissions);
  const rt = asRec(domains["runtime-and-automation"]);
  const local = asRec(raw.local);
  const machineId = (typeof raw.machineId === "string" && raw.machineId.trim()) || (typeof local.machineId === "string" && local.machineId.trim()) || "local";
  return {
    initialized: Boolean(raw.initialized),
    current: raw.current && typeof raw.current === "object" ? (raw.current as UnifiedConfigCurrent) : null,
    domains: {
      "entries-and-connections": {
        ...(eac as UnifiedConfigDomains["entries-and-connections"]),
        entries: asRec(eac.entries) as UnifiedConfigDomains["entries-and-connections"]["entries"],
        mcpConnections: asRec(eac.mcpConnections) as UnifiedConfigDomains["entries-and-connections"]["mcpConnections"],
        credentialRefs: asRec(eac.credentialRefs) as UnifiedConfigDomains["entries-and-connections"]["credentialRefs"],
      },
      "roles-and-preferences": {
        ...(rap as UnifiedConfigDomains["roles-and-preferences"]),
        primaryWriterMachineId: typeof rap.primaryWriterMachineId === "string" ? rap.primaryWriterMachineId : undefined,
        defaultEntryId: typeof rap.defaultEntryId === "string" ? rap.defaultEntryId : undefined,
        defaultModelId: typeof rap.defaultModelId === "string" ? rap.defaultModelId : undefined,
        defaultPermissionMode: rap.defaultPermissionMode === "ask" || rap.defaultPermissionMode === "auto" || rap.defaultPermissionMode === "bypass" ? rap.defaultPermissionMode : undefined,
        roles: asRec(rap.roles) as UnifiedConfigDomains["roles-and-preferences"]["roles"],
        preferences: asRec(rap.preferences) as UnifiedConfigDomains["roles-and-preferences"]["preferences"],
      },
      permissions: {
        ...(perm as UnifiedConfigDomains["permissions"]),
        allowWrite: asRec(perm.allowWrite) as Record<string, boolean>,
        codeModeWriteExceptions: asStrArr(perm.codeModeWriteExceptions),
        globalConfigWriteRoles: (asStrArr(perm.globalConfigWriteRoles) as UnifiedConfigDomains["permissions"]["globalConfigWriteRoles"]) || ["main"],
        rolePolicies: asRec(perm.rolePolicies) as UnifiedConfigDomains["permissions"]["rolePolicies"],
        groups: Array.isArray(perm.groups) ? (perm.groups as UnifiedConfigDomains["permissions"]["groups"]) : [],
        protectedKbDocs: Array.isArray(perm.protectedKbDocs) ? asStrArr(perm.protectedKbDocs) : undefined,
        channelAutomation: perm.channelAutomation ? (asRec(perm.channelAutomation) as UnifiedConfigDomains["permissions"]["channelAutomation"]) : undefined,
      },
      "runtime-and-automation": {
        ...(rt as UnifiedConfigDomains["runtime-and-automation"]),
        projectTools: asRec(rt.projectTools) as UnifiedConfigDomains["runtime-and-automation"]["projectTools"],
        sharedFacts: Array.isArray(rt.sharedFacts) ? (rt.sharedFacts as UnifiedConfigDomains["runtime-and-automation"]["sharedFacts"]) : [],
        automation: asRec(rt.automation) as UnifiedConfigDomains["runtime-and-automation"]["automation"],
        backup: asRec(rt.backup) as UnifiedConfigDomains["runtime-and-automation"]["backup"],
      },
    },
    globalRulesMd: typeof raw.globalRulesMd === "string" ? raw.globalRulesMd : "",
    local: {
      schemaVersion: 1, machineId, updatedAt: typeof local.updatedAt === "string" ? local.updatedAt : "",
      cliPaths: asStrRec(local.cliPaths), localEndpoints: asStrRec(local.localEndpoints), projectPaths: asStrRec(local.projectPaths),
      credentialBindings: asRec(local.credentialBindings) as UnifiedConfigLocal["credentialBindings"], notes: asStrRec(local.notes),
    },
    revisions: Array.isArray(raw.revisions) ? (raw.revisions as UnifiedConfigRevisionMeta[]).filter((r) => r && typeof r.rev === "number") : [],
    machineId,
    machineLabel: typeof raw.machineLabel === "string" && raw.machineLabel.trim() ? raw.machineLabel.trim() : undefined,
    machineLabels: asStrRec(raw.machineLabels),
    machineHomeDir: typeof raw.machineHomeDir === "string" && raw.machineHomeDir.trim() ? raw.machineHomeDir.trim() : undefined,
    isPrimaryWriter: Boolean(raw.isPrimaryWriter),
    primaryWriterMachineId: typeof raw.primaryWriterMachineId === "string" ? raw.primaryWriterMachineId : machineId,
    primaryWriterMachineLabel: typeof raw.primaryWriterMachineLabel === "string" && raw.primaryWriterMachineLabel.trim() ? raw.primaryWriterMachineLabel.trim() : undefined,
    primaryWriterOnline: Boolean(raw.primaryWriterOnline),
  };
}

function parseDistributeResponse(raw: Record<string, unknown>, requestedDryRun: boolean): NormalizedDistributeView {
  const inner = asRec(raw.result);
  const topLevelError = typeof raw.error === "string" && raw.error.trim() ? raw.error.trim() : undefined;
  const auditRaw = asRec(raw.retiredAudit ?? raw.audit);
  const audit: NormalizedRetiredAudit | null = typeof auditRaw.matchedLines === "number" || typeof auditRaw.hasRetiredRules === "boolean"
    ? {
        matchedLines: typeof auditRaw.matchedLines === "number" ? auditRaw.matchedLines : 0,
        autoStripLines: typeof auditRaw.autoStripLines === "number" ? auditRaw.autoStripLines : 0,
        manualReviewLines: typeof auditRaw.manualReviewLines === "number" ? auditRaw.manualReviewLines : 0,
        activeCodeRetentionCount: typeof auditRaw.activeCodeRetentionCount === "number" ? auditRaw.activeCodeRetentionCount : typeof raw.activeCodeRetentionCount === "number" ? raw.activeCodeRetentionCount : undefined,
      }
    : null;

  if (Array.isArray(inner.written) || Array.isArray(inner.skippedUnchanged) || Array.isArray(inner.deduplicatedSymlinks) || Array.isArray(inner.errors)) {
    const symlinksByCanonical = new Map<string, NormalizedLinkedPath[]>();
    const rawSymlinks = Array.isArray(inner.deduplicatedSymlinks) ? inner.deduplicatedSymlinks : [];
    for (const entry of rawSymlinks) {
      const rec = asRec(entry);
      const cp = typeof rec.canonicalPath === "string" ? rec.canonicalPath : "";
      const tp = typeof rec.targetPath === "string" ? rec.targetPath : "";
      if (!cp || !tp) continue;
      const list = symlinksByCanonical.get(cp) ?? [];
      list.push({ targetPath: tp, targetId: typeof rec.targetId === "string" ? rec.targetId : undefined, cli: typeof rec.cli === "string" ? rec.cli : undefined, symlinkTarget: typeof rec.symlinkTarget === "string" ? rec.symlinkTarget : undefined });
      symlinksByCanonical.set(cp, list);
    }
    const targets: NormalizedRuleTargetRow[] = [];
    const pushRows = (items: unknown, mapRow: (rec: Record<string, unknown>, p: string) => NormalizedRuleTargetRow) => {
      for (const item of Array.isArray(items) ? items : []) {
        const rec = asRec(item);
        const p = typeof rec.canonicalPath === "string" ? rec.canonicalPath : "";
        if (p) targets.push(mapRow(rec, p));
      }
    };
    pushRows(inner.written, (r, p) => ({ targetPath: p, action: r.created ? "create" : "update", targetIds: asStrArr(r.targetIds), linkedPaths: symlinksByCanonical.get(p) ?? [] }));
    pushRows(inner.skippedUnchanged, (r, p) => ({ targetPath: p, action: "unchanged", targetIds: asStrArr(r.targetIds), linkedPaths: symlinksByCanonical.get(p) ?? [] }));
    const rawErrors = Array.isArray(inner.errors) ? inner.errors : [];
    for (const item of rawErrors) {
      const rec = asRec(item);
      const p = typeof rec.canonicalPath === "string" && rec.canonicalPath ? rec.canonicalPath : "(全局规则源)";
      targets.push({ targetPath: p, action: "error", targetIds: asStrArr(rec.targetIds), error: `${typeof rec.code === "string" ? `[${rec.code}] ` : ""}${typeof rec.error === "string" ? rec.error : "分发失败"}`, linkedPaths: symlinksByCanonical.get(p) ?? [] });
    }
    return {
      ok: raw.ok !== false && rawErrors.length === 0,
      dryRun: typeof inner.dryRun === "boolean" ? inner.dryRun : requestedDryRun,
      totalTargets: typeof inner.totalTargets === "number" ? inner.totalTargets : targets.length,
      uniqueCanonicalTargets: typeof inner.uniqueCanonicalTargets === "number" ? inner.uniqueCanonicalTargets : targets.length,
      targets, deduplicatedCount: rawSymlinks.length, errorCount: rawErrors.length, error: topLevelError, audit,
    };
  }

  const targets: NormalizedRuleTargetRow[] = (Array.isArray(raw.targets) ? raw.targets : []).map((item) => {
    const rec = asRec(item);
    const act = rec.action;
    const action: RuleTargetAction = act === "create" || act === "update" || act === "unchanged" || act === "skip" || act === "error" ? act : "skip";
    const linkedPaths = (Array.isArray(rec.linkedPaths) ? rec.linkedPaths : [])
      .map((lp): NormalizedLinkedPath | null => typeof lp === "string" ? { targetPath: lp } : typeof asRec(lp).targetPath === "string" ? { targetPath: String(asRec(lp).targetPath), symlinkTarget: typeof asRec(lp).symlinkTarget === "string" ? String(asRec(lp).symlinkTarget) : undefined } : null)
      .filter((v): v is NormalizedLinkedPath => v !== null);
    return { targetPath: typeof rec.targetPath === "string" ? rec.targetPath : String(rec.canonicalPath ?? ""), action, targetIds: asStrArr(rec.targetIds), error: typeof rec.error === "string" ? rec.error : undefined, linkedPaths };
  });
  const deduplicatedCount = targets.reduce((sum, r) => sum + r.linkedPaths.length, 0);
  const errorCount = targets.filter((r) => r.action === "error").length;
  return { ok: raw.ok !== false && errorCount === 0, dryRun: typeof raw.dryRun === "boolean" ? raw.dryRun : requestedDryRun, totalTargets: targets.length + deduplicatedCount, uniqueCanonicalTargets: targets.length, targets, deduplicatedCount, errorCount, error: topLevelError, audit };
}

function formatDistributeErrorSummary(parsed: NormalizedDistributeView): string {
  const detail = parsed.targets.find((r) => r.action === "error" || Boolean(r.error))?.error?.trim() || parsed.error;
  if (detail) return parsed.errorCount > 1 ? `${detail}（共 ${parsed.errorCount} 个错误）` : detail;
  return parsed.errorCount > 0 ? `共 ${parsed.errorCount} 个错误，请查看下方详情` : "预览返回异常状态，请查看下方详情";
}

function formatRevisionSummary(summary?: string): string {
  const trimmed = (summary ?? "").trim();
  if (!trimmed) return "未填写改动说明";
  if (/^wave\s*\d+\s+initial\s+one-way\s+migration/i.test(trimmed)) return "首次初始化统一配置（自动迁入历史设置）";
  const m = /^settings\s+(update|restore)\s*:\s*(.*)$/i.exec(trimmed);
  if (m) {
    const fields = Array.from(new Set(m[2].split(",").map((p) => p.trim()).filter(Boolean).map((k) => SETTINGS_KEY_LABELS[k] ?? "其他设置"))).join("、");
    const verb = m[1].toLowerCase() === "restore" ? "已恢复设置" : "已更新设置";
    return fields ? `${verb}（${fields}）` : verb;
  }
  return trimmed;
}

function formatRevisionTime(iso?: string): string {
  if (!iso) return "未知时间";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.round((Date.now() - ts) / 1000);
  const rel = diffSec >= 0 && diffSec < 60 ? "刚刚" : diffSec >= 60 && diffSec < 3600 ? `${Math.floor(diffSec / 60)} 分钟前` : diffSec >= 3600 && diffSec < 86400 ? `${Math.floor(diffSec / 3600)} 小时前` : diffSec >= 86400 && diffSec < 86400 * 30 ? `${Math.floor(diffSec / 86400)} 天前` : "";
  const local = new Date(ts).toLocaleString(undefined, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  return rel ? `${rel} · ${local}` : local;
}

export function UnifiedConfigSettingsSection({ nodeId, nodeOnline = true }: { nodeId: string; nodeOnline?: boolean }) {
  const workbenchNodes = useWorkbench((s) => s.nodes);
  const [data, setData] = useState<UnifiedConfigPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const [rollingBackRev, setRollingBackRev] = useState<number | null>(null);
  const [cliDrafts, setCliDrafts] = useState<Record<string, string>>({});
  const [newCliKey, setNewCliKey] = useState("");
  const [newCliPath, setNewCliPath] = useState("");
  const [savingCliKey, setSavingCliKey] = useState<string | null>(null);
  const [distributeView, setDistributeView] = useState<NormalizedDistributeView | null>(null);
  const [previewReady, setPreviewReady] = useState(false);
  const [distributeError, setDistributeError] = useState("");
  const [previewBusy, setPreviewBusy] = useState(false);
  const [applyBusy, setApplyBusy] = useState(false);

  const triggerRefresh = useCallback(() => setRefreshTick((v) => v + 1), []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadError("");
    void governanceClient(nodeId)
      .getUnifiedConfig({ includeRevisions: true, includeGlobalRules: true })
      .then((raw) => {
        if (!alive) return;
        const parsed = parseUnifiedConfigPayload(raw);
        setData(parsed);
        setCliDrafts(parsed.local.cliPaths);
        setLoading(false);
      })
      .catch((err) => { if (alive) { setLoadError(errorLabel(err)); setLoading(false); } });
    return () => { alive = false; };
  }, [nodeId, refreshTick]);

  const rulesSignature = `${nodeId}::${data?.current?.currentRev ?? 0}::${data?.globalRulesMd.length ?? 0}`;
  useEffect(() => { setPreviewReady(false); setDistributeView(null); setDistributeError(""); }, [rulesSignature]);

  const sortedRevisions = useMemo(() => (data ? [...data.revisions].sort((a, b) => b.rev - a.rev) : []), [data]);
  const currentRev = data?.current?.currentRev ?? 0;
  const isPrimaryOffline = Boolean(data && !data.isPrimaryWriter && !data.primaryWriterOnline);
  const canMutateShared = Boolean(nodeOnline && data && !isPrimaryOffline);

  async function handleRollbackRevision(targetRev: number) {
    if (!data || currentRev <= 0 || !canMutateShared) return;
    setRollingBackRev(targetRev);
    try {
      const res = await governanceClient(nodeId).rollbackUnifiedConfig({ baseRev: currentRev, targetRev, summary: `从第 ${currentRev} 版恢复至第 ${targetRev} 版` });
      const nextRev = typeof asRec(res.current).currentRev === "number" ? Number(asRec(res.current).currentRev) : currentRev + 1;
      toast.success(`已恢复至第 ${targetRev} 版，生成第 ${nextRev} 版`);
      triggerRefresh();
    } catch (err) {
      toast.error(`回滚失败：${errorLabel(err)}`);
    } finally {
      setRollingBackRev(null);
    }
  }

  async function handleSaveCliPath(key: string, nextValue: string | null) {
    const trimmedKey = key.trim();
    const trimmedVal = nextValue === null ? null : nextValue.trim();
    if (!trimmedKey) return;
    if (trimmedVal !== null && !trimmedVal) { toast.error("可执行文件路径不能为空"); return; }
    setSavingCliKey(trimmedKey);
    try {
      await governanceClient(nodeId).updateUnifiedConfigLocal({ cliPaths: { [trimmedKey]: trimmedVal } });
      toast.success(trimmedVal === null ? `已删除本机 CLI 路径 · ${trimmedKey}` : `已保存本机 CLI 路径 · ${trimmedKey}`);
      if (trimmedKey === newCliKey.trim()) { setNewCliKey(""); setNewCliPath(""); }
      triggerRefresh();
    } catch (err) {
      toast.error(`保存本机 CLI 路径失败：${errorLabel(err)}`);
    } finally {
      setSavingCliKey(null);
    }
  }

  async function handlePreviewRules() {
    if (!nodeOnline) return;
    setPreviewBusy(true);
    setDistributeError("");
    try {
      const raw = await governanceClient(nodeId).distributeGlobalRules({ dryRun: true, ...(data?.machineHomeDir ? { homeDir: data.machineHomeDir } : {}) });
      const parsed = parseDistributeResponse(raw, true);
      setDistributeView(parsed);
      if (parsed.ok && parsed.errorCount === 0) {
        setPreviewReady(true);
        toast.success(`预览完成：已检查 ${parsed.uniqueCanonicalTargets} 个规则文件`);
      } else {
        const summary = formatDistributeErrorSummary(parsed);
        setPreviewReady(false);
        setDistributeError(`预览存在错误，未解锁应用分发：${summary}`);
        toast.error(`预览分发差异存在错误：${summary}`);
      }
    } catch (err) {
      const msg = errorLabel(err);
      setDistributeError(msg);
      setPreviewReady(false);
      toast.error(`预览分发差异失败：${msg}`);
    } finally {
      setPreviewBusy(false);
    }
  }

  async function handleApplyRules() {
    if (!nodeOnline || !previewReady) return;
    setApplyBusy(true);
    setDistributeError("");
    try {
      const targetArgs = data?.machineHomeDir ? { homeDir: data.machineHomeDir } : {};
      const parsed = parseDistributeResponse(await governanceClient(nodeId).distributeGlobalRules({ dryRun: false, ...targetArgs }), false);
      setDistributeView(parsed);
      if (parsed.ok && parsed.errorCount === 0) {
        toast.success(`全局规则同步完成（更新 ${parsed.uniqueCanonicalTargets} 个规则文件，跳过 ${parsed.deduplicatedCount} 条软链接保护）`);
        try {
          const refreshedParsed = parseDistributeResponse(await governanceClient(nodeId).distributeGlobalRules({ dryRun: true, ...targetArgs }), true);
          setDistributeView(refreshedParsed);
          setPreviewReady(refreshedParsed.ok && refreshedParsed.errorCount === 0);
          if (!refreshedParsed.ok || refreshedParsed.errorCount > 0) setDistributeError(`刷新预览存在错误：${formatDistributeErrorSummary(refreshedParsed)}`);
        } catch (refreshErr) {
          setPreviewReady(false);
          setDistributeError(`已应用，但刷新预览失败：${errorLabel(refreshErr)}`);
        }
      } else {
        const summary = formatDistributeErrorSummary(parsed);
        setPreviewReady(false);
        setDistributeError(`应用分发存在错误：${summary}`);
        toast.error(parsed.errorCount > 0 ? `全局规则同步存在 ${parsed.errorCount} 个错误，请查看详情` : `全局规则同步失败：${summary}`);
      }
    } catch (err) {
      const msg = errorLabel(err);
      setDistributeError(msg);
      toast.error(`应用分发失败：${msg}`);
    } finally {
      setApplyBusy(false);
    }
  }

  if (loading && !data) return <Card className="p-4 text-xs text-muted-foreground">正在读取统一配置与全局规则状态…</Card>;
  if (loadError && !data) {
    return (
      <Card className="space-y-3 p-4">
        <AlertBanner variant="error" dismissible={false} showIcon>读取统一配置失败：{loadError}</AlertBanner>
        <div><Btn size="xs" variant="outline" onClick={triggerRefresh}><RefreshCw className="size-3" />重试</Btn></div>
      </Card>
    );
  }
  if (!data) return null;

  const eac = data.domains["entries-and-connections"];
  const rap = data.domains["roles-and-preferences"];
  const perm = data.domains.permissions;
  const rt = data.domains["runtime-and-automation"];
  const allowWriteEntries = Object.entries(perm.allowWrite ?? {});
  const allowWriteEnabledCount = allowWriteEntries.filter(([, allowed]) => Boolean(allowed)).length;
  const protectedKbCount = (perm.protectedKbDocs ?? KB_DIRECT_WRITE_PROTECTED_DOCS).length;
  const cliEntries = Object.entries(data.local.cliPaths ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const trimmedRules = data.globalRulesMd.trim();
  const rulesLines = trimmedRules ? data.globalRulesMd.split(/\r?\n/) : [];
  const rulesFirstLine = rulesLines.find((line) => line.trim().length > 0)?.trim() ?? "";

  const localMachineName = resolveFriendlyMachineName(data.machineId, data, workbenchNodes, "本机");
  const primaryMachineName = resolveFriendlyMachineName(data.primaryWriterMachineId || rap.primaryWriterMachineId, data, workbenchNodes, "主写机");
  const latestRevision = sortedRevisions[0];
  const latestChangedDomainLabels = (latestRevision?.changedDomains ?? [])
    .filter((d): d is UnifiedConfigDomainName => (UNIFIED_CONFIG_DOMAIN_NAMES as readonly string[]).includes(d))
    .map((d) => DOMAIN_LABELS[d]);
  if (latestRevision?.globalRulesUpdated) latestChangedDomainLabels.push("全局规则");
  const latestChangeSummary =
    (data.current?.summary ? formatRevisionSummary(data.current.summary) : "") ||
    (latestChangedDomainLabels.length > 0 ? `更新了 ${latestChangedDomainLabels.join("、")}` : "");
  const permissionModeLabel = PERMISSION_MODE_LABELS[rap.defaultPermissionMode ?? "ask"] ?? (rap.defaultPermissionMode || "执行前询问");
  const morningNodeLabel = resolveFriendlyMachineName(rt.automation?.morningOrchestratorNode, data, workbenchNodes, "未指定");
  const renewalNodeLabel = resolveFriendlyMachineName(rt.automation?.renewalSyncNode, data, workbenchNodes, "未指定");
  const roleBadge = data.isPrimaryWriter
    ? { label: "主写机", className: "bg-ok/12 text-ok font-medium" }
    : data.primaryWriterOnline
      ? { label: "副机（主写机在线）", className: "bg-secondary text-foreground" }
      : { label: "副机（主写机离线）", className: "bg-warn/15 text-warn font-medium" };

  return (
    <div className="min-w-0 space-y-4">
      {/* 1. 版本与生效范围状态栏 */}
      <Card data-testid="unified-config-status" className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <GitBranch className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="text-sm font-semibold text-foreground">{data.initialized && currentRev > 0 ? `第 ${currentRev} 版` : "尚未初始化"}</span>
            <Tag className={roleBadge.className}>{roleBadge.label}</Tag>
            <Tag className="bg-primary/10 text-primary">全设备共享</Tag>
            {!nodeOnline && <Tag className="bg-destructive/12 text-destructive">节点离线</Tag>}
          </div>
          <Btn size="xs" variant="outline" loading={loading} onClick={triggerRefresh}><RefreshCw className="size-3" />刷新</Btn>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
          <span>当前查看：{localMachineName}</span>
          <span>由「{primaryMachineName}」统一写入并同步至全部设备</span>
          {data.current?.updatedAt && <span>最近更新：{formatRevisionTime(data.current.updatedAt)}</span>}
        </div>
        {latestChangeSummary && <div className="text-xs text-foreground/85">最近改动：{latestChangeSummary}</div>}
        <details className="text-[11px] text-muted-foreground">
          <summary className="cursor-pointer select-none hover:text-foreground">技术详情</summary>
          <div className="mt-1.5 space-y-1 rounded-md border border-border/60 bg-background/50 p-2 font-mono text-[10.5px]">
            <div className="break-all">本机标识：{data.machineId}</div>
            <div className="break-all">主写机标识：{data.primaryWriterMachineId || "未指定"}</div>
            <div className="break-all">本机覆盖文件：modules/config/local/{data.machineId}.json</div>
            {data.machineHomeDir && <div className="break-all">本机用户目录：{data.machineHomeDir}</div>}
          </div>
        </details>
        {isPrimaryOffline && <AlertBanner variant="warning" dismissible={false} showIcon>主写机离线，当前仅本机配置项可修改，共享配置与回滚待主机在线后操作。</AlertBanner>}
        {!nodeOnline && <AlertBanner variant="error" dismissible={false} showIcon>当前所选节点离线，暂时无法提交修改或触发规则分发。</AlertBanner>}
        {loadError && <AlertBanner variant="error" showIcon>刷新失败：{loadError}</AlertBanner>}
      </Card>

      {/* 2. 4 个共享配置区概览 */}
      <Card data-testid="unified-config-domains" className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <ShieldCheck className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <h3 className="text-xs font-semibold text-foreground">全设备共享配置概览</h3>
            <Tag className="bg-primary/10 text-primary">全设备共享</Tag>
          </div>
          <span className="text-[11px] text-muted-foreground">只读状态汇总</span>
        </div>
        <div className="grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2">
          <div className="min-w-0 space-y-1.5 rounded-lg border border-border bg-background/50 p-3">
            <span className="text-xs font-medium text-foreground">入口与连接</span>
            <div className="grid grid-cols-3 gap-2 pt-0.5 text-[11px]">
              <div className="min-w-0"><div className="text-muted-foreground">入口数</div><div className="font-mono text-xs font-semibold text-foreground">{Object.keys(eac.entries ?? {}).length}</div></div>
              <div className="min-w-0"><div className="text-muted-foreground">外部工具连接</div><div className="font-mono text-xs font-semibold text-foreground">{Object.keys(eac.mcpConnections ?? {}).length}</div></div>
              <div className="min-w-0"><div className="text-muted-foreground">凭据引用</div><div className="font-mono text-xs font-semibold text-foreground">{Object.keys(eac.credentialRefs ?? {}).length}</div></div>
            </div>
          </div>
          <div className="min-w-0 space-y-1.5 rounded-lg border border-border bg-background/50 p-3">
            <span className="text-xs font-medium text-foreground">默认模型与偏好</span>
            <div className="space-y-1 pt-0.5 text-[11px]">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <span className="shrink-0 text-muted-foreground">默认助手 / 模型</span>
                <span className="truncate font-mono text-foreground" title={`${rap.defaultEntryId || "未设"} / ${rap.defaultModelId || "未设"}`}>{rap.defaultEntryId || "未设"} / {rap.defaultModelId || "未设"}</span>
              </div>
              <div className="flex min-w-0 items-center justify-between gap-2"><span className="shrink-0 text-muted-foreground">默认执行权限</span><span className="text-foreground">{permissionModeLabel}</span></div>
              <div className="flex min-w-0 items-center justify-between gap-2"><span className="shrink-0 text-muted-foreground">主写机</span><span className="truncate text-foreground">{primaryMachineName}</span></div>
            </div>
          </div>
          <div className="min-w-0 space-y-1.5 rounded-lg border border-border bg-background/50 p-3">
            <span className="text-xs font-medium text-foreground">权限边界</span>
            <div className="grid grid-cols-3 gap-2 pt-0.5 text-[11px]">
              <div className="min-w-0">
                <div className="text-muted-foreground">允许写入的工具</div>
                <div className="text-xs font-semibold text-foreground" title={`已允许写入 ${allowWriteEnabledCount} / ${allowWriteEntries.length}`}>已允许写入 <span className="font-mono">{allowWriteEnabledCount} / {allowWriteEntries.length}</span></div>
              </div>
              <div className="min-w-0"><div className="text-muted-foreground">权限分组</div><div className="font-mono text-xs font-semibold text-foreground">{(perm.groups ?? []).length} 组</div></div>
              <div className="min-w-0"><div className="text-muted-foreground">受保护文档</div><div className="font-mono text-xs font-semibold text-foreground">{protectedKbCount}</div></div>
            </div>
          </div>
          <div className="min-w-0 space-y-1.5 rounded-lg border border-border bg-background/50 p-3">
            <span className="text-xs font-medium text-foreground">自动化与定时</span>
            <div className="space-y-1 pt-0.5 text-[11px]">
              <div className="flex min-w-0 items-center justify-between gap-2"><span className="shrink-0 text-muted-foreground">项目工具声明</span><span className="font-mono text-foreground">{Object.keys(rt.projectTools ?? {}).length} 项</span></div>
              <div className="flex min-w-0 items-center justify-between gap-2"><span className="shrink-0 text-muted-foreground">晨报负责机器</span><span className="truncate text-foreground">{morningNodeLabel}</span></div>
              <div className="flex min-w-0 items-center justify-between gap-2"><span className="shrink-0 text-muted-foreground">续期同步机器</span><span className="truncate text-foreground">{renewalNodeLabel}</span></div>
            </div>
          </div>
        </div>
      </Card>

      {/* 2.5 分组权限隔离（第 1 层统一权限） */}
      <PermissionGroupsCard
        nodeId={nodeId}
        currentRev={currentRev}
        permissions={perm}
        canMutateShared={canMutateShared}
        onChanged={triggerRefresh}
      />

      {/* 2.6 公共设施变更提醒同步（极简反向同步） */}
      <SharedFactsSyncCard
        nodeId={nodeId}
        nodeOnline={nodeOnline}
        currentRev={currentRev}
        runtimeDomain={rt}
        canMutateShared={canMutateShared}
        onChanged={triggerRefresh}
      />

      {/* 3. 修改历史与一键恢复 */}
      <Card data-testid="unified-config-revisions" className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <History className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <h3 className="text-xs font-semibold text-foreground">修改历史与一键回滚</h3>
            <Tag>{sortedRevisions.length} 个版本</Tag>
          </div>
          {isPrimaryOffline && <span className="text-[11px] text-warn">主写机离线，暂不可回滚</span>}
        </div>
        {sortedRevisions.length === 0 ? (
          <p className="text-xs text-muted-foreground">暂无已提交的统一配置历史版本。</p>
        ) : (
          <div className="divide-y divide-border/60 rounded-lg border border-border bg-background/40">
            {sortedRevisions.map((item) => {
              const isCurrent = item.rev === currentRev;
              const rollbackDisabled = !canMutateShared || rollingBackRev !== null || currentRev <= 0;
              const rollbackTitle = isPrimaryOffline ? "主写机离线，共享配置与回滚待主机在线后操作" : !nodeOnline ? "当前节点离线" : `生成第 ${currentRev + 1} 版并恢复至第 ${item.rev} 版配置`;
              const operatorName = resolveFriendlyMachineName(item.updatedByMachineId, data, workbenchNodes, "本机");
              const domainTags = (item.changedDomains ?? []).filter((d): d is UnifiedConfigDomainName => (UNIFIED_CONFIG_DOMAIN_NAMES as readonly string[]).includes(d));
              return (
                <div key={item.rev} data-testid={`unified-config-rev-${item.rev}`} className="flex flex-wrap items-start justify-between gap-2.5 p-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-foreground">第 {item.rev} 版</span>
                      {isCurrent && <Tag className="bg-ok/12 text-ok">当前生效</Tag>}
                      {typeof item.rollbackFromRev === "number" && <Tag className="bg-warn/12 text-warn">恢复自第 {item.rollbackFromRev} 版</Tag>}
                      <span className="text-[11px] text-muted-foreground">{formatRevisionTime(item.updatedAt)}</span>
                    </div>
                    <p className="break-words text-xs text-foreground/90">
                      {item.summary ? formatRevisionSummary(item.summary) : domainTags.length > 0 || item.globalRulesUpdated ? `修改了 ${[...domainTags.map((d) => DOMAIN_LABELS[d]), ...(item.globalRulesUpdated ? ["全局规则"] : [])].join("、")}` : "常规配置更新"}
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span>操作机器：{operatorName}</span><span>·</span><span>全设备共享</span>
                      {domainTags.map((domain) => <Tag key={domain}>{DOMAIN_LABELS[domain]}</Tag>)}
                      {item.globalRulesUpdated && <Tag>全局规则</Tag>}
                    </div>
                  </div>
                  {!isCurrent && (
                    <Btn size="xs" variant="outline" data-testid={`unified-config-rollback-${item.rev}`} disabled={rollbackDisabled} loading={rollingBackRev === item.rev} title={rollbackTitle} onClick={() => void handleRollbackRevision(item.rev)}>
                      <RotateCcw className="size-3" />回滚到此版本
                    </Btn>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* 4. 本机 CLI 路径覆盖 */}
      <Card data-testid="unified-config-local-cli" className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Terminal className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <h3 className="text-xs font-semibold text-foreground">本机命令行路径覆盖</h3>
            <Tag className="bg-ok/10 text-ok">仅本机生效</Tag>
          </div>
          <span className="text-[11px] text-muted-foreground">仅影响「{localMachineName}」· 主写机离线可用</span>
        </div>
        {cliEntries.length === 0 ? (
          <p className="text-xs text-muted-foreground">尚未配置本机 CLI 路径覆盖，默认跟随系统 PATH。</p>
        ) : (
          <div className="space-y-2">
            {cliEntries.map(([cliKey, savedPath]) => {
              const draftValue = cliDrafts[cliKey] ?? savedPath;
              const changed = draftValue.trim() !== savedPath;
              const isSaving = savingCliKey === cliKey;
              return (
                <div key={cliKey} data-testid={`unified-config-cli-row-${cliKey}`} className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background/50 p-2">
                  <Tag className="font-mono text-foreground">{cliKey}</Tag>
                  <input aria-label={`${cliKey} 可执行文件路径`} className="min-w-[160px] flex-1 rounded-md border border-border bg-background px-2 py-1 font-mono text-xs text-foreground" value={draftValue} disabled={!nodeOnline || savingCliKey !== null} onChange={(e) => setCliDrafts((prev) => ({ ...prev, [cliKey]: e.target.value }))} />
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Btn size="xs" variant="outline" disabled={!nodeOnline || !changed || !draftValue.trim() || savingCliKey !== null} loading={isSaving} onClick={() => void handleSaveCliPath(cliKey, draftValue)}><Save className="size-3" />保存</Btn>
                    <Btn size="xs" variant="danger" data-testid={`unified-config-cli-delete-${cliKey}`} disabled={!nodeOnline || savingCliKey !== null} loading={isSaving} title={`删除 ${cliKey} 路径覆盖`} onClick={() => void handleSaveCliPath(cliKey, null)}><Trash2 className="size-3" />删除</Btn>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
          <input aria-label="新增 CLI 键名" data-testid="unified-config-cli-key-input" className="w-32 min-w-[110px] rounded-md border border-border bg-background px-2 py-1 font-mono text-xs text-foreground" placeholder="claude / codex" value={newCliKey} disabled={!nodeOnline || savingCliKey !== null} onChange={(e) => setNewCliKey(e.target.value)} />
          <input aria-label="新增 CLI 可执行文件路径" data-testid="unified-config-cli-path-input" className="min-w-[180px] flex-1 rounded-md border border-border bg-background px-2 py-1 font-mono text-xs text-foreground" placeholder="/usr/local/bin/claude" value={newCliPath} disabled={!nodeOnline || savingCliKey !== null} onChange={(e) => setNewCliPath(e.target.value)} />
          <Btn size="xs" variant="solid" data-testid="unified-config-cli-add-btn" disabled={!nodeOnline || !newCliKey.trim() || !newCliPath.trim() || savingCliKey !== null} loading={savingCliKey !== null && savingCliKey === newCliKey.trim()} onClick={() => void handleSaveCliPath(newCliKey, newCliPath)}><Plus className="size-3" />保存</Btn>
        </div>
      </Card>

      {/* 5. 全局基础规则单源分发（先预览后应用） */}
      <Card data-testid="unified-config-global-rules" className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <h3 className="text-xs font-semibold text-foreground">全局基础规则单源分发</h3>
            <Tag className={trimmedRules ? "bg-ok/12 text-ok" : ""}>{trimmedRules ? `${data.globalRulesMd.length} 字符 · ${rulesLines.length} 行` : "暂无托管内容"}</Tag>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Btn size="xs" variant="outline" data-testid="unified-config-rules-preview-btn" disabled={!nodeOnline || previewBusy || applyBusy} loading={previewBusy} onClick={() => void handlePreviewRules()}>预览分发差异</Btn>
            <Btn size="xs" variant="solid" data-testid="unified-config-rules-apply-btn" disabled={!nodeOnline || !previewReady || previewBusy || applyBusy} loading={applyBusy} title={previewReady ? "将托管的全局基础规则同步到各工具的规则文件" : "请先点击「预览分发差异」确认待更新的规则文件"} onClick={() => void handleApplyRules()}><Send className="size-3" />应用分发</Btn>
          </div>
        </div>
        <p className="text-[11px] text-muted-foreground">{rulesFirstLine ? `当前托管摘要：${rulesFirstLine.slice(0, 120)}` : "尚未托管全局基础规则内容；请先在统一配置中提交规则正文。"}</p>
        {distributeError && <AlertBanner variant="error" showIcon>{distributeError}</AlertBanner>}
        {distributeView && (
          <div data-testid="unified-config-rules-preview-result" className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <Tag className={distributeView.dryRun ? "bg-primary/12 text-primary" : distributeView.ok && distributeView.errorCount === 0 ? "bg-ok/12 text-ok" : "bg-destructive/12 text-destructive"}>
                {distributeView.dryRun ? "预览差异（未实际写入）" : distributeView.ok && distributeView.errorCount === 0 ? "已同步到规则文件" : "同步存在错误"}
              </Tag>
              <span className="text-muted-foreground">规则文件 {distributeView.uniqueCanonicalTargets} 个 · 软链接保护去重 {distributeView.deduplicatedCount} 条</span>
            </div>
            {distributeView.audit && (
              <div data-testid="unified-config-rules-audit" className={cn("rounded-lg border px-3 py-2 text-[11px]", distributeView.audit.matchedLines > 0 ? "border-warn/35 bg-warn/10 text-warn" : "border-border bg-background/50 text-muted-foreground")}>
                旧版规则检查：{distributeView.audit.matchedLines > 0 ? `发现 ${distributeView.audit.matchedLines} 处过期文本` : "未发现过期规则文本"}
                {distributeView.audit.matchedLines > 0 && <span>（可自动清理 {distributeView.audit.autoStripLines} 处 · 需人工核对 {distributeView.audit.manualReviewLines} 处）</span>}
              </div>
            )}
            {distributeView.targets.length === 0 ? (
              <p className="text-xs text-muted-foreground">未发现可同步的规则文件。</p>
            ) : (
              <div className="divide-y divide-border/60 rounded-lg border border-border bg-background/40">
                {distributeView.targets.map((row, idx) => (
                  <div key={`${row.targetPath}-${idx}`} className="space-y-1.5 p-2.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="min-w-0 flex-1 break-all font-mono text-[11.5px] text-foreground">{row.targetPath}</span>
                      <div className="flex shrink-0 flex-wrap items-center gap-1">
                        {row.targetIds.map((tid) => <Tag key={tid}>{formatRuleTargetIdLabel(tid)}</Tag>)}
                        <Tag className={ACTION_META[row.action].className}>{ACTION_META[row.action].label}</Tag>
                      </div>
                    </div>
                    {row.linkedPaths.length > 0 && (
                      <div className="space-y-1 rounded-md bg-secondary/50 px-2 py-1.5 text-[11px] text-muted-foreground">
                        <div className="flex items-center gap-1 font-medium text-foreground/85"><Link2 className="size-3 shrink-0 text-ok" aria-hidden="true" /><span>AGY 软链保护 · 已自动去重 {row.linkedPaths.length} 条软链（仅更新原始规则文件，不破坏软链）</span></div>
                        <details className="text-[10.5px]">
                          <summary className="cursor-pointer select-none hover:text-foreground">查看软链路径映射</summary>
                          <div className="mt-1 space-y-0.5 font-mono">
                            {row.linkedPaths.map((lp, lpIdx) => <div key={`${lp.targetPath}-${lpIdx}`} className="break-all">{lp.targetPath}{lp.symlinkTarget ? ` → ${lp.symlinkTarget}` : ""}</div>)}
                          </div>
                        </details>
                      </div>
                    )}
                    {row.error && <p className="break-words text-[11px] text-destructive">{row.error}</p>}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}
