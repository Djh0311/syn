import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  DEFAULT_MASCOT_STATE,
  MASCOT_FORMS,
  MASCOT_FORM_LABELS,
  MASCOT_MAX_SCALE,
  MASCOT_MIN_SCALE,
  type MascotAutoMorphMinutes,
  type MascotClipPayload,
  type MascotMenuMode,
  type MascotMenuPayload,
  type MascotRuntimeView,
  type MascotState,
} from "../../shared/contracts/mascot";

const MORPH_OPTIONS: readonly { label: string; value: MascotAutoMorphMinutes }[] = [
  { label: "关", value: 0 },
  { label: "15m", value: 15 },
  { label: "30m", value: 30 },
  { label: "60m", value: 60 },
];

function SwapIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11 2.5L13.5 5L11 7.5" />
      <path d="M13 5H4.5" />
      <path d="M5 13.5L2.5 11L5 8.5" />
      <path d="M3 11H11.5" />
    </svg>
  );
}

export function MascotMenuApp() {
  const [view, setView] = useState<MascotRuntimeView>({
    state: DEFAULT_MASCOT_STATE,
    windowSize: 104,
    attachAngleDeg: 90,
    upsideDown: false,
    tucked: false,
    patrolling: false,
    menuOpen: true,
    platform: window.synDesktop?.platform ?? "linux",
  });
  const [mode, setMode] = useState<MascotMenuMode>("actions");
  const [clip, setClip] = useState<MascotClipPayload | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const closeTimerRef = useRef<number | null>(null);

  const contentRef = useRef<HTMLDivElement>(null);
  const actionId = useRef(0);

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    let last = 0;
    const measure = () => {
      const height = Math.ceil(content.getBoundingClientRect().height);
      if (!height || last === height) return;
      last = height;
      window.synDesktop?.mascotMenuSize?.(mode, height);
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, [mode]);

  function cancelPendingClose() {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }

  useEffect(() => {
    document.documentElement.classList.add("mascot-menu-window");
    const media = window.matchMedia?.("(prefers-color-scheme: light)");
    const syncTheme = () => {
      const isLight = Boolean(media?.matches);
      document.documentElement.classList.toggle("light", isLight);
      document.documentElement.classList.toggle("dark", !isLight);
    };
    syncTheme();
    media?.addEventListener("change", syncTheme);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        void window.synDesktop?.mascotCloseMenu?.();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.documentElement.classList.remove("mascot-menu-window");
      media?.removeEventListener("change", syncTheme);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  useEffect(() => {
    let alive = true;
    const applyPayload = (payload: MascotMenuPayload) => {
      if (!alive) return;
      cancelPendingClose();
      actionId.current++;
      setMode(payload.mode);
      setClip(payload.clip ?? null);
      setStatus(payload.notice ? { ok: false, text: payload.notice } : null);
    };

    void window.synDesktop?.mascotGetState?.().then((v) => {
      if (alive && v) setView(v);
    });
    const initialId = actionId.current;
    void window.synDesktop?.mascotGetMenuPayload?.().then((p) => {
      if (alive && p && initialId === actionId.current) applyPayload(p);
    });

    const offState = window.synDesktop?.onMascotState?.((next) => {
      if (alive) setView(next);
    });
    const offPayload = window.synDesktop?.onMascotMenuPayload?.((payload) => applyPayload(payload));
    return () => {
      alive = false;
      actionId.current++;
      cancelPendingClose();
      offState?.();
      offPayload?.();
    };
  }, []);

  async function switchMode(next: MascotMenuMode) {
    cancelPendingClose();
    actionId.current++;
    setMode(next);
    setStatus(null);
    await window.synDesktop?.mascotSetMenuMode?.(next);
  }

  async function patchState(patch: Partial<MascotState>) {
    setView((prev) => ({ ...prev, state: { ...prev.state, ...patch } }));
    const updated = await window.synDesktop?.mascotUpdateState?.(patch);
    if (updated) setView(updated);
  }

  async function runAction(
    fn: () => Promise<{ ok: boolean; message: string } | undefined> | undefined,
    autoCloseOnSuccess = true,
  ) {
    if (busy) return;
    const id = ++actionId.current;
    cancelPendingClose();
    setBusy(true);
    try {
      const res = await fn();
      if (!res || id !== actionId.current) return;
      setStatus({ ok: res.ok, text: res.message });
      if (res.ok && autoCloseOnSuccess) {
        cancelPendingClose();
        closeTimerRef.current = window.setTimeout(() => {
          closeTimerRef.current = null;
          void window.synDesktop?.mascotCloseMenu?.();
        }, 900);
      }
    } catch (err) {
      if (id !== actionId.current) return;
      setStatus({ ok: false, text: err instanceof Error ? err.message : "操作失败" });
    } finally {
      setBusy(false);
    }
  }

  const st = view.state;
  const headerLabel =
    mode === "settings"
      ? "外观与设置"
      : mode === "drop-preview"
        ? clip?.source === "drop"
          ? "拖入内容"
          : "剪贴板"
        : "Syn 快捷";

  return (
    <div className="max-h-screen overflow-x-hidden overflow-y-auto bg-transparent select-none [scrollbar-width:none]">
      <div ref={contentRef} className="grid min-w-0 grid-cols-1 p-0.5">
      <div className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-card/95 p-1.5 text-foreground shadow-lg backdrop-blur-md">
        <div className="flex flex-col gap-0.5">
          <div className="flex items-center justify-between px-1 pb-0.5">
            <div className="flex items-center gap-1">
              <span className="text-[10.5px] font-semibold text-muted-foreground">{headerLabel}</span>
              {mode === "settings" && (
                <span className="text-[9.5px] tabular-nums text-muted-foreground">{view.windowSize}px</span>
              )}
            </div>
            <button
              type="button"
              aria-label={mode === "settings" ? "切换到快捷操作" : "切换到外观与设置"}
              title={mode === "settings" ? "切回快捷操作" : "切换外观与设置"}
              onClick={() => void switchMode(mode === "settings" ? "actions" : "settings")}
              className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition hover:bg-accent hover:text-foreground"
            >
              <SwapIcon />
            </button>
          </div>

          {mode === "actions" && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void runAction(() => window.synDesktop?.mascotSaveUrl?.(null))}
                className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-[11px] font-medium transition hover:bg-accent disabled:opacity-50"
              >
                <span>🔗</span>
                <span className="min-w-0 [overflow-wrap:anywhere]">保存当前网页链接</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void runAction(() => window.synDesktop?.mascotQuoteToAi?.(null), false)}
                className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-[11px] font-medium transition hover:bg-accent disabled:opacity-50"
              >
                <span>💬</span>
                <span className="min-w-0 [overflow-wrap:anywhere]">引用文字去问 AI</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void runAction(() => window.synDesktop?.mascotSaveQuoteKb?.(null))}
                className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-[11px] font-medium transition hover:bg-accent disabled:opacity-50"
              >
                <span>📥</span>
                <span className="min-w-0 [overflow-wrap:anywhere]">引用文字存知识库</span>
              </button>

              <div className="my-0.5 h-px bg-border/80" />
              <div className="grid grid-cols-2 gap-1">
                <button
                  type="button"
                  onClick={() => void window.synDesktop?.mascotOpenSpotlight?.()}
                  className="cursor-pointer rounded-md bg-secondary/70 px-1 py-0.5 text-[10.5px] font-medium transition hover:bg-accent"
                >
                  ⚡ 随手聊
                </button>
                <button
                  type="button"
                  onClick={() => void window.synDesktop?.mascotFocusMain?.()}
                  className="cursor-pointer rounded-md bg-secondary/70 px-1 py-0.5 text-[10.5px] font-medium transition hover:bg-accent"
                >
                  🖥 主窗口
                </button>
              </div>
            </>
          )}

          {mode === "drop-preview" && clip && (
            <>
              <div className="max-h-12 overflow-hidden rounded-md border border-border bg-secondary/50 px-1.5 py-1 text-[10px] leading-snug text-foreground">
                {clip.title && <div className="truncate font-semibold">{clip.title}</div>}
                <div className="line-clamp-2 break-all text-muted-foreground">{clip.url || clip.text}</div>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void runAction(() => window.synDesktop?.mascotQuoteToAi?.(clip), false)}
                className="flex w-full cursor-pointer items-center gap-1.5 rounded-md bg-[#e54d2e] px-1.5 py-0.5 text-left text-[11px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
              >
                <span>💬</span>
                <span>引用去问 AI</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void runAction(() =>
                    clip.kind === "url"
                      ? window.synDesktop?.mascotSaveUrl?.(clip)
                      : window.synDesktop?.mascotSaveQuoteKb?.(clip),
                  )
                }
                className="flex w-full cursor-pointer items-center gap-1.5 rounded-md border border-border px-1.5 py-0.5 text-left text-[11px] font-medium transition hover:bg-accent disabled:opacity-50"
              >
                <span>{clip.kind === "url" ? "🔗" : "📥"}</span>
                <span>{clip.kind === "url" ? "保存链接到知识库" : "保存文字到知识库"}</span>
              </button>
            </>
          )}

          {mode === "settings" && (
            <div className="flex flex-col gap-1">
              <label className="flex flex-col gap-0.5 px-0.5">
                <div className="flex items-center justify-between text-[10px]">
                  <span className="text-muted-foreground">大小</span>
                  <span className="tabular-nums text-muted-foreground">{Math.round(st.sizeScale * 100)}%</span>
                </div>
                <input
                  aria-label="桌宠大小"
                  type="range"
                  min={MASCOT_MIN_SCALE}
                  max={MASCOT_MAX_SCALE}
                  step={0.05}
                  value={st.sizeScale}
                  onChange={(e) => void patchState({ sizeScale: Number(e.target.value) })}
                  className="h-1 w-full cursor-pointer accent-[#e54d2e]"
                />
              </label>

              <div className="grid grid-cols-4 gap-1">
                {MASCOT_FORMS.map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => void patchState({ form: f })}
                    className={`cursor-pointer rounded-md py-0.5 text-[10px] font-medium transition ${
                      st.form === f
                        ? "bg-foreground text-background"
                        : "bg-secondary/70 text-foreground hover:bg-accent"
                    }`}
                  >
                    {MASCOT_FORM_LABELS[f]}
                  </button>
                ))}
              </div>

              <div className="flex flex-col gap-0.5">
                <span className="px-0.5 text-[9.5px] text-muted-foreground">自动变身</span>
                <div className="grid grid-cols-4 gap-1">
                  {MORPH_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => void patchState({ autoMorphMinutes: opt.value })}
                      className={`cursor-pointer rounded-md py-0.5 text-[9.5px] font-medium transition ${
                        st.autoMorphMinutes === opt.value
                          ? "bg-foreground text-background"
                          : "bg-secondary/70 text-foreground hover:bg-accent"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-1">
                <button
                  type="button"
                  onClick={() => void patchState({ behaviorMode: "patrol" })}
                  className={`cursor-pointer rounded-md py-0.5 text-[10px] font-medium transition ${
                    st.behaviorMode === "patrol"
                      ? "bg-foreground text-background"
                      : "bg-secondary/70 text-foreground hover:bg-accent"
                  }`}
                >
                  间歇巡逻
                </button>
                <button
                  type="button"
                  onClick={() => void patchState({ behaviorMode: "quiet" })}
                  className={`cursor-pointer rounded-md py-0.5 text-[10px] font-medium transition ${
                    st.behaviorMode === "quiet"
                      ? "bg-foreground text-background"
                      : "bg-secondary/70 text-foreground hover:bg-accent"
                  }`}
                >
                  安静停靠
                </button>
              </div>

              <label className="flex cursor-pointer items-center justify-between rounded-md px-1 py-0.5 text-[10px] hover:bg-accent/50">
                <span>安静停靠时隐藏</span>
                <input
                  type="checkbox"
                  checked={st.hideWhenQuiet}
                  onChange={(e) => void patchState({ hideWhenQuiet: e.target.checked })}
                  className="accent-[#e54d2e]"
                />
              </label>

              <button
                type="button"
                onClick={() => void patchState({ enabled: false })}
                className="cursor-pointer rounded-md px-2 py-0.5 text-center text-[10px] text-muted-foreground transition hover:bg-destructive/10 hover:text-destructive"
              >
                关闭桌宠
              </button>
            </div>
          )}
        </div>

        {status && (
          <div
            role="status"
            className={`mt-0.5 rounded-md px-1.5 py-0.5 text-[9.5px] leading-snug [overflow-wrap:anywhere] ${
              status.ok
                ? "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400"
                : "bg-amber-500/15 text-amber-700 dark:text-amber-300"
            }`}
          >
            {status.text}
          </div>
        )}
      </div>
      </div>
    </div>
  );
}
