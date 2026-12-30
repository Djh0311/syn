import { useState } from "react";
import { CheckCircle2, Eye, FlaskConical, ShieldAlert, ShieldCheck, XCircle } from "lucide-react";
import { toast } from "sonner";
import {
  isApiKeyModelEnabled,
  type ApiKeyProviderPublic,
  type ApiKeyProviderVerifyResult,
} from "../../../shared/contracts/apiKeyProviders";
import { verifyApiKeyProvider } from "../../store/apiKeyProviderClient";
import * as api from "../../store/workbenchStore";
import { Btn, SelectMenu, Tag, cn } from "../../ui";

export function extractSafeSvgMarkup(raw?: string): string | null {
  if (!raw) return null;
  const match = /<svg[\s\S]*?<\/svg>/i.exec(raw);
  if (!match) return null;
  return match[0];
}

export function buildSandboxedSvgSrcDoc(svgMarkup: string): string {
  const cleaned = svgMarkup.replace(/<script[\s\S]*?<\/script>/gi, "");
  return [
    "<!doctype html>",
    '<html><head><meta charset="utf-8" />',
    "<style>html,body{margin:0;padding:8px;background:#f8fafc;display:grid;place-items:center;min-height:160px;}svg{width:100%;max-width:100%;max-height:200px;height:auto;}</style>",
    "</head><body>",
    cleaned,
    "</body></html>",
  ].join("");
}

const VERDICT_META: Record<
  "pass" | "suspect" | "fail",
  { label: string; badgeClass: string }
> = {
  pass: { label: "验真通过 · 真模型特征吻合", badgeClass: "bg-ok/15 text-ok" },
  suspect: { label: "部分存疑 · 建议人工复核", badgeClass: "bg-warn/15 text-warn" },
  fail: { label: "验真未通过 · 高度疑似掺假/降级", badgeClass: "bg-destructive/15 text-destructive" },
};

const REQUEST_ERROR_BADGE_CLASS = "bg-warn/15 text-warn";

function hasProbeError(probe: { error?: string }): boolean {
  return probe.error !== undefined;
}

export function resolveVerifyOverallDisplay(result: ApiKeyProviderVerifyResult): {
  label: string;
  badgeClass: string;
  tone: "ok" | "warn" | "destructive";
} {
  if (result.overallVerdict === "pass") {
    return { ...VERDICT_META.pass, tone: "ok" };
  }
  if (result.overallVerdict === "suspect") {
    return { ...VERDICT_META.suspect, tone: "warn" };
  }
  const hasErrorProbes = result.probes.some((p) => hasProbeError(p));
  const hasOutputFailProbes = result.probes.some((p) => p.verdict === "fail" && !hasProbeError(p));
  if (hasErrorProbes && !hasOutputFailProbes) {
    return {
      label: "请求异常/中断 · 未完成验真",
      badgeClass: REQUEST_ERROR_BADGE_CLASS,
      tone: "warn",
    };
  }
  if (hasErrorProbes && hasOutputFailProbes) {
    return {
      label: "部分未达标 · 部分请求异常",
      badgeClass: VERDICT_META.fail.badgeClass,
      tone: "destructive",
    };
  }
  return { ...VERDICT_META.fail, tone: "destructive" };
}

export function ApiKeyProviderVerifyBox({
  nodeId,
  provider,
  onClose,
}: {
  nodeId: string;
  provider: ApiKeyProviderPublic;
  onClose: () => void;
}) {
  const defaultModel =
    provider.models.find((m) => isApiKeyModelEnabled(m))?.id ?? provider.models[0]?.id ?? "";
  const [modelId, setModelId] = useState(defaultModel);
  const [keyId, setKeyId] = useState<string>("");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ApiKeyProviderVerifyResult | null>(null);
  const [previewSvgProbeId, setPreviewSvgProbeId] = useState<string | null>(null);

  async function handleRunVerify() {
    const trimmedModel = modelId.trim();
    if (!trimmedModel) {
      toast.error("请先选择或输入需要盲测验真的模型 ID");
      return;
    }
    setResult(null);
    setPreviewSvgProbeId(null);
    setRunning(true);
    try {
      const verifyRes = await verifyApiKeyProvider(nodeId, {
        providerId: provider.providerId,
        modelId: trimmedModel,
        ...(keyId ? { keyId } : {}),
      });
      setResult(verifyRes);
      const overallDisplay = resolveVerifyOverallDisplay(verifyRes);
      if (overallDisplay.tone === "ok") toast.success(verifyRes.summary);
      else if (overallDisplay.tone === "warn") toast.warning(verifyRes.summary);
      else toast.error(verifyRes.summary);
    } catch (err) {
      toast.error(api.errorLabel(err));
    } finally {
      setRunning(false);
    }
  }

  return (
    <div
      data-testid={`apikey-verify-box-${provider.providerId}`}
      className="space-y-2.5 rounded-xl border bg-muted/30 p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <FlaskConical size={13} className="text-primary" aria-hidden />
          <span className="font-medium text-foreground">内置双探针模型盲测验真</span>
          <span className="text-[11px] text-muted-foreground">
            （封闭截止期/诺贝尔奖认知 + 单块 SVG 鹈鹕骑车矢量动画）
          </span>
        </div>
        <Btn size="xs" variant="ghost" onClick={onClose}>
          收起
        </Btn>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {provider.models.length > 0 ? (
          <div data-testid={`apikey-verify-model-select-${provider.providerId}`} className="min-w-[200px]">
            <SelectMenu
              size="xs"
              searchable={provider.models.length > 8}
              ariaLabel="选择待盲测验真的模型"
              value={modelId}
              onChange={(val) => setModelId(val)}
              options={provider.models.map((m) => ({
                value: m.id,
                label: m.displayName?.trim() ? `${m.displayName} (${m.id})` : m.id,
              }))}
              className="w-full"
            />
          </div>
        ) : (
          <input
            type="text"
            data-testid={`apikey-verify-model-input-${provider.providerId}`}
            placeholder="输入待验真模型 ID，如 gpt-5"
            value={modelId}
            onChange={(e) => setModelId(e.target.value)}
            className="min-w-[200px] rounded-md border bg-background px-2 py-1 text-xs"
          />
        )}

        {(provider.keys?.length ?? 0) > 1 && (
          <div data-testid={`apikey-verify-key-select-${provider.providerId}`} className="min-w-[164px]">
            <SelectMenu
              size="xs"
              ariaLabel="选择待验真使用的 Key"
              value={keyId}
              onChange={(val) => setKeyId(val)}
              options={[
                { value: "", label: "默认首选可用 Key" },
                ...provider.keys!.map((k) => ({
                  value: k.id,
                  label: k.label ? `${k.label} (${k.keyHint})` : k.keyHint,
                })),
              ]}
              className="w-full"
            />
          </div>
        )}

        <Btn
          size="xs"
          variant="solid"
          data-testid={`apikey-verify-run-${provider.providerId}`}
          loading={running}
          onClick={() => void handleRunVerify()}
        >
          <FlaskConical size={11} aria-hidden />
          {running ? "正在盲测两道考题…" : "开始盲测验真"}
        </Btn>
      </div>

      {result && (() => {
        const overallDisplay = resolveVerifyOverallDisplay(result);
        return (
        <div
          data-testid={`apikey-verify-result-${provider.providerId}`}
          className="space-y-2 rounded-lg border bg-card p-2.5"
        >
          <div className="flex flex-wrap items-center gap-2">
            {overallDisplay.tone === "ok" ? (
              <ShieldCheck size={14} className="text-ok" aria-hidden />
            ) : (
              <ShieldAlert
                size={14}
                className={overallDisplay.tone === "warn" ? "text-warn" : "text-destructive"}
                aria-hidden
              />
            )}
            <span
              className={cn(
                "rounded px-2 py-0.5 text-[11px] font-medium",
                overallDisplay.badgeClass,
              )}
            >
              {overallDisplay.label}
            </span>
            <Tag>
              协议 {result.protocolUsed === "responses" ? "/v1/responses" : "/v1/chat/completions"}
            </Tag>
            {result.keyHint && <Tag>Key {result.keyHint}</Tag>}
            <Tag className="num">{result.totalLatencyMs}ms</Tag>
          </div>
          <p className="text-[11px] text-muted-foreground">{result.summary}</p>

          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            {result.probes.map((probe) => {
              const isProbeError = hasProbeError(probe);
              const svgMarkup =
                extractSafeSvgMarkup(probe.svgMarkup) ?? extractSafeSvgMarkup(probe.outputPreview);
              const showSvg = previewSvgProbeId === probe.probeId && Boolean(svgMarkup);
              return (
                <div
                  key={probe.probeId}
                  data-testid={`apikey-verify-probe-${probe.probeId}`}
                  className="space-y-1.5 rounded-lg border bg-background/70 p-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="font-medium text-foreground">{probe.title}</span>
                    <div className="flex items-center gap-1">
                      <span
                        className={cn(
                          "rounded px-1.5 py-0.5 text-[10.5px] font-medium",
                          isProbeError
                            ? REQUEST_ERROR_BADGE_CLASS
                            : VERDICT_META[probe.verdict].badgeClass,
                        )}
                      >
                        {isProbeError ? "未完成验真" : `${probe.score} 分`}
                      </span>
                      {probe.latencyMs !== undefined && (
                        <span className="text-[10.5px] text-muted-foreground">{probe.latencyMs}ms</span>
                      )}
                    </div>
                  </div>
                  <p className="text-[11px] text-muted-foreground">{probe.summary}</p>
                  <ul className="space-y-1">
                    {probe.checks.map((chk, cIdx) => (
                      <li key={cIdx} className="flex items-start gap-1.5 text-[11px]">
                        {chk.ok ? (
                          <CheckCircle2 size={12} className="mt-0.5 shrink-0 text-ok" aria-hidden />
                        ) : (
                          <XCircle size={12} className="mt-0.5 shrink-0 text-destructive" aria-hidden />
                        )}
                        <span className="text-foreground/90">
                          {chk.label}
                          {chk.detail ? (
                            <span className="text-muted-foreground">（{chk.detail}）</span>
                          ) : null}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {svgMarkup && (
                    <div className="pt-1">
                      <Btn
                        size="xs"
                        variant="outline"
                        onClick={() =>
                          setPreviewSvgProbeId((cur) => (cur === probe.probeId ? null : probe.probeId))
                        }
                      >
                        <Eye size={11} aria-hidden />
                        {showSvg ? "隐藏 SVG 沙箱预览" : "沙箱预览骑车 SVG"}
                      </Btn>
                    </div>
                  )}
                  {showSvg && svgMarkup && (
                    <iframe
                      title={`${probe.title} SVG 沙箱预览`}
                      sandbox=""
                      srcDoc={buildSandboxedSvgSrcDoc(svgMarkup)}
                      className="h-44 w-full rounded border bg-white"
                    />
                  )}
                  {probe.outputPreview && (
                    <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-muted/60 p-2 font-mono text-[10.5px] text-muted-foreground">
                      {probe.outputPreview.slice(0, 420)}
                      {probe.outputPreview.length > 420 ? "…" : ""}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>
        </div>
        );
      })()}
    </div>
  );
}
