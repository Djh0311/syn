import { useState } from "react";
import { Copy, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { z } from "zod";
import { classifyToolForCodeMode } from "../../../shared/contracts/synHubCodeMode";
import type { McpConnectionListItem, ProbeMcpResult } from "../../../shared/protocol";

type McpRecordItem = z.infer<typeof McpConnectionListItem>;
import { errorLabel, governanceClient } from "../../store/workbenchStore";
import { Btn, SideDrawer, Switch, Tag, formatTime } from "../../ui";
import { AlertBanner } from "../../ui/AlertBanner";
import {
  type EditableMcpConnection,
  GatewayMcpLogin,
  MaskedFields,
  McpConnectionForm,
  SealedFieldForm,
  loginRequired,
  maskedTransportFields,
  transportLabel,
} from "./McpConnectionForm";
import { McpTransportConflictBanner } from "./McpTransportConflictBanner";
import { McpVendorIcon } from "./ResourceCards";

export function McpDetailDrawer({
  nodeId,
  item,
  categoryLabel,
  available,
  onClose,
  onRefresh,
  onRemoveLocal,
}: {
  nodeId: string;
  item: McpRecordItem;
  categoryLabel: string;
  available: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onRemoveLocal: (id: string, name: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [editingLocal, setEditingLocal] = useState<EditableMcpConnection>();
  const [probeResult, setProbeResult] = useState<ProbeMcpResult>();
  const [drawerError, setDrawerError] = useState("");
  const api = () => governanceClient(nodeId);

  async function act(work: () => Promise<unknown>, okToast?: string) {
    setBusy(true);
    setDrawerError("");
    try {
      await work();
      if (okToast) toast.success(okToast);
      onRefresh();
    } catch (err) {
      const msg = errorLabel(err);
      setDrawerError(msg);
      toast.error(msg);
    } finally {
      setBusy(false);
    }
  }

  if (item.managedBy === "gateway") {
    const isErr = item.status === "error" || Boolean(item.lastError);
    const needsAuth = loginRequired(item.status);
    const remote = item.transport === "http" || item.transport === "sse";
    const canLogin =
      remote && (item.authType === "oauth" || (item.authType !== "headers" && needsAuth));
    const alertKind = isErr ? "error" : needsAuth ? "warn" : null;
    const endpoint = item.url ?? "";
    const genericWriteProbe = classifyToolForCodeMode({
      serviceId: item.id,
      bareToolName: "create_item",
      serviceAllowWrite: true,
    });
    const publishProbe = classifyToolForCodeMode({
      serviceId: item.id,
      bareToolName: "publish_site",
      serviceAllowWrite: true,
    });
    const allWritesHardBlocked =
      !genericWriteProbe.admitted && genericWriteProbe.tier === "hard_blocked_high_risk";
    const partialHighRiskPublishBlocked =
      genericWriteProbe.admitted &&
      !publishProbe.admitted &&
      publishProbe.tier === "hard_blocked_high_risk";
    const usage = item.usageStats ?? {
      findCalls: 0,
      singleToolCalls: 0,
      codeModeExecutions: 0,
      codeModeToolCalls: 0,
      readOnlyCalls: 0,
      writeCalls: 0,
      blockedCalls: 0,
    };

    return (
      <SideDrawer open onClose={onClose} title={`${item.name} · MCP 详情与凭据`}>
        <div
          data-testid="mcp-detail-drawer"
          className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-4 text-xs"
        >
          <div className="flex items-start justify-between gap-3 border-b pb-4">
            <div className="flex min-w-0 items-start gap-3">
              <McpVendorIcon id={item.id} name={item.name} alertKind={alertKind} />
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <h3 className="truncate text-sm font-semibold text-foreground">{item.name}</h3>
                  <Tag>{categoryLabel}</Tag>
                  {item.custom && <Tag>自定义</Tag>}
                </div>
                {item.description && (
                  <p className="text-xs leading-5 text-muted-foreground">{item.description}</p>
                )}
              </div>
            </div>
            <Switch
              checked={item.enabled}
              disabled={!available || busy}
              label={`启用 ${item.name}`}
              onCheckedChange={(enabled) =>
                void act(
                  () => api().updateMcpService(item.id, { enabled }),
                  enabled ? `已启用 ${item.name}` : `已停用 ${item.name}`,
                )
              }
            />
          </div>

          <div className="space-y-4 py-4">
            {isErr && (
              <AlertBanner variant="error" showIcon>
                <strong>连接异常：</strong>
                {item.lastError || item.detail || "连接失败，请试连或检查凭据"}
              </AlertBanner>
            )}
            {!isErr && needsAuth && (
              <AlertBanner variant="warning" showIcon>
                <strong>需要授权：</strong>
                {item.detail || "网页授权已过期或尚未完成，请重新登录"}
              </AlertBanner>
            )}
            {!isErr && !needsAuth && (
              <p className="text-xs text-muted-foreground">
                状态正常 ·{" "}
                {item.toolCount != null ? `挂载 ${item.toolCount} 个工具` : "已挂载工具"} ·{" "}
                {transportLabel(item.transport)}
                {item.lastCheckedAt ? ` · 最近检查 ${formatTime(item.lastCheckedAt)}` : ""}
              </p>
            )}

            {drawerError && <AlertBanner variant="error">{drawerError}</AlertBanner>}

            <McpTransportConflictBanner
              nodeId={nodeId}
              connection={item}
              available={available}
              onAligned={onRefresh}
            />

            <section className="space-y-2.5 border-t pt-4">
              <div className="text-xs font-semibold text-foreground">连接与授权</div>
              {endpoint && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>服务端点（{transportLabel(item.transport)}）</span>
                    <Btn
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        void navigator.clipboard?.writeText(endpoint).then(
                          () => toast.success("已复制端点地址"),
                          () => toast.error("复制失败"),
                        );
                      }}
                    >
                      <Copy size={11} aria-hidden="true" />
                      复制
                    </Btn>
                  </div>
                  <div className="break-all rounded-lg hairline bg-background px-2.5 py-2 font-mono text-[11.5px] text-foreground/90">
                    {endpoint}
                  </div>
                </div>
              )}
              {item.detail && (
                <p className="text-[11.5px] text-muted-foreground">状态说明：{item.detail}</p>
              )}

              {available ? (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Btn
                    size="sm"
                    variant="outline"
                    disabled={busy || !item.enabled}
                    loading={busy}
                    onClick={() =>
                      void act(() => api().probeMcpService(item.id), `${item.name} 试连已更新`)
                    }
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    试连 / 刷新
                  </Btn>
                  <Btn
                    size="sm"
                    variant="outline"
                    disabled={busy || !item.enabled}
                    onClick={() =>
                      void act(() => api().reconnectMcpService(item.id), `${item.name} 已重连`)
                    }
                  >
                    重连
                  </Btn>
                  {item.enabled &&
                    (canLogin || (remote && item.url && item.authType === "none" && item.status === "stopped")) && (
                      <GatewayMcpLogin
                        nodeId={nodeId}
                        serviceId={item.id}
                        authenticated={item.authenticated}
                        onAuthorized={onRefresh}
                      />
                    )}
                  {item.authenticated && (
                    <Btn
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        void act(() => api().logoutMcpService(item.id), "已退出 MCP 网页授权")
                      }
                    >
                      登出授权
                    </Btn>
                  )}
                </div>
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  账号网关当前未运行，暂时只能查看只读状态。
                </p>
              )}
            </section>

            <section
              data-testid="mcp-codemode-write-section"
              className="space-y-2.5 border-t pt-4"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-semibold text-foreground">
                      允许该服务写入操作进入 Code Mode
                    </span>
                    {allWritesHardBlocked ? (
                      <Tag>高危写入硬性拦截</Tag>
                    ) : partialHighRiskPublishBlocked ? (
                      <Tag>仅非发布编辑生效</Tag>
                    ) : item.allowWrite ? (
                      <Tag>已放开常规写入</Tag>
                    ) : (
                      <Tag>单步可写 · Code Mode 只读</Tag>
                    )}
                  </div>
                  <p className="text-[11px] leading-4.5 text-muted-foreground">
                    {allWritesHardBlocked
                      ? genericWriteProbe.reason ??
                        "该服务涉及真花钱生成、对外发信或线上基础设施变更；只读查询已自动进入 Code Mode，所有变更操作永久仅限单步 call_tool 调用，不可批量放开。"
                      : partialHighRiskPublishBlocked
                        ? "只读工具已零配置进入 Code Mode，常规单步 call_tool 写入默认可用；开启后允许页面与组件等非高危编辑进入批量编排，关闭后恢复「单步可写 · Code Mode 只读」（publish / deploy 始终仅限单步）。"
                        : "只读工具（get / list / search 等）已零配置支持批量 Code Mode，单步 call_tool 写入默认可用；开启后允许该服务的常规写入工具进入短代码批量编排，关闭后仅恢复「单步可写 · Code Mode 只读」。"}
                  </p>
                </div>
                <Switch
                  data-testid="mcp-codemode-allow-write-switch"
                  checked={!allWritesHardBlocked && Boolean(item.allowWrite)}
                  disabled={!available || busy || allWritesHardBlocked}
                  label={`允许 ${item.name} 写入操作进入 Code Mode`}
                  onCheckedChange={(allowWrite) =>
                    void act(
                      () => api().updateMcpService(item.id, { allowWrite }),
                      allowWrite
                        ? `已允许 ${item.name} 常规写入进入 Code Mode`
                        : `已恢复 ${item.name} 默认策略（单步可写、Code Mode 只读）`,
                    )
                  }
                />
              </div>
            </section>

            <section
              data-testid="mcp-service-usage-stats"
              className="space-y-2 border-t pt-4"
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-foreground">Syn Hub 调用与拦截统计</span>
                <span className="text-[11px] text-muted-foreground">
                  {usage.lastUsedAt ? `最近使用 ${formatTime(usage.lastUsedAt)}` : "暂无调用记录"}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 rounded-lg hairline bg-background/60 p-2.5 text-[11px] sm:grid-cols-3">
                <div>
                  <div className="text-muted-foreground">单步调用</div>
                  <div className="num font-semibold text-foreground">{usage.singleToolCalls}</div>
                </div>
                <div>
                  <div className="text-muted-foreground">Code Mode 批量</div>
                  <div className="num font-semibold text-foreground">
                    {usage.codeModeExecutions} 轮 / {usage.codeModeToolCalls} 次
                  </div>
                </div>
                <div>
                  <div className="text-muted-foreground">检索命中</div>
                  <div className="num font-semibold text-foreground">{usage.findCalls}</div>
                </div>
                <div>
                  <div className="text-muted-foreground">只读调用</div>
                  <div className="num font-semibold text-foreground">{usage.readOnlyCalls}</div>
                </div>
                <div>
                  <div className="text-muted-foreground">写入调用</div>
                  <div className="num font-semibold text-foreground">{usage.writeCalls}</div>
                </div>
                <div>
                  <div className="text-muted-foreground">Code Mode 拦截</div>
                  <div
                    className={
                      usage.blockedCalls > 0
                        ? "num font-semibold text-warn"
                        : "num font-semibold text-foreground"
                    }
                  >
                    {usage.blockedCalls}
                  </div>
                </div>
              </div>
            </section>

            {available && (
              <section className="space-y-3 border-t pt-4">
                <div className="space-y-1">
                  <div className="text-xs font-semibold text-foreground">
                    加密凭据（请求头 / 环境变量）
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    密钥请求头：{item.hasHeaders ? "已配置" : "未配置"} · 环境变量：
                    {item.hasEnv ? "已配置" : "未配置"}（仅写入新值，不回显明文）
                  </p>
                </div>
                {(["headers", "env"] as const).map((field) => (
                  <SealedFieldForm
                    key={field}
                    field={field}
                    disabled={busy}
                    save={(patch) =>
                      void act(() => api().updateMcpService(item.id, patch), "已更新加密凭据")
                    }
                  />
                ))}
              </section>
            )}
          </div>
        </div>
      </SideDrawer>
    );
  }

  // Syn-managed or locked local MCP
  const isLocked = item.locked === true;
  const localEnabled = !isLocked && (item.enabled ?? true);
  const titleName = isLocked ? `连接 ${item.id}` : item.name;
  const endpointText =
    !isLocked && item.transport
      ? item.transport.type === "stdio"
        ? [item.transport.command, ...(item.transport.args ?? [])].join(" ")
        : item.transport.url
      : "";

  return (
    <SideDrawer open onClose={onClose} title={`${titleName} · MCP 详情与凭据`}>
      <div
        data-testid="mcp-detail-drawer"
        className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-4 text-xs"
      >
        <div className="flex items-start justify-between gap-3 border-b pb-4">
          <div className="flex min-w-0 items-start gap-3">
            <McpVendorIcon id={item.id} name={titleName} alertKind={isLocked ? "warn" : null} />
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <h3 className="truncate text-sm font-semibold text-foreground">{titleName}</h3>
                <Tag>{categoryLabel}</Tag>
                <Tag>Syn 托管</Tag>
              </div>
              {!isLocked && item.description && (
                <p className="text-xs leading-5 text-muted-foreground">{item.description}</p>
              )}
            </div>
          </div>
          {!isLocked && (
            <Switch
              checked={localEnabled}
              disabled={busy}
              label={`启用 ${item.name}`}
              onCheckedChange={(enabled) =>
                void act(
                  () => api().updateMcpConnection(item.id, { enabled }),
                  enabled ? `已启用「${item.name}」` : `已停用「${item.name}」`,
                )
              }
            />
          )}
        </div>

        <div className="space-y-4 py-4">
          {isLocked && (
            <AlertBanner variant="warning" showIcon>
              <strong>凭据已锁定：</strong>请重新填写连接名称、传输目标与凭据后保存。
            </AlertBanner>
          )}
          {drawerError && <AlertBanner variant="error">{drawerError}</AlertBanner>}

          {editingLocal ? (
            <McpConnectionForm
              nodeId={nodeId}
              existing={editingLocal}
              close={() => setEditingLocal(undefined)}
              saved={() => {
                setEditingLocal(undefined);
                toast.success("已保存连接配置");
                onRefresh();
              }}
            />
          ) : (
            <>
              {!isLocked && endpointText && (
                <section className="space-y-2">
                  <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>接入方式：{transportLabel(item.transport.type)}</span>
                    <Btn
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        void navigator.clipboard?.writeText(endpointText).then(
                          () => toast.success("已复制命令/地址"),
                          () => toast.error("复制失败"),
                        );
                      }}
                    >
                      <Copy size={11} aria-hidden="true" />
                      复制
                    </Btn>
                  </div>
                  <div className="break-all rounded-lg hairline bg-background px-2.5 py-2 font-mono text-[11.5px] text-foreground/90">
                    {endpointText}
                  </div>
                  {Object.keys(maskedTransportFields(item.transport)).length > 0 && (
                    <MaskedFields transport={item.transport} />
                  )}
                </section>
              )}

              <div className="flex flex-wrap items-center gap-2 border-t pt-4">
                {!isLocked && (
                  <Btn
                    size="sm"
                    variant="outline"
                    loading={busy}
                    onClick={() =>
                      void act(async () => {
                        const res = await api().probeMcpConnection({ id: item.id });
                        setProbeResult(res);
                      })
                    }
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    试连
                  </Btn>
                )}
                <Btn
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    setEditingLocal(
                      isLocked
                        ? {
                            id: item.id,
                            repair: true,
                            name: "",
                            enabled: false,
                            transport: { type: "stdio", command: "" },
                          }
                        : item,
                    )
                  }
                >
                  {isLocked ? "重新填写凭据" : "编辑配置与凭据"}
                </Btn>
                <Btn
                  size="sm"
                  variant="danger"
                  className="ml-auto"
                  disabled={busy}
                  onClick={() => {
                    void (async () => {
                      setBusy(true);
                      try {
                        await onRemoveLocal(item.id, titleName);
                        onClose();
                      } finally {
                        setBusy(false);
                      }
                    })();
                  }}
                >
                  <Trash2 size={12} aria-hidden="true" />
                  删除
                </Btn>
              </div>

              {probeResult && (
                <div
                  role="status"
                  className={
                    probeResult.ok
                      ? "rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ok"
                      : "rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                  }
                >
                  <div>
                    {probeResult.reachable ? "能连上" : "连不上"} · {probeResult.latencyMs} ms ·{" "}
                    {Array.isArray(probeResult.tools)
                      ? `${probeResult.tools.length} 个工具`
                      : probeResult.ok
                        ? "已连通 · 工具数量未知"
                        : "工具数量未知"}
                  </div>
                  {probeResult.tools && probeResult.tools.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {probeResult.tools.map((tool) => (
                        <span
                          key={tool.name}
                          className="rounded border bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                        >
                          {tool.name}
                        </span>
                      ))}
                    </div>
                  )}
                  {probeResult.error && <p className="mt-1">{probeResult.error}</p>}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </SideDrawer>
  );
}
