import { useState, type ReactNode } from "react";
import { Copy, Ellipsis, Plus, RefreshCw, Terminal, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { OfficialAccountItem, OfficialAccountRemoveInput } from "../../../shared/contracts/officialAccounts";
import { RemoteHttpError } from "../../../shared/remoteClient";
import * as api from "../../store/workbenchStore";
import { AlertBanner, AnchoredPopover, Btn, ConfirmDialog, Modal, Tag, cn } from "../../ui";
import { OmpIcon } from "../BrandIcons";
import { AccountGridCard } from "./AccountGridCard";
import { AccountPoolShell } from "./AccountPoolShell";
import { officialAuthStatusMeta, useOfficialAccountList } from "./OfficialAccountChoices";
import { OfficialLoginModal } from "./OfficialLoginModal";
import {
  extractOmpProfileName,
  isRemoteOfficialNode,
  launchOfficialInteractiveCommand,
  ompLoginCommand,
  startOfficialLogin,
} from "./officialLogin";

const SAFE_PROVIDER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

type OfficialAccountItemWithFingerprint = OfficialAccountItem & {
  identityFingerprint?: string;
};

function extractExplicitOmpProvider(item: OfficialAccountItem): string | undefined {
  const raw = item.provider?.trim().toLowerCase();
  if (!raw || raw === "omp") return undefined;
  return SAFE_PROVIDER_RE.test(raw) ? raw : undefined;
}

export function OmpAccountCard({
  nodeId,
  nodeSwitcher,
}: {
  nodeId: string;
  nodeSwitcher?: ReactNode;
}) {
  const nodeView = api.useWorkbench((s) => s.nodes[nodeId]);
  const nodeLabel = nodeView?.config.label || nodeId;
  const isRemoteNode = Boolean(nodeView?.config.isLocal === false);
  const version = nodeView?.snapshot?.entries.find((e) => e.id === "omp")?.version;
  const ompModels = nodeView?.snapshot?.entries.find((e) => e.id === "omp")?.models ?? [];

  const { snapshot, setSnapshot, error, busy, refresh, select } = useOfficialAccountList({
    nodeId,
    entryId: "omp",
  });

  const [addOpen, setAddOpen] = useState(false);
  const [newProfile, setNewProfile] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [loginModalState, setLoginModalState] = useState<{
    open: boolean;
    key: number;
    profile?: string;
    provider?: string;
  }>({ open: false, key: 0 });

  const [removeTarget, setRemoveTarget] = useState<OfficialAccountItemWithFingerprint | null>(null);
  const [interactiveFallback, setInteractiveFallback] = useState<{
    accountLabel: string;
    message: string;
    command: string;
  } | null>(null);
  const [removeNotice, setRemoveNotice] = useState<string | null>(null);
  const [moreMenu, setMoreMenu] = useState<{ item: OfficialAccountItem; anchor: HTMLElement } | null>(null);

  const newCommand = ompLoginCommand(newProfile);

  async function triggerLogin(profile?: string, provider?: string) {
    const cleanProfile = profile?.trim() || undefined;
    const cmd = ompLoginCommand(cleanProfile ?? "");
    if (!cmd) {
      setLoginError("配置名请用字母或数字开头，仅支持字母、数字、下划线和短横线。");
      return;
    }
    setLoginError("");
    if (isRemoteOfficialNode(nodeId)) {
      setLoginModalState((prev) => ({ open: true, key: prev.key + 1, profile: cleanProfile, provider }));
      setAddOpen(false);
      return;
    }
    setLoginBusy(true);
    try {
      toast.success(await startOfficialLogin(nodeId, cmd));
      setAddOpen(false);
      setNewProfile("");
    } catch (err) {
      setLoginError(api.errorLabel(err));
    } finally {
      setLoginBusy(false);
    }
  }

  async function handleCopyCommand(cmd: string) {
    try {
      await navigator.clipboard.writeText(cmd);
      toast.success("已复制官方命令");
    } catch {
      toast.error("复制失败，请手动复制");
    }
  }

  async function handleConfirmRemove() {
    if (!removeTarget) return;
    const fingerprint = removeTarget.identityFingerprint?.trim();
    const targetProvider = extractExplicitOmpProvider(removeTarget);
    const payload = {
      entryId: "omp",
      account: removeTarget.id,
      ...(targetProvider ? { targetProvider } : {}),
      ...(fingerprint ? { expectedIdentityFingerprint: fingerprint } : {}),
    } as OfficialAccountRemoveInput;
    try {
      const res = await api.governanceClient(nodeId).removeOfficialAccount(payload);
      setSnapshot(res.accounts);
      if (res.mode === "interactive_required") {
        setInteractiveFallback({
          accountLabel: removeTarget.label,
          message: res.message,
          command: res.fallbackCommand || ompLoginCommand(extractOmpProfileName(removeTarget) ?? "") || "omp login",
        });
        return;
      }
      const extras: string[] = [];
      if (res.nextDefault !== undefined) {
        extras.push(res.nextDefault ? `默认配置已切换为 ${res.nextDefault}` : "当前无其他可用默认配置，请重新登录");
      }
      if (res.affectedThreadIds.length > 0) {
        extras.push(`${res.affectedThreadIds.length} 条旧对话已标为需重选配置`);
      }
      const notice = [res.message, ...extras].filter(Boolean).join("；");
      setRemoveNotice(notice);
      toast.success(notice || `已移除 OMP 配置 ${removeTarget.label}`);
      void refresh(true);
    } catch (err) {
      const errText = api.errorLabel(err);
      const isIdentityMismatch =
        (err instanceof RemoteHttpError && err.status === 409) ||
        /身份|fingerprint|已变化|不一致/i.test(errText);
      if (isIdentityMismatch) {
        const mismatchMsg = `该配置下的账号身份已变化（${errText}），已自动刷新列表，请核对最新身份后重新确认移除。`;
        setRemoveNotice(mismatchMsg);
        toast.error(mismatchMsg);
        void refresh(false);
      } else {
        toast.error(errText);
      }
      throw err;
    }
  }

  async function handleRunInteractiveFallback() {
    if (!interactiveFallback) return;
    try {
      const msg = await launchOfficialInteractiveCommand(nodeId, interactiveFallback.command);
      toast.success(msg);
      setInteractiveFallback(null);
    } catch (err) {
      toast.error(api.errorLabel(err));
    }
  }

  const items = snapshot?.items ?? [];
  const availableModelsSummary =
    ompModels.length > 0
      ? ompModels
          .slice(0, 2)
          .map((m) => m.name || m.modelId)
          .join("、") + (ompModels.length > 2 ? ` 等 ${ompModels.length} 个` : "")
      : "登录后可用";

  return (
    <>
      <AccountPoolShell
        testId="omp-account-card"
        icon={<OmpIcon className="size-4 shrink-0" />}
        title="OMP · Oh My Pi"
        badges={
          <>
            <Tag>官方 ACP · 独立配置</Tag>
            {version && <Tag>{version}</Tag>}
          </>
        }
        countText={`${items.length} 配置`}
        nodeSwitcher={nodeSwitcher}
        actions={
          <>
            <Btn
              size="xs"
              variant="outline"
              data-testid="omp-add-profile-btn"
              onClick={() => {
                setAddOpen((v) => !v);
                setLoginError("");
              }}
            >
              <Plus size={11} aria-hidden />
              添加
            </Btn>
            <Btn
              size="xs"
              variant="outline"
              data-testid="omp-refresh-btn"
              loading={busy === "refresh"}
              disabled={Boolean(busy)}
              onClick={() => void refresh(true)}
            >
              <RefreshCw size={11} aria-hidden />
              刷新
            </Btn>
          </>
        }
        topBar={
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span>新对话使用默认配置，单条对话可单独切换</span>
            <Btn
              size="xs"
              variant="ghost"
              data-testid="omp-terminal-login-btn"
              loading={loginBusy}
              onClick={() => void triggerLogin()}
            >
              <Terminal size={11} aria-hidden />
              官方终端登录
            </Btn>
          </div>
        }
        notices={
          <div className="space-y-2">
            {addOpen && (
              <div
                data-testid="omp-add-profile-form"
                className="space-y-2 rounded-xl border bg-secondary/35 p-3 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">新建或登录 OMP 独立配置</span>
                  <span className="text-[11px] text-muted-foreground">留空表示登录默认配置</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    aria-label="OMP 配置名"
                    data-testid="omp-profile-input"
                    value={newProfile}
                    maxLength={64}
                    placeholder="新配置名，例如 work"
                    className="h-7 min-w-0 flex-1 rounded-md border bg-background px-2 text-xs text-foreground outline-none focus-visible:border-ring"
                    onChange={(e) => setNewProfile(e.target.value)}
                  />
                  <Btn
                    size="xs"
                    variant="solid"
                    data-testid="omp-profile-login-submit"
                    disabled={!newCommand || loginBusy}
                    loading={loginBusy}
                    onClick={() => void triggerLogin(newProfile)}
                  >
                    <Terminal size={11} aria-hidden />
                    {isRemoteNode ? "跨机登录" : "在终端登录"}
                  </Btn>
                  <Btn size="xs" variant="ghost" onClick={() => setAddOpen(false)}>
                    取消
                  </Btn>
                </div>
                {newCommand ? (
                  <code className="block break-all text-[11px] text-muted-foreground">{newCommand}</code>
                ) : (
                  <p className="text-[11px] text-warn">用字母或数字开头，可含下划线和短横线。</p>
                )}
              </div>
            )}

            {loginError && (
              <AlertBanner compact variant="warning" onDismiss={() => setLoginError("")}>
                {loginError}
              </AlertBanner>
            )}
            {error && <AlertBanner compact variant="warning">{error}</AlertBanner>}
            {snapshot?.warning && <AlertBanner compact variant="warning">{snapshot.warning}</AlertBanner>}
            {removeNotice && (
              <AlertBanner compact variant="info" onDismiss={() => setRemoveNotice(null)}>
                {removeNotice}
              </AlertBanner>
            )}
            {!snapshot && busy && (
              <p role="status" className="text-muted-foreground">
                正在读取本机 OMP 配置…
              </p>
            )}
            {snapshot && !snapshot.installed && (
              <p className="text-muted-foreground">当前机器尚未安装 OMP。安装官方 omp 后重新检测即可。</p>
            )}
          </div>
        }
        emptyState={
          snapshot?.installed && items.length === 0 ? (
            <div className="rounded-lg border border-dashed px-3 py-4 text-center text-muted-foreground">
              暂无已登录的 OMP 配置，点击「添加」或「官方终端登录」开始登录。
            </div>
          ) : undefined
        }
      >
        {snapshot?.installed &&
          items.map((item, idx) => {
            const meta = officialAuthStatusMeta(item.authStatus, {
              active: item.active,
              selectable: item.selectable,
            });
            const isExpired = item.authStatus === "expired";
            const profileName = extractOmpProfileName(item);
            const itemProvider = extractExplicitOmpProvider(item);
            const isBusyItem = busy === item.id;
            return (
              <AccountGridCard
                key={item.id}
                testId={`omp-profile-card-${item.id}`}
                index={idx}
                icon={<OmpIcon className="size-3.5 shrink-0" />}
                dotColor={meta.dot}
                title={item.label}
                titleTooltip={item.detail ? `${item.label} · ${item.detail}` : item.label}
                active={item.active && !isExpired}
                dimmed={!item.selectable && !isExpired}
                headerRight={
                  <Tag className={cn("font-medium", meta.tagTone)}>
                    {isExpired ? "待重登" : item.active ? "默认" : item.selectable ? "已登录" : "未登录"}
                  </Tag>
                }
                tags={
                  <>
                    <Tag>{item.provider || "OMP"}</Tag>
                    <span className={isExpired ? "text-warn" : "text-muted-foreground"}>
                      {isExpired ? "凭证已过期" : item.selectable ? "可用配置" : "待登录"}
                    </span>
                  </>
                }
                rows={[
                  { label: "登录方式", value: "官方终端授权" },
                  { label: "作用范围", value: item.active ? "新对话默认配置" : "可按对话单独选用" },
                  {
                    label: "可用模型",
                    value: isExpired ? "待重登" : item.selectable ? availableModelsSummary : "未登录",
                    valueTitle: item.detail || availableModelsSummary,
                    tone: isExpired ? "warn" : item.selectable ? "default" : "muted",
                  },
                ]}
                note={item.detail || "已打开的对话可另选配置"}
                footerLeft={
                  <>
                    <Btn
                      size="xs"
                      variant="ghost"
                      data-testid={`omp-relogin-${item.id}`}
                      onClick={() => void triggerLogin(profileName, itemProvider)}
                    >
                      重新登录
                    </Btn>
                    {item.selectable && (
                      <Btn
                        size="xs"
                        variant="ghost"
                        className={isExpired ? "text-warn hover:text-warn" : "text-muted-foreground hover:text-destructive"}
                        data-testid={`omp-remove-${item.id}`}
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
                      <Btn size="xs" variant="outline" onClick={() => void triggerLogin(profileName, itemProvider)}>
                        重新登录
                      </Btn>
                    ) : item.active ? (
                      <Tag className="text-ok">使用中</Tag>
                    ) : (
                      <Btn
                        size="xs"
                        variant="outline"
                        disabled={!item.selectable || Boolean(busy)}
                        loading={isBusyItem}
                        onClick={() => void select(item)}
                      >
                        设为默认
                      </Btn>
                    )}
                  </>
                }
              />
            );
          })}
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
                const profile = extractOmpProfileName(moreMenu.item);
                const provider = extractExplicitOmpProvider(moreMenu.item);
                setMoreMenu(null);
                void triggerLogin(profile, provider);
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
                const cmd = ompLoginCommand(extractOmpProfileName(moreMenu.item) ?? "") || "omp login";
                setMoreMenu(null);
                void handleCopyCommand(cmd);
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
                title: "移除 OMP 账号",
                tone: "danger",
                confirmLabel: "确认移除",
                consequence: (
                  <div className="space-y-2">
                    <p>
                      准备移除 <strong>{nodeLabel}</strong> 上 OMP 配置 <strong>{removeTarget.label}</strong> 的登录。
                    </p>
                    <div
                      data-testid="omp-remove-identity-summary"
                      className="space-y-1 rounded-lg border bg-secondary/40 px-2.5 py-2 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground">供应商</span>
                        <span className="font-medium text-foreground">{removeTarget.provider || "OMP"}</span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground">账号身份</span>
                        <span className="truncate font-medium text-foreground" title={removeTarget.detail}>
                          {removeTarget.detail || "未返回身份摘要"}
                        </span>
                      </div>
                      {removeTarget.identityFingerprint && (
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted-foreground">身份指纹</span>
                          <code
                            data-testid="omp-remove-identity-fingerprint"
                            className="truncate font-mono text-[11px] text-foreground"
                          >
                            {removeTarget.identityFingerprint}
                          </code>
                        </div>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      如该配置是默认配置，Syn 会先自动迁移到其他可用配置，并将绑定该配置的旧对话标为「需重选」（保留历史记录）。如果该配置下包含多个账号或身份已变动，将安全拦截，绝不整组删除。
                    </p>
                  </div>
                ),
              }
            : undefined
        }
      />

      <Modal
        open={Boolean(interactiveFallback)}
        onClose={() => setInteractiveFallback(null)}
        title="请通过 OMP 官方交互命令移除单号"
        footer={
          <>
            <Btn variant="outline" size="sm" onClick={() => setInteractiveFallback(null)}>
              关闭
            </Btn>
            {interactiveFallback && (
              <>
                <Btn
                  variant="outline"
                  size="sm"
                  data-testid="omp-interactive-copy-btn"
                  onClick={() => void handleCopyCommand(interactiveFallback.command)}
                >
                  <Copy size={12} aria-hidden />
                  复制命令
                </Btn>
                {!isRemoteNode && (
                  <Btn
                    variant="solid"
                    size="sm"
                    data-testid="omp-interactive-launch-btn"
                    onClick={() => void handleRunInteractiveFallback()}
                  >
                    <Terminal size={12} aria-hidden />
                    在内置终端启动
                  </Btn>
                )}
              </>
            )}
          </>
        }
      >
        {interactiveFallback && (
          <div className="space-y-3 text-xs" data-testid="omp-interactive-fallback-modal">
            <AlertBanner compact variant="warning">
              OMP 官方命令行暂不支持按单号精确删除，为防止误删同配置下的其他账号，Syn 不会删除整个配置目录。
            </AlertBanner>
            <p className="leading-relaxed text-foreground/90">{interactiveFallback.message}</p>
            <div className="space-y-1 rounded-lg bg-secondary/50 p-2.5">
              <div className="text-[11px] text-muted-foreground">目标配置：{interactiveFallback.accountLabel}</div>
              <code className="block break-all font-mono text-[11.5px] text-foreground">
                {interactiveFallback.command}
              </code>
            </div>
          </div>
        )}
      </Modal>

      {loginModalState.open && (
        <OfficialLoginModal
          key={loginModalState.key}
          open
          nodeId={nodeId}
          entryId="omp"
          profile={loginModalState.profile}
          provider={loginModalState.provider}
          onClose={() => setLoginModalState((prev) => ({ open: false, key: prev.key }))}
          onCompleted={() => {
            void refresh(true);
          }}
        />
      )}
    </>
  );
}
