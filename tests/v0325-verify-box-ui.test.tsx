// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ApiKeyProviderPublic,
  ApiKeyProviderVerifyResult,
} from "../src/shared/contracts/apiKeyProviders";
import { ApiKeyProviderVerifyBox } from "../src/renderer/widgets/VendorModelList/ApiKeyProviderVerifyBox";

const { mockVerifyApiKeyProvider } = vi.hoisted(() => ({
  mockVerifyApiKeyProvider: vi.fn(),
}));

vi.mock("../src/renderer/store/apiKeyProviderClient", () => ({
  verifyApiKeyProvider: mockVerifyApiKeyProvider,
}));

const SAMPLE_PROVIDER: ApiKeyProviderPublic = {
  providerId: "slow-relay",
  displayName: "Slow Relay",
  baseUrl: "https://relay.example.com/v1",
  enabled: true,
  hasApiKey: true,
  keyHint: "sk-****9999",
  group: "pure_labor",
  autoRotate: true,
  allowPaid: false,
  models: [{ id: "gpt-6.3-astra", enabled: true }],
  createdAt: "2026-12-30T00:00:00.000Z",
  updatedAt: "2026-12-30T00:00:00.000Z",
};

let host: HTMLDivElement;
let root: Root;

function q(testId: string, parent: ParentNode = host): HTMLElement | null {
  return parent.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

async function renderBoxAndRunVerify(mockResult: ApiKeyProviderVerifyResult): Promise<HTMLElement> {
  mockVerifyApiKeyProvider.mockResolvedValueOnce(mockResult);

  await act(async () => {
    root.render(
      <ApiKeyProviderVerifyBox
        nodeId="local"
        provider={SAMPLE_PROVIDER}
        onClose={vi.fn()}
      />,
    );
  });

  const runBtn = q("apikey-verify-run-slow-relay") as HTMLButtonElement | null;
  expect(runBtn).toBeTruthy();

  await act(async () => {
    runBtn!.click();
  });

  const resultCard = q("apikey-verify-result-slow-relay");
  expect(resultCard).toBeTruthy();
  return resultCard!;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockVerifyApiKeyProvider.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("v0.3.25 P0-2: ApiKeyProviderVerifyBox desktop verdict card display", () => {
  it("dual-probe pure request error / stream interruption displays '请求异常/中断 · 未完成验真' and per-probe '未完成验真' without '高度疑似掺假/降级' or '0 分'", async () => {
    const warnSpy = vi.spyOn(toast, "warning").mockImplementation(() => "");
    const errSpy = vi.spyOn(toast, "error").mockImplementation(() => "");

    const dualErrorResult: ApiKeyProviderVerifyResult = {
      ok: false,
      providerId: "slow-relay",
      modelId: "gpt-6.3-astra",
      keyHint: "sk-****9999",
      protocolUsed: "responses",
      overallVerdict: "fail",
      totalLatencyMs: 5200,
      summary: "模型「gpt-6.3-astra」有 2/2 项探针请求异常/中断（未完成验真），请检查网络或上游渠道后重试",
      probes: [
        {
          probeId: "cutoff_nobel_probe",
          title: "封闭知识截止期与诺贝尔奖探针",
          passed: false,
          score: 0,
          verdict: "fail",
          summary: "探针请求中断/网络异常（未完成验真）：terminated",
          checks: [{ label: "网络与流式读取", ok: false, detail: "terminated" }],
          latencyMs: 2600,
          error: "terminated",
        },
        {
          probeId: "svg_bicycle_animation_probe",
          title: "单块 SVG 鹈鹕骑自行车动画探针",
          passed: false,
          score: 0,
          verdict: "fail",
          summary: "探针请求中断/网络异常（未完成验真）：aborted",
          checks: [{ label: "网络与流式读取", ok: false, detail: "aborted" }],
          latencyMs: 2600,
          error: "aborted",
        },
      ],
    };

    const card = await renderBoxAndRunVerify(dualErrorResult);
    const fullText = card.textContent ?? "";

    expect(fullText).toContain("请求异常/中断 · 未完成验真");
    expect(fullText).not.toContain("高度疑似掺假/降级");
    expect(fullText).not.toContain("0 分");

    const cutoffCard = q("apikey-verify-probe-cutoff_nobel_probe", card)!;
    const svgCard = q("apikey-verify-probe-svg_bicycle_animation_probe", card)!;
    expect(cutoffCard.textContent).toContain("未完成验真");
    expect(cutoffCard.textContent).not.toContain("0 分");
    expect(svgCard.textContent).toContain("未完成验真");
    expect(svgCard.textContent).not.toContain("0 分");

    expect(warnSpy).toHaveBeenCalledWith(dualErrorResult.summary);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("single-probe error (1 pass + 1 stream error) still displays '请求异常/中断 · 未完成验真' with real score on passed probe and '未完成验真' on errored probe", async () => {
    const warnSpy = vi.spyOn(toast, "warning").mockImplementation(() => "");
    const errSpy = vi.spyOn(toast, "error").mockImplementation(() => "");

    const singleErrorResult: ApiKeyProviderVerifyResult = {
      ok: false,
      providerId: "slow-relay",
      modelId: "gpt-6.3-astra",
      protocolUsed: "responses",
      overallVerdict: "fail",
      totalLatencyMs: 6400,
      summary: "模型「gpt-6.3-astra」有 1/2 项探针请求异常/中断（未完成验真），请检查网络或上游渠道后重试",
      probes: [
        {
          probeId: "cutoff_nobel_probe",
          title: "封闭知识截止期与诺贝尔奖探针",
          passed: true,
          score: 100,
          verdict: "pass",
          summary: "知识边界与现代旗舰特征吻合（100 分）",
          checks: [{ label: "有效结构化作答", ok: true }],
          latencyMs: 3100,
        },
        {
          probeId: "svg_bicycle_animation_probe",
          title: "单块 SVG 鹈鹕骑自行车动画探针",
          passed: false,
          score: 0,
          verdict: "fail",
          summary: "上游流式响应报错（未完成验真）：server_error",
          checks: [{ label: "上游流式响应", ok: false, detail: "server_error" }],
          latencyMs: 3300,
          error: "server_error",
        },
      ],
    };

    const card = await renderBoxAndRunVerify(singleErrorResult);
    const fullText = card.textContent ?? "";

    expect(fullText).toContain("请求异常/中断 · 未完成验真");
    expect(fullText).not.toContain("高度疑似掺假/降级");

    const cutoffCard = q("apikey-verify-probe-cutoff_nobel_probe", card)!;
    const svgCard = q("apikey-verify-probe-svg_bicycle_animation_probe", card)!;
    expect(cutoffCard.textContent).toContain("100 分");
    expect(svgCard.textContent).toContain("未完成验真");
    expect(svgCard.textContent).not.toContain("0 分");

    expect(warnSpy).toHaveBeenCalledWith(singleErrorResult.summary);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("mixed failure (1 genuine output fail without error + 1 stream error) displays '部分未达标 · 部分请求异常', real score on output probe, and '未完成验真' on error probe", async () => {
    const errSpy = vi.spyOn(toast, "error").mockImplementation(() => "");

    const mixedResult: ApiKeyProviderVerifyResult = {
      ok: false,
      providerId: "slow-relay",
      modelId: "gpt-6.3-astra",
      protocolUsed: "responses",
      overallVerdict: "fail",
      totalLatencyMs: 4800,
      summary:
        "模型「gpt-6.3-astra」有 1 项模型输出未达标（疑似降级/掺假），另有 1 项探针请求异常/中断（未完成验真），请查看探针详情并检查上游渠道后复核",
      probes: [
        {
          probeId: "cutoff_nobel_probe",
          title: "封闭知识截止期与诺贝尔奖探针",
          passed: false,
          score: 20,
          verdict: "fail",
          summary: "知识截止期明显陈旧或关键现代事实拒答/缺失，高度疑似降级/掺假模型（20 分）",
          checks: [{ label: "现代前沿知识截止期（≥2024）", ok: false, detail: "自报知识截止年份 2021" }],
          latencyMs: 2200,
        },
        {
          probeId: "svg_bicycle_animation_probe",
          title: "单块 SVG 鹈鹕骑自行车动画探针",
          passed: false,
          score: 0,
          verdict: "fail",
          summary: "探针请求中断/网络异常（未完成验真）：terminated",
          checks: [{ label: "网络与流式读取", ok: false, detail: "terminated" }],
          latencyMs: 2600,
          error: "terminated",
        },
      ],
    };

    const card = await renderBoxAndRunVerify(mixedResult);
    const fullText = card.textContent ?? "";

    expect(fullText).toContain("部分未达标 · 部分请求异常");
    expect(fullText).not.toContain("验真未通过 · 高度疑似掺假/降级");

    const cutoffCard = q("apikey-verify-probe-cutoff_nobel_probe", card)!;
    const svgCard = q("apikey-verify-probe-svg_bicycle_animation_probe", card)!;
    expect(cutoffCard.textContent).toContain("20 分");
    expect(cutoffCard.textContent).not.toContain("未完成验真");
    expect(svgCard.textContent).toContain("未完成验真");
    expect(svgCard.textContent).not.toContain("0 分");

    expect(errSpy).toHaveBeenCalledWith(mixedResult.summary);
  });

  it("pure output failure (no error on either probe) displays '验真未通过 · 高度疑似掺假/降级' and per-probe numeric scores", async () => {
    const errSpy = vi.spyOn(toast, "error").mockImplementation(() => "");

    const pureOutputFailResult: ApiKeyProviderVerifyResult = {
      ok: false,
      providerId: "slow-relay",
      modelId: "gpt-6.3-astra",
      protocolUsed: "responses",
      overallVerdict: "fail",
      totalLatencyMs: 3900,
      summary: "模型「gpt-6.3-astra」有 2/2 项模型输出未达标（疑似降级/掺假，均分 10 分），建议查看探针输出复核",
      probes: [
        {
          probeId: "cutoff_nobel_probe",
          title: "封闭知识截止期与诺贝尔奖探针",
          passed: false,
          score: 20,
          verdict: "fail",
          summary: "知识截止期明显陈旧或关键现代事实拒答/缺失，高度疑似降级/掺假模型（20 分）",
          checks: [{ label: "现代前沿知识截止期（≥2024）", ok: false, detail: "自报知识截止年份 2021" }],
          latencyMs: 1900,
        },
        {
          probeId: "svg_bicycle_animation_probe",
          title: "单块 SVG 鹈鹕骑自行车动画探针",
          passed: false,
          score: 0,
          verdict: "fail",
          summary: "未能生成有效动态 SVG，疑似弱模型或输出被截断（0 分）",
          checks: [{ label: "完整闭合 <svg> 矢量代码", ok: false, detail: "未检出完整闭合的 <svg>...</svg>" }],
          latencyMs: 2000,
        },
      ],
    };

    const card = await renderBoxAndRunVerify(pureOutputFailResult);
    const fullText = card.textContent ?? "";

    expect(fullText).toContain("验真未通过 · 高度疑似掺假/降级");
    expect(fullText).not.toContain("请求异常/中断 · 未完成验真");
    expect(fullText).not.toContain("部分未达标 · 部分请求异常");

    const cutoffCard = q("apikey-verify-probe-cutoff_nobel_probe", card)!;
    const svgCard = q("apikey-verify-probe-svg_bicycle_animation_probe", card)!;
    expect(cutoffCard.textContent).toContain("20 分");
    expect(svgCard.textContent).toContain("0 分");
    expect(cutoffCard.textContent).not.toContain("未完成验真");
    expect(svgCard.textContent).not.toContain("未完成验真");

    expect(errSpy).toHaveBeenCalledWith(pureOutputFailResult.summary);
  });

  it("R2 P0-2: whitespace-only ('   ') and empty-string ('') probe errors still render '请求异常/中断 · 未完成验真' and per-probe '未完成验真' without '高度疑似掺假/降级' or '0 分'", async () => {
    const warnSpy = vi.spyOn(toast, "warning").mockImplementation(() => "");
    const errSpy = vi.spyOn(toast, "error").mockImplementation(() => "");

    const blankErrorCases: Array<{ label: string; cutoffErr: string; svgErr: string }> = [
      { label: "whitespace-only error on both probes", cutoffErr: "   ", svgErr: "\n\t  " },
      { label: "empty-string error on both probes", cutoffErr: "", svgErr: "" },
      { label: "mixed whitespace and non-empty error", cutoffErr: "   ", svgErr: "HTTP 502" },
    ];

    for (const tc of blankErrorCases) {
      warnSpy.mockClear();
      errSpy.mockClear();

      const mockResult: ApiKeyProviderVerifyResult = {
        ok: false,
        providerId: "slow-relay",
        modelId: "gpt-6.3-astra",
        protocolUsed: "responses",
        overallVerdict: "fail",
        totalLatencyMs: 1800,
        summary: "模型「gpt-6.3-astra」有 2/2 项探针请求异常/中断（未完成验真），请检查网络或上游渠道后重试",
        probes: [
          {
            probeId: "cutoff_nobel_probe",
            title: "封闭知识截止期与诺贝尔奖探针",
            passed: false,
            score: 0,
            verdict: "fail",
            summary: "上游请求失败 (HTTP 502，未完成验真)",
            checks: [{ label: "上游响应状态", ok: false, detail: "HTTP 502" }],
            latencyMs: 900,
            error: tc.cutoffErr,
          },
          {
            probeId: "svg_bicycle_animation_probe",
            title: "单块 SVG 鹈鹕骑自行车动画探针",
            passed: false,
            score: 0,
            verdict: "fail",
            summary: "上游请求失败 (HTTP 502，未完成验真)",
            checks: [{ label: "上游响应状态", ok: false, detail: "HTTP 502" }],
            latencyMs: 900,
            error: tc.svgErr,
          },
        ],
      };

      const card = await renderBoxAndRunVerify(mockResult);
      const fullText = card.textContent ?? "";

      expect(fullText, tc.label).toContain("请求异常/中断 · 未完成验真");
      expect(fullText, tc.label).not.toContain("高度疑似掺假/降级");
      expect(fullText, tc.label).not.toContain("0 分");

      const cutoffCard = q("apikey-verify-probe-cutoff_nobel_probe", card)!;
      const svgCard = q("apikey-verify-probe-svg_bicycle_animation_probe", card)!;
      expect(cutoffCard.textContent, tc.label).toContain("未完成验真");
      expect(cutoffCard.textContent, tc.label).not.toContain("0 分");
      expect(svgCard.textContent, tc.label).toContain("未完成验真");
      expect(svgCard.textContent, tc.label).not.toContain("0 分");

      expect(warnSpy, tc.label).toHaveBeenCalledWith(mockResult.summary);
      expect(errSpy, tc.label).not.toHaveBeenCalled();
    }

    // Mixed failure: 1 genuine low-score probe (no error) + 1 whitespace-only error probe
    warnSpy.mockClear();
    errSpy.mockClear();
    const mixedBlankErrResult: ApiKeyProviderVerifyResult = {
      ok: false,
      providerId: "slow-relay",
      modelId: "gpt-6.3-astra",
      protocolUsed: "responses",
      overallVerdict: "fail",
      totalLatencyMs: 2100,
      summary:
        "模型「gpt-6.3-astra」有 1 项模型输出未达标（疑似降级/掺假），另有 1 项探针请求异常/中断（未完成验真）",
      probes: [
        {
          probeId: "cutoff_nobel_probe",
          title: "封闭知识截止期与诺贝尔奖探针",
          passed: false,
          score: 20,
          verdict: "fail",
          summary: "知识截止期明显陈旧（20 分）",
          checks: [{ label: "现代前沿知识截止期（≥2024）", ok: false }],
          latencyMs: 1000,
        },
        {
          probeId: "svg_bicycle_animation_probe",
          title: "单块 SVG 鹈鹕骑自行车动画探针",
          passed: false,
          score: 0,
          verdict: "fail",
          summary: "上游请求失败 (HTTP 502，未完成验真)",
          checks: [{ label: "上游响应状态", ok: false }],
          latencyMs: 1100,
          error: "   ",
        },
      ],
    };
    const mixedCard = await renderBoxAndRunVerify(mixedBlankErrResult);
    expect(mixedCard.textContent).toContain("部分未达标 · 部分请求异常");
    expect(mixedCard.textContent).not.toContain("验真未通过 · 高度疑似掺假/降级");
    expect(q("apikey-verify-probe-cutoff_nobel_probe", mixedCard)!.textContent).toContain("20 分");
    expect(q("apikey-verify-probe-svg_bicycle_animation_probe", mixedCard)!.textContent).toContain("未完成验真");
    expect(q("apikey-verify-probe-svg_bicycle_animation_probe", mixedCard)!.textContent).not.toContain("0 分");
    expect(errSpy).toHaveBeenCalledWith(mixedBlankErrResult.summary);
  });

  it("R2 P0-2: rerunning verify after a pure low-score fake card clears the stale red card when the new request throws a network error", async () => {
    const errSpy = vi.spyOn(toast, "error").mockImplementation(() => "");

    const staleFakeResult: ApiKeyProviderVerifyResult = {
      ok: false,
      providerId: "slow-relay",
      modelId: "gpt-6.3-astra",
      protocolUsed: "responses",
      overallVerdict: "fail",
      totalLatencyMs: 3100,
      summary: "模型「gpt-6.3-astra」有 2/2 项模型输出未达标（疑似降级/掺假，均分 10 分），建议查看探针输出复核",
      probes: [
        {
          probeId: "cutoff_nobel_probe",
          title: "封闭知识截止期与诺贝尔奖探针",
          passed: false,
          score: 20,
          verdict: "fail",
          summary: "知识截止期明显陈旧，高度疑似降级/掺假模型（20 分）",
          checks: [{ label: "现代前沿知识截止期（≥2024）", ok: false, detail: "2021" }],
          latencyMs: 1500,
        },
        {
          probeId: "svg_bicycle_animation_probe",
          title: "单块 SVG 鹈鹕骑自行车动画探针",
          passed: false,
          score: 0,
          verdict: "fail",
          summary: "未能生成有效动态 SVG（0 分）",
          checks: [{ label: "完整闭合 <svg> 矢量代码", ok: false }],
          latencyMs: 1600,
        },
      ],
    };

    // First run produces the pure low-score "高度疑似掺假/降级" card
    const firstCard = await renderBoxAndRunVerify(staleFakeResult);
    expect(firstCard.textContent).toContain("验真未通过 · 高度疑似掺假/降级");
    expect(firstCard.textContent).toContain("20 分");
    expect(firstCard.textContent).toContain("0 分");

    // Second run throws a network error -> stale red card must be cleared immediately
    errSpy.mockClear();
    mockVerifyApiKeyProvider.mockRejectedValueOnce(new Error("Gateway connection reset"));
    const runBtn = q("apikey-verify-run-slow-relay") as HTMLButtonElement | null;
    expect(runBtn).toBeTruthy();

    await act(async () => {
      runBtn!.click();
    });

    expect(q("apikey-verify-result-slow-relay")).toBeNull();
    const boxText = q("apikey-verify-box-slow-relay")?.textContent ?? "";
    expect(boxText).not.toContain("高度疑似掺假/降级");
    expect(boxText).not.toContain("20 分");
    expect(boxText).not.toContain("0 分");
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledWith("操作失败，请检查机器连接后重试");
  });
});
