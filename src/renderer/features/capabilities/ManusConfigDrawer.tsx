import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, Sparkles } from "lucide-react";
import {
  MANUS_DEFAULT_BASE_URL,
  MANUS_TERMINAL_STATUSES,
  type ManusConfigStatus,
  type ManusConfigTestOutput,
  type ManusStatusOutput,
  type ManusTaskRecord,
  type ManusTaskStatus,
  type ManusTasksListOutput,
} from "../../../shared/contracts/manus";
import * as api from "../../store/workbenchStore";
import { Btn, Card, Dot, EmptyState, SideDrawer, Tag, cn, formatTime } from "../../ui";

const STATUS_META: Readonly<Record<ManusTaskStatus, { label: string; dot: string; tag: string }>> = {
  queued: { label: "排队中", dot: "bg-muted-foreground/60", tag: "text-muted-foreground" },
  running: { label: "运行中", dot: "bg-warn animate-pulse", tag: "border-warn/30 bg-warn/10 text-warn" },
  waiting_input: { label: "待追问", dot: "bg-primary animate-pulse", tag: "border-primary/30 bg-primary/10 text-primary" },
  completed: { label: "已完成", dot: "bg-ok", tag: "border-ok/30 bg-ok/10 text-ok" },
  failed: { label: "失败", dot: "bg-destructive", tag: "border-destructive/30 bg-destructive/10 text-destructive" },
  cancelled: { label: "已取消", dot: "bg-muted-foreground/45", tag: "text-muted-foreground" },
};

export interface ManusConfigDrawerProps {
  open: boolean;
  onClose: () => void;
  nodeId?: string;
}

export function ManusConfigDrawer({ open, onClose, nodeId }: ManusConfigDrawerProps) {
  const nodes = api.useWorkbench((s) => s.nodes);
  const selectedNodeId = api.useWorkbench((s) => s.selected?.nodeId);

  const targetNodeId = useMemo(() => {
    if (nodeId) return nodeId;
    if (selectedNodeId && nodes[selectedNodeId]) return selectedNodeId;
    const all = Object.values(nodes);
    return (
      all.find((n) => n.status === "online" && n.config.isLocal)?.config.nodeId ??
      all.find((n) => n.status === "online")?.config.nodeId ??
      all[0]?.config.nodeId
    );
  }, [nodeId, selectedNodeId, nodes]);

  const targetNode = targetNodeId ? nodes[targetNodeId] : undefined;
  const online = targetNode?.status === "online";

  const [config, setConfig] = useState<ManusConfigStatus | null>(null);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [baseUrlInput, setBaseUrlInput] = useState(MANUS_DEFAULT_BASE_URL);
  const [tasks, setTasks] = useState<ManusTaskRecord[]>([]);
  const [truncatedCount, setTruncatedCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [refreshingTaskId, setRefreshingTaskId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const alive = useRef(true);

  const loadDrawerData = useCallback(async () => {
    if (!targetNodeId || !online) return;
    setLoading(true);
    try {
      const [cfgRes, listRes] = await Promise.all([
        api.invokeCapability(targetNodeId, "manus_config_get", {}),
        api.invokeCapability(targetNodeId, "manus_tasks_list", { limit: 50 }),
      ]);
      if (!alive.current) return;
      const nextCfg = cfgRes.result as ManusConfigStatus;
      const nextList = listRes.result as ManusTasksListOutput;
      setConfig(nextCfg);
      setBaseUrlInput(nextCfg.baseUrl || MANUS_DEFAULT_BASE_URL);
      setTasks(Array.isArray(nextList?.tasks) ? nextList.tasks : []);
      setTruncatedCount(nextList?.truncatedCount ?? 0);
    } catch (err) {
      if (!alive.current) return;
      setFeedback({ ok: false, text: `读取 Manus 状态失败：${api.errorLabel(err)}` });
    } finally {
      if (alive.current) setLoading(false);
    }
  }, [targetNodeId, online]);

  useEffect(() => {
    alive.current = true;
    if (open) {
      setFeedback(null);
      void loadDrawerData();
    }
    return () => {
      alive.current = false;
    };
  }, [open, loadDrawerData]);

  async function handleSave() {
    if (!targetNodeId || !online || saving) return;
    setSaving(true);
    setFeedback(null);
    try {
      const payload: Record<string, unknown> = {
        baseUrl: baseUrlInput.trim() || MANUS_DEFAULT_BASE_URL,
      };
      if (apiKeyInput.trim()) payload.apiKey = apiKeyInput.trim();
      const res = await api.invokeCapability(targetNodeId, "manus_config_set", payload);
      if (!alive.current) return;
      const nextCfg = res.result as ManusConfigStatus;
      setConfig(nextCfg);
      setBaseUrlInput(nextCfg.baseUrl);
      setApiKeyInput("");
      setFeedback({ ok: true, text: nextCfg.configured ? `已加密保存（${nextCfg.keyHint ?? "已配置"}）` : "已保存连接地址" });
    } catch (err) {
      if (!alive.current) return;
      setFeedback({ ok: false, text: `保存失败：${api.errorLabel(err)}` });
    } finally {
      if (alive.current) setSaving(false);
    }
  }

  async function handleClearKey() {
    if (!targetNodeId || !online || saving) return;
    setSaving(true);
    setFeedback(null);
    try {
      const res = await api.invokeCapability(targetNodeId, "manus_config_set", { clearKey: true });
      if (!alive.current) return;
      const nextCfg = res.result as ManusConfigStatus;
      setConfig(nextCfg);
      setApiKeyInput("");
      setFeedback({ ok: true, text: "已清除 Manus API Key" });
    } catch (err) {
      if (!alive.current) return;
      setFeedback({ ok: false, text: `清除失败：${api.errorLabel(err)}` });
    } finally {
      if (alive.current) setSaving(false);
    }
  }

  async function handleTestConnection() {
    if (!targetNodeId || !online || testing) return;
    setTesting(true);
    setFeedback(null);
    try {
      const res = await api.invokeCapability(targetNodeId, "manus_config_test", {});
      if (!alive.current) return;
      const tested = res.result as ManusConfigTestOutput;
      if (tested.status) setConfig(tested.status);
      setFeedback({ ok: tested.ok, text: tested.message });
    } catch (err) {
      if (!alive.current) return;
      setFeedback({ ok: false, text: `连通性测试失败：${api.errorLabel(err)}` });
    } finally {
      if (alive.current) setTesting(false);
    }
  }

  async function handleRefreshTask(taskId: string) {
    if (!targetNodeId || !online || refreshingTaskId) return;
    setRefreshingTaskId(taskId);
    try {
      const res = await api.invokeCapability(targetNodeId, "manus_status", { taskId, refresh: true });
      if (!alive.current) return;
      const updated = (res.result as ManusStatusOutput).task;
      setTasks((prev) => prev.map((t) => (t.taskId === taskId ? updated : t)));
    } catch (err) {
      if (!alive.current) return;
      setFeedback({ ok: false, text: `同步任务 ${taskId} 失败：${api.errorLabel(err)}` });
    } finally {
      if (alive.current) setRefreshingTaskId(null);
    }
  }

  return (
    <SideDrawer open={open} onClose={onClose} title="Manus 云端异步外包">
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs" data-testid="manus-config-drawer">
        {!online && (
          <div className="rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-warn">
            当前目标节点离线或未连接，请先保持至少一个节点在线后再管理 Manus 配置与任务。
          </div>
        )}

        <Card className="space-y-3 border border-border/70 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Sparkles size={14} className="text-primary" aria-hidden />
              <span className="text-[13px] font-semibold text-foreground">API 连接配置</span>
            </div>
            <span data-testid="manus-config-badge">
              <Tag
                className={cn(config?.configured ? "border-ok/30 bg-ok/10 text-ok" : "text-muted-foreground")}
              >
                <Dot c={config?.configured ? "bg-ok" : "bg-muted-foreground/45"} />
                <span>{config?.configured ? `已配置 (${config.keyHint ?? "已加密"})` : "未配置"}</span>
              </Tag>
            </span>
          </div>

          <div className="space-y-2.5">
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-muted-foreground">MANUS_API_KEY（AES-256-GCM 加密存本机 0600 文件）</span>
              <input
                type="password"
                autoComplete="off"
                data-testid="manus-api-key-input"
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
                disabled={!online || saving}
                placeholder={config?.configured ? `已保存 ${config.keyHint ?? ""}，留空则保持不变` : "输入 Manus API Key"}
                className="h-8 w-full rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-primary focus:outline-none disabled:opacity-50"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-muted-foreground">Base URL</span>
              <input
                type="url"
                data-testid="manus-base-url-input"
                value={baseUrlInput}
                onChange={(e) => setBaseUrlInput(e.target.value)}
                disabled={!online || saving}
                placeholder={MANUS_DEFAULT_BASE_URL}
                className="h-8 w-full rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-primary focus:outline-none disabled:opacity-50"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Btn
              variant="solid"
              size="sm"
              data-testid="manus-save-btn"
              loading={saving}
              disabled={!online || (!apiKeyInput.trim() && !baseUrlInput.trim())}
              onClick={() => void handleSave()}
            >
              保存配置
            </Btn>
            <Btn
              variant="outline"
              size="sm"
              data-testid="manus-test-btn"
              loading={testing}
              disabled={!online || !config?.configured}
              onClick={() => void handleTestConnection()}
            >
              测试连接
            </Btn>
            {config?.configured && (
              <Btn
                variant="danger"
                size="sm"
                data-testid="manus-clear-btn"
                disabled={!online || saving}
                onClick={() => void handleClearKey()}
              >
                清空 Key
              </Btn>
            )}
            {config?.lastTestedAt && (
              <span className="ml-auto text-[11px] text-muted-foreground">
                上次探测：{config.lastTestOk ? "通过" : "失败"} · {formatTime(config.lastTestedAt)}
              </span>
            )}
          </div>

          {feedback && (
            <div
              data-testid="manus-feedback"
              className={cn(
                "rounded-lg border px-2.5 py-1.5 text-[11.5px]",
                feedback.ok
                  ? "border-ok/30 bg-ok/10 text-ok"
                  : "border-destructive/30 bg-destructive/10 text-destructive",
              )}
            >
              {feedback.text}
            </div>
          )}
        </Card>

        <section className="space-y-2.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <h3 className="text-[13px] font-semibold text-foreground">异步任务进度</h3>
              <Tag>{tasks.length} 条</Tag>
              {truncatedCount > 0 && <Tag>已归档裁剪 {truncatedCount} 条</Tag>}
            </div>
            <Btn
              variant="outline"
              size="xs"
              data-testid="manus-tasks-refresh-btn"
              loading={loading}
              disabled={!online}
              onClick={() => void loadDrawerData()}
            >
              <RefreshCw size={11} aria-hidden />
              <span>刷新</span>
            </Btn>
          </div>

          {tasks.length === 0 ? (
            <Card className="border border-border/70">
              <EmptyState
                icon={<Sparkles size={20} />}
                title="暂无 Manus 异步任务"
                hint="Agent 通过 manus_submit 或 CLI 提交的任务会实时记录在本机有界账本中。"
              />
            </Card>
          ) : (
            <div className="space-y-2" data-testid="manus-tasks-list">
              {tasks.map((task) => {
                const meta = STATUS_META[task.status];
                const isTerminal = MANUS_TERMINAL_STATUSES.has(task.status);
                return (
                  <Card
                    key={task.taskId}
                    data-testid={`manus-task-${task.taskId}`}
                    className="space-y-1.5 border border-border/70 p-3"
                  >
                    <div className="flex items-center gap-2">
                      <Tag className={meta.tag}>
                        <Dot c={meta.dot} />
                        <span>{meta.label}</span>
                      </Tag>
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                        {task.title || task.promptSummary}
                      </span>
                      {!isTerminal && (
                        <Btn
                          variant="ghost"
                          size="xs"
                          data-testid={`manus-sync-${task.taskId}`}
                          loading={refreshingTaskId === task.taskId}
                          disabled={!online}
                          onClick={() => void handleRefreshTask(task.taskId)}
                        >
                          同步状态
                        </Btn>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                      <span className="font-mono">{task.taskId}</span>
                      <span>更新于 {formatTime(task.updatedAt)}</span>
                      {task.artifacts.length > 0 && <span>产物 {task.artifacts.length} 个</span>}
                    </div>

                    {task.title && task.promptSummary && (
                      <p className="line-clamp-2 text-[11.5px] text-muted-foreground">{task.promptSummary}</p>
                    )}

                    {task.downloadDir && (
                      <div className="truncate rounded-md bg-secondary/70 px-2 py-1 font-mono text-[10.5px] text-foreground/90" title={task.downloadDir}>
                        产物目录：{task.downloadDir}
                      </div>
                    )}

                    {task.error && (
                      <div className="rounded-md bg-destructive/10 px-2 py-1 text-[11px] text-destructive">
                        {task.error}
                      </div>
                    )}
                  </Card>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </SideDrawer>
  );
}
