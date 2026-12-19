import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Check, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import {
  OfficialAccountList,
  officialScopeText,
  type OfficialAccountAuthStatus,
  type OfficialAccountItem,
  type OfficialEntryId,
} from "../../../shared/contracts/officialAccounts";
import { probeEntryModels } from "../../store/modelProbe";
import { errorLabel, invokeCapability, switchThreadAccount } from "../../store/workbenchStore";
import { AlertBanner, Btn, Dot, Tag, cn } from "../../ui";

export function officialAuthStatusMeta(
  authStatus: OfficialAccountAuthStatus | undefined,
  opts?: { active?: boolean; selectable?: boolean },
): {
  dot: string;
  label: string;
  tagTone: string;
  rowTone: "default" | "ok" | "warn" | "danger" | "muted";
} {
  if (authStatus === "expired") {
    return {
      dot: "bg-destructive",
      label: "待重登",
      tagTone: "text-warn",
      rowTone: "warn",
    };
  }
  if (authStatus === "active_verified") {
    return {
      dot: "bg-ok",
      label: opts?.active ? "当前 · 已验活" : "已验活",
      tagTone: "text-ok",
      rowTone: "ok",
    };
  }
  if (authStatus === "stored") {
    return {
      dot: "bg-muted-foreground/65",
      label: opts?.active ? "当前 · 已保存" : "已保存",
      tagTone: opts?.active ? "text-foreground" : "text-muted-foreground",
      rowTone: "muted",
    };
  }
  if (opts?.selectable === false) {
    return {
      dot: "bg-muted-foreground/40",
      label: "未登录",
      tagTone: "text-muted-foreground",
      rowTone: "muted",
    };
  }
  return {
    dot: "bg-muted-foreground/55",
    label: opts?.active ? "当前" : "状态待确认",
    tagTone: "text-muted-foreground",
    rowTone: "muted",
  };
}

export function useOfficialAccountList({
  nodeId,
  entryId,
  threadId,
  revision,
  onSwitched,
}: {
  nodeId: string;
  entryId: OfficialEntryId;
  threadId?: string;
  revision?: number;
  onSwitched?: (id: string) => void;
}) {
  const [snapshot, setSnapshot] = useState<OfficialAccountList>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string>();
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const sequence = useRef(0);

  const refresh = useCallback(
    async (probe = false) => {
      const gen = ++sequence.current;
      setBusy("refresh");
      setError("");
      try {
        const { result } = await invokeCapability(nodeId, "official_accounts", {
          entryId,
          ...(threadId ? { threadId } : {}),
        });
        if (sequence.current !== gen) return;
        const next = OfficialAccountList.safeParse(result);
        if (!next.success || next.data.entryId !== entryId) {
          throw new Error("当前节点未返回此入口的官方账号列表");
        }
        setSnapshot(next.data);
        setUpdatedAt(Date.now());
        if (probe && next.data.installed) {
          await probeEntryModels(nodeId, entryId, true).catch(() => {
            if (sequence.current === gen) setError("已读取账号，模型刷新失败，请重试。");
          });
        }
      } catch (err) {
        if (sequence.current !== gen) return;
        setSnapshot(undefined);
        setError(errorLabel(err));
      } finally {
        if (sequence.current === gen) setBusy(undefined);
      }
    },
    [nodeId, entryId, threadId],
  );

  useEffect(() => {
    setSnapshot(undefined);
    setError("");
    void refresh();
    return () => {
      sequence.current++;
    };
  }, [refresh, revision]);

  const select = useCallback(
    async (item: OfficialAccountItem) => {
      if (busy || !item.selectable || (item.active && !snapshot?.needsReselect)) return;
      const gen = ++sequence.current;
      setBusy(item.id);
      setError("");
      try {
        if (threadId) {
          await switchThreadAccount(nodeId, threadId, item.id);
        } else {
          await invokeCapability(nodeId, "official_account_select", { entryId, account: item.id });
        }
        if (gen !== sequence.current) return;
        toast.success(
          entryId === "opencode"
            ? `已切换本机 ${item.provider} 账号 · ${item.label}`
            : threadId
              ? `下轮使用 OMP 配置 ${item.label} 继续对话`
              : `新对话将使用 OMP 配置 ${item.label}`,
        );
        onSwitched?.(item.id);
        if (!threadId) await refresh(true);
      } catch (err) {
        if (gen !== sequence.current) return;
        setError(`${errorLabel(err)}。请刷新账号核实当前选择。`);
        // A command can succeed even if verification failed. Do not keep stale active markers.
        setSnapshot(undefined);
      } finally {
        if (gen === sequence.current) setBusy(undefined);
      }
    },
    [busy, entryId, nodeId, onSwitched, refresh, snapshot?.needsReselect, threadId],
  );

  return {
    snapshot,
    setSnapshot,
    error,
    setError,
    busy,
    setBusy,
    updatedAt,
    refresh,
    select,
  };
}

type Props = {
  nodeId: string;
  entryId: OfficialEntryId;
  threadId?: string;
  fallback?: ReactNode;
  revision?: number;
  onSwitched?: (id: string) => void;
  login?: ReactNode;
};

// A response from a different node or conversation must never replace the visible choices.
export function OfficialAccountChoices(props: Props) {
  return <Choices key={JSON.stringify([props.nodeId, props.entryId, props.threadId])} {...props} />;
}

function Choices({ nodeId, entryId, threadId, revision, fallback, onSwitched, login }: Props) {
  const { snapshot, error, busy, refresh, select } = useOfficialAccountList({
    nodeId,
    entryId,
    threadId,
    revision,
    onSwitched,
  });

  const omp = entryId === "omp";
  return (
    <div data-testid={`official-accounts-${entryId}`} className="space-y-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{omp ? "OMP 独立配置" : "OpenCode 供应商账号"}</span>
        {(omp || threadId || error) && (
          <Btn
            size="xs"
            variant="ghost"
            disabled={Boolean(busy)}
            loading={busy === "refresh"}
            onClick={() => void refresh(!threadId)}
          >
            <RefreshCw size={11} aria-hidden />
            {!threadId && omp ? "刷新账号与模型" : "刷新"}
          </Btn>
        )}
      </div>
      {error && <AlertBanner compact variant="warning">{error}</AlertBanner>}
      {snapshot?.needsReselect && (
        <AlertBanner compact variant="warning" data-testid="official-choices-needs-reselect">
          <span className="inline-flex items-center gap-1">
            <AlertTriangle size={12} className="shrink-0" aria-hidden />
            {snapshot.warning || "原配置已移除，请重新选择有效配置后再发送消息"}
          </span>
        </AlertBanner>
      )}
      {!snapshot?.needsReselect && snapshot?.warning && (
        <AlertBanner compact variant="warning">{snapshot.warning}</AlertBanner>
      )}
      {!snapshot && (busy ? <p role="status" className="text-muted-foreground">正在读取本机账号…</p> : fallback)}
      {snapshot && !snapshot.installed && (
        <p className="text-muted-foreground">
          当前机器尚未安装 {omp ? "OMP" : "OpenCode"}。{omp && "安装官方 omp 后重新检测即可。"}
        </p>
      )}
      {snapshot?.installed && (
        <>
          <p className="text-[11px] leading-relaxed text-muted-foreground">{officialScopeText(snapshot.scope)}</p>
          {login}
          {!snapshot.items.length && !snapshot.warning && (
            <p className="text-muted-foreground">没有可切换的账号，请在用量页登录后刷新。</p>
          )}
          <div
            className={cn("grid min-w-0 gap-1.5", !threadId && "sm:grid-cols-2")}
            role={threadId ? "menu" : "group"}
            aria-label="选择官方账号"
          >
            {snapshot.items.map((item) => {
              const authMeta = officialAuthStatusMeta(item.authStatus, {
                active: item.active,
                selectable: item.selectable,
              });
              const isExpired = item.authStatus === "expired";
              const lockedActive = item.active && !snapshot.needsReselect;
              return (
                <button
                  key={item.id}
                  type="button"
                  role={threadId ? "menuitem" : undefined}
                  data-account-id={item.id}
                  aria-pressed={lockedActive}
                  disabled={Boolean(busy) || !item.selectable || lockedActive}
                  onClick={() => void select(item)}
                  className={cn(
                    "flex min-w-0 items-center gap-1.5 rounded-lg border px-2.5 py-2 text-left text-[11px]",
                    lockedActive ? "border-primary/40 bg-accent/60" : "enabled:hover:bg-accent/50 disabled:opacity-60",
                  )}
                >
                  {item.authStatus && <Dot c={authMeta.dot} />}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium" title={item.label}>
                      {omp ? "" : `${item.provider} · `}
                      {item.label}
                    </span>
                    <span className="block truncate text-muted-foreground" title={item.statusMessage || item.detail}>
                      {isExpired ? item.statusMessage || "凭证已失效，需重新登录" : item.detail}
                    </span>
                  </span>
                  <Tag className={cn("shrink-0", isExpired && "text-warn")}>
                    {isExpired ? (
                      "待重登"
                    ) : lockedActive ? (
                      <>
                        <Check size={11} aria-hidden />
                        {snapshot.scope === "new-chats" ? "新对话默认" : "当前"}
                      </>
                    ) : !item.selectable ? (
                      "不可选"
                    ) : busy === item.id ? (
                      "切换中"
                    ) : item.active && snapshot.needsReselect ? (
                      "重新确认"
                    ) : snapshot.scope === "new-chats" ? (
                      "设为默认"
                    ) : (
                      "切换"
                    )}
                  </Tag>
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
