import { useEffect, useState } from "react";
import { Check, ChevronDown, ChevronRight, Copy, FolderOpen, Puzzle, ShieldAlert, Sparkles } from "lucide-react";
import type {
  BrowserCookieImportResult,
  BrowserCookieItem,
  BrowserSpace,
} from "../../../shared/contracts/browser";
import { Btn, Modal, SelectMenu, Tag } from "../../ui";
import type { DesktopBrowserApi } from "./desktopBrowserApi";

function maskToken(token: string): string {
  if (!token) return "未生成";
  if (token.length <= 10) return "••••••••";
  return `${token.slice(0, 4)}••••${token.slice(-4)}`;
}

/**
 * Parses either a `Cookie: a=1; b=2` header string or a JSON array of cookie objects
 * into normalized `BrowserCookieItem[]` without echoing values in UI feedback.
 */
export function parseCookiePasteInput(raw: string, targetUrl: string): BrowserCookieItem[] {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("请粘贴 Cookie header 或 JSON 数组");

  let hostname: string;
  try {
    const parsedUrl = new URL(targetUrl.trim());
    if (!/^https?:$/.test(parsedUrl.protocol)) {
      throw new Error("目标站点 URL 必须以 http:// 或 https:// 开头");
    }
    hostname = parsedUrl.hostname;
  } catch (err) {
    throw new Error(err instanceof Error && err.message.includes("http") ? err.message : "请输入有效的目标站点 URL");
  }

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("Cookie JSON 格式无效，请检查括号与引号");
    }
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const items: BrowserCookieItem[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as Record<string, unknown>;
      const name = typeof row.name === "string" ? row.name.trim() : "";
      const value = typeof row.value === "string" ? row.value : String(row.value ?? "");
      if (!name) continue;
      const domain = typeof row.domain === "string" && row.domain.trim() ? row.domain.trim() : hostname;
      items.push({
        name,
        value,
        domain,
        ...(typeof row.path === "string" && row.path ? { path: row.path } : { path: "/" }),
        ...(typeof row.secure === "boolean" ? { secure: row.secure } : {}),
        ...(typeof row.httpOnly === "boolean" ? { httpOnly: row.httpOnly } : {}),
        ...(typeof row.expirationDate === "number" ? { expirationDate: row.expirationDate } : {}),
      });
    }
    if (!items.length) throw new Error("JSON 中未解析到有效的 Cookie 条目");
    return items;
  }

  const headerBody = trimmed.replace(/^cookie\s*:\s*/i, "");
  const items: BrowserCookieItem[] = [];
  for (const part of headerBody.split(";")) {
    const seg = part.trim();
    if (!seg) continue;
    const eq = seg.indexOf("=");
    if (eq <= 0) continue;
    const name = seg.slice(0, eq).trim();
    const value = seg.slice(eq + 1).trim();
    if (!name) continue;
    items.push({ name, value, domain: hostname, path: "/" });
  }
  if (!items.length) throw new Error("未解析到有效的 name=value Cookie 条目");
  return items;
}

export function CookieImportModal({
  open,
  onClose,
  api,
  spaces,
  activeSpaceId,
  currentUrl,
}: {
  open: boolean;
  onClose: () => void;
  api: DesktopBrowserApi | null;
  spaces: BrowserSpace[];
  activeSpaceId: string;
  currentUrl: string;
}) {
  const [spaceId, setSpaceId] = useState(activeSpaceId);
  const [targetUrl, setTargetUrl] = useState(
    /^https?:\/\//i.test(currentUrl) ? currentUrl : "https://",
  );
  const [cookieInput, setCookieInput] = useState("");
  const [bridgeInfo, setBridgeInfo] = useState<{
    port: number;
    bridgeUrl: string;
    token: string;
    extensionDir?: string;
  } | null>(null);
  const [copiedField, setCopiedField] = useState<"url" | "token" | null>(null);
  const [dirHint, setDirHint] = useState<{ kind: "ok" | "warn"; text: string } | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<BrowserCookieImportResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSpaceId(activeSpaceId);
    if (/^https?:\/\//i.test(currentUrl)) setTargetUrl(currentUrl);
    setResult(null);
    setErrorMsg(null);
    setDirHint(null);
    setManualOpen(false);
    if (!api) return;
    let cancelled = false;
    void api.browserGetCookieBridgeInfo().then(
      (info) => {
        if (!cancelled) setBridgeInfo(info);
      },
      (err) => {
        if (!cancelled) setErrorMsg(err instanceof Error ? err.message : "无法读取本地同步服务信息");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, activeSpaceId, currentUrl, api]);

  async function copyText(field: "url" | "token", value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setErrorMsg(null);
      setCopiedField(field);
      setTimeout(() => setCopiedField((prev) => (prev === field ? null : prev)), 1800);
    } catch {
      setErrorMsg("复制失败，请检查剪贴板权限");
    }
  }

  async function handleOpenExtensionDir() {
    setDirHint(null);
    const openDirectoryPath = window.synDesktop?.openDirectoryPath;
    if (typeof openDirectoryPath !== "function") {
      setDirHint({
        kind: "warn",
        text: "当前处于网页预览环境，无法直接打开本地文件夹；请在 Syn 桌面端点击此按钮，或手动选择项目中的 extras/syn-cookie-bridge-extension 目录。",
      });
      return;
    }
    if (!bridgeInfo?.extensionDir) {
      setDirHint({
        kind: "warn",
        text: "暂时未找到浏览器扩展目录（extras/syn-cookie-bridge-extension），请确认桌面端安装完整，或手动定位该目录后加载。",
      });
      return;
    }
    try {
      await openDirectoryPath(bridgeInfo.extensionDir);
      setDirHint({
        kind: "ok",
        text: `已为你打开扩展目录：${bridgeInfo.extensionDir}`,
      });
    } catch (err) {
      setDirHint({
        kind: "warn",
        text: `打开扩展目录失败（${err instanceof Error ? err.message : "目录不可用"}），你也可以手动在 Chrome 中加载路径：${bridgeInfo.extensionDir}`,
      });
    }
  }

  async function handleManualImport(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    setResult(null);
    let cookies: BrowserCookieItem[];
    try {
      cookies = parseCookiePasteInput(cookieInput, targetUrl);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Cookie 解析失败");
      return;
    }

    if (!api) {
      setErrorMsg("当前处于非桌面预览环境，请在 Syn 桌面端执行真实 Cookie 写入");
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.browserImportCookies({
        spaceId,
        url: targetUrl.trim(),
        cookies,
        source: "paste",
      });
      setResult(res);
      if (res.ok) {
        // Clear pasted plaintext cookies immediately after import.
        setCookieInput("");
      } else {
        setErrorMsg(res.blockedReason || res.error || "导入被安全策略拦截");
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Cookie 导入失败");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal open={open} wide title="同步网站登录状态（Cookie）" onClose={onClose}>
      <div className="space-y-3.5 text-xs">
        {/* Topmost Simplest Way Card */}
        <div
          data-testid="cookie-simplest-card"
          className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3.5 space-y-1.5"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-semibold text-emerald-700 dark:text-emerald-300">
              <Sparkles size={14} aria-hidden />
              <span>最简单的方式</span>
            </div>
            <Tag className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">推荐</Tag>
          </div>
          <p className="text-[12.5px] font-medium leading-5 text-foreground">
            直接在这个内置浏览器里登录一次，下次会自动记住，不需要折腾导入
          </p>
          <p className="text-[11px] leading-4 text-muted-foreground">
            每个 Space 都有独立安全的本地账号记忆，平时直接登录即可。只有当你懒得再输入密码时，才需要用下面的方式同步 Chrome 登录态。
          </p>
        </div>

        {/* Secondary Option: One-click Chrome Extension Sync */}
        <div
          data-testid="cookie-chrome-sync-card"
          className="rounded-xl border border-border/70 bg-secondary/40 p-3.5 space-y-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <Puzzle size={14} aria-hidden />
              <span>从 Chrome 一键同步当前网站</span>
            </div>
            <Btn
              type="button"
              size="xs"
              variant="outline"
              data-testid="cookie-open-extension-dir"
              onClick={() => void handleOpenExtensionDir()}
              title={bridgeInfo?.extensionDir ?? "extras/syn-cookie-bridge-extension"}
              className="h-7 gap-1 px-2.5 text-[11px]"
            >
              <FolderOpen size={12} />
              <span>打开扩展目录</span>
            </Btn>
          </div>

          <ol className="list-decimal space-y-1 pl-4 text-[11.5px] text-muted-foreground leading-5">
            <li>
              <strong className="font-medium text-foreground">装一次扩展：</strong>
              点击右上角「打开扩展目录」，再在 Chrome 打开 <code>chrome://extensions</code> 并开启「开发者模式」，把打开的文件夹拖进去或点「加载已解压的扩展程序」。
            </li>
            <li>
              <strong className="font-medium text-foreground">填一次配对信息：</strong>
              点 Chrome 扩展图标，把下面两个参数复制填进去保存。
            </li>
            <li>
              <strong className="font-medium text-foreground">一键同步：</strong>
              以后在 Chrome 打开哪个已登录网站，点一下扩展图标即可同步到当前 Space（只同步当前这一个网站）。
            </li>
          </ol>

          {dirHint && (
            <div
              role="status"
              data-testid="cookie-extension-dir-feedback"
              className={
                dirHint.kind === "ok"
                  ? "rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-700 dark:text-emerald-300"
                  : "rounded-lg border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-[11px] text-warn"
              }
            >
              {dirHint.text}
            </div>
          )}

          <div className="grid gap-2 pt-0.5 sm:grid-cols-2">
            <div className="flex items-center justify-between gap-2 rounded-lg bg-background/80 px-2.5 py-1.5 ring-1 ring-border/70">
              <div className="min-w-0">
                <div className="text-[10.5px] text-muted-foreground">本机同步地址</div>
                <div className="truncate font-mono text-[11px]" data-testid="cookie-bridge-url">
                  {bridgeInfo?.bridgeUrl ?? "桌面端启动后自动就绪"}
                </div>
              </div>
              <Btn
                size="xs"
                variant="outline"
                disabled={!bridgeInfo?.bridgeUrl}
                onClick={() => bridgeInfo && void copyText("url", bridgeInfo.bridgeUrl)}
              >
                {copiedField === "url" ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedField === "url" ? "已复制" : "复制地址"}</span>
              </Btn>
            </div>

            <div className="flex items-center justify-between gap-2 rounded-lg bg-background/80 px-2.5 py-1.5 ring-1 ring-border/70">
              <div className="min-w-0">
                <div className="text-[10.5px] text-muted-foreground">连接口令（不明文展示）</div>
                <div className="truncate font-mono text-[11px]" data-testid="cookie-bridge-token">
                  {bridgeInfo ? maskToken(bridgeInfo.token) : "未就绪"}
                </div>
              </div>
              <Btn
                size="xs"
                variant="outline"
                disabled={!bridgeInfo?.token}
                onClick={() => bridgeInfo && void copyText("token", bridgeInfo.token)}
              >
                {copiedField === "token" ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedField === "token" ? "已复制" : "复制口令"}</span>
              </Btn>
            </div>
          </div>
        </div>

        {/* Collapsible Advanced Section: Manual Paste */}
        <div className="rounded-xl border border-border/70 bg-background/60">
          <button
            type="button"
            data-testid="cookie-manual-toggle"
            aria-expanded={manualOpen}
            onClick={() => setManualOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-secondary/40"
          >
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              {manualOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>高级方式：手动粘贴</span>
            </div>
            <span className="text-[11px] text-muted-foreground">
              {manualOpen ? "收起" : "展开（适合从 DevTools 复制请求头）"}
            </span>
          </button>

          {manualOpen && (
            <form onSubmit={handleManualImport} className="space-y-2.5 border-t border-border/60 p-3.5">
              <div className="text-[11px] text-muted-foreground">
                自动拦截网银/支付/密码管理器域名，提交后立即清空且绝不回显或记录明文值
              </div>

              <div className="grid gap-2 sm:grid-cols-3">
                <div className="space-y-1">
                  <span className="block text-[11px] text-muted-foreground">目标 Space</span>
                  <SelectMenu
                    size="sm"
                    ariaLabel="目标 Space"
                    value={spaceId}
                    onChange={setSpaceId}
                    options={spaces.map((s) => ({ value: s.spaceId, label: s.name }))}
                  />
                </div>
                <label className="space-y-1 sm:col-span-2">
                  <span className="block text-[11px] text-muted-foreground">目标站点 URL</span>
                  <input
                    type="url"
                    className="field h-8 w-full text-xs"
                    placeholder="https://example.com"
                    value={targetUrl}
                    onChange={(e) => setTargetUrl(e.target.value)}
                    aria-label="目标站点 URL"
                  />
                </label>
              </div>

              <label className="block space-y-1">
                <span className="block text-[11px] text-muted-foreground">
                  粘贴 <code>Cookie: name=value; ...</code> 或 JSON 数组（提交后自动清空，不回显明文）
                </span>
                <textarea
                  rows={4}
                  className="field w-full font-mono text-[11px]"
                  placeholder='Cookie: session_id=...; theme=dark  或  [{"name":"session_id","value":"...","domain":"example.com"}]'
                  value={cookieInput}
                  onChange={(e) => setCookieInput(e.target.value)}
                  aria-label="Cookie 内容"
                />
              </label>

              {result && result.ok && (
                <div
                  role="status"
                  data-testid="cookie-import-summary"
                  className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-[11px] text-emerald-600 dark:text-emerald-400"
                >
                  已向「{spaces.find((s) => s.spaceId === result.spaceId)?.name ?? result.spaceId}」导入 {result.imported}{" "}
                  条 Cookie（域：{result.domain}，跳过 {result.skipped} 条）。
                </div>
              )}

              <div className="flex justify-end gap-2 pt-1">
                <Btn type="submit" variant="solid" size="sm" disabled={submitting || !cookieInput.trim()}>
                  {submitting ? "导入中…" : "安全导入"}
                </Btn>
              </div>
            </form>
          )}
        </div>

        {errorMsg && (
          <div
            role="alert"
            data-testid="cookie-import-error"
            className="flex items-start gap-2 rounded-lg border border-warn/40 bg-warn/10 px-2.5 py-2 text-[11px] text-warn"
          >
            <ShieldAlert size={14} className="mt-0.5 shrink-0" aria-hidden />
            <span>{errorMsg}</span>
          </div>
        )}

        <div className="flex justify-end pt-1">
          <Btn type="button" variant="outline" size="sm" onClick={onClose}>
            关闭
          </Btn>
        </div>
      </div>
    </Modal>
  );
}
