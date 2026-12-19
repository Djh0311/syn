import type { FormEvent } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Cookie,
  Eraser,
  Pencil,
  Plus,
  RotateCw,
  ShieldAlert,
} from "lucide-react";
import type { BrowserHumanRequiredReason, BrowserPanelState } from "../../../shared/contracts/browser";
import { Btn, cn } from "../../ui";

function humanReasonLabel(reason: BrowserHumanRequiredReason | string): string {
  switch (reason) {
    case "captcha":
      return "检测到验证码";
    case "two_factor":
      return "需要二次验证 (2FA)";
    case "payment_blocked":
      return "支付/网银页面已转人工";
    case "password_domain_blocked":
      return "密码管理器域已拦截";
    case "human_takeover":
      return "当前由人工接管中";
    case "forbidden_protocol":
      return "受限协议已拦截";
    case "file_picker_required":
      return "需要人工选择文件";
    case "cross_origin_frame":
      return "跨域框架需人工操作";
    default:
      return reason;
  }
}

export interface BrowserToolbarProps {
  hasDesktopApi: boolean;
  state: BrowserPanelState;
  urlInput: string;
  onUrlInputChange: (next: string) => void;
  onUrlFocusChange: (focused: boolean) => void;
  onNavigateSubmit: (e: FormEvent) => void;
  onNavAction: (action: "back" | "forward" | "reload" | "stop") => void;
  onSwitchSpace: (spaceId: string) => void;
  creatingSpace: boolean;
  newSpaceName: string;
  onStartCreateSpace: () => void;
  onCancelCreateSpace: () => void;
  onNewSpaceNameChange: (next: string) => void;
  onCreateSpaceSubmit: (e: FormEvent) => void;
  renamingSpaceId: string | null;
  renameValue: string;
  onStartRenameSpace: () => void;
  onRenameValueChange: (next: string) => void;
  onRenameSubmit: (e: FormEvent) => void;
  onClearActiveSpace: () => void;
  onOpenCookieModal: () => void;
  errorBanner: string | null;
  onDismissError: () => void;
}

export function BrowserToolbar({
  hasDesktopApi,
  state,
  urlInput,
  onUrlInputChange,
  onUrlFocusChange,
  onNavigateSubmit,
  onNavAction,
  onSwitchSpace,
  creatingSpace,
  newSpaceName,
  onStartCreateSpace,
  onCancelCreateSpace,
  onNewSpaceNameChange,
  onCreateSpaceSubmit,
  renamingSpaceId,
  renameValue,
  onStartRenameSpace,
  onRenameValueChange,
  onRenameSubmit,
  onClearActiveSpace,
  onOpenCookieModal,
  errorBanner,
  onDismissError,
}: BrowserToolbarProps) {
  const activeSpace = state.spaces.find((s) => s.spaceId === state.activeSpaceId);
  const activeActivity = activeSpace?.activity;
  const showProgressRow = activeActivity?.status === "running";

  return (
    <>
      {/* Space Switcher Bar */}
      <div className="flex flex-wrap items-center gap-1 border-b border-border/70 bg-secondary/30 px-2.5 py-1.5">
        {state.spaces.map((sp) => {
          const isActive = sp.spaceId === state.activeSpaceId;
          const isRunning = sp.activity?.status === "running";
          const isSpaceHuman = sp.controlMode === "human";
          const statusTitle = isRunning
            ? `${sp.name}（运行中）`
            : isSpaceHuman
              ? `${sp.name}（人工接管中）`
              : `${sp.name} (${sp.partition})`;

          return (
            <button
              key={sp.spaceId}
              type="button"
              data-testid={`browser-space-${sp.spaceId}`}
              aria-pressed={isActive}
              onClick={() => onSwitchSpace(sp.spaceId)}
              className={cn(
                "inline-flex max-w-[136px] items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                isActive
                  ? "bg-primary text-primary-foreground shadow-xs"
                  : "bg-background/70 text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
              title={statusTitle}
            >
              <span className="truncate">{sp.name}</span>
              {isRunning ? (
                <span
                  data-testid={`browser-space-running-${sp.spaceId}`}
                  aria-label="运行中"
                  className={cn(
                    "inline-block size-1.5 shrink-0 animate-pulse rounded-full",
                    isActive ? "bg-primary-foreground" : "bg-emerald-500",
                  )}
                />
              ) : isSpaceHuman ? (
                <span
                  data-testid={`browser-space-human-${sp.spaceId}`}
                  aria-label="人工接管中"
                  className={cn(
                    "inline-block size-1.5 shrink-0 rounded-full",
                    isActive ? "bg-amber-300" : "bg-amber-500",
                  )}
                />
              ) : null}
            </button>
          );
        })}

        {creatingSpace ? (
          <form onSubmit={onCreateSpaceSubmit} className="flex items-center gap-1">
            <input
              type="text"
              autoFocus
              value={newSpaceName}
              onChange={(e) => onNewSpaceNameChange(e.target.value)}
              placeholder="Space 名称"
              aria-label="新 Space 名称"
              className="field h-6 w-24 px-1.5 text-[11px]"
            />
            <Btn type="submit" size="xs" variant="solid">
              确定
            </Btn>
            <Btn type="button" size="xs" variant="ghost" onClick={onCancelCreateSpace}>
              取消
            </Btn>
          </form>
        ) : (
          <Btn
            type="button"
            size="xs"
            variant="ghost"
            aria-label="新建 Space"
            title="新建隔离 Space"
            onClick={onStartCreateSpace}
            className="h-6 px-1.5 text-[11px]"
          >
            <Plus size={12} />
            <span>新建</span>
          </Btn>
        )}

        <div className="ml-auto flex items-center gap-1">
          {renamingSpaceId ? (
            <form onSubmit={onRenameSubmit} className="flex items-center gap-1">
              <input
                type="text"
                autoFocus
                value={renameValue}
                onChange={(e) => onRenameValueChange(e.target.value)}
                aria-label="重命名 Space"
                className="field h-6 w-24 px-1.5 text-[11px]"
              />
              <Btn type="submit" size="xs" variant="solid">
                保存
              </Btn>
            </form>
          ) : (
            <Btn
              type="button"
              size="xs"
              variant="ghost"
              aria-label="重命名当前 Space"
              title="重命名当前 Space"
              onClick={onStartRenameSpace}
              className="h-6 px-1.5"
            >
              <Pencil size={11} />
            </Btn>
          )}
          <Btn
            type="button"
            size="xs"
            variant="ghost"
            aria-label="清空当前 Space"
            title="清空当前 Space 会话与 Cookie"
            onClick={onClearActiveSpace}
            className="h-6 px-1.5 text-muted-foreground hover:text-foreground"
          >
            <Eraser size={11} />
          </Btn>
        </div>
      </div>

      {/* Navigation Bar */}
      <div className="flex items-center gap-1.5 border-b border-border/70 px-2.5 py-1.5">
        <Btn
          type="button"
          size="xs"
          variant="ghost"
          aria-label="后退"
          disabled={hasDesktopApi ? !state.canGoBack : false}
          onClick={() => onNavAction("back")}
          className="size-6 justify-center px-0"
        >
          <ArrowLeft size={13} />
        </Btn>
        <Btn
          type="button"
          size="xs"
          variant="ghost"
          aria-label="前进"
          disabled={hasDesktopApi ? !state.canGoForward : false}
          onClick={() => onNavAction("forward")}
          className="size-6 justify-center px-0"
        >
          <ArrowRight size={13} />
        </Btn>
        <Btn
          type="button"
          size="xs"
          variant="ghost"
          aria-label={state.loading ? "停止加载" : "刷新"}
          title={state.loading ? "停止加载" : "刷新"}
          onClick={() => onNavAction(state.loading ? "stop" : "reload")}
          className="size-6 justify-center px-0"
        >
          <RotateCw size={12} className={state.loading ? "animate-spin" : undefined} />
        </Btn>

        <form onSubmit={onNavigateSubmit} className="min-w-0 flex-1">
          <input
            type="text"
            aria-label="浏览器地址栏"
            value={urlInput}
            onFocus={() => onUrlFocusChange(true)}
            onBlur={() => onUrlFocusChange(false)}
            onChange={(e) => onUrlInputChange(e.target.value)}
            placeholder="输入网址并回车导航…"
            className="field h-7 w-full px-2.5 font-mono text-[11px]"
          />
        </form>

        <Btn
          type="button"
          size="xs"
          variant="outline"
          data-testid="browser-cookie-import-btn"
          onClick={onOpenCookieModal}
          title="一键 Cookie 继承"
          className="h-7 shrink-0 gap-1 px-2 text-[11px]"
        >
          <Cookie size={12} />
          <span>Cookie</span>
        </Btn>
      </div>

      {showProgressRow && (
        <div
          role="status"
          data-testid="browser-activity-progress"
          className="flex items-center gap-1.5 border-b border-border/60 bg-primary/5 px-2.5 py-1 text-[10.5px] text-foreground"
        >
          <span className="inline-block size-1.5 shrink-0 animate-pulse rounded-full bg-emerald-500" aria-hidden />
          <span className="shrink-0 font-medium">{activeSpace?.name ?? state.activeSpaceId}</span>
          {typeof activeActivity?.stepIndex === "number" && typeof activeActivity?.totalSteps === "number" && (
            <span className="shrink-0 font-mono text-muted-foreground">
              [{activeActivity.stepIndex + 1}/{activeActivity.totalSteps}]
            </span>
          )}
          <span className="truncate text-muted-foreground">
            {activeActivity?.summary || "AI 正在执行浏览器任务…"}
          </span>
        </div>
      )}

      {state.humanRequired && (
        <div
          role="status"
          data-testid="browser-human-required-banner"
          className="flex items-start gap-2 border-b border-warn/30 bg-warn/10 px-2.5 py-1.5 text-[11px] text-warn"
        >
          <ShieldAlert size={13} className="mt-0.5 shrink-0" aria-hidden />
          <div className="min-w-0">
            <span className="font-medium">{humanReasonLabel(state.humanRequired.reason)}：</span>
            <span>{state.humanRequired.detail}</span>
          </div>
        </div>
      )}

      {errorBanner && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-2.5 py-1 text-[11px] text-destructive"
        >
          <span className="truncate">{errorBanner}</span>
          <button type="button" onClick={onDismissError} className="shrink-0 underline">
            忽略
          </button>
        </div>
      )}
    </>
  );
}
