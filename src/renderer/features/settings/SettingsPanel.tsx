import { useCallback, useState } from "react";
import { toast } from "sonner";
import { sortModelsForDisplay } from "../../../shared/modelSorting";
import {
  DEFAULT_SYN_HUB_CODEMODE_LIMITS,
  resolveSynHubCodeModeLimits,
  type SynHubCodeModeSettings,
} from "../../../shared/contracts/synHubCodeMode";
import {
  DEFAULT_RECOMMENDED_SCHEDULE_ENTRY,
  DEFAULT_RECOMMENDED_SCHEDULE_MODEL,
  SafeSettings,
  resolveLennyAutoResume,
  resolveNotificationSettings,
} from "../../../shared/protocol";
import {
  applyWorkbenchEvent,
  errorLabel,
  governanceClient,
  undoAudit,
  useNodeRead,
  useWorkbench,
} from "../../store/workbenchStore";
import { AlertBanner, Btn, Card, SelectMenu, Switch, Tag, cn } from "../../ui";
import { permissionHints, permissionLabels } from "../../widgets/ChatCore/PermissionPicker";
import { NodeDirBrowser, wslDefaultBrowsePath, wslPath } from "../../widgets/MachineModal";
import { UnifiedConfigSettingsSection } from "./UnifiedConfigSettingsSection";

const textFields = { kbDir: "知识库目录", locale: "语言地区" };
const flags = {
  desktop: "桌面通知（总开关）",
  onComplete: "对话完成时",
  onApproval: "需要你批准时",
  onError: "出错时",
};

/** Local-only quiet switch: takes effect immediately on this computer and never syncs to the machine. */
function LocalMute() {
  const [muted, setMuted] = useState(() => {
    try {
      return localStorage.getItem("syn-muted") === "true";
    } catch {
      return false;
    }
  });

  function toggleMute(next: boolean) {
    const prev = muted;
    try {
      localStorage.setItem("syn-muted", String(next));
    } catch {
      /* storage unavailable */
    }
    setMuted(next);
    toast.success(next ? "已生效 · 这台电脑已暂时静音" : "已生效 · 已恢复本机桌面提醒", {
      action: {
        label: "撤销",
        onClick: () => {
          try {
            localStorage.setItem("syn-muted", String(prev));
          } catch {
            /* storage unavailable */
          }
          setMuted(prev);
          toast.success("已撤销 · 本机静音设置已恢复");
        },
      },
    });
  }

  return (
    <div className="flex items-center justify-between gap-3 border-t pt-3 sm:col-span-2">
      <div className="min-w-0">
        <div className="flex items-center gap-2 text-xs font-medium">
          <span>这台电脑暂时静音</span>
          <Tag>仅影响本机 · 即时生效</Tag>
        </div>
        <p className="text-[11px] text-muted-foreground">开会或专注时一键静音，不同步到其他已配对机器。</p>
      </div>
      <Switch label="这台电脑暂时静音" checked={muted} onCheckedChange={toggleMute} />
    </div>
  );
}

const options = (labels: Record<string, string>) =>
  Object.entries(labels).map(([value, label]) => ({ value, label }));

export function SettingsPanel({
  nodeId,
  section = "通用与外观",
  nodeOnline,
}: {
  nodeId: string;
  section?: string;
  nodeOnline?: boolean;
}) {
  const normalizedSection = section === "通知" ? "通知与飞书" : section;
  const isUnifiedConfigSection = normalizedSection === "统一配置与规则";
  const node = useWorkbench((s) => s.nodes[nodeId]);
  const resolvedNodeOnline = nodeOnline ?? (node ? node.status === "online" : true);
  const [browse, setBrowse] = useState(false);
  const [throttle, setThrottle] = useState<Record<string, number>>({});
  const [codeModeDraft, setCodeModeDraft] = useState<Partial<Record<"timeoutSec" | "maxToolCalls" | "maxOutputKb" | "maxConcurrentCalls", string>>>({});
  const [revision, setRevision] = useState(0);
  const [patch, setPatch] = useState<Record<string, string | boolean>>({});
  const [saved, setSaved] = useState<{ auditId?: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const data = useNodeRead(
    isUnifiedConfigSection ? "" : nodeId,
    revision,
    useCallback(
      async (signal: AbortSignal) => {
        const values = await governanceClient(nodeId).getSettings();
        if (!signal.aborted) {
          applyWorkbenchEvent(nodeId, {
            type: "settings-updated",
            settings: SafeSettings.parse(values),
          });
        }
        return values;
      },
      [nodeId],
    ),
  );

  const current = { ...node?.snapshot?.settings, ...patch };
  const rawSettings = (data?.data ?? {}) as Record<string, unknown>;
  const preventSleepWhileWorking =
    current.preventSleepWhileWorking !== undefined
      ? current.preventSleepWhileWorking !== false
      : rawSettings.preventSleepWhileWorking !== false;
  const autoArchiveOnSuccess =
    current.autoArchiveOnSuccess !== undefined
      ? current.autoArchiveOnSuccess !== false
      : rawSettings.autoArchiveOnSuccess !== false;

  const entries = node?.snapshot?.entries ?? [];
  const agent =
    entries.find((e) => e.id === current.defaultAgent && e.installed) ?? entries.find((e) => e.installed);
  const scheduleEntries = entries.filter((e) => e.installed && e.automationAllowed !== false);
  const scheduleEntryId =
    current.defaultScheduleEntryId ??
    (scheduleEntries.some((e) => e.id === DEFAULT_RECOMMENDED_SCHEDULE_ENTRY)
      ? DEFAULT_RECOMMENDED_SCHEDULE_ENTRY
      : scheduleEntries[0]?.id ?? "");
  const scheduleEntry = scheduleEntries.find((e) => e.id === scheduleEntryId);
  const scheduleModelId =
    current.defaultScheduleModelId ??
    (scheduleEntry?.models.some((m) => m.modelId === DEFAULT_RECOMMENDED_SCHEDULE_MODEL)
      ? DEFAULT_RECOMMENDED_SCHEDULE_MODEL
      : scheduleEntry?.defaultModelId ?? scheduleEntry?.models[0]?.modelId ?? "");

  const checks = resolveNotificationSettings(current.notifications);
  const desktopEnabled = checks.desktop;
  const autoResume = resolveLennyAutoResume(node?.snapshot?.settings?.lennyAutoResume);
  const codeModeLimits = resolveSynHubCodeModeLimits(
    (node?.snapshot?.settings?.synHubCodeMode ??
      (rawSettings.synHubCodeMode as Partial<SynHubCodeModeSettings> | undefined)) ??
      undefined,
  );
  const isCodeModeDefault =
    codeModeLimits.timeoutMs === DEFAULT_SYN_HUB_CODEMODE_LIMITS.timeoutMs &&
    codeModeLimits.maxToolCalls === DEFAULT_SYN_HUB_CODEMODE_LIMITS.maxToolCalls &&
    codeModeLimits.maxOutputBytes === DEFAULT_SYN_HUB_CODEMODE_LIMITS.maxOutputBytes &&
    codeModeLimits.maxConcurrentCalls === DEFAULT_SYN_HUB_CODEMODE_LIMITS.maxConcurrentCalls;

  function commitCodeModeField(
    draftKey: "timeoutSec" | "maxToolCalls" | "maxOutputKb" | "maxConcurrentCalls",
    rawVal: string,
  ) {
    const num = Number(rawVal);
    setCodeModeDraft((prev) => {
      const next = { ...prev };
      delete next[draftKey];
      return next;
    });
    if (!Number.isFinite(num)) return;
    const nextPatch: Partial<SynHubCodeModeSettings> =
      draftKey === "timeoutSec"
        ? { timeoutMs: resolveSynHubCodeModeLimits({ timeoutMs: Math.round(num * 1000) }).timeoutMs }
        : draftKey === "maxToolCalls"
          ? { maxToolCalls: resolveSynHubCodeModeLimits({ maxToolCalls: Math.round(num) }).maxToolCalls }
          : draftKey === "maxOutputKb"
            ? { maxOutputBytes: resolveSynHubCodeModeLimits({ maxOutputBytes: Math.round(num * 1024) }).maxOutputBytes }
            : { maxConcurrentCalls: resolveSynHubCodeModeLimits({ maxConcurrentCalls: Math.round(num) }).maxConcurrentCalls };
    const settingKey = Object.keys(nextPatch)[0] as keyof SynHubCodeModeSettings;
    if (nextPatch[settingKey] === codeModeLimits[settingKey]) return;
    const labelMap: Record<keyof SynHubCodeModeSettings, string> = {
      timeoutMs: `Code Mode 单次超时 ${Math.round((nextPatch.timeoutMs ?? codeModeLimits.timeoutMs) / 1000)} 秒`,
      maxToolCalls: `Code Mode 最大工具调用 ${nextPatch.maxToolCalls} 次`,
      maxOutputBytes: `Code Mode 输出上限 ${Math.round((nextPatch.maxOutputBytes ?? codeModeLimits.maxOutputBytes) / 1024)} KB`,
      maxConcurrentCalls: `Code Mode 突发并发上限 ${nextPatch.maxConcurrentCalls}`,
    };
    void saveImmediate(
      { synHubCodeMode: nextPatch },
      { synHubCodeMode: { [settingKey]: codeModeLimits[settingKey] } },
      labelMap[settingKey],
    );
  }

  const dirty = Object.keys(throttle).length + Object.keys(patch).length > 0;

  function field(key: string, value: string | boolean) {
    setPatch((old) => ({ ...old, [key]: value }));
  }

  /** Instant-save helper for switches and selects with undoable toast. */
  async function saveImmediate(
    payload: Record<string, unknown>,
    revertPayload: Record<string, unknown>,
    label: string,
    opts?: { sleepBlockerOff?: boolean; dispatchUx?: boolean },
  ) {
    setBusy(true);
    setError("");
    try {
      const values = await governanceClient(nodeId).updateSettings(payload);
      applyWorkbenchEvent(nodeId, {
        type: "settings-updated",
        settings: SafeSettings.parse(values),
      });
      if (opts?.sleepBlockerOff) {
        await window.synDesktop?.setSleepBlocker?.(0, false);
      }
      if (opts?.dispatchUx) {
        window.dispatchEvent(new Event("syn:ux-settings"));
      }
      const receipt = values.receipt;
      const auditId =
        receipt &&
        typeof receipt === "object" &&
        !Array.isArray(receipt) &&
        receipt.undoable &&
        typeof receipt.auditId === "string"
          ? receipt.auditId
          : undefined;
      setRevision((v) => v + 1);
      toast.success(`已生效 · ${label}`, {
        action: {
          label: "撤销",
          onClick: () => {
            void (async () => {
              try {
                if (auditId) {
                  await undoAudit(nodeId, auditId);
                } else {
                  const reverted = await governanceClient(nodeId).updateSettings(revertPayload);
                  applyWorkbenchEvent(nodeId, {
                    type: "settings-updated",
                    settings: SafeSettings.parse(reverted),
                  });
                }
                setRevision((v) => v + 1);
                toast.success(`已撤销 · ${label}`);
              } catch (err) {
                toast.error(errorLabel(err));
              }
            })();
          },
        },
      });
    } catch (e) {
      const msg = errorLabel(e);
      setError(msg);
      toast.error(msg);
    } finally {
      setBusy(false);
    }
  }

  async function submit(undo = false) {
    setBusy(true);
    setError("");
    try {
      if (undo && saved?.auditId) {
        await undoAudit(nodeId, saved.auditId);
        setSaved(undefined);
      } else {
        const values = await governanceClient(nodeId).updateSettings({
          ...patch,
          ...(Object.keys(throttle).length ? { claudeThrottle: throttle } : {}),
        });
        applyWorkbenchEvent(nodeId, {
          type: "settings-updated",
          settings: SafeSettings.parse(values),
        });
        const receipt = values.receipt;
        const auditId =
          receipt && typeof receipt === "object" && !Array.isArray(receipt) && receipt.undoable && receipt.auditId;
        setSaved({ auditId: typeof auditId === "string" ? auditId : undefined });
        toast.success("设置已保存");
      }
      setPatch({});
      setThrottle({});
      setRevision((v) => v + 1);
    } catch (e) {
      setError(errorLabel(e));
    } finally {
      setBusy(false);
    }
  }

  if (isUnifiedConfigSection) {
    return <UnifiedConfigSettingsSection nodeId={nodeId} nodeOnline={resolvedNodeOnline} />;
  }

  if (!data?.data) {
    return (
      <p className={data?.error ? "text-destructive" : "text-muted-foreground"}>
        {data?.error || "正在读取设置…"}{" "}
        {data?.error && (
          <Btn size="xs" onClick={() => setRevision((v) => v + 1)}>
            重试
          </Btn>
        )}
      </p>
    );
  }

  return (
    <Card className="space-y-4 p-4">
      <fieldset disabled={busy} className="grid min-w-0 gap-3.5 sm:grid-cols-2">
        {normalizedSection === "通用与外观" && (
          <>
            <label className="grid gap-1 text-xs">
              <span className="font-medium">{textFields.kbDir}</span>
              <div className="flex gap-2">
                <input
                  className="field"
                  placeholder="留空自动使用 ~/.syn-v2/kb（无需 Obsidian）"
                  value={String(current.kbDir ?? "")}
                  onChange={(e) => field("kbDir", e.target.value)}
                />
                <Btn variant="outline" title="在机器上浏览选择知识库文件夹" onClick={() => setBrowse(true)}>
                  浏览
                </Btn>
              </div>
            </label>

            <label className="grid gap-1 text-xs">
              <span className="font-medium">{textFields.locale}</span>
              <input
                className="field"
                placeholder="留空跟随系统"
                title="例如 zh-CN；留空则跟随系统语言"
                value={String(current.locale ?? "")}
                onChange={(e) => field("locale", e.target.value)}
              />
            </label>

            <label className="grid gap-1 text-xs">
              <span className="flex items-baseline gap-1.5 font-medium">
                <span>主题</span>
                <span className="text-[11px] font-normal text-muted-foreground">（即时保存）</span>
              </span>
              <SelectMenu
                ariaLabel="主题"
                options={options({ system: "跟随系统", light: "浅色", dark: "深色" })}
                value={String(node?.snapshot?.settings?.theme ?? "system")}
                onChange={(v) => {
                  const prevTheme = String(node?.snapshot?.settings?.theme ?? "system");
                  const themeLabel = { system: "主题已改为跟随系统", light: "主题已切为浅色", dark: "主题已切为深色" }[v] ?? "主题已更新";
                  void saveImmediate({ theme: v }, { theme: prevTheme }, themeLabel);
                }}
              />
            </label>

            <div className="hidden sm:block" />

            <div className="flex items-center justify-between gap-3 border-t pt-3 sm:col-span-2">
              <div className="min-w-0">
                <p className="text-xs font-medium">定时任务成功后自动归档</p>
                <p className="text-[11px] text-muted-foreground">出错的定时任务对话会留在列表里提醒你。</p>
              </div>
              <Switch
                label="定时任务成功后自动归档"
                checked={autoArchiveOnSuccess}
                onCheckedChange={(checked) =>
                  void saveImmediate(
                    { autoArchiveOnSuccess: checked },
                    { autoArchiveOnSuccess: !checked },
                    checked ? "开启定时任务自动归档" : "关闭定时任务自动归档",
                  )
                }
              />
            </div>

            <div className="flex items-center justify-between gap-3 border-t pt-3 sm:col-span-2">
              <div className="min-w-0">
                <p className="text-xs font-medium">工作时防止电脑休眠</p>
                <p className="text-[11px] text-muted-foreground">有任务运行时暂时阻止电脑休眠；空闲后自动交回系统电源策略。</p>
              </div>
              <Switch
                label="工作时防止休眠"
                checked={preventSleepWhileWorking}
                onCheckedChange={(checked) =>
                  void saveImmediate(
                    { preventSleepWhileWorking: checked },
                    { preventSleepWhileWorking: !checked },
                    checked ? "开启防休眠保护" : "关闭防休眠保护",
                    { sleepBlockerOff: !checked, dispatchUx: true },
                  )
                }
              />
            </div>
          </>
        )}

        {normalizedSection === "智能体与默认值" && (
          <>
            <p className="text-xs text-muted-foreground sm:col-span-2">
              已安装：
              {entries
                .filter((e) => e.installed)
                .map((e) => e.label + (e.version ? " " + e.version : ""))
                .join("、") || "暂无"}
              {entries.some((e) => !e.installed) &&
                " · 未安装：" +
                  entries
                    .filter((e) => !e.installed)
                    .map((e) => e.label)
                    .join("、")}
            </p>

            <label className="grid gap-1 text-xs">
              <span className="font-medium">默认智能体</span>
              <SelectMenu
                ariaLabel="默认智能体"
                value={agent?.id ?? ""}
                options={entries.filter((e) => e.installed).map((e) => ({ value: e.id, label: e.label }))}
                onChange={(nextId) => {
                  const e = entries.find((item) => item.id === nextId);
                  const model = e?.defaultModelId || e?.models[0]?.modelId;
                  const prevAgent = current.defaultAgent;
                  const prevModel = current.defaultModel;
                  void saveImmediate(
                    { defaultAgent: nextId, ...(model ? { defaultModel: model } : {}) },
                    { ...(prevAgent ? { defaultAgent: prevAgent } : {}), ...(prevModel ? { defaultModel: prevModel } : {}) },
                    `默认智能体 · ${e?.label ?? nextId}`,
                  );
                }}
              />
            </label>

            <label className="grid gap-1 text-xs">
              <span className="font-medium">默认模型</span>
              <SelectMenu
                ariaLabel="默认模型"
                value={String(current.defaultModel ?? agent?.defaultModelId ?? "")}
                options={sortModelsForDisplay(
                  agent?.models ?? [],
                  (m) => ({ id: m.modelId, name: m.name, vendor: m.vendor }),
                  { groupByVendor: true },
                ).map((m) => ({ value: m.modelId, label: m.name }))}
                onChange={(v) => {
                  const prev = current.defaultModel ?? agent?.defaultModelId;
                  void saveImmediate({ defaultModel: v }, { defaultModel: prev }, `默认模型 · ${v}`);
                }}
              />
            </label>

            <label className="grid gap-1 text-xs">
              <span className="font-medium">定时任务默认智能体</span>
              <SelectMenu
                ariaLabel="定时任务默认智能体"
                value={String(scheduleEntryId)}
                options={scheduleEntries.map((e) => ({ value: e.id, label: e.label }))}
                onChange={(nextId) => {
                  const e = scheduleEntries.find((item) => item.id === nextId);
                  const model =
                    (e?.id === DEFAULT_RECOMMENDED_SCHEDULE_ENTRY &&
                    e.models.some((m) => m.modelId === DEFAULT_RECOMMENDED_SCHEDULE_MODEL)
                      ? DEFAULT_RECOMMENDED_SCHEDULE_MODEL
                      : e?.defaultModelId || e?.models[0]?.modelId) ?? "";
                  void saveImmediate(
                    { defaultScheduleEntryId: nextId, ...(model ? { defaultScheduleModelId: model } : {}) },
                    { defaultScheduleEntryId: scheduleEntryId, defaultScheduleModelId: scheduleModelId },
                    `定时默认智能体 · ${e?.label ?? nextId}`,
                  );
                }}
              />
            </label>

            <label className="grid gap-1 text-xs">
              <span className="font-medium">定时任务默认模型</span>
              <SelectMenu
                ariaLabel="定时任务默认模型"
                value={String(scheduleModelId)}
                options={sortModelsForDisplay(
                  scheduleEntry?.models ?? [],
                  (m) => ({ id: m.modelId, name: m.name, vendor: m.vendor }),
                  { groupByVendor: true },
                ).map((m) => ({ value: m.modelId, label: m.name }))}
                onChange={(v) =>
                  void saveImmediate({ defaultScheduleModelId: v }, { defaultScheduleModelId: scheduleModelId }, `定时默认模型 · ${v}`)
                }
              />
            </label>

            <label className="grid gap-1 text-xs sm:col-span-2">
              <span className="font-medium">默认权限</span>
              <SelectMenu
                ariaLabel="默认权限"
                options={(Object.keys(permissionLabels) as (keyof typeof permissionLabels)[]).map((value) => ({
                  value,
                  label: permissionLabels[value],
                  description: permissionHints[value],
                }))}
                value={String(current.defaultPermissionMode ?? "ask")}
                onChange={(v) =>
                  void saveImmediate(
                    { defaultPermissionMode: v },
                    { defaultPermissionMode: current.defaultPermissionMode ?? "ask" },
                    `默认权限 · ${permissionLabels[v as keyof typeof permissionLabels] ?? v}`,
                  )
                }
              />
            </label>

            {/* Merged single row: 自动切号开关 + 单轮上限 + 限频保护 */}
            <div
              data-testid="auto-switch-unified-row"
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-background/45 px-3 py-2.5 sm:col-span-2"
            >
              <div className="flex items-center gap-2.5">
                <Switch
                  label="自动切号"
                  data-testid="auto-switch-master"
                  checked={autoResume.enabled}
                  onCheckedChange={(enabled) =>
                    void saveImmediate(
                      { lennyAutoResume: { enabled } },
                      { lennyAutoResume: { enabled: !enabled } },
                      enabled ? "已开启自动切号" : "已关闭自动切号",
                    )
                  }
                />
                <div>
                  <span className="text-xs font-medium text-foreground">自动切号</span>
                  <p className="text-[11px] text-muted-foreground">遇到额度耗尽或限频时自动换号续跑</p>
                </div>
              </div>

              <div
                data-testid="auto-switch-subcontrols"
                data-disabled={String(!autoResume.enabled)}
                className={cn(
                  "flex flex-wrap items-center gap-3 transition-opacity",
                  !autoResume.enabled && "opacity-45",
                )}
              >
                <div className="flex items-center gap-1.5 text-xs">
                  <span className="text-muted-foreground">单轮上限</span>
                  <SelectMenu
                    ariaLabel="单轮上限"
                    disabled={!autoResume.enabled}
                    value={String(autoResume.maxSwitchesPerTurn)}
                    options={Array.from({ length: 21 }, (_, i) => ({
                      value: String(i),
                      label: i ? `${i} 次` : "0 次（不换号）",
                    }))}
                    onChange={(v) => {
                      const num = Number(v);
                      void saveImmediate(
                        { lennyAutoResume: { maxSwitchesPerTurn: num } },
                        { lennyAutoResume: { maxSwitchesPerTurn: autoResume.maxSwitchesPerTurn } },
                        `单轮上限 ${num} 次`,
                      );
                    }}
                  />
                </div>

                <div className="flex items-center gap-1.5 text-xs">
                  <Switch
                    label="限频保护"
                    data-testid="auto-switch-rate-guard"
                    checked={autoResume.allowWaitForReset}
                    disabled={!autoResume.enabled}
                    onCheckedChange={(allowWaitForReset) =>
                      void saveImmediate(
                        { lennyAutoResume: { allowWaitForReset } },
                        { lennyAutoResume: { allowWaitForReset: !allowWaitForReset } },
                        allowWaitForReset ? "已开启限频保护" : "已关闭限频保护",
                      )
                    }
                  />
                  <span className="text-muted-foreground">限频保护（重置前短暂等待）</span>
                </div>
              </div>
            </div>

            <h3 className="pt-2 text-xs font-semibold sm:col-span-2" title="控制自动化频率，避免账号被风控">
              Claude 官方账号限速
            </h3>
            {(["minIntervalMs", "maxPerMinute", "maxPerHour"] as const).map((k, i) => (
              <label key={k} className="grid gap-1 text-xs">
                {["两次请求最少间隔（毫秒）", "每分钟最多次数", "每小时最多次数"][i]}
                <input
                  type="number"
                  className="field"
                  min={i ? 1 : 15000}
                  max={i === 1 ? 2 : i === 2 ? 20 : undefined}
                  value={throttle[k] ?? node?.snapshot?.settings?.claudeThrottle?.[k] ?? [15000, 2, 20][i]}
                  onChange={(e) => setThrottle({ ...throttle, [k]: Number(e.target.value) })}
                />
              </label>
            ))}

            <div
              data-testid="syn-hub-codemode-fuses"
              className="space-y-3 border-t pt-3 sm:col-span-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                    <span>Syn Hub 批量短代码（Code Mode）保险丝</span>
                    <Tag>即改即存</Tag>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    限制单次 execute_code 沙箱短代码的执行时长、工具调用次数、输出体积与突发并发，防止长循环跑飞或压垮下游 MCP。
                  </p>
                </div>
                <Btn
                  size="xs"
                  variant="outline"
                  data-testid="codemode-reset-defaults"
                  disabled={busy || isCodeModeDefault}
                  onClick={() => {
                    setCodeModeDraft({});
                    void saveImmediate(
                      { synHubCodeMode: { ...DEFAULT_SYN_HUB_CODEMODE_LIMITS } },
                      { synHubCodeMode: { ...codeModeLimits } },
                      "已恢复 Code Mode 默认保险丝（5 分钟 / 50 次 / 36 KB / 6 并发）",
                    );
                  }}
                >
                  恢复默认（5 分钟 / 50 次 / 36 KB / 6 并发）
                </Btn>
              </div>

              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <label className="grid gap-1 text-xs">
                  <span>单次超时秒数（5–1800s）</span>
                  <input
                    type="number"
                    data-testid="codemode-timeout-sec"
                    className="field"
                    min={5}
                    max={1800}
                    value={codeModeDraft.timeoutSec ?? String(Math.round(codeModeLimits.timeoutMs / 1000))}
                    onChange={(e) => setCodeModeDraft((d) => ({ ...d, timeoutSec: e.target.value }))}
                    onBlur={(e) => commitCodeModeField("timeoutSec", e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitCodeModeField("timeoutSec", e.currentTarget.value);
                      }
                    }}
                  />
                </label>

                <label className="grid gap-1 text-xs">
                  <span>最大工具调用次数（1–500）</span>
                  <input
                    type="number"
                    data-testid="codemode-max-calls"
                    className="field"
                    min={1}
                    max={500}
                    value={codeModeDraft.maxToolCalls ?? String(codeModeLimits.maxToolCalls)}
                    onChange={(e) => setCodeModeDraft((d) => ({ ...d, maxToolCalls: e.target.value }))}
                    onBlur={(e) => commitCodeModeField("maxToolCalls", e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitCodeModeField("maxToolCalls", e.currentTarget.value);
                      }
                    }}
                  />
                </label>

                <label className="grid gap-1 text-xs">
                  <span>输出字节上限（4–512 KB）</span>
                  <input
                    type="number"
                    data-testid="codemode-max-output-kb"
                    className="field"
                    min={4}
                    max={512}
                    value={codeModeDraft.maxOutputKb ?? String(Math.round(codeModeLimits.maxOutputBytes / 1024))}
                    onChange={(e) => setCodeModeDraft((d) => ({ ...d, maxOutputKb: e.target.value }))}
                    onBlur={(e) => commitCodeModeField("maxOutputKb", e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitCodeModeField("maxOutputKb", e.currentTarget.value);
                      }
                    }}
                  />
                </label>

                <label className="grid gap-1 text-xs">
                  <span>单脚本突发并发上限（1–32）</span>
                  <input
                    type="number"
                    data-testid="codemode-max-concurrent"
                    className="field"
                    min={1}
                    max={32}
                    value={codeModeDraft.maxConcurrentCalls ?? String(codeModeLimits.maxConcurrentCalls)}
                    onChange={(e) => setCodeModeDraft((d) => ({ ...d, maxConcurrentCalls: e.target.value }))}
                    onBlur={(e) => commitCodeModeField("maxConcurrentCalls", e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitCodeModeField("maxConcurrentCalls", e.currentTarget.value);
                      }
                    }}
                  />
                </label>
              </div>
            </div>
          </>
        )}

        {normalizedSection === "通知与飞书" && (
          <>
            {(Object.keys(flags) as Array<keyof typeof flags>).map((k) => {
              const disabled = k !== "desktop" && !desktopEnabled;
              const checked = checks[k];
              return (
                <div
                  key={k}
                  className={cn(
                    "flex items-center justify-between gap-2 text-xs",
                    k === "desktop" ? "sm:col-span-2 font-medium" : disabled ? "text-muted-foreground opacity-60" : "",
                  )}
                >
                  <span>{flags[k]}</span>
                  <Switch
                    label={flags[k]}
                    disabled={disabled}
                    checked={checked}
                    onCheckedChange={(next) =>
                      void saveImmediate(
                        { notifications: { [k]: next } },
                        { notifications: { [k]: !next } },
                        `${flags[k]}${next ? "已开启" : "已关闭"}`,
                      )
                    }
                  />
                </div>
              );
            })}
            <LocalMute />
          </>
        )}
      </fieldset>

      {browse && node && (
        <NodeDirBrowser
          node={node}
          initialPath={String(current.kbDir ?? "")}
          onClose={() => setBrowse(false)}
          onSelect={(p) => {
            field("kbDir", p);
            setBrowse(false);
          }}
          onNativePick={
            node.config.isLocal
              ? async () => {
                  try {
                    const path = await window.synDesktop?.selectDirectory(wslDefaultBrowsePath(node));
                    if (path) {
                      field("kbDir", node.snapshot?.machine.osKind === "wsl" ? wslPath(path) : path);
                      setBrowse(false);
                    }
                  } catch (e) {
                    setError(errorLabel(e));
                  }
                }
              : undefined
          }
        />
      )}

      {(dirty || saved || error) && (
        <div className="flex flex-wrap items-center gap-3 border-t pt-3">
          {dirty ? (
            <>
              <Btn variant="solid" loading={busy} onClick={() => void submit()}>
                保存修改
              </Btn>
              <Btn
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setPatch({});
                  setThrottle({});
                  setError("");
                }}
              >
                放弃修改
              </Btn>
              {!busy && <span className="text-xs text-warn">文本/限速参数有未保存修改</span>}
            </>
          ) : (
            <span className="text-xs text-muted-foreground">开关与下拉已即时保存 · 支持右下角撤销</span>
          )}
          {saved && !dirty && (
            <span role="status" className="flex items-center gap-2 text-xs text-ok">
              设置已保存
              {saved.auditId && (
                <Btn size="xs" disabled={busy} title="退回到保存前的设置" onClick={() => void submit(true)}>
                  一键撤销
                </Btn>
              )}
            </span>
          )}
          {error && <AlertBanner variant="error">{error}</AlertBanner>}
        </div>
      )}
    </Card>
  );
}
