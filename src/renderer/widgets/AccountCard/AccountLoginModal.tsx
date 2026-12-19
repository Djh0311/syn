import { Copy, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import type { GatewayCliDiscoveryItem } from "../../../shared/protocol";
import { ProviderBrandIcon } from "../BrandIcons";
import { humanizeError } from "../../store/errorHumanize";
import { entryLabel } from "../../store/gatewayLabels";
import { TruncatedText } from "../../ui";
import { Btn, Modal, Seg, cn } from "../../ui";

export type LoginSessionView = {
  agent: string;
  sessionId: string;
  state: "running" | "completed" | "cancelled" | "failed";
  url?: string | null;
  urlRejected?: boolean;
  userCode?: string | null;
  instructions?: string | null;
  warning?: string | null;
  error?: string | null;
};

export function AccountLoginBanner({
  session,
  safeUrl,
  rejectedLoginUrl,
  locked,
  onOpenExternalError,
  onCancel,
}: {
  session: LoginSessionView;
  safeUrl: string | undefined;
  rejectedLoginUrl: boolean;
  locked: boolean;
  onOpenExternalError: (err: unknown) => void;
  onCancel: () => void;
}) {
  return (
    <div
      role="status"
      data-testid="account-login-banner"
      className="sticky top-2 z-30 flex flex-wrap items-center gap-2 rounded-lg border border-primary/25 bg-card/95 px-3 py-2 text-xs shadow-md backdrop-blur-sm"
    >
      <ProviderBrandIcon id={normalizeBrandId(session.agent)} className="size-3.5 shrink-0" />
      <span className="font-medium">
        {entryLabel(session.agent)} · 登录状态：
        {{ running: "等待官方登录", completed: "已完成", cancelled: "已取消", failed: "失败" }[session.state]}
      </span>
      {session.state === "running" && session.userCode && (
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded bg-accent px-1.5 py-0.5 font-mono text-[11px]"
          title="复制验证码"
          onClick={() =>
            void navigator.clipboard
              .writeText(session.userCode!)
              .then(() => toast.success("已复制验证码"))
              .catch(() => toast.error("复制失败"))
          }
        >
          <Copy size={11} aria-hidden />
          {session.userCode}
        </button>
      )}
      {session.state === "running" && session.instructions && (
        <span className="min-w-0 flex-1 text-muted-foreground">{session.instructions}</span>
      )}
      {session.state === "failed" && session.error && (
        <span className="min-w-0 flex-1 text-destructive">{humanizeError(session.error).headline}</span>
      )}
      <div className="ml-auto flex shrink-0 flex-wrap items-center gap-2">
        {safeUrl && session.state === "running" && (
          <a
            href={safeUrl}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="account-login-open-link"
            className="inline-flex h-6 items-center gap-1.5 whitespace-nowrap rounded-md bg-primary px-2.5 text-[11px] font-medium text-primary-foreground transition-colors hover:opacity-90 active:scale-[.98]"
            onClick={(e) => {
              if (window.synDesktop) {
                e.preventDefault();
                void window.synDesktop.openExternal(safeUrl).catch(onOpenExternalError);
              }
            }}
          >
            打开官方登录页面
          </a>
        )}
        {rejectedLoginUrl && session.state === "running" && (
          <span data-testid="account-login-rejected-url" className="text-warn">
            官方登录链接未通过安全域名校验，已拦截
          </span>
        )}
        {session.state === "running" && (
          <Btn size="xs" variant="outline" disabled={locked} onClick={onCancel}>
            取消登录
          </Btn>
        )}
      </div>
    </div>
  );
}

export function AccountLoginModal({
  mode,
  setMode,
  modalLoginWait,
  setModalLoginWait,
  session,
  rejectedLoginUrl,
  source,
  setSource,
  sourceChoices,
  host,
  setHost,
  files,
  setFiles,
  accessOnly,
  setAccessOnly,
  isRotatingSource,
  discovery,
  discoveryLoading,
  busy,
  locked,
  canSubmitImport,
  isValidSource,
  onCancelLogin,
  onConfirmImport,
  onConfirmLogin,
  onImportDiscovered,
}: {
  mode: "login" | "import" | null;
  setMode: (next: "login" | "import" | null) => void;
  modalLoginWait: boolean;
  setModalLoginWait: (next: boolean) => void;
  session?: LoginSessionView;
  rejectedLoginUrl: boolean;
  source: string;
  setSource: (next: string) => void;
  sourceChoices: { id: string; name: string }[];
  host: string;
  setHost: (next: string) => void;
  files: string;
  setFiles: (next: string) => void;
  accessOnly: boolean;
  setAccessOnly: (next: boolean) => void;
  isRotatingSource: boolean;
  discovery: { items: GatewayCliDiscoveryItem[]; warnings?: string[] };
  discoveryLoading: boolean;
  busy: boolean;
  locked: boolean;
  canSubmitImport: boolean;
  isValidSource: boolean;
  onCancelLogin: () => void;
  onConfirmImport: () => void;
  onConfirmLogin: () => void;
  onImportDiscovered: (item: GatewayCliDiscoveryItem) => void;
}) {
  return (
    <Modal
      open={mode !== null}
      title={mode === "import" ? "导入账号" : "添加账号 / 重新登录"}
      onClose={() => {
        if (!busy) {
          setModalLoginWait(false);
          setMode(null);
        }
      }}
      footer={
        modalLoginWait && mode === "login" && session?.state === "running" ? (
          <>
            <Btn variant="outline" disabled={locked} onClick={onCancelLogin}>
              取消登录
            </Btn>
            <Btn
              variant="solid"
              onClick={() => {
                setModalLoginWait(false);
                setMode(null);
              }}
            >
              后台等待
            </Btn>
          </>
        ) : (
          <>
            <Btn
              variant="outline"
              disabled={busy}
              onClick={() => {
                setModalLoginWait(false);
                setMode(null);
              }}
            >
              取消
            </Btn>
            <Btn
              variant="solid"
              loading={busy}
              disabled={locked || !isValidSource || !source || (mode === "import" && !canSubmitImport)}
              onClick={() => {
                if (mode === "import") onConfirmImport();
                else onConfirmLogin();
              }}
            >
              确认{mode === "import" ? "导入" : "登录"}
            </Btn>
          </>
        )
      }
    >
      <div className="space-y-3 text-sm">
        {!modalLoginWait && mode !== null && (
          <Seg
            value={mode}
            onChange={(m) => setMode(m)}
            options={[
              { v: "login", l: "官方登录" },
              { v: "import", l: "导入账号" },
            ]}
          />
        )}
        {modalLoginWait && mode === "login" && session?.state === "running" ? (
          <div data-testid="login-modal-polling" className="space-y-2 rounded-lg hairline bg-accent/35 p-3 text-xs">
            <div className="flex items-center gap-2 font-medium">
              <RefreshCw size={14} className="animate-spin text-primary" />
              {rejectedLoginUrl ? (
                <span className="text-warn">官方登录链接未通过安全域名校验，已拦截</span>
              ) : (
                <span>已打开 {entryLabel(session.agent)} 官方授权页，正在等待完成…</span>
              )}
            </div>
            {session.instructions && <p className="text-muted-foreground">{session.instructions}</p>}
            <p className="text-[11px] text-muted-foreground">授权完成后本窗口会自动关闭并刷新账号列表。</p>
          </div>
        ) : (
          <>
            {sourceChoices.length > 1 ? (
              <div className="space-y-1.5">
                <span className="text-xs text-muted-foreground">选择厂商</span>
                <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="账号来源">
                  {sourceChoices.map((s) => {
                    const active = source === s.id;
                    const canonical = normalizeBrandId(s.id);
                    const desc =
                      canonical === "agy"
                        ? "Google OAuth 网页授权"
                        : canonical === "codex"
                          ? "OpenAI 官方授权"
                          : canonical === "devin"
                            ? "Cognition / Devin 授权"
                            : canonical === "factory"
                              ? "WorkOS 浏览器授权"
                              : canonical === "warp"
                                ? "Warp 账号授权"
                                : "官方网页授权";
                    return (
                      <button
                        key={s.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        data-testid="login-vendor-card"
                        data-vendor={canonical}
                        onClick={() => setSource(s.id)}
                        className={cn(
                          "flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors",
                          active ? "border-primary/60 bg-accent ring-1 ring-primary/25" : "border-border bg-background/50 hover:bg-accent/60",
                        )}
                      >
                        <ProviderBrandIcon id={canonical} className="size-5 shrink-0" />
                        <div className="min-w-0 flex-1">
                          <TruncatedText as="div" text={s.name} className="text-xs font-medium text-foreground" />
                          <TruncatedText as="div" text={desc} className="text-[10.5px] text-muted-foreground" />
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                账号来源：<span className="text-foreground">{sourceChoices[0]?.name ?? entryLabel(source)}</span>
              </p>
            )}
            {mode === "login" && (
              <p className="text-xs text-muted-foreground">点「确认登录」将直接唤起系统浏览器打开官方授权页面，授权后自动同步。</p>
            )}
            {mode === "login" && source.includes("copilot") && (
              <input
                className="field"
                aria-label="Copilot host"
                placeholder="GitHub 地址（可选，默认 github.com）"
                value={host}
                onChange={(e) => setHost(e.target.value)}
              />
            )}
            {mode === "import" && (
              <>
                <section className="space-y-2 rounded-lg hairline bg-accent/25 p-2.5" data-testid="cli-discovery-panel">
                  <div className="flex items-center justify-between text-xs font-medium text-foreground/85">
                    扫描本机已登录厂商凭据
                    {discoveryLoading && <span className="text-muted-foreground">扫描中…</span>}
                  </div>
                  {discovery.warnings?.map((warning) => (
                    <p key={warning} className="text-[11px] text-warn">
                      {warning}
                    </p>
                  ))}
                  {!discoveryLoading && !discovery.items.length && (
                    <p className="text-[11px] text-muted-foreground">没有发现可导入的官方 CLI 凭据。</p>
                  )}
                  {discovery.items.map((item) => (
                    <div key={item.provider + item.filePath} className="flex items-center gap-2 rounded-md bg-card/70 px-2 py-1.5 text-[11px]">
                      <ProviderBrandIcon id={normalizeBrandId(item.provider)} className="size-3.5 shrink-0" />
                      <span className="shrink-0 font-medium">{entryLabel(item.provider)}</span>
                      <TruncatedText text={item.accountHint || item.filePath} title={item.filePath} className="min-w-0 flex-1" />
                      {item.rotatingRefresh && <span className="shrink-0 rounded bg-warn/10 px-1.5 py-0.5 text-warn">轮转刷新令牌</span>}
                      {item.recommendedAccessOnly && <span className="shrink-0 text-muted-foreground">建议仅访问令牌</span>}
                      {item.alreadyInVault ? (
                        <span className="shrink-0 text-muted-foreground">已导入</span>
                      ) : (
                        <Btn size="xs" variant="outline" disabled={locked || busy} onClick={() => onImportDiscovered(item)}>
                          导入
                        </Btn>
                      )}
                    </div>
                  ))}
                </section>
                <textarea
                  className="field min-h-20"
                  aria-label="导入文件路径"
                  placeholder="填写账号文件在这台机器上的路径，多个用换行或逗号分隔。Syn 只记录路径，不会显示文件内容。"
                  value={files}
                  onChange={(e) => setFiles(e.target.value)}
                />
                {isRotatingSource && (
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <input type="checkbox" checked={accessOnly} disabled onChange={(e) => setAccessOnly(e.target.checked)} />
                    只导入访问令牌（Codex / Factory 官方 CLI 刷新令牌单次轮转，已强制仅访问模式避免双端撞车；如需 Syn 独立托管续期请走原生 OAuth 登录）
                  </label>
                )}
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

export function AccountAliasModal({
  alias,
  busy,
  locked,
  onChange,
  onClose,
  onSave,
}: {
  alias?: { agent: string; email: string; value: string };
  busy: boolean;
  locked: boolean;
  onChange: (value: string) => void;
  onClose: () => void;
  onSave: () => void;
}) {
  return (
    <Modal
      open={!!alias}
      title="改别名"
      onClose={() => !busy && onClose()}
      footer={
        <>
          <Btn variant="outline" disabled={busy} onClick={onClose}>
            取消
          </Btn>
          <Btn variant="solid" loading={busy} disabled={locked} onClick={onSave}>
            保存别名
          </Btn>
        </>
      }
    >
      <div className="space-y-2">
        <input
          className="field"
          autoFocus
          aria-label="账号别名"
          placeholder={alias?.email}
          value={alias?.value ?? ""}
          onChange={(e) => onChange(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">别名只在 Syn 里显示，方便你认出账号；留空就恢复显示邮箱。</p>
      </div>
    </Modal>
  );
}
