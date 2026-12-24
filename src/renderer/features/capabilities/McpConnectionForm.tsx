import { InstallReviewNotice } from "./InstallReviewNotice";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type {
  CreateMcpConnectionRequest,
  GatewayMcpOAuthStartResponse,
  GatewayMcpUpdateRequest,
  McpTransport,
  ProbeMcpResult,
} from "../../../shared/protocol";
import { errorLabel, getNodeActiveOrigin, governanceClient, useWorkbench } from "../../store/workbenchStore";
import { Btn, SelectMenu, Switch } from "../../ui";
import { AlertBanner } from "../../ui/AlertBanner";
import { reviewMcpInstall } from "../../../shared/externalInstallReview";

export type EditableMcpConnection = CreateMcpConnectionRequest & { id: string; repair?: boolean };

/** Connection methods in plain words; the technical name stays in brackets for people who configure servers. */
export const transportLabel = (type: string) =>
  ({
    stdio: "本地命令（stdio）",
    http: "网络地址（HTTP）",
    sse: "网络地址（SSE）",
    bridge: "网关内置",
  })[type] ?? type;

export function transportChanged(before: McpTransport, after: McpTransport) {
  if (before.type !== after.type) return true;
  if (before.type === "stdio" && after.type === "stdio") {
    return (
      before.command !== after.command ||
      before.cwd !== after.cwd ||
      JSON.stringify(before.args ?? []) !== JSON.stringify(after.args ?? [])
    );
  }
  return before.type !== "stdio" && after.type !== "stdio" && before.url !== after.url;
}

export function maskedTransportFields(t?: McpTransport) {
  const fields = t?.type === "stdio" ? t.env : t?.headers;
  return Object.fromEntries(Object.keys(fields ?? {}).map((key) => [key, "[REDACTED]"]));
}

export function MaskedFields({ transport }: { transport: McpTransport }) {
  const keys = Object.keys(maskedTransportFields(transport));
  return keys.length ? (
    <p className="break-all text-xs text-muted-foreground">
      {transport.type === "stdio" ? "环境变量" : "请求头"}：{keys.join("、")}（值已隐藏）
    </p>
  ) : null;
}

export const loginRequired = (status: string) => status === "needs_auth" || status === "needs_login";

function openMcpLogin(url: string) {
  if (window.synDesktop) return window.synDesktop.openExternal(url);
  window.open(url, "_blank", "noopener,noreferrer");
}

type OAuthRelayDesktopApi = {
  oauthRelayStart?: (opts: {
    kind: "account" | "mcp";
    provider?: string;
    callbackPath?: string;
    hostLabel?: "127.0.0.1" | "localhost";
    preferredPort?: number;
    nodeBaseUrl?: string;
    completePath?: string;
    authToken?: string;
    expectedState?: string;
    relayToken?: string;
  }) => Promise<{ relayId: string; callbackUrl: string }>;
  oauthRelayBind?: (opts: {
    relayId: string;
    nodeBaseUrl?: string;
    completePath?: string;
    expectedState?: string;
    relayToken?: string;
  }) => Promise<{ ok: true; callbackUrl: string }>;
  oauthRelayWait?: (relayId: string) => Promise<{ ok: boolean; status: number; body?: unknown; error?: string }>;
  oauthRelayCancel?: (relayId: string) => Promise<{ ok: true }>;
};

function getMcpRelayDesktop(): OAuthRelayDesktopApi | undefined {
  return typeof window !== "undefined" ? (window.synDesktop as OAuthRelayDesktopApi | undefined) : undefined;
}

export function GatewayMcpLogin({
  nodeId,
  serviceId,
  authenticated,
  onAuthorized,
}: {
  nodeId: string;
  serviceId: string;
  authenticated?: boolean;
  onAuthorized: () => void;
}) {
  const nodeConfig = useWorkbench((s) => s.nodes[nodeId]?.config);
  const isLocal = nodeConfig?.isLocal ?? true;
  const desktop = getMcpRelayDesktop();
  const canUseRelay = Boolean(
    !isLocal && desktop?.oauthRelayStart && desktop?.oauthRelayBind && desktop?.oauthRelayWait,
  );
  const canStartLogin = isLocal || canUseRelay;
  const [waiting, setWaiting] = useState<GatewayMcpOAuthStartResponse>();
  const [starting, setStarting] = useState(false);
  const session = useRef<AbortController | null>(null);
  const relayIdRef = useRef<string | null>(null);
  const authorized = useRef(onAuthorized);
  authorized.current = onAuthorized;

  useEffect(
    () => () => {
      session.current?.abort();
      session.current = null;
      if (relayIdRef.current) {
        void getMcpRelayDesktop()?.oauthRelayCancel?.(relayIdRef.current).catch(() => {});
        relayIdRef.current = null;
      }
    },
    [nodeId, serviceId, isLocal],
  );

  function stop() {
    session.current?.abort();
    session.current = null;
    if (relayIdRef.current) {
      void getMcpRelayDesktop()?.oauthRelayCancel?.(relayIdRef.current).catch(() => {});
      relayIdRef.current = null;
    }
    setStarting(false);
    setWaiting(undefined);
  }

  async function open(url: string) {
    try {
      await openMcpLogin(url);
    } catch {
      toast.error("没能打开浏览器，请点「打开授权页面」重试");
    }
  }

  async function start() {
    if (!canStartLogin || session.current) return;
    const controller = new AbortController();
    session.current = controller;
    setStarting(true);
    try {
      if (canUseRelay) {
        const activeOrigin = getNodeActiveOrigin(nodeId) ?? nodeConfig?.baseUrl;
        const relay = await desktop!.oauthRelayStart!({
          kind: "mcp",
          callbackPath: "/oauth/callback",
          hostLabel: "127.0.0.1",
          nodeBaseUrl: activeOrigin,
          completePath: "/api/mcp/gateway/oauth-complete",
          ...(nodeConfig?.token ? { authToken: nodeConfig.token } : {}),
        });
        if (controller.signal.aborted) {
          void desktop?.oauthRelayCancel?.(relay.relayId).catch(() => {});
          return;
        }
        relayIdRef.current = relay.relayId;
        const result = await governanceClient(nodeId).startMcpOAuth(
          serviceId,
          { callbackUrl: relay.callbackUrl },
          controller.signal,
        );
        if (controller.signal.aborted) {
          stop();
          return;
        }
        const boundOrigin = getNodeActiveOrigin(nodeId) ?? nodeConfig?.baseUrl;
        await desktop!.oauthRelayBind!({
          relayId: relay.relayId,
          ...(boundOrigin ? { nodeBaseUrl: boundOrigin } : {}),
          completePath: "/api/mcp/gateway/oauth-complete",
          ...(result.state ? { expectedState: result.state } : {}),
        });
        if (controller.signal.aborted) {
          stop();
          return;
        }
        setStarting(false);
        setWaiting(result);
        void open(result.authUrl);
        void desktop!.oauthRelayWait!(relay.relayId).then(
          (res) => {
            if (controller.signal.aborted || relayIdRef.current !== relay.relayId) return;
            relayIdRef.current = null;
            if (res.ok) {
              stop();
              authorized.current();
              toast.success("MCP 网页授权成功");
            } else if (res.status !== 499) {
              stop();
              toast.error("网页授权未完成：" + (res.error || `HTTP ${res.status}`));
            }
          },
          (err) => {
            if (controller.signal.aborted || relayIdRef.current !== relay.relayId) return;
            relayIdRef.current = null;
            stop();
            toast.error("网页授权未完成：" + errorLabel(err));
          },
        );
        return;
      }

      const result = await governanceClient(nodeId).startMcpOAuth(serviceId, controller.signal);
      if (controller.signal.aborted) return;
      setStarting(false);
      setWaiting(result);
      void open(result.authUrl);
    } catch (e) {
      if (controller.signal.aborted) return;
      stop();
      toast.error("没能发起网页登录：" + errorLabel(e));
    }
  }

  useEffect(() => {
    if (!canStartLogin || !waiting || !session.current) return;
    const { signal } = session.current;
    let timer: ReturnType<typeof setTimeout>;
    const deadline = setTimeout(() => {
      stop();
      toast.error("等待授权超时，请重新发起登录");
    }, Math.max(0, Math.min(120_000, waiting.expiresAt - Date.now())));
    async function poll() {
      if (signal.aborted) return;
      try {
        const status = await governanceClient(nodeId).getMcpOAuthStatus(serviceId, signal);
        if (signal.aborted) return;
        if (status.authorizationFailed) {
          stop();
          toast.error("网页授权未完成，请重新发起登录");
          return;
        }
        if (status.authenticated && !status.pending) {
          stop();
          authorized.current();
          toast.success("MCP 网页授权成功");
          return;
        }
      } catch {
        /* A transient outage must not discard the browser login. */
      }
      if (!signal.aborted) timer = setTimeout(poll, 2000);
    }
    timer = setTimeout(poll, 2000);
    return () => {
      clearTimeout(timer);
      clearTimeout(deadline);
    };
  }, [waiting, nodeId, serviceId, canStartLogin]);

  if (!canStartLogin) {
    return (
      <div className="inline-flex flex-wrap items-center gap-1.5">
        <Btn size="xs" variant="outline" disabled>
          {authenticated ? "重新授权" : "网页登录"}
        </Btn>
        <span role="status" className="text-[11px] text-muted-foreground">
          纯浏览器远程访问不支持直接完成网页回调，请在 Syn 桌面端或目标机器上登录
        </span>
      </div>
    );
  }
  if (waiting) {
    return (
      <div role="status" className="inline-flex flex-wrap items-center gap-1.5 text-[11px]">
        <span className="text-warn">等待网页授权…</span>
        <a
          className="underline"
          href={waiting.authUrl}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => {
            if (window.synDesktop) {
              e.preventDefault();
              void open(waiting.authUrl);
            }
          }}
        >
          打开授权页面
        </a>
        <Btn size="xs" onClick={stop} title="取消等待（不撤销浏览器中的授权）">
          取消等待
        </Btn>
      </div>
    );
  }
  return (
    <Btn size="xs" variant="outline" disabled={starting} onClick={() => void start()}>
      {starting ? "授权中…" : authenticated ? "重新授权" : "网页登录"}
    </Btn>
  );
}

export function SealedFieldForm({
  field,
  disabled,
  save,
}: {
  field: "headers" | "env";
  disabled: boolean;
  save: (patch: GatewayMcpUpdateRequest) => void;
}) {
  const label = field === "headers" ? "密钥请求头" : "环境变量";
  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        const key = String(data.get("key") ?? "").trim();
        const value = String(data.get("value") ?? "");
        if (!key || !value) return;
        form.reset();
        save({ [field]: { [key]: value } });
      }}
    >
      <label className="grid min-w-[120px] flex-1 gap-1 text-[11px] text-muted-foreground">
        {label}名称
        <input
          name="key"
          className="h-8 rounded-lg hairline bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-ring"
          placeholder={field === "headers" ? "Authorization" : "API_KEY"}
          autoComplete="off"
          required
          disabled={disabled}
        />
      </label>
      <label className="grid min-w-[140px] flex-1 gap-1 text-[11px] text-muted-foreground">
        {label}新值
        <input
          name="value"
          type="password"
          className="h-8 rounded-lg hairline bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-ring"
          placeholder="写入新值（加密保存）"
          autoComplete="new-password"
          required
          disabled={disabled}
        />
      </label>
      <Btn size="sm" type="submit" variant="outline" disabled={disabled}>
        写入{label}
      </Btn>
    </form>
  );
}

const inputCls =
  "h-8 w-full rounded-lg hairline bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring";

export function McpConnectionForm({
  nodeId,
  existing,
  close,
  saved,
}: {
  nodeId: string;
  existing?: EditableMcpConnection;
  close: () => void;
  saved: () => void;
}) {
  const t = existing?.transport;
  const [rows, setRows] = useState(() =>
    Object.keys(maskedTransportFields(t)).map((key) => ({
      id: crypto.randomUUID(),
      key,
      value: "",
      original: key,
    })),
  );
  const rowsByTransport = useRef<Partial<Record<McpTransport["type"], typeof rows>>>({});
  const [name, setName] = useState(existing?.name ?? "");
  const [description, setDescription] = useState(existing?.description ?? "");
  const [enabled, setEnabled] = useState(existing?.enabled ?? true);
  const [timeout, setTimeoutValue] = useState(String(existing?.timeoutMs ?? 15000));
  const timeoutMs = Number(timeout);
  const validTimeout = Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 120000;
  const [type, setType] = useState<McpTransport["type"]>(t?.type ?? "stdio");
  const [command, setCommand] = useState(t?.type === "stdio" ? t.command : "");
  const [args, setArgs] = useState(t?.type === "stdio" ? JSON.stringify(t.args ?? []) : "[]");
  const [cwd, setCwd] = useState(t?.type === "stdio" ? (t.cwd ?? "") : "");
  const [url, setUrl] = useState(t && t.type !== "stdio" ? t.url : "");
  const [result, setResult] = useState<ProbeMcpResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pairs = rows.map(row => [
    row.key.trim(),
    row.value || (row.original && row.key === row.original ? "[REDACTED]" : ""),
  ]);
  const hidden = Object.fromEntries(pairs);
  let argv: string[] | undefined;
  if (type === "stdio") {
    try {
      const parsed: unknown = JSON.parse(args || "[]");
      if (Array.isArray(parsed) && parsed.every(value => typeof value === "string")) argv = parsed;
    } catch {
      // Keep the form editable while the user is entering JSON.
      argv = undefined;
    }
  }
  const transport: McpTransport = type === "stdio"
    ? { type, command, args: argv ?? [], cwd: cwd || undefined, env: hidden }
    : { type, url, headers: hidden };
  const changed = !t || transportChanged(t, transport) ||
    JSON.stringify(maskedTransportFields(t)) !== JSON.stringify(hidden);
  const installReview = reviewMcpInstall(transport, {
    retainStoredLoginUrl: !existing?.repair && t && t.type !== "stdio" && t.type === type && t.url === url,
  });
  const blocked = installReview.blockers.length > 0;
  const blockSave = blocked && (changed || existing?.repair || (enabled && existing?.enabled === false));

  async function submit(probe: boolean) {
    if (probe ? blocked : blockSave) {
      setError(installReview.blockers.join("；"));
      return;
    }
    setBusy(true);
    setError("");
    setResult(undefined);
    try {
      if (
        pairs.some(([key]) => !key) ||
        new Set(pairs.map(([key]) => (type === "stdio" ? key : key.toLowerCase()))).size !== pairs.length
      ) {
        setError("请填写唯一的键名");
        return;
      }
      if (type === "stdio" && !argv) throw new SyntaxError();
      if (
        !existing?.repair &&
        t &&
        transportChanged(t, transport) &&
        Object.values(hidden).includes("[REDACTED]")
      ) {
        setError("修改目标地址或命令时需重新填写凭据");
        return;
      }
      const input = { name, description, enabled, timeoutMs, transport };
      if (
        existing?.repair &&
        (!name.trim() ||
          !(type === "stdio" ? command : url).trim() ||
          pairs.some(([, value]) => !value.trim()) ||
          JSON.stringify(input).includes("[REDACTED]"))
      ) {
        setError("请填写完整的名称、传输配置和凭据，不能使用 [REDACTED] 占位符");
        return;
      }
      const remote = governanceClient(nodeId);
      if (probe) {
        setResult(
          await remote.probeMcpConnection({
            ...input,
            id: existing?.repair ? undefined : existing?.id,
          }),
        );
      } else {
        if (existing) {
          const patch: Partial<CreateMcpConnectionRequest> = existing.repair ? { ...input } : {};
          if (name !== existing.name) patch.name = name;
          if (description !== (existing.description ?? "")) patch.description = description;
          if (enabled !== (existing.enabled ?? true)) patch.enabled = enabled;
          if (timeoutMs !== (existing.timeoutMs ?? 15000)) patch.timeoutMs = timeoutMs;
          if (changed) patch.transport = transport;
          if (Object.keys(patch).length) await remote.updateMcpConnection(existing.id, patch);
        } else {
          await remote.createMcpConnection(input);
        }
        saved();
      }
    } catch (e) {
      setError(e instanceof SyntaxError ? "请将命令参数填写为 JSON 字符串数组" : errorLabel(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset disabled={busy} className="grid min-w-0 gap-3 text-xs" onChange={() => setResult(undefined)}>
      {existing?.repair && (
        <AlertBanner variant="warning" compact>
          原凭据已锁定。请重新填写连接名称、传输目标和凭据。
        </AlertBanner>
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="grid gap-1">
          <span className="font-medium text-muted-foreground">连接名称</span>
          <input
            className={inputCls}
            placeholder="例如：github / linear"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="grid gap-1">
          <span className="font-medium text-muted-foreground">超时（毫秒）</span>
          <input
            className={inputCls}
            type="number"
            min={1}
            max={120000}
            step={1}
            value={timeout}
            onChange={(e) => setTimeoutValue(e.target.value)}
          />
        </label>
      </div>
      {!validTimeout && (
        <AlertBanner variant="error" compact>
          超时须为 1 至 120000 之间的整数。
        </AlertBanner>
      )}
      <label className="grid gap-1">
        <span className="font-medium text-muted-foreground">一句话用途说明</span>
        <input
          className={inputCls}
          placeholder="给 AI 提供哪些读写或查询能力"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>
      <div className="flex items-center justify-between rounded-lg bg-secondary/45 px-3 py-2">
        <span className="text-xs text-foreground">启用该 MCP 连接</span>
        <Switch checked={enabled} onCheckedChange={setEnabled} label="启用连接" />
      </div>
      <div className="grid gap-1">
        <span className="font-medium text-muted-foreground">连接方式</span>
        <SelectMenu
          ariaLabel="连接方式"
          value={type}
          options={["stdio", "http", "sse"].map((value) => ({
            value,
            label: transportLabel(value),
            description: value === "stdio" ? "在机器上启动一个命令" : "连接一个已在运行的服务地址",
          }))}
          onChange={(v) => {
            const next = v as McpTransport["type"];
            rowsByTransport.current[type] = rows;
            setRows(rowsByTransport.current[next] ?? []);
            setType(next);
            setResult(undefined);
          }}
        />
      </div>
      {type === "stdio" ? (
        <>
          <label className="grid gap-1">
            <span className="font-medium text-muted-foreground">启动命令</span>
            <input
              className={inputCls + " font-mono"}
              placeholder="npx"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
            />
          </label>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="grid gap-1">
              <span className="font-medium text-muted-foreground">命令参数（JSON 数组）</span>
              <input
                className={inputCls + " font-mono"}
                placeholder='例如 ["--port", "3000"]'
                value={args}
                onChange={(e) => setArgs(e.target.value)}
              />
            </label>
            <label className="grid gap-1">
              <span className="font-medium text-muted-foreground">工作目录（可选）</span>
              <input className={inputCls + " font-mono"} value={cwd} onChange={(e) => setCwd(e.target.value)} />
            </label>
          </div>
        </>
      ) : (
        <label className="grid gap-1">
          <span className="font-medium text-muted-foreground">服务端点地址</span>
          <input
            className={inputCls + " font-mono"}
            placeholder="https://mcp.example.com/sse"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
      )}
      <section className="grid gap-2 pt-1">
        <div className="flex items-center justify-between">
          <strong className="text-xs font-medium text-foreground">
            {type === "stdio" ? "环境变量" : "请求头"}{" "}
            <span className="font-normal text-muted-foreground">（加密保存，保存后不再回显）</span>
          </strong>
          <Btn
            size="xs"
            variant="ghost"
            onClick={() =>
              setRows([...rows, { id: crypto.randomUUID(), key: "", value: "", original: "" }])
            }
          >
            + 新增一行
          </Btn>
        </div>
        {rows.map((row) => (
          <div key={row.id} className="flex items-center gap-2">
            <input
              aria-label="键名"
              className={inputCls + " font-mono"}
              placeholder={type === "stdio" ? "API_KEY" : "Authorization"}
              value={row.key}
              onChange={(e) =>
                setRows(rows.map((r) => (r === row ? { ...r, key: e.target.value } : r)))
              }
            />
            <input
              aria-label="凭据值"
              className={inputCls + " font-mono"}
              type="password"
              autoComplete="new-password"
              placeholder={row.original ? "已保存，留空沿用" : "密文值"}
              value={row.value}
              onChange={(e) =>
                setRows(rows.map((r) => (r === row ? { ...r, value: e.target.value } : r)))
              }
            />
            <Btn size="xs" onClick={() => setRows(rows.filter((r) => r !== row))}>
              移除
            </Btn>
          </div>
        ))}
        {rows.some((r) => r.original) && (
          <small className="text-[11px] text-muted-foreground">
            已保存的凭据留空即沿用原值；修改目标地址或命令时需重新填写。
          </small>
        )}
      </section>
      {t && t.type !== type && Object.keys(maskedTransportFields(t)).length > 0 && (
        <AlertBanner variant="warning" compact>
          保存新传输类型后，原传输的环境变量或请求头将被移除。
        </AlertBanner>
      )}
      {(type === "stdio" ? command : url).trim() && <InstallReviewNotice review={installReview} />}
      {result && (
        <div
          role="status"
          className={
            result.ok
              ? "rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ok"
              : "rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          }
        >
          <div>
            {result.ok ? "试连成功" : "试连失败"} · {result.reachable ? "能连上" : "连不上"} ·{" "}
            {result.latencyMs} ms
          </div>
          {result.statusCode !== undefined && !result.ok && <p>服务器返回 {result.statusCode}</p>}
          {result.serverInfo && (
            <p>
              服务端：{result.serverInfo.name} {result.serverInfo.version}
            </p>
          )}
          {result.tools ? (
            <p>
              工具（{result.tools.length}）：
              {result.tools.map((tool) => tool.name).join("、") || "无"}
            </p>
          ) : (
            result.ok && <p>已连通 · 工具数量未知</p>
          )}
          {result.error && <p>{result.error}</p>}
        </div>
      )}
      {error && (
        <AlertBanner variant="error" compact>
          {error}
        </AlertBanner>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
        <Btn variant="outline" onClick={close}>
          取消
        </Btn>
        <Btn
          disabled={
            busy || !validTimeout || !name.trim() || !(type === "stdio" ? command : url).trim() || blocked
          }
          onClick={() => void submit(true)}
        >
          试连（不保存）
        </Btn>
        <Btn
          variant="solid"
          loading={busy}
          disabled={busy || !validTimeout || !name.trim() || !(type === "stdio" ? command : url).trim() || blockSave}
          onClick={() => void submit(false)}
        >
          保存连接
        </Btn>
      </div>
    </fieldset>
  );
}
