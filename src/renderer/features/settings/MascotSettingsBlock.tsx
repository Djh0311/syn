import { useEffect, useState } from "react";
import { toast } from "sonner";
import { AlertBanner, Btn, SelectMenu, Switch } from "../../ui";
import {
  errorLabel,
  useWorkbench,
} from "../../store/workbenchStore";
import { createAndBindDefaultMascotBot } from "../../store/useBotChatController";
import {
  MASCOT_FORMS,
  MASCOT_FORM_LABELS,
  MASCOT_MAX_SCALE,
  MASCOT_MIN_SCALE,
  MASCOT_PREFERRED_BOT_NAMES,
  parseBoundBotKey,
  pickMascotBoundBot,
  sanitizeBoundBotKey,
  type MascotRuntimeView,
  type MascotState,
} from "../../../shared/contracts/mascot";

export function MascotSettingsBlock() {
  const [view, setView] = useState<MascotRuntimeView | null>(null);
  const [message, setMessage] = useState("");
  const [creatingBot, setCreatingBot] = useState(false);
  const nodes = useWorkbench((s) => s.nodes);
  const onlineNodes = Object.values(nodes).filter((n) => n.status === "online");
  const bots = onlineNodes.flatMap((node) =>
    (node.snapshot?.bots ?? []).map((bot) => ({
      key: `${node.config.nodeId}:${bot.botId}`,
      node,
      bot,
      isLocal: node.config.isLocal,
    })),
  );
  const hasDedicatedMascotBot = bots.some((b) => MASCOT_PREFERRED_BOT_NAMES.has(b.bot.name.trim()));
  const fallbackNode = onlineNodes.find((n) => n.config.isLocal) ?? onlineNodes[0];

  useEffect(() => {
    let alive = true;
    void window.synDesktop
      ?.mascotGetState?.()
      .then((next) => {
        if (alive && next) setView(next);
      })
      .catch(() => {
        if (alive) setMessage("桌面小桌宠状态暂不可用");
      });
    const off = window.synDesktop?.onMascotState?.((next) => {
      if (alive) setView(next);
    });
    return () => {
      alive = false;
      off?.();
    };
  }, []);

  if (!window.synDesktop?.mascotGetState) return null;

  async function update(patch: Partial<MascotState>, label?: string) {
    const prevState = view?.state;
    try {
      setMessage("");
      const next = await window.synDesktop?.mascotUpdateState?.(patch);
      if (next) setView(next);
      if (label && prevState) {
        const revertPatch: Partial<MascotState> = {};
        for (const k of Object.keys(patch) as (keyof MascotState)[]) {
          (revertPatch as Record<string, unknown>)[k] =
            k === "boundBotKey" ? (prevState.boundBotKey ?? "") : prevState[k];
        }
        toast.success(`已生效 · ${label}`, {
          action: {
            label: "撤销",
            onClick: () => {
              void window.synDesktop?.mascotUpdateState?.(revertPatch).then((r) => {
                if (r) setView(r);
                toast.success(`已撤销 · ${label}`);
              });
            },
          },
        });
      }
    } catch {
      setMessage("桌宠设置保存失败，请重试");
    }
  }

  const st = view?.state;
  const cleanBoundKey = sanitizeBoundBotKey(st?.boundBotKey);
  const parsedBound = parseBoundBotKey(cleanBoundKey);
  const boundNode = parsedBound ? nodes[parsedBound.nodeId] : undefined;
  const boundCachedBot = parsedBound
    ? boundNode?.snapshot?.bots.find((b) => b.botId === parsedBound.botId)
    : undefined;
  const boundOnlineBot = cleanBoundKey ? pickMascotBoundBot(bots, cleanBoundKey) : undefined;
  const isBoundOffline = Boolean(cleanBoundKey && !boundOnlineBot);
  const autoEffectiveBot = pickMascotBoundBot(bots, undefined);
  const offlineBoundLabel = cleanBoundKey
    ? `${boundCachedBot?.name ?? parsedBound?.botId ?? cleanBoundKey}${boundNode ? ` · ${boundNode.config.label}` : ""}（${boundNode?.status === "online" ? "已不存在" : "离线"}）`
    : "";

  async function handleCreateMascotBot() {
    if (!fallbackNode?.snapshot || creatingBot) return;
    setCreatingBot(true);
    setMessage("");
    try {
      await createAndBindDefaultMascotBot(fallbackNode, {
        persistBinding: async (boundBotKey, created) => {
          await update({ boundBotKey }, `已创建并绑定「${created.name}」`);
        },
      });
    } catch (e) {
      setMessage("创建桌宠助理失败：" + errorLabel(e));
    } finally {
      setCreatingBot(false);
    }
  }

  return (
    <div data-testid="mascot-settings-block" className="space-y-3 rounded-xl bg-card p-4 shadow-[0_1px_2px_rgba(0,0,0,0.03)] dark:shadow-none">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <span className="text-[13.5px] font-semibold">桌面小桌宠</span>
            {view && (
              <span className="text-[11px] text-muted-foreground">
                屏幕自适配（{view.windowSize}px · 左键菜单 / 双击读剪贴板 / 拖拽吸边）
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground">常驻 3D 小桌宠形态、大小与静默隐藏设置，切换后立即生效。</p>
        </div>
        <div className="flex items-center gap-2">
          <Switch
            label="常驻 3D 小桌宠"
            data-testid="mascot-enabled-switch"
            checked={st?.enabled ?? false}
            disabled={!st}
            onCheckedChange={(enabled) => void update({ enabled }, enabled ? "已开启桌面小桌宠" : "已关闭桌面小桌宠")}
          />
        </div>
      </div>

      {st && (
        <div className="flex flex-wrap items-center gap-4 border-t pt-3 text-xs">
          <label className="flex items-center gap-2">
            <span>大小</span>
            <input
              aria-label="桌面小桌宠大小"
              type="range"
              min={MASCOT_MIN_SCALE}
              max={MASCOT_MAX_SCALE}
              step={0.05}
              value={st.sizeScale}
              onChange={(e) => void update({ sizeScale: Number(e.target.value) })}
              className="w-36 cursor-pointer accent-primary"
            />
            <span className="w-10 tabular-nums text-muted-foreground">{Math.round(st.sizeScale * 100)}%</span>
          </label>

          <div className="flex items-center gap-1">
            {MASCOT_FORMS.map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => void update({ form: f }, `桌宠形态 · ${MASCOT_FORM_LABELS[f]}`)}
                className={`rounded-md px-2.5 py-1 text-[11px] transition ${
                  st.form === f
                    ? "bg-foreground text-background"
                    : "bg-secondary text-foreground hover:bg-accent"
                }`}
              >
                {MASCOT_FORM_LABELS[f]}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2 text-muted-foreground">
            <Switch
              label="安静停靠时自动隐藏"
              data-testid="mascot-hide-quiet-switch"
              checked={st.hideWhenQuiet}
              onCheckedChange={(hideWhenQuiet) =>
                void update({ hideWhenQuiet }, hideWhenQuiet ? "安静停靠时自动隐藏已开启" : "安静停靠时自动隐藏已关闭")
              }
            />
            <span>安静停靠时自动隐藏</span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground">绑定机器人</span>
            <SelectMenu
              ariaLabel="小桌宠绑定机器人"
              size="sm"
              className="min-w-[160px]"
              value={st.boundBotKey ?? ""}
              onChange={(val) => {
                const picked = bots.find((b) => b.key === val);
                void update(
                  { boundBotKey: val },
                  picked ? `小桌宠对话已绑定「${picked.bot.name}」` : "小桌宠对话恢复自动绑定",
                );
              }}
              options={[
                {
                  value: "",
                  label: autoEffectiveBot ? `自动（当前：${autoEffectiveBot.bot.name}）` : "自动（优先桌宠助理 / 总控助理）",
                },
                ...(isBoundOffline && cleanBoundKey
                  ? [{ value: cleanBoundKey, label: offlineBoundLabel }]
                  : []),
                ...bots.map((b) => ({
                  value: b.key,
                  label: b.bot.name + (onlineNodes.length > 1 ? ` · ${b.node.config.label}` : ""),
                })),
              ]}
            />
            {isBoundOffline && (
              <span className="text-[11px] text-warn">
                {boundNode?.status === "online" ? "已绑定机器人不可用，桌宠会暂停发送直到改绑" : "已绑定机器离线，桌宠将保留草稿并暂停发送"}
              </span>
            )}
            {!hasDedicatedMascotBot && fallbackNode?.snapshot && (
              <Btn size="xs" variant="outline" loading={creatingBot} onClick={() => void handleCreateMascotBot()}>
                + 新建桌宠助理
              </Btn>
            )}
          </div>
        </div>
      )}

      {message && (
        <AlertBanner compact variant="warning" onDismiss={() => setMessage("")}>
          {message}
        </AlertBanner>
      )}
    </div>
  );
}
