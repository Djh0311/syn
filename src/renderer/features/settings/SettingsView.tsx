import { useCallback, useEffect, useState } from "react";
import { Layers } from "lucide-react";
import { toast } from "sonner";
import { parseSentryDsn } from "../../../shared/sentrySanitize";
import { SHORTCUT_GROUPS, formatShortcutKeys } from "../../store/keyboardFlow";
import { errorLabel, governanceClient, useNodeRead, usePageNode } from "../../store/workbenchStore";
import { setTelemetryConfig, useTelemetryConfig } from "../../telemetry/telemetryState";
import { AlertBanner, Btn, PageHeader, SelectMenu, Switch, usePaneResize, useUiPersistedState } from "../../ui";
import { SelectorDiagnostic } from "../../widgets/AccountCard/SelectorDiagnostic";
import { FeishuEventsSettings } from "./FeishuEventsSettings";
import { MascotSettingsBlock } from "./MascotSettingsBlock";
import { SettingsPanel } from "./SettingsPanel";

const sections = [
  "通用与外观",
  "智能体与默认值",
  "通知与飞书",
  "快捷键与唤起",
  "统一配置与规则",
  "诊断与高级",
] as const;

type SettingsSection = (typeof sections)[number];

const LEGACY_SECTION_MAP: Record<string, SettingsSection> = {
  "通用与外观": "通用与外观",
  "智能体与默认值": "智能体与默认值",
  "通知": "通知与飞书",
  "通知与飞书": "通知与飞书",
  "快捷键": "快捷键与唤起",
  "快捷键与唤起": "快捷键与唤起",
  "统一配置与规则": "统一配置与规则",
  "诊断与高级": "诊断与高级",
};

const isSettingsSection = (v: unknown): v is SettingsSection =>
  typeof v === "string" && (sections as readonly string[]).includes(v);

const isMac = () => /mac|darwin/i.test(globalThis.window?.synDesktop?.platform ?? globalThis.navigator?.platform ?? "");

export function SettingsView({
  machines,
  gateway: _gateway,
  trash: _trash,
  openMcp: _openMcp,
}: {
  machines: () => void;
  gateway: () => void;
  trash: () => void;
  openMcp?: () => void;
}) {
  const { nodeId, online, choose } = usePageNode();
  const [section, setSection] = useUiPersistedState<SettingsSection>("syn-ui:settings-section", sections[0], isSettingsSection);

  useEffect(() => {
    try {
      const raw = globalThis.localStorage?.getItem("syn-ui:settings-section");
      if (raw && !isSettingsSection(raw) && LEGACY_SECTION_MAP[raw]) {
        setSection(LEGACY_SECTION_MAP[raw]);
      }
    } catch {
      /* ignore storage errors */
    }
  }, [setSection]);

  const navPane = usePaneResize({
    storageKey: "syn-settings-nav-width",
    label: "调整设置分类导航宽度",
    initial: 176,
    min: 140,
    max: 300,
    side: "left",
  });

  const showMachinePicker = online.length > 1 && !["快捷键与唤起", "诊断与高级"].includes(section);

  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
      <PageHeader
        title="设置"
        sub="开关与下拉即改即生效 · 支持撤销"
        right={
          showMachinePicker && (
            <SelectMenu
              ariaLabel="机器"
              value={nodeId}
              options={online.map((n) => ({ value: n.config.nodeId, label: n.config.label }))}
              onChange={choose}
            />
          )
        }
      />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <nav
          id={navPane.paneId}
          aria-label="设置分类"
          className="flex shrink-0 flex-col items-stretch gap-0.5 overflow-y-auto border-r bg-sidebar/30 p-2.5"
          style={{ width: navPane.width }}
        >
          {sections.map((s) => (
            <button
              key={s}
              type="button"
              data-testid={s === "统一配置与规则" ? "settings-nav-unified-config" : undefined}
              aria-current={s === section ? "page" : undefined}
              className={
                "flex items-center justify-between gap-1.5 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors " +
                (s === section
                  ? "bg-card font-medium text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground")
              }
              onClick={() => setSection(s)}
            >
              <span className="flex min-w-0 items-center gap-1.5 truncate">
                {s === "统一配置与规则" && <Layers className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />}
                <span className="truncate">{s}</span>
              </span>
            </button>
          ))}
        </nav>
        {navPane.separator}
        <section className="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto px-6 py-4 text-[13px]">
          <h2 className="text-[15px] font-semibold">{section}</h2>

          {section === "快捷键与唤起" ? (
            <div className="space-y-4">
              <SpotlightSettings nodeId={nodeId || "local"} />
              <div className="grid w-full grid-cols-1 gap-4 lg:grid-cols-2">
                {SHORTCUT_GROUPS.map((group) => (
                  <section
                    key={group.group}
                    className="rounded-xl bg-card p-4 shadow-[0_1px_2px_rgba(0,0,0,0.03)] dark:shadow-none"
                  >
                    <h3 className="mb-2 text-xs font-medium text-muted-foreground">{group.group}</h3>
                    <table className="w-full">
                      <tbody>
                        {group.items.map((item) => (
                          <tr key={item.label} className="border-b border-border/40 last:border-0">
                            <td className="py-1.5 pr-4">{item.label}</td>
                            <td className="py-1.5 text-right">
                              <kbd className="rounded hairline bg-background px-1.5 py-0.5 font-mono text-xs">
                                {formatShortcutKeys(item.keys, isMac())}
                              </kbd>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </section>
                ))}
              </div>
            </div>
          ) : section === "诊断与高级" ? (
            <div className="space-y-4">
              {nodeId && <SelectorDiagnostic key={nodeId} nodeId={nodeId} />}
              <TelemetrySettings />
            </div>
          ) : !nodeId ? (
            <p className="text-muted-foreground">
              还没有连接机器{" "}
              <Btn size="xs" variant="outline" onClick={machines}>
                添加机器
              </Btn>
            </p>
          ) : section === "通用与外观" ? (
            <div className="space-y-4">
              <SettingsPanel key={nodeId + section} section={section} nodeId={nodeId} />
              <MascotSettingsBlock />
            </div>
          ) : section === "通知与飞书" ? (
            <div className="space-y-4">
              <AlertBanner variant="info">
                全站唯一通知入口：统一管理本机桌面提醒与飞书机器人单向事件推送。
              </AlertBanner>
              <UxSettings key={nodeId} nodeId={nodeId} />
              <SettingsPanel key={nodeId + section} section={section} nodeId={nodeId} />
              <FeishuEventsSettings key={"feishu-" + nodeId} nodeId={nodeId} />
            </div>
          ) : section === "统一配置与规则" ? (
            <SettingsPanel
              key={nodeId + section}
              section={section}
              nodeId={nodeId}
              nodeOnline={online.some((n) => n.config.nodeId === nodeId)}
            />
          ) : (
            <SettingsPanel key={nodeId + section} section={section} nodeId={nodeId} />
          )}
        </section>
      </div>
    </main>
  );
}

export function TelemetrySettings() {
  const config = useTelemetryConfig();
  const [dsn, setDsn] = useState("");
  const status = !config.sentryDsn ? "未配置" : parseSentryDsn(config.sentryDsn) ? "已配置" : "格式无效";

  function save(patch: Parameters<typeof setTelemetryConfig>[0], label?: string, prevPatch?: Parameters<typeof setTelemetryConfig>[0]) {
    void setTelemetryConfig(patch)
      .then(({ persisted }) => {
        if (!persisted) {
          toast.error("已在本次运行关闭，但保存到本机失败；重启后可能恢复为开启");
          return;
        }
        if (label && prevPatch) {
          toast.success(`已生效 · ${label}`, {
            action: {
              label: "撤销",
              onClick: () => {
                void setTelemetryConfig(prevPatch).then(() => toast.success(`已撤销 · ${label}`));
              },
            },
          });
        }
      })
      .catch(() => toast.error("开启失败，未生效"));
  }

  return (
    <div className="max-w-2xl space-y-3 rounded-xl bg-card p-4 shadow-[0_1px_2px_rgba(0,0,0,0.03)] dark:shadow-none">
      <p className="text-xs text-muted-foreground">
        默认离线。仅在手动开启后记录交互诊断数据。启用 Sentry 并配置 DSN 后可上报错误与性能数据，不含录屏回放。
      </p>
      {([
        ["sensorEnabled", "交互摩擦传感器"],
        ["sentryEnabled", "错误与性能上报（Sentry）"],
      ] as const).map(([key, label]) => (
        <div key={key} className="flex min-h-8 items-center justify-between gap-3">
          <span>{label}</span>
          <Switch
            label={label}
            checked={config[key]}
            onCheckedChange={(v) => save({ [key]: v }, label, { [key]: !v })}
          />
        </div>
      ))}
      <div className="flex items-center gap-2 pt-1">
        <label className="flex flex-1 items-center gap-2">
          DSN（可选）
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            data-sensor-ignore="true"
            maxLength={512}
            className="min-w-0 flex-1 rounded border bg-background px-2 py-1"
            value={dsn}
            onChange={(e) => setDsn(e.target.value)}
          />
        </label>
        <span className="text-xs text-muted-foreground">{status}</span>
        <Btn
          variant="outline"
          disabled={!dsn.trim()}
          onClick={() => {
            save({ sentryDsn: dsn.trim() }, "Sentry DSN 已更新", { sentryDsn: config.sentryDsn });
            setDsn("");
          }}
        >
          保存
        </Btn>
        <Btn
          onClick={() => {
            const prev = config.sentryDsn;
            setDsn("");
            save({ sentryDsn: "" }, "已清空 Sentry DSN", { sentryDsn: prev });
          }}
        >
          清空
        </Btn>
      </div>
    </div>
  );
}

function UxSettings({ nodeId }: { nodeId: string }) {
  const [revision, refresh] = useState(0);
  const data = useNodeRead(
    nodeId,
    revision,
    useCallback(() => governanceClient(nodeId).getSettings(), [nodeId]),
  );
  const [busy, setBusy] = useState(false);

  return (
    <div className="rounded-xl bg-card p-4 shadow-[0_1px_2px_rgba(0,0,0,0.03)] dark:shadow-none">
      {([["audioChimes", "轻提示音"]] as const).map(([key, label]) => {
        const current = data?.data?.[key] !== false;
        return (
          <div key={key} className="flex items-center justify-between gap-2">
            <div>
              <p className="text-xs font-medium">{label}</p>
              <p className="text-[11px] text-muted-foreground">非静音时段在收到重要事件时播放轻柔提示音。</p>
            </div>
            <Switch
              label={label}
              disabled={busy || !data?.data}
              checked={current}
              onCheckedChange={(checked) => {
                void (async () => {
                  setBusy(true);
                  try {
                    await governanceClient(nodeId).updateSettings({ [key]: checked });
                    window.dispatchEvent(new Event("syn:ux-settings"));
                    refresh((v) => v + 1);
                    toast.success(`已生效 · ${checked ? "开启轻提示音" : "关闭轻提示音"}`, {
                      action: {
                        label: "撤销",
                        onClick: () => {
                          void governanceClient(nodeId)
                            .updateSettings({ [key]: !checked })
                            .then(() => {
                              window.dispatchEvent(new Event("syn:ux-settings"));
                              refresh((v) => v + 1);
                              toast.success("已撤销 · 轻提示音设置已恢复");
                            });
                        },
                      },
                    });
                  } catch (err) {
                    toast.error(errorLabel(err));
                  } finally {
                    setBusy(false);
                  }
                })();
              }}
            />
          </div>
        );
      })}
    </div>
  );
}

type AcceleratorKeyEvent = {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
};

const modifierKeys = new Set(["Control", "Meta", "Alt", "Shift"]);
const acceleratorCodeNames: Record<string, string> = {
  Space: "Space",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Enter: "Enter",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
};

function acceleratorKeyFromCode(code: string | undefined): string | null {
  if (!code) return null;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^F(?:[1-9]|1\d|2[0-4])$/.test(code)) return code;
  if (/^Numpad\d$/.test(code)) return "num" + code.slice(6);
  const numpad: Record<string, string> = {
    NumpadDecimal: "numdec",
    NumpadAdd: "numadd",
    NumpadSubtract: "numsub",
    NumpadMultiply: "nummult",
    NumpadDivide: "numdiv",
  };
  return numpad[code] ?? acceleratorCodeNames[code] ?? null;
}

function acceleratorKeyFromKey(key: string): string | null {
  const named: Record<string, string> = {
    " ": "Space",
    Space: "Space",
    space: "Space",
    Spacebar: "Space",
    ArrowUp: "Up",
    ArrowDown: "Down",
    ArrowLeft: "Left",
    ArrowRight: "Right",
    Escape: "Esc",
    Delete: "Delete",
    Backspace: "Backspace",
    Enter: "Enter",
    Tab: "Tab",
    "+": "Plus",
  };
  if (named[key]) return named[key];
  if (key.length !== 1) return null;
  if (/^[a-z0-9]$/i.test(key)) return key.toUpperCase();
  const charCode = key.charCodeAt(0);
  return charCode >= 33 && charCode <= 126 ? key : null;
}

export function acceleratorFromKeyEvent(event: AcceleratorKeyEvent): string | null {
  if (modifierKeys.has(event.key)) return null;
  if (!(event.ctrlKey || event.altKey || event.metaKey)) return null;
  const key = acceleratorKeyFromCode(event.code) ?? acceleratorKeyFromKey(event.key);
  if (!key) return null;
  const mac = isMac();
  const modifiers = mac
    ? [
        event.metaKey ? "Command" : "",
        event.ctrlKey ? "Control" : "",
        event.altKey ? "Alt" : "",
        event.shiftKey ? "Shift" : "",
      ]
    : [
        event.ctrlKey ? "CommandOrControl" : "",
        event.metaKey ? "Super" : "",
        event.altKey ? "Alt" : "",
        event.shiftKey ? "Shift" : "",
      ];
  return [...modifiers.filter(Boolean), key].join("+");
}

export function SpotlightSettings(_props: { nodeId: string }) {
  const [status, setStatus] = useState<Awaited<ReturnType<NonNullable<Window["synDesktop"]>["configureSpotlight"]>>>();
  const [accelerator, setAccelerator] = useState("");
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const platform = window.synDesktop?.platform ?? "";
  const fallback = platform === "darwin" ? "Alt+Space" : "Ctrl+Alt+Space";

  useEffect(() => {
    let alive = true;
    void window.synDesktop
      ?.spotlightStatus?.()
      ?.then((s) => {
        if (alive && s) {
          setStatus(s);
          setAccelerator(s.accelerator);
        }
      })
      .catch(() => setMessage("全局快捷键状态暂不可用"));
    return () => {
      alive = false;
    };
  }, []);

  async function save(enabled: boolean) {
    setBusy(true);
    try {
      if (!window.synDesktop?.configureSpotlight) throw Error("桌面桥接不可用");
      const next = await window.synDesktop.configureSpotlight(enabled, accelerator);
      setStatus(next);
      setAccelerator(next.accelerator);
      const failed = next.conflict || next.ok === false || next.persisted === false;
      setMessage(next.conflict ? "" : failed ? next.error || "快捷键保存失败，已回滚原设置" : "快捷键已保存");
    } catch (err) {
      setMessage(errorLabel(err));
    } finally {
      setBusy(false);
    }
  }

  function capture(event: React.KeyboardEvent<HTMLInputElement>) {
    if (!recording) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      setRecording(false);
      event.currentTarget.blur();
      return;
    }
    const next = acceleratorFromKeyEvent(event);
    if (!next) {
      if (!modifierKeys.has(event.key)) {
        setMessage(
          event.ctrlKey || event.altKey || event.metaKey
            ? "这个组合键不能用作全局快捷键"
            : "全局快捷键需要包含 Ctrl、Alt 或 Command",
        );
      }
      return;
    }
    setAccelerator(next);
    setMessage("");
    setRecording(false);
    event.currentTarget.blur();
  }

  return (
    <div className="space-y-2.5 rounded-xl bg-card p-4 shadow-[0_1px_2px_rgba(0,0,0,0.03)] dark:shadow-none">
      <div className="flex items-center gap-2">
        <Switch
          label="全局悬浮窗 Spotlight"
          checked={status?.enabled ?? false}
          disabled={busy || !status}
          onCheckedChange={(v) => void save(v)}
        />
        <span className="font-medium">全局悬浮窗 Spotlight</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2">
          唤起快捷键
          <input
            aria-label="唤起快捷键"
            value={recording ? "请按新的组合键…" : accelerator}
            readOnly
            onFocus={() => {
              setRecording(true);
              setMessage("");
            }}
            onBlur={() => setRecording(false)}
            onKeyDown={capture}
            className="w-56 rounded border bg-background px-2 py-1 font-mono text-xs"
            title="聚焦后按下组合键；Esc 取消录制"
          />
        </label>
        <Btn variant="outline" disabled={busy || !status || !accelerator.trim()} onClick={() => void save(status?.enabled ?? true)}>
          保存快捷键
        </Btn>
        <Btn size="xs" disabled={busy || !status || accelerator === fallback} onClick={() => setAccelerator(fallback)}>
          重置默认
        </Btn>
      </div>
      <p className="text-[11px] text-muted-foreground">例如 Alt+Space 或 CommandOrControl+Shift+Space；录制时按 Esc 取消。</p>
      {status?.conflict && (
        <p role="status" className="text-xs text-warn">
          快捷键冲突：{status.error || `${status.accelerator} 已被系统或其他软件占用`}，请换一个组合键。
        </p>
      )}
      {message && (
        <p role="status" className="text-xs text-muted-foreground">
          {message}
        </p>
      )}
    </div>
  );
}
