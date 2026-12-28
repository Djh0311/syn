import { useEffect, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";
import { governanceClient, errorLabel } from "../../store/workbenchStore";
import { AlertBanner, Btn, Switch } from "../../ui";

const schema = z.object({
  configured: z.boolean(),
  maskedUrl: z.string().optional(),
  hasSigningSecret: z.boolean().optional(),
  enabled: z.boolean(),
  events: z.record(z.string(), z.boolean()),
  quietHours: z.object({ enabled: z.boolean(), start: z.string(), end: z.string() }),
  cooldownSec: z.number(),
});

const labels: Record<string, string> = {
  complete: "对话完成",
  error: "对话报错",
  scheduleComplete: "定时任务成功",
  scheduleError: "定时任务失败",
  approval: "待你批准",
  gavel: "落槌确认单",
  jobDead: "后台任务死信",
};

type FeishuConfig = z.infer<typeof schema>;

export function FeishuEventsSettings({ nodeId }: { nodeId: string }) {
  const [config, setConfig] = useState<FeishuConfig>();
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  const request = async (action = "", init?: RequestInit) =>
    governanceClient(nodeId).request("/api/notifications/feishu" + action, schema, init);

  useEffect(() => {
    let alive = true;
    void request()
      .then((v) => {
        if (alive) setConfig(v);
      })
      .catch((e) => {
        if (alive) setMessage("读取飞书设置失败：" + errorLabel(e));
      });
    return () => {
      alive = false;
    };
  }, [nodeId]);

  async function patchImmediate(nextCfg: FeishuConfig, label: string, prevCfg: FeishuConfig) {
    setConfig(nextCfg);
    setBusy(true);
    try {
      const updated = await request("", {
        method: "PATCH",
        body: JSON.stringify({
          enabled: nextCfg.enabled,
          events: nextCfg.events,
          quietHours: nextCfg.quietHours,
          cooldownSec: nextCfg.cooldownSec,
        }),
      });
      setConfig(updated);
      toast.success(`已生效 · ${label}`, {
        action: {
          label: "撤销",
          onClick: () => {
            void request("", {
              method: "PATCH",
              body: JSON.stringify({
                enabled: prevCfg.enabled,
                events: prevCfg.events,
                quietHours: prevCfg.quietHours,
                cooldownSec: prevCfg.cooldownSec,
              }),
            }).then((reverted) => {
              setConfig(reverted);
              toast.success(`已撤销 · ${label}`);
            });
          },
        },
      });
    } catch (e) {
      setConfig(prevCfg);
      setMessage("保存失败：" + errorLabel(e));
    } finally {
      setBusy(false);
    }
  }

  async function clearSigningSecret() {
    if (!config) return;
    setBusy(true);
    try {
      const updated = await request("", {
        method: "PATCH",
        body: JSON.stringify({
          enabled: config.enabled,
          events: config.events,
          quietHours: config.quietHours,
          cooldownSec: config.cooldownSec,
          signingSecret: null,
        }),
      });
      setConfig(updated);
      setSecret("");
      setMessage("已清空签名密钥");
      toast.success("已清空飞书签名密钥");
    } catch (e) {
      setMessage("清空签名密钥失败：" + errorLabel(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveCredentials() {
    if (!config) return;
    setBusy(true);
    try {
      const updated = await request("", {
        method: "PATCH",
        body: JSON.stringify({
          enabled: config.enabled,
          events: config.events,
          quietHours: config.quietHours,
          cooldownSec: config.cooldownSec,
          ...(url ? { webhookUrl: url } : {}),
          ...(secret ? { signingSecret: secret } : {}),
        }),
      });
      setConfig(updated);
      setUrl("");
      setSecret("");
      setMessage("已保存");
      toast.success("飞书推送配置已保存");
    } catch (e) {
      setMessage("保存失败：" + errorLabel(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-testid="feishu-settings-card" className="space-y-3 rounded-xl bg-card p-4 text-xs shadow-[0_1px_2px_rgba(0,0,0,0.03)] dark:shadow-none">
      <div className="space-y-1">
        <h3 className="text-[13.5px] font-semibold text-foreground">统一飞书机器人推送</h3>
        <p className="text-muted-foreground">全站唯一飞书配置入口：仅向飞书发送单向事件通知，不接收入站指令。</p>
      </div>

      {config && (
        <>
          <p className="font-mono text-muted-foreground">{config.configured ? config.maskedUrl : "尚未配置 Webhook"}</p>
          <div className="flex items-center gap-2">
            <Switch
              label="启用飞书通知"
              checked={config.enabled}
              disabled={busy}
              onCheckedChange={(enabled) =>
                void patchImmediate({ ...config, enabled }, enabled ? "启用飞书推送" : "暂停飞书推送", config)
              }
            />
            <span className="font-medium text-foreground">启用飞书通知</span>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="block text-muted-foreground">Webhook URL</span>
              <input
                className="field font-mono"
                type="password"
                autoComplete="off"
                placeholder={config.configured ? "留空则保留已保存地址" : "https://open.feishu.cn/open-apis/bot/v2/hook/..."}
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
            <label className="block space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  签名密钥（可选）{config.hasSigningSecret ? " · 已配置" : ""}
                </span>
                {config.hasSigningSecret && (
                  <Btn
                    size="xs"
                    variant="ghost"
                    data-testid="feishu-clear-signing-secret"
                    disabled={busy}
                    onClick={() => void clearSigningSecret()}
                  >
                    清空签名密钥
                  </Btn>
                )}
              </div>
              <input
                className="field font-mono"
                type="password"
                autoComplete="off"
                placeholder={config.hasSigningSecret ? "已配置签名密钥，留空则保持不变" : "留空则不启用或保持不变"}
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
              />
            </label>
          </div>

          <div className="grid gap-2 pt-1 sm:grid-cols-2">
            {Object.entries(labels).map(([key, label]) => (
              <div key={key} className="flex items-center gap-2">
                <Switch
                  label={label}
                  checked={config.events[key]}
                  disabled={busy || !config.enabled}
                  onCheckedChange={(v) =>
                    void patchImmediate(
                      { ...config, events: { ...config.events, [key]: v } },
                      `飞书 · ${label}`,
                      config,
                    )
                  }
                />
                <span>{label}</span>
              </div>
            ))}
          </div>

          <div className="space-y-2 border-t pt-3">
            <div className="flex items-center gap-2">
              <Switch
                label="静默时段"
                checked={config.quietHours.enabled}
                disabled={busy || !config.enabled}
                onCheckedChange={(enabled) =>
                  void patchImmediate(
                    { ...config, quietHours: { ...config.quietHours, enabled } },
                    enabled ? "开启飞书静默时段" : "关闭飞书静默时段",
                    config,
                  )
                }
              />
              <span>静默时段（本机时间）</span>
            </div>
            <div className="flex flex-wrap items-end gap-3">
              {(["start", "end"] as const).map((k) => (
                <label key={k} className="space-y-1">
                  <span className="block text-muted-foreground">{k === "start" ? "开始时间" : "结束时间"}</span>
                  <input
                    className="field min-w-[9.5rem] w-auto"
                    aria-label={k === "start" ? "静默开始" : "静默结束"}
                    type="time"
                    value={config.quietHours[k]}
                    onChange={(e) => setConfig({ ...config, quietHours: { ...config.quietHours, [k]: e.target.value } })}
                  />
                </label>
              ))}
              <label className="space-y-1">
                <span className="block text-muted-foreground">同对话冷却秒数</span>
                <input
                  className="field w-28"
                  type="number"
                  min={0}
                  max={86400}
                  value={config.cooldownSec}
                  onChange={(e) => setConfig({ ...config, cooldownSec: Number(e.target.value) })}
                />
              </label>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Btn variant="solid" disabled={busy} onClick={() => void saveCredentials()}>
              保存飞书设置
            </Btn>
            <Btn
              variant="outline"
              disabled={busy || !config.configured}
              onClick={() => {
                setBusy(true);
                void governanceClient(nodeId)
                  .request("/api/notifications/feishu/test", z.object({ ok: z.boolean() }), { method: "POST" })
                  .then(() => {
                    setMessage("测试消息已发送");
                    toast.success("测试消息已发送至飞书");
                  })
                  .catch((e) => setMessage("测试消息发送失败：" + errorLabel(e)))
                  .finally(() => setBusy(false));
              }}
            >
              发送测试消息
            </Btn>
          </div>
        </>
      )}

      {message && (
        <AlertBanner variant="info" compact>
          {message}
        </AlertBanner>
      )}
    </div>
  );
}
