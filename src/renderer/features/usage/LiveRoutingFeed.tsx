import { useEffect, useMemo, useState } from "react";
import { ChevronRight, ScrollText } from "lucide-react";
import { toast } from "sonner";
import type { z } from "zod";
import type { GatewayLiveFeed } from "../../../shared/protocol";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import { formatDuration } from "../../../shared/format";
import { usePersistedState } from "../../store/persistedState";
import * as api from "../../store/workbenchStore";
import { ProviderBrandIcon } from "../../widgets/BrandIcons";
import { Btn, Card, Dot, Tag, cn, formatTime } from "../../ui";
import { entryLabel, runStatusLabel } from "../../store/gatewayLabels";
import { AlertBanner } from "../../ui/AlertBanner";

type LiveFeed = z.infer<typeof GatewayLiveFeed>;
type LiveEvent = LiveFeed["events"][number];
const threadStatus: Record<string, string> = {
  idle: "空闲", running: "运行中", waiting_approval: "待确认", load_error: "加载失败", error: "出错",
};
const statusDot: Record<string, string> = {
  running: "bg-ok animate-pulse", waiting_approval: "bg-warn", load_error: "bg-destructive", error: "bg-destructive", idle: "bg-muted-foreground/50",
};
const filters = [
  { v: "all", l: "全部" },
  { v: "agy", l: "AGY" },
  { v: "codex", l: "Codex" },
  { v: "claude", l: "Claude" },
  { v: "devin", l: "Devin" },
  { v: "lenny", l: "账号网关" },
];
const FIRST_CARDS = 8;
const isFeedEntry = (v: unknown): v is string => typeof v === "string" && filters.some((f) => f.v === v);

function resultTone(label: string) {
  if (label === "成功" || label === "已分配") return "border-ok/40 text-ok";
  if (label === "失败" || label === "超时" || label === "请求被拒") return "border-destructive/40 text-destructive";
  if (label === "被限流" || label === "已重试") return "border-warn/40 text-warn";
  return "";
}

/**
 * Per-conversation flow cards (conversation —model→ account) plus a collapsed log of recent routing events.
 * `refreshKey` lets an embedding page drive refreshes from its own single refresh button;
 * the standalone feed keeps its own button so there is never more than one refresh control on screen.
 */
export function LiveRoutingFeed({ nodeId, refreshKey }: { nodeId: string; refreshKey?: number }) {
  const revision = api.useWorkbench(s => s.gatewayRevision);
  const snapshot = api.useWorkbench(s => s.nodes[nodeId]?.snapshot);
  const [tick, setTick] = useState(0);
  const [entry, setEntry] = usePersistedState<string>("syn-ui:live-feed-entry", "all", isFeedEntry);
  const [expanded, setExpanded] = usePersistedState<boolean>("syn-ui:live-feed-expanded", false);
  const [feed, setFeed] = useState<{ nodeId: string; data: LiveFeed }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");

  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  useEffect(() => {
    if (!visible) return;
    const timer = setInterval(() => setTick(t => t + 1), 60_000);
    return () => clearInterval(timer);
  }, [visible]);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    const { signal } = controller;
    setBusy(true);
    setError("");
    void Promise.resolve()
      .then(() => api.governanceClient(nodeId).gatewayLiveFeed(signal))
      .then(data => { if (!signal.aborted) setFeed({ nodeId, data }); })
      .catch(e => { if (!signal.aborted) setError(api.errorLabel(e)); })
      .finally(() => { if (!signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [nodeId, tick, revision, visible, refreshKey]);

  const data = feed?.nodeId === nodeId ? feed.data : undefined;
  const events = data?.events.filter(e => entry === "all" || normalizeBrandId(e.entryId) === entry);
  const projects = useMemo(() => new Map(snapshot?.projects.map(p => [p.projectId, p.name])), [snapshot?.projects]);
  const threads = useMemo(() => (snapshot?.threads ?? [])
    .filter(t => entry === "all" || normalizeBrandId(t.entryId) === entry)
    .sort((a, b) => Number(a.archived ?? false) - Number(b.archived ?? false) || Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt)), [snapshot?.threads, entry]);
  const running = threads.filter(t => t.status === "running").length;
  const shown = expanded ? threads : threads.slice(0, FIRST_CARDS);

  return <Card className="space-y-2.5 p-3" data-testid="live-routing-feed">
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="font-medium">对话流向</h3>
      <span className="text-[11px] text-muted-foreground" title="每 60 秒自动更新">
        {threads.length} 个对话{running > 0 && <> · <span className="text-ok">{running} 个运行中</span></>} · 自动更新
      </span>
      <div className="ml-auto flex flex-wrap items-center gap-1.5" role="group" aria-label="按智能体筛选">
        {filters.map(f => (
          <button key={f.v} type="button" aria-pressed={entry === f.v} onClick={() => setEntry(f.v)}
            className={cn("inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-xs transition-colors",
              entry === f.v ? "border-primary/60 bg-accent text-foreground" : "border-border text-muted-foreground hover:text-foreground")}>
            {f.v !== "all" && <ProviderBrandIcon id={f.v} className="size-3.5" />}{f.l}
          </button>
        ))}
        {refreshKey === undefined && <Btn loading={busy} onClick={() => setTick(t => t + 1)}>立即刷新</Btn>}
      </div>
    </div>
    {error && <AlertBanner variant="warning">分流记录暂时读不到：{error}</AlertBanner>}

    {threads.length === 0 ? (
      <p className="rounded-lg border border-dashed px-3 py-6 text-center text-xs text-muted-foreground">
        {snapshot ? (entry === "all" ? "还没有对话。开始对话后，这里会显示每个对话流向哪个账号。" : `${entryLabel(entry)} 还没有对话`) : "正在读取这台机器的对话…"}
      </p>
    ) : (
      <ul className="grid gap-2 xl:grid-cols-2">
        {shown.map(t => {
          const route = t.lastRouteAttribution;
          const confirmedAccount = route?.alias ?? route?.account;
          const canonicalEntry = normalizeBrandId(t.entryId);
          const direct = canonicalEntry === "claude";
          const account = confirmedAccount ?? (direct ? "Claude Team · 官方直连" : "未记录账号");
          const why = route?.why ?? (direct ? "官方直连" : threadStatus[t.status] ?? "");
          const projName = projects.get(t.projectId) ?? "项目未知";
          return <li key={t.threadId}>
            {/* This store helper calls selectThread and also switches the workbench to chat. */}
            <button type="button" data-testid="flow-card" title={"打开对话：" + t.title}
              onClick={() => void api.openBotThreadInMain(nodeId, t.threadId).catch(e => toast.error(api.errorLabel(e)))}
              className="flex w-full min-w-0 items-center gap-2 rounded-lg hairline bg-background/50 p-2 text-left text-xs transition-colors hover:bg-accent/50">
              <span className="flex min-w-0 flex-1 basis-0 items-center gap-2 px-1">
                <Dot c={statusDot[t.status] ?? statusDot.idle} />
                <span className="min-w-0">
                  <span className="block truncate font-medium" title={t.title}>{t.title}</span>
                  <span className="block truncate text-[11px] text-muted-foreground" title={projName}>{projName}{t.archived && " · 已归档"}</span>
                </span>
              </span>
              <span className="flex w-[22%] min-w-[64px] max-w-[150px] shrink-0 flex-col items-center text-[10.5px] text-muted-foreground">
                <span className="max-w-full truncate" title={t.modelId ?? "默认模型"}>{t.modelId ?? "默认模型"}</span>
                <span className="flex w-full items-center">
                  <span className={cn("h-px flex-1", t.status === "running" ? "bg-ok/70" : "bg-border")} />
                  <ChevronRight size={12} className={cn("-ml-1 shrink-0", t.status === "running" && "text-ok")} />
                </span>
              </span>
              <span className="flex min-w-0 flex-1 basis-0 items-center gap-2 rounded-md bg-sidebar/70 px-2 py-1.5">
                <ProviderBrandIcon id={normalizeBrandId(route?.source ?? t.entryId)} className="size-4 shrink-0" />
                <span className="min-w-0">
                  <span className="block truncate font-medium" title={account}>{account}</span>
                  <span className="block truncate text-[11px] text-muted-foreground" title={why}>{entryLabel(t.entryId)}{why && " · " + why}</span>
                </span>
              </span>
            </button>
          </li>;
        })}
      </ul>
    )}
    {threads.length > FIRST_CARDS && (
      <div className="text-center">
        <Btn size="xs" variant="outline" onClick={() => setExpanded(v => !v)}>{expanded ? "收起" : `展开全部 ${threads.length} 个`}</Btn>
      </div>
    )}

    <details className="group rounded-lg hairline" data-testid="routing-log">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-xs font-medium">
        <ChevronRight size={13} className="text-muted-foreground transition-transform group-open:rotate-90" />
        <ScrollText size={13} className="text-muted-foreground" />最近分流记录
        {events && <Tag>{events.length} 条</Tag>}
      </summary>
      <div className="border-t px-3 py-2">
        {!events ? <p className="text-xs text-muted-foreground">{error ? "分流记录暂时读不到" : busy ? "正在读取…" : "暂时读不到分流记录"}</p>
          : events.length === 0 ? <p className="text-xs text-muted-foreground">还没有分流记录</p>
          : <ol className="max-h-72 divide-y overflow-auto">
            {events.map((e, i) => {
              const result = runStatusLabel(e.status);
              return <li key={i} data-testid="routing-log-row" className="grid grid-cols-[5.5rem_4.5rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 py-1.5 text-[11px] sm:grid-cols-[5.5rem_4.5rem_minmax(0,1fr)_minmax(0,1fr)_auto_4rem]">
                <span className="text-muted-foreground">{formatTime(e.at)}</span>
                <span className="inline-flex items-center gap-1"><ProviderBrandIcon id={normalizeBrandId(e.entryId)} className="size-3" />{entryLabel(e.entryId)}</span>
                <span className="truncate" title={e.model ?? undefined}>{e.model ?? "—"}</span>
                <span className="hidden truncate font-medium sm:block" title={e.why ?? undefined}>{e.account ?? "—"}{e.why && <span className="font-normal text-muted-foreground"> · {e.why}</span>}</span>
                <Tag className={resultTone(result)}>{result}</Tag>
                <span className="num hidden text-right text-muted-foreground sm:block">{formatDuration(e.durationMs, { fallback: "—" })}</span>
              </li>;
            })}
          </ol>}
      </div>
    </details>
  </Card>;
}
