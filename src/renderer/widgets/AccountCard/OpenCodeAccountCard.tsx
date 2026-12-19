import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy, Ellipsis, Plus, RefreshCw, ShieldCheck, Terminal, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { OfficialAccountAuthStatus, OfficialAccountItem } from "../../../shared/contracts/officialAccounts";
import { probeEntryModels } from "../../store/modelProbe";
import * as api from "../../store/workbenchStore";
import { AlertBanner, AnchoredPopover, Btn, ConfirmDialog, Dot, Tag, cn } from "../../ui";
import { ThreadBrandIcon } from "../BrandIcons";
import { AccountGridCard } from "./AccountGridCard";
import { AccountPoolShell } from "./AccountPoolShell";
import { officialAuthStatusMeta, useOfficialAccountList } from "./OfficialAccountChoices";
import { OfficialLoginModal } from "./OfficialLoginModal";
import { isRemoteOfficialNode, startOfficialLogin } from "./officialLogin";

export interface OpenCodeAuthProvider {
  name: string;
  kind: string;
  status: string;
  authStatus?: OfficialAccountAuthStatus;
  statusMessage?: string;
}

export interface OpenCodeAuthStatusSnapshot {
  installed: boolean;
  binaryPath: string | null;
  version: string | null;
  providers: OpenCodeAuthProvider[];
  authState: "ready" | "expired" | "logged_out" | "not_installed";
  authStatus?: OfficialAccountAuthStatus;
  statusMessage?: string;
  message: string;
  installCommand: string;
  loginCommand: string;
}

const DEFAULT_INSTALL_CMD = "curl -fsSL https://opencode.ai/install | bash";
const DEFAULT_LOGIN_CMD = "opencode auth login";

function statusDisplay(
  status: OpenCodeAuthStatusSnapshot | null,
  hasExpiredItem: boolean,
  hasVerifiedItem: boolean,
): {
  dot: string;
  label: string;
  tagTone: string;
} {
  if (!status) {
    return { dot: "bg-muted-foreground/50", label: "待检测", tagTone: "text-muted-foreground" };
  }
  if (status.authState === "expired" || status.authStatus === "expired" || hasExpiredItem) {
    return { dot: "bg-destructive", label: "存在过期凭证 · 待重登", tagTone: "text-warn" };
  }
  switch (status.authState) {
    case "ready":
      if (status.authStatus === "active_verified" || hasVerifiedItem) {
        return { dot: "bg-ok", label: `已验活 (${status.providers.length})`, tagTone: "text-ok" };
      }
      return {
        dot: "bg-muted-foreground/65",
        label: `已存凭证 (${status.providers.length})`,
        tagTone: "text-muted-foreground",
      };
    case "logged_out":
      return { dot: "bg-warn", label: "未绑定外部凭证（免费模型可用）", tagTone: "text-warn" };
    case "not_installed":
      return { dot: "bg-muted-foreground/50", label: "未安装", tagTone: "text-muted-foreground" };
    default:
      return { dot: "bg-warn", label: "状态待确认", tagTone: "text-warn" };
  }
}

export function OpenCodeAccountCard({
  nodeId,
  nodeSwitcher,
}: {
  nodeId: string;
  nodeSwitcher?: ReactNode;
}) {
  const nodeView = api.useWorkbench((s) => s.nodes[nodeId]);
  const nodeConfig = nodeView?.config;
  const nodeLabel = nodeConfig?.label || "当前节点";
  const isRemoteNode = Boolean(nodeConfig && nodeConfig.isLocal === false);

  const [authStatus, setAuthStatus] = useState<OpenCodeAuthStatusSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [launchingTerminal, setLaunchingTerminal] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState<"install" | "login" | null>(null);
  const [softNotice, setSoftNotice] = useState<string | null>(null);
  const [accountsRevision, setAccountsRevision] = useState(0);

  const [loginModalState, setLoginModalState] = useState<{ open: boolean; key: number; provider?: string }>({
    open: false,
    key: 0,
  });
  const [removeTarget, setRemoveTarget] = useState<OfficialAccountItem | null>(null);
  const [moreMenu, setMoreMenu] = useState<{ item: OfficialAccountItem; anchor: HTMLElement } | null>(null);

  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const {
    snapshot: accountsSnapshot,
    setSnapshot: setAccountsSnapshot,
    error: accountsError,
    busy: accountsBusy,
    refresh: refreshAccounts,
    select: selectAccount,
  } = useOfficialAccountList({
    nodeId,
    entryId: "opencode",
    revision: accountsRevision,
  });

  const loadStatus = useCallback(
    async (alsoProbeModels = false) => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setSoftNotice(null);
      try {
        const res = await api.invokeCapability(nodeId, "opencode_auth_status", {});
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        const snap = res.result as OpenCodeAuthStatusSnapshot | undefined;
        if (snap) setAuthStatus(snap);
        if (alsoProbeModels && snap?.installed) {
          await probeEntryModels(nodeId, "opencode", true).catch((err) => {
            console.warn("[OpenCodeAccountCard] 刷新 OpenCode 模型目录失败:", err);
          });
        }
      } catch (err) {
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        setSoftNotice(`暂时无法探测当前节点 OpenCode 状态：${api.errorLabel(err)}`);
      } finally {
        if (mountedRef.current && seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [nodeId],
  );

  useEffect(() => {
    setAuthStatus(null);
    setSoftNotice(null);
    setCopiedCmd(null);
    void loadStatus(false);
  }, [loadStatus]);

  async function handleRefreshAll() {
    await Promise.all([loadStatus(true), refreshAccounts(false)]);
    setAccountsRevision((v) => v + 1);
  }

  async function copyCommand(kind: "install" | "login", cmd: string, successLabel: string) {
    try {
      await navigator.clipboard.writeText(cmd);
      if (mountedRef.current) setCopiedCmd(kind);
      toast.success(successLabel);
    } catch {
      toast.error("复制命令失败，请手动复制");
    }
  }

  async function handleStartLogin(provider?: string) {
    const lowerProvider = provider?.trim().toLowerCase();
    const cleanProvider =
      lowerProvider && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(lowerProvider) ? lowerProvider : undefined;
    if (isRemoteOfficialNode(nodeId)) {
      setLoginModalState((prev) => ({ open: true, key: prev.key + 1, provider: cleanProvider }));
      return;
    }
    setLaunchingTerminal(true);
    try {
      toast.success(await startOfficialLogin(nodeId, DEFAULT_LOGIN_CMD));
    } catch (err) {
      toast.error(api.errorLabel(err));
    } finally {
      if (mountedRef.current) setLaunchingTerminal(false);
    }
  }

  async function handleConfirmRemove() {
    if (!removeTarget) return;
    try {
      const res = await api.governanceClient(nodeId).removeOfficialAccount({
        entryId: "opencode",
        account: removeTarget.id,
        targetProvider: removeTarget.provider,
      });
      if (!mountedRef.current) return;
      setAccountsSnapshot(res.accounts);
      toast.success(res.message || `已从「${nodeLabel}」移除 ${removeTarget.provider} · ${removeTarget.label}`);
      void loadStatus(true);
    } catch (err) {
      toast.error(api.errorLabel(err));
      throw err;
    }
  }

  const items = accountsSnapshot?.items ?? [];
  const hasExpiredItem = items.some((i) => i.authStatus === "expired");
  const hasVerifiedItem = items.length > 0 && items.every((i) => i.authStatus === "active_verified");
  const badge = statusDisplay(authStatus, hasExpiredItem, hasVerifiedItem);
  const isInstalled = authStatus?.installed ?? accountsSnapshot?.installed ?? false;
  const installCmd = authStatus?.installCommand || DEFAULT_INSTALL_CMD;
  const loginCmd = authStatus?.loginCommand || DEFAULT_LOGIN_CMD;
  const versionText = authStatus?.version
    ? authStatus.version.startsWith("v")
      ? authStatus.version
      : `v${authStatus.version}`
    : null;
  const providerCount = items.length || authStatus?.providers.length || 0;

  return (
    <>
      <AccountPoolShell
        testId="opencode-account-card"
        icon={<ThreadBrandIcon entryId="opencode" className="size-4 shrink-0" />}
        title="OpenCode（独立直连）"
        badges={
          <>
            <Tag className="border border-primary/25 bg-primary/10 font-medium text-primary">
              <span data-testid="opencode-isolation-badge" className="inline-flex items-center gap-1">
                <ShieldCheck size={11} aria-hidden />
                官方 ACP · 独立直连 · 不进自动切号池
              </span>
            </Tag>
            <div className="flex items-center gap-1.5">
              <Dot c={badge.dot} />
              <Tag className={cn("font-medium", badge.tagTone)}>
                <span data-testid="opencode-status-badge">{badge.label}</span>
              </Tag>
            </div>
            {versionText && (
              <Tag>
                <span data-testid="opencode-version-badge">{versionText}</span>
              </Tag>
            )}
          </>
        }
        countText={`${providerCount} 账号`}
        nodeSwitcher={nodeSwitcher}
        actions={
          <>
            {isInstalled && (
              <Btn
                size="xs"
                variant={authStatus?.authState === "logged_out" || hasExpiredItem ? "solid" : "outline"}
                data-testid="opencode-login-btn"
                loading={launchingTerminal}
                onClick={() => void handleStartLogin()}
              >
                {isRemoteNode ? <Plus size={11} aria-hidden /> : <Terminal size={11} aria-hidden />}
                {isRemoteNode ? "跨机终端登录" : "添加 / 登录凭证"}
              </Btn>
            )}
            <Btn
              size="xs"
              variant="outline"
              data-testid="opencode-refresh-btn"
              loading={loading || accountsBusy === "refresh"}
              onClick={() => void handleRefreshAll()}
              title={isInstalled ? "刷新已存供应商凭证与 OpenCode 模型目录" : "重新检测 OpenCode 安装状态"}
            >
              <RefreshCw size={11} aria-hidden />
              {isInstalled ? "刷新" : "重新检测"}
            </Btn>
          </>
        }
        topBar={
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span>
                安装状态：
                <strong className="ml-1 font-medium text-foreground">
                  {authStatus === null
                    ? "探测中…"
                    : authStatus.installed
                      ? `已安装${versionText ? `（${versionText}）` : ""}`
                      : "未检测到 opencode 命令"}
                </strong>
              </span>
              {authStatus?.binaryPath && (
                <span className="truncate" title={authStatus.binaryPath}>
                  二进制路径：
                  <code className="text-foreground" data-testid="opencode-binary-path">
                    {authStatus.binaryPath}
                  </code>
                </span>
              )}
              <span>
                已存供应商：
                <strong className="ml-1 font-medium text-foreground" data-testid="opencode-provider-count">
                  {providerCount} 个
                </strong>
              </span>
            </div>
            <span>随本机供应商切换 · 保留每个账号的登录记录</span>
          </div>
        }
        notices={
          <div className="space-y-2">
            {authStatus && !authStatus.installed && (
              <div
                data-testid="opencode-not-installed-hint"
                className="space-y-2 rounded-lg hairline bg-secondary/35 px-3 py-2.5 text-[11px] text-muted-foreground"
              >
                <div className="flex items-start gap-2">
                  <Terminal size={13} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden />
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="font-medium text-foreground">当前节点（{nodeLabel}）暂未安装 OpenCode</p>
                    <p>安装后可直连 OpenCode 自带免费模型及个人绑定的各厂商凭证，不影响其他通道正常使用。</p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-background/70 px-2.5 py-1.5">
                  <code className="truncate font-mono text-[10.5px] text-foreground" title={installCmd}>
                    {installCmd}
                  </code>
                  <Btn
                    size="xs"
                    variant="outline"
                    data-testid="opencode-copy-install-btn"
                    onClick={() => void copyCommand("install", installCmd, "已复制 OpenCode 安装命令")}
                  >
                    {copiedCmd === "install" ? <Check size={11} aria-hidden /> : <Copy size={11} aria-hidden />}
                    复制安装命令
                  </Btn>
                </div>
              </div>
            )}

            {softNotice && (
              <AlertBanner
                data-testid="opencode-soft-notice"
                variant="warning"
                compact
                onDismiss={() => setSoftNotice(null)}
              >
                {softNotice}
              </AlertBanner>
            )}

            {accountsSnapshot?.warning && (
              <AlertBanner variant="warning" compact>
                {accountsSnapshot.warning}
              </AlertBanner>
            )}

            {isInstalled && authStatus?.authState === "logged_out" && (
              <div
                data-testid="opencode-logged-out-hint"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-warn/10 px-3 py-2 text-[11px] text-foreground"
              >
                <p className="min-w-0 flex-1 text-muted-foreground">
                  <span className="font-medium text-foreground">暂未绑定外部账号凭证：</span>
                  OpenCode 自带免费模型（如 <code className="text-foreground">opencode/*-free</code>）可直接发消息、不拦截对话；如需接入 Google / OpenRouter / Anthropic 凭证，可运行{" "}
                  <code className="text-foreground">{loginCmd}</code> 后点击刷新。
                </p>
                <Btn
                  size="xs"
                  variant="outline"
                  data-testid="opencode-copy-login-btn"
                  onClick={() => void copyCommand("login", loginCmd, "已复制登录命令")}
                >
                  {copiedCmd === "login" ? <Check size={11} aria-hidden /> : <Copy size={11} aria-hidden />}
                  复制命令
                </Btn>
              </div>
            )}

            {accountsError && items.length === 0 && !(authStatus?.providers.length) && (
              <AlertBanner variant="warning" compact>
                {accountsError}
              </AlertBanner>
            )}
          </div>
        }
      >
        {isInstalled && items.length > 0
          ? items.map((item, idx) => {
              const meta = officialAuthStatusMeta(item.authStatus, {
                active: item.active,
                selectable: item.selectable,
              });
              const isExpired = item.authStatus === "expired";
              const isBusyItem = accountsBusy === item.id;
              return (
                <AccountGridCard
                  key={item.id}
                  testId={`opencode-account-item-${item.id}`}
                  index={idx}
                  icon={<ThreadBrandIcon entryId="opencode" className="size-3.5 shrink-0" />}
                  dotColor={meta.dot}
                  title={item.label}
                  titleTooltip={`${item.provider} · ${item.label}`}
                  active={item.active && !isExpired}
                  headerRight={
                    <Tag className={cn("font-medium", meta.tagTone)}>
                      {isExpired ? "待重登" : item.active ? "当前" : item.authStatus === "active_verified" ? "已验活" : "已保存"}
                    </Tag>
                  }
                  tags={
                    <>
                      <Tag>{item.provider}</Tag>
                      <span className={cn(isExpired ? "text-warn" : "text-muted-foreground")}>
                        {isExpired
                          ? "登录已失效"
                          : item.authStatus === "active_verified"
                            ? "已验证可用"
                            : "已存盘（未验活）"}
                      </span>
                    </>
                  }
                  rows={[
                    { label: "登录方式", value: item.detail || "官方终端授权" },
                    { label: "作用范围", value: "本机供应商" },
                    {
                      label: "凭证状态",
                      value: item.statusMessage || meta.label,
                      valueTitle: item.statusMessage || meta.label,
                      tone: meta.rowTone,
                    },
                  ]}
                  note={
                    isExpired
                      ? "仅移除这条失效登录，不影响同供应商其他账号"
                      : "切换会影响此机器上使用同一供应商的所有 OpenCode 对话"
                  }
                  footerLeft={
                    <>
                      <Btn
                        size="xs"
                        variant="ghost"
                        data-testid={`opencode-relogin-${item.id}`}
                        onClick={() => void handleStartLogin(item.provider)}
                      >
                        重新登录
                      </Btn>
                      {item.selectable && (
                        <Btn
                          size="xs"
                          variant="ghost"
                          className={isExpired ? "text-warn hover:text-warn" : "text-muted-foreground hover:text-destructive"}
                          data-testid={`opencode-remove-${item.id}`}
                          onClick={() => setRemoveTarget(item)}
                        >
                          移除
                        </Btn>
                      )}
                    </>
                  }
                  footerRight={
                    <>
                      <button
                        type="button"
                        aria-label={`${item.label} 更多操作`}
                        aria-haspopup="menu"
                        onClick={(e) => setMoreMenu({ item, anchor: e.currentTarget })}
                        className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      >
                        <Ellipsis size={12} aria-hidden />
                        更多
                      </button>
                      {isExpired ? (
                        <Btn size="xs" variant="outline" onClick={() => void handleStartLogin(item.provider)}>
                          重新登录
                        </Btn>
                      ) : item.active ? (
                        <Tag className={item.authStatus === "active_verified" ? "text-ok" : "text-foreground"}>
                          使用中
                        </Tag>
                      ) : (
                        <Btn
                          size="xs"
                          variant="outline"
                          disabled={!item.selectable || Boolean(accountsBusy)}
                          loading={isBusyItem}
                          onClick={() => void selectAccount(item)}
                        >
                          切换
                        </Btn>
                      )}
                    </>
                  }
                />
              );
            })
          : isInstalled && authStatus && authStatus.providers.length > 0
            ? authStatus.providers.map((p, idx) => {
                const meta = officialAuthStatusMeta(p.authStatus ?? "stored");
                const isExpired = p.authStatus === "expired";
                return (
                  <AccountGridCard
                    key={`${p.name}:${p.kind}:${idx}`}
                    testId={`opencode-provider-${p.name}`}
                    index={idx}
                    icon={<ThreadBrandIcon entryId="opencode" className="size-3.5 shrink-0" />}
                    dotColor={meta.dot}
                    title={p.name}
                    headerRight={
                      <Tag className={meta.tagTone}>
                        {isExpired ? "待重登" : p.status}
                      </Tag>
                    }
                    tags={
                      <>
                        <Tag>{p.kind}</Tag>
                        <span className={isExpired ? "text-warn" : "text-muted-foreground"}>{p.status}</span>
                      </>
                    }
                    rows={[
                      { label: "登录方式", value: p.kind },
                      { label: "作用范围", value: "本机供应商" },
                      { label: "状态", value: p.statusMessage || p.status, tone: meta.rowTone },
                    ]}
                    footerLeft={
                      <Btn size="xs" variant="ghost" onClick={() => void handleStartLogin(p.name)}>
                        重新登录
                      </Btn>
                    }
                    footerRight={
                      <Btn size="xs" variant="outline" onClick={() => void handleRefreshAll()}>
                        刷新列表
                      </Btn>
                    }
                  />
                );
              })
            : null}
      </AccountPoolShell>

      <AnchoredPopover
        open={Boolean(moreMenu)}
        onClose={() => setMoreMenu(null)}
        anchorEl={moreMenu?.anchor ?? null}
        placement="bottom"
        align="end"
        className="w-44 rounded-xl border bg-popover p-1.5 text-xs shadow-lg"
      >
        {moreMenu && (
          <div className="space-y-0.5" role="menu">
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
              onClick={() => {
                const provider = moreMenu.item.provider;
                setMoreMenu(null);
                void handleStartLogin(provider);
              }}
            >
              <Terminal size={12} aria-hidden />
              重新登录
            </button>
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
              onClick={() => {
                setMoreMenu(null);
                void copyCommand("login", loginCmd, "已复制登录命令");
              }}
            >
              <Copy size={12} aria-hidden />
              复制登录命令
            </button>
            {moreMenu.item.selectable && (
              <button
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-destructive hover:bg-destructive/10"
                onClick={() => {
                  const target = moreMenu.item;
                  setMoreMenu(null);
                  setRemoveTarget(target);
                }}
              >
                <Trash2 size={12} aria-hidden />
                移除此账号
              </button>
            )}
          </div>
        )}
      </AnchoredPopover>

      <ConfirmDialog
        open={Boolean(removeTarget)}
        onClose={() => setRemoveTarget(null)}
        onConfirm={handleConfirmRemove}
        options={
          removeTarget
            ? {
                title: `移除 OpenCode 账号`,
                tone: "danger",
                confirmLabel: "确认移除",
                consequence: (
                  <div className="space-y-1.5">
                    <p>
                      仅移除 <strong>{nodeLabel}</strong> 上 OpenCode（{removeTarget.provider}）中的账号{" "}
                      <strong>{removeTarget.label}</strong>。
                    </p>
                    <p className="text-xs text-muted-foreground">
                      同供应商下的其他已保存凭据以及历史对话记录都将保留。
                    </p>
                  </div>
                ),
              }
            : undefined
        }
      />

      {loginModalState.open && (
        <OfficialLoginModal
          key={loginModalState.key}
          open
          nodeId={nodeId}
          entryId="opencode"
          provider={loginModalState.provider}
          onClose={() => setLoginModalState((prev) => ({ open: false, key: prev.key }))}
          onCompleted={() => {
            void handleRefreshAll();
          }}
        />
      )}
    </>
  );
}
