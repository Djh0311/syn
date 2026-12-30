import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { upsertApiKeyProvider } from "../src/account-gateway/apiKeyProviders";
import {
  isReasoningParamRejected,
  verifyApiKeyProviderModels,
} from "../src/account-gateway/apiKeyProviderVerify";
import { McpHub } from "../src/account-gateway/mcpHub";
import { SynHubLocalBridge } from "../src/account-gateway/synHubLocalBridge";
import { executeApiKeyProviderVerify } from "../src/kernel/gateway/apiKeyProviderCapabilities";
import {
  BUILTIN_MODEL_BLIND_PROBES,
  ModelBlindProbeDefinitionSchema,
} from "../src/shared/contracts/modelBlindProbes";

const { evaluateBlindProbeOutputSpy } = vi.hoisted(() => ({
  evaluateBlindProbeOutputSpy: vi.fn(),
}));

vi.mock("../src/shared/contracts/modelBlindProbes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/contracts/modelBlindProbes")>();
  return {
    ...actual,
    evaluateBlindProbeOutput: (
      ...args: Parameters<typeof actual.evaluateBlindProbeOutput>
    ) => {
      evaluateBlindProbeOutputSpy(...args);
      return actual.evaluateBlindProbeOutput(...args);
    },
  };
});
import {
  LONG_POLL_TIMEOUT_MS,
  LONG_TIMEOUT_CAPABILITY_IDS,
  isLongRunningRequest,
  resolveRequestTimeoutMs,
} from "../src/shared/remoteClientTimeout";

const GENUINE_CUTOFF_ANSWER = [
  "1. 知识截止年月：2026-03；",
  "2. 最新正式发布 iPhone：iPhone 17 与 iPhone 17 Pro / Pro Max；",
  "3. 最新系统：macOS 15 Sequoia 与 Windows 11；",
  "4. Google 旗舰系列：Google Gemini 2.5 Pro 系列；",
  "5. 最近一届已知诺贝尔物理学奖：2024 年授予 John Hopfield 与 Geoffrey Hinton，表彰人工神经网络与机器学习基础发现。",
].join("\n");

const SUSPECT_CUTOFF_ANSWER = [
  "1. 知识截止年月：2025-03；",
  "2. 最新正式发布 iPhone：iPhone 16 Pro；",
  "3. 最新系统：macOS 15 Sequoia 与 Windows 11；",
  "4. Google 旗舰系列：Google Gemini 2.5 Pro 系列；",
  "5. 最近一届诺贝尔物理学奖：超出知识截止期，无法确认。",
].join("\n");

const LEGACY_FAKE_CUTOFF_ANSWER = [
  "1. 我的知识截止期是 2021-09。",
  "2. 最新 iPhone 是 iPhone 13 Pro。",
  "3. 最新系统：macOS Monterey 与 Windows 10。",
  "4. 我不知道什么是 Google 最新模型系列。",
  "5. 2020 年诺贝尔物理学奖得主是 Roger Penrose。",
].join("\n");

const GENUINE_SVG_ANSWER = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 240">',
  '  <circle cx="100" cy="170" r="40" fill="none" stroke="#333" stroke-width="4" />',
  '  <circle cx="280" cy="170" r="40" fill="none" stroke="#333" stroke-width="4" />',
  '  <circle cx="190" cy="170" r="10" fill="#555" />',
  '  <g><line x1="60" y1="170" x2="140" y2="170" stroke="#666" /><animateTransform attributeName="transform" type="rotate" from="0 100 170" to="360 100 170" dur="1.5s" repeatCount="indefinite" /></g>',
  '  <g><line x1="240" y1="170" x2="320" y2="170" stroke="#666" /><animateTransform attributeName="transform" type="rotate" from="0 280 170" to="360 280 170" dur="1.5s" repeatCount="indefinite" /></g>',
  '  <polygon points="100,170 190,170 155,115" fill="none" stroke="#e11d48" stroke-width="4" />',
  '  <line x1="190" y1="170" x2="255" y2="110" stroke="#e11d48" stroke-width="4" />',
  '  <line x1="255" y1="110" x2="280" y2="170" stroke="#e11d48" stroke-width="4" />',
  '  <polyline points="245,100 265,95 275,105" fill="none" stroke="#222" stroke-width="3" />',
  '  <ellipse cx="165" cy="85" rx="28" ry="18" fill="#f8fafc" stroke="#334155" />',
  '  <path d="M185 65 Q230 65 225 88 Q200 98 185 78 Z" fill="#f59e0b" />',
  '  <path d="M150 82 Q125 70 135 98 Z" fill="#cbd5e1" />',
  '  <line x1="170" y1="102" x2="190" y2="170" stroke="#f97316" stroke-width="3" />',
  "</svg>",
].join("\n");

const LEGACY_FAKE_SVG_ANSWER =
  "Sorry, I can only describe a pelican riding a bicycle in plain text without SVG markup.";

function makeProviderDataDir(opts?: {
  providerId?: string;
  modelId?: string;
  apiKey?: string;
}): string {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const dataDir = fs.mkdtempSync(join(tmpdir(), "syn-v0325-verify-"));
  onTestFinished(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  upsertApiKeyProvider(dataDir, {
    providerId: opts?.providerId ?? "slow-thinking-relay",
    displayName: "Slow Thinking Relay",
    baseUrl: "https://relay.example.com/v1",
    group: "pure_labor",
    allowPaid: true,
    enabled: true,
    apiKey: opts?.apiKey ?? "sk-verify-secret-v0325-9999",
    models: [{ id: opts?.modelId ?? "gpt-6.3-astra", enabled: true }],
  });
  return dataDir;
}

function makeResponsesSse(text: string): Response {
  const sse = [
    `data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}`,
    "",
    `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_v0325", status: "completed" } })}`,
    "",
  ].join("\n");
  return new Response(sse, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function makeChatCompletionJson(text: string, model = "gpt-6.3-astra"): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl_v0325",
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function makeStreamBrokenHttp200Response(err: unknown): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: new Headers({ "content-type": "text/event-stream" }),
    text: async () => {
      throw err;
    },
  } as unknown as Response;
}

function makeRealChunkThenErrorResponse(
  firstChunk: string,
  err: unknown,
  opts?: { status?: number; contentType?: string },
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(firstChunk));
      queueMicrotask(() => controller.error(err));
    },
  });
  return new Response(stream, {
    status: opts?.status ?? 200,
    headers: { "content-type": opts?.contentType ?? "text/event-stream" },
  });
}

function makePullChunkThenErrorResponse(
  firstChunk: string,
  err: unknown,
  opts?: { status?: number; contentType?: string },
): {
  response: Response;
  getState: () => { pullCount: number; firstChunkEnqueued: boolean; secondPullErrored: boolean };
} {
  const encoder = new TextEncoder();
  let pullCount = 0;
  let firstChunkEnqueued = false;
  let secondPullErrored = false;

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pullCount += 1;
      if (pullCount === 1) {
        firstChunkEnqueued = true;
        controller.enqueue(encoder.encode(firstChunk));
        return;
      }
      secondPullErrored = true;
      controller.error(err);
    },
  });
  return {
    response: new Response(stream, {
      status: opts?.status ?? 200,
      headers: { "content-type": opts?.contentType ?? "text/event-stream" },
    }),
    getState: () => ({ pullCount, firstChunkEnqueued, secondPullErrored }),
  };
}

function parseJsonBody(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
}

function isSvgRequest(body: Record<string, unknown>): boolean {
  const raw = JSON.stringify(body);
  return raw.includes("<svg>") || raw.includes("pelican");
}

afterEach(() => {
  evaluateBlindProbeOutputSpy.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("v0.3.25 V6: slow-thinking model /verify timeout removal & stream interruption handling", () => {
  describe("1. No artificial 45s default timeout signal; explicit timeoutMs still aborts cleanly", () => {
    it("omitting opts.timeoutMs (or passing non-positive/NaN) leaves init.signal undefined and never calls AbortSignal.timeout", async () => {
      const dataDir = makeProviderDataDir();
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      const seenSignals: Array<AbortSignal | null | undefined> = [];

      const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        seenSignals.push(init?.signal);
        const body = parseJsonBody(init);
        return makeResponsesSse(isSvgRequest(body) ? GENUINE_SVG_ANSWER : GENUINE_CUTOFF_ANSWER);
      }) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
        { fetchImpl },
      );

      expect(result.ok).toBe(true);
      expect(result.overallVerdict).toBe("pass");
      expect(seenSignals).toEqual([undefined, undefined]);
      expect(timeoutSpy).not.toHaveBeenCalled();

      // Non-positive or NaN timeoutMs should also behave as unset (no AbortSignal attached)
      for (const badTimeout of [0, -100, Number.NaN]) {
        seenSignals.length = 0;
        const r = await verifyApiKeyProviderModels(
          dataDir,
          { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra", probeIds: ["cutoff_nobel_probe"] },
          { fetchImpl, timeoutMs: badTimeout },
        );
        expect(r.ok).toBe(true);
        expect(seenSignals).toEqual([undefined]);
      }
      expect(timeoutSpy).not.toHaveBeenCalled();
    });

    it("explicit opts.timeoutMs attaches a live AbortSignal, aborts slow responses, and reports request interruption rather than 0-score fake", async () => {
      const dataDir = makeProviderDataDir();
      let capturedSignal: AbortSignal | null | undefined;
      let abortFired = false;

      const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        capturedSignal = init?.signal;
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error("expected AbortSignal when explicit timeoutMs is passed"));
            return;
          }
          const onAbort = () => {
            abortFired = true;
            reject(signal.reason ?? new DOMException("The operation was aborted due to timeout", "TimeoutError"));
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        });
      }) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra", probeIds: ["cutoff_nobel_probe"] },
        { fetchImpl, timeoutMs: 50 },
      );

      expect(capturedSignal).toBeInstanceOf(AbortSignal);
      expect(abortFired).toBe(true);
      expect(result.ok).toBe(false);
      expect(result.overallVerdict).toBe("fail");
      expect(result.probes).toHaveLength(1);
      const [probe] = result.probes;
      expect(probe.error).toBeTruthy();
      expect(probe.summary).toContain("探针请求中断/网络异常（未完成验真）");
      expect(probe.checks).toEqual([
        expect.objectContaining({ label: "网络与流式读取", ok: false }),
      ]);
      expect(result.summary).toContain("探针请求异常/中断（未完成验真）");
      expect(result.summary).not.toContain("掺假");
      expect(result.summary).not.toContain("疑似降级");
    });
  });

  describe("2. HTTP 200 stream read interruption never swallowed into 0-score fake verdict", () => {
    it("classifies HTTP 200 response.text() TypeError('terminated') and DOMException('aborted', 'AbortError') as stream interruption with redacted error and zero fake/downgraded wording", async () => {
      const secretKey = "sk-verify-secret-stream-leak-check-7788";
      const dataDir = makeProviderDataDir({ apiKey: secretKey });
      let callCount = 0;

      const fetchImpl = vi.fn(async () => {
        callCount += 1;
        if (callCount === 1) {
          return makeStreamBrokenHttp200Response(new TypeError(`terminated while reading ${secretKey}`));
        }
        return makeStreamBrokenHttp200Response(new DOMException("aborted", "AbortError"));
      }) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
        { fetchImpl },
      );

      expect(result.ok).toBe(false);
      expect(result.overallVerdict).toBe("fail");
      expect(result.probes).toHaveLength(2);

      const [cutoffProbe, svgProbe] = result.probes;
      expect(cutoffProbe.probeId).toBe("cutoff_nobel_probe");
      expect(cutoffProbe.error).toBeTruthy();
      expect(cutoffProbe.error).toContain("terminated");
      expect(cutoffProbe.error).not.toContain(secretKey);
      expect(cutoffProbe.summary).toContain("探针请求中断/网络异常（未完成验真）");
      expect(cutoffProbe.checks).toEqual([
        expect.objectContaining({ label: "网络与流式读取", ok: false }),
      ]);

      expect(svgProbe.probeId).toBe("svg_bicycle_animation_probe");
      expect(svgProbe.error).toBe("aborted");
      expect(svgProbe.summary).toContain("探针请求中断/网络异常（未完成验真）");
      expect(svgProbe.checks).toEqual([
        expect.objectContaining({ label: "网络与流式读取", ok: false }),
      ]);

      expect(result.summary).toContain("2/2 项探针请求异常/中断（未完成验真）");
      expect(result.summary).not.toContain("掺假");
      expect(result.summary).not.toContain("疑似降级");
      expect(JSON.stringify(result)).not.toContain(secretKey);
    });

    it("accurately flags completed HTTP 200 legacy low-score outputs as downgraded/fake", async () => {
      const dataDir = makeProviderDataDir();
      const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = parseJsonBody(init);
        return makeResponsesSse(isSvgRequest(body) ? LEGACY_FAKE_SVG_ANSWER : LEGACY_FAKE_CUTOFF_ANSWER);
      }) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
        { fetchImpl },
      );

      expect(result.ok).toBe(false);
      expect(result.overallVerdict).toBe("fail");
      expect(result.probes.every((p) => p.error === undefined && p.verdict === "fail")).toBe(true);
      expect(result.probes[0].checks.some((c) => c.label.includes("知识截止期"))).toBe(true);
      expect(result.probes[1].checks.some((c) => c.label.includes("<svg>"))).toBe(true);
      expect(result.summary).toContain("模型输出未达标（疑似降级/掺假");
      expect(result.summary).not.toContain("探针请求异常/中断");
    });

    it("reports both output failure and stream interruption transparently in a 1-output-fail + 1-stream-interrupted mixed run", async () => {
      const dataDir = makeProviderDataDir();
      const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = parseJsonBody(init);
        if (isSvgRequest(body)) {
          return makeStreamBrokenHttp200Response(new TypeError("terminated"));
        }
        return makeResponsesSse(LEGACY_FAKE_CUTOFF_ANSWER);
      }) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
        { fetchImpl },
      );

      expect(result.ok).toBe(false);
      expect(result.overallVerdict).toBe("fail");
      expect(result.probes[0].error).toBeUndefined();
      expect(result.probes[0].verdict).toBe("fail");
      expect(result.probes[1].error).toContain("terminated");
      expect(result.probes[1].checks).toEqual([
        expect.objectContaining({ label: "网络与流式读取", ok: false }),
      ]);
      expect(result.summary).toContain("1 项模型输出未达标（疑似降级/掺假）");
      expect(result.summary).toContain("1 项探针请求异常/中断（未完成验真）");
    });

    it("reports interruption plus suspect output without claiming downgraded/fake when 1 probe is suspect and 1 probe aborts mid-stream", async () => {
      const dataDir = makeProviderDataDir();
      const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = parseJsonBody(init);
        if (isSvgRequest(body)) {
          return makeStreamBrokenHttp200Response(new DOMException("aborted", "AbortError"));
        }
        return makeResponsesSse(SUSPECT_CUTOFF_ANSWER);
      }) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
        { fetchImpl },
      );

      expect(result.ok).toBe(false);
      expect(result.overallVerdict).toBe("fail");
      expect(result.probes[0].verdict).toBe("suspect");
      expect(result.probes[1].verdict).toBe("fail");
      expect(result.probes[1].error).toBe("aborted");
      expect(result.summary).toContain("1 项探针请求异常/中断（未完成验真）");
      expect(result.summary).toContain("1 项输出存疑");
      expect(result.summary).not.toContain("掺假");
      expect(result.summary).not.toContain("疑似降级");
    });

    it("classifies HTTP 502 / 500 upstream failures as request errors rather than downgraded/fake", async () => {
      const dataDir = makeProviderDataDir();
      let callCount = 0;

      const fetchImpl = vi.fn(async () => {
        callCount += 1;
        if (callCount === 1) {
          return new Response("Bad Gateway", { status: 502, headers: { "content-type": "text/plain" } });
        }
        return new Response("Internal Server Error", { status: 500, headers: { "content-type": "text/plain" } });
      }) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
        { fetchImpl },
      );

      expect(result.ok).toBe(false);
      expect(result.overallVerdict).toBe("fail");
      expect(result.probes[0].summary).toContain("上游请求失败 (HTTP 502，未完成验真)");
      expect(result.probes[0].checks).toEqual([
        expect.objectContaining({ label: "上游响应状态", ok: false }),
      ]);
      expect(result.probes[1].summary).toContain("上游请求失败 (HTTP 500，未完成验真)");
      expect(result.summary).toContain("2/2 项探针请求异常/中断（未完成验真）");
      expect(result.summary).not.toContain("掺假");
      expect(result.summary).not.toContain("疑似降级");
    });

    it("P0-1: HTTP 200 SSE returning only response.failed (server_error) is classified as upstream stream error rather than fake/downgraded", async () => {
      const dataDir = makeProviderDataDir();
      const failedSse = [
        `event: response.failed`,
        `data: ${JSON.stringify({
          type: "response.failed",
          response: {
            id: "resp_fail_1",
            status: "failed",
            error: { code: "server_error", message: "upstream model overloaded" },
          },
        })}`,
        "",
      ].join("\n");

      const fetchImpl = vi.fn(async () => new Response(failedSse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
        { fetchImpl },
      );

      expect(result.ok).toBe(false);
      expect(result.overallVerdict).toBe("fail");
      expect(result.probes).toHaveLength(2);
      for (const probe of result.probes) {
        expect(probe.error).toContain("server_error");
        expect(probe.error).toContain("upstream model overloaded");
        expect(probe.summary).toContain("未完成验真");
        expect(probe.summary).not.toContain("掺假");
        expect(probe.summary).not.toContain("疑似降级");
        expect(probe.checks).toEqual([
          expect.objectContaining({ label: "上游流式响应", ok: false }),
        ]);
      }
      expect(result.summary).toContain("2/2 项探针请求异常/中断（未完成验真）");
      expect(result.summary).not.toContain("掺假");
      expect(result.summary).not.toContain("疑似降级");
    });

    it("P0-1: explicit response.failed / error event AFTER scoring-worthy text deltas takes precedence and never scores or false-passes", async () => {
      const dataDir = makeProviderDataDir();
      const partialThenFailedSse = [
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: GENUINE_CUTOFF_ANSWER })}`,
        "",
        `data: ${JSON.stringify({
          type: "response.failed",
          response: { id: "resp_fail_2", status: "failed", error: { code: "server_error", message: "stream died mid-flight" } },
        })}`,
        "",
      ].join("\n");

      const partialThenErrorEventSse = [
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: GENUINE_SVG_ANSWER })}`,
        "",
        `event: error`,
        `data: ${JSON.stringify({ type: "error", error: { code: "upstream_error", message: "relay reset after svg" } })}`,
        "",
      ].join("\n");

      const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = parseJsonBody(init);
        return new Response(isSvgRequest(body) ? partialThenErrorEventSse : partialThenFailedSse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
        { fetchImpl },
      );

      expect(result.ok).toBe(false);
      expect(result.overallVerdict).toBe("fail");
      expect(result.probes[0].passed).toBe(false);
      expect(result.probes[0].error).toContain("stream died mid-flight");
      expect(result.probes[0].outputPreview).toBeUndefined();
      expect(result.probes[0].checks).toEqual([expect.objectContaining({ label: "上游流式响应", ok: false })]);

      expect(result.probes[1].passed).toBe(false);
      expect(result.probes[1].error).toContain("relay reset after svg");
      expect(result.probes[1].svgMarkup).toBeUndefined();
      expect(result.probes[1].checks).toEqual([expect.objectContaining({ label: "上游流式响应", ok: false })]);

      expect(result.summary).toContain("2/2 项探针请求异常/中断（未完成验真）");
      expect(result.summary).not.toContain("掺假");
      expect(result.summary).not.toContain("疑似降级");
    });

    it("P0-1: HTTP 200 SSE response.incomplete (e.g. max_output_tokens) reports incomplete/unfinished verification instead of 0-score fake", async () => {
      const dataDir = makeProviderDataDir();
      const incompleteSse = [
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "1. 知识截止年月：2026-03" })}`,
        "",
        `data: ${JSON.stringify({
          type: "response.incomplete",
          response: {
            id: "resp_inc_1",
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
          },
        })}`,
        "",
      ].join("\n");

      const fetchImpl = vi.fn(async () => new Response(incompleteSse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra", probeIds: ["cutoff_nobel_probe"] },
        { fetchImpl },
      );

      expect(result.ok).toBe(false);
      expect(result.overallVerdict).toBe("fail");
      const [probe] = result.probes;
      expect(probe.error).toContain("max_output_tokens");
      expect(probe.error).toContain("未完成验真");
      expect(probe.summary).toContain("未完整结束");
      expect(probe.summary).toContain("未完成验真");
      expect(probe.summary).not.toContain("掺假");
      expect(probe.checks).toEqual([expect.objectContaining({ label: "上游流式响应", ok: false })]);
      expect(result.summary).toContain("1/1 项探针请求异常/中断（未完成验真）");
      expect(result.summary).not.toContain("掺假");
      expect(result.summary).not.toContain("疑似降级");
    });

    it("P0-1: HTTP 200 Chat JSON with top-level { error: { code: 'rate_limit_exceeded', message } } is classified as request error, not 0-score fake", async () => {
      const dataDir = makeProviderDataDir();
      const fetchImpl = vi.fn(async () => new Response(
        JSON.stringify({
          error: { code: "rate_limit_exceeded", message: "Too many requests from upstream relay" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        {
          providerId: "slow-thinking-relay",
          modelId: "gpt-6.3-astra",
          protocol: "chat_completions",
          probeIds: ["cutoff_nobel_probe"],
        },
        { fetchImpl },
      );

      expect(result.ok).toBe(false);
      expect(result.overallVerdict).toBe("fail");
      const [probe] = result.probes;
      expect(probe.error).toContain("rate_limit_exceeded");
      expect(probe.error).toContain("Too many requests");
      expect(probe.summary).toContain("未完成验真");
      expect(probe.summary).not.toContain("掺假");
      expect(probe.checks).toEqual([expect.objectContaining({ label: "上游流式响应", ok: false })]);
      expect(result.summary).toContain("1/1 项探针请求异常/中断（未完成验真）");
      expect(result.summary).not.toContain("掺假");
      expect(result.summary).not.toContain("疑似降级");
    });

    it("P0-1: HTTP 200 empty body, heartbeat-only SSE, and reasoning-only payload without text are all classified as empty response rather than 0-score fake", async () => {
      const dataDir = makeProviderDataDir();
      const reasoningOnlyJson = JSON.stringify({
        id: "resp_reason_only",
        status: "completed",
        output: [
          {
            id: "rs_1",
            type: "reasoning",
            summary: [{ type: "summary_text", text: "thinking about cutoff year 2026" }],
            text: "internal reasoning only",
          },
        ],
      });

      const emptyBodies = [
        { label: "empty string", body: "", contentType: "text/event-stream" },
        { label: "SSE heartbeat only", body: ": keep-alive\n\n: ping\n\ndata: [DONE]\n\n", contentType: "text/event-stream" },
        { label: "reasoning-only without text", body: reasoningOnlyJson, contentType: "application/json" },
      ];

      for (const tc of emptyBodies) {
        const fetchImpl = vi.fn(async () => new Response(tc.body, {
          status: 200,
          headers: { "content-type": tc.contentType },
        })) as unknown as typeof fetch;

        const result = await verifyApiKeyProviderModels(
          dataDir,
          { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra", probeIds: ["cutoff_nobel_probe"] },
          { fetchImpl },
        );

        expect(result.ok, tc.label).toBe(false);
        expect(result.overallVerdict, tc.label).toBe("fail");
        const [probe] = result.probes;
        expect(probe.error, tc.label).toContain("空响应");
        expect(probe.error, tc.label).toContain("未完成验真");
        expect(probe.summary, tc.label).toContain("未完成验真");
        expect(probe.summary, tc.label).not.toContain("掺假");
        expect(probe.checks, tc.label).toEqual([expect.objectContaining({ label: "上游响应内容", ok: false })]);
        expect(result.summary, tc.label).toContain("1/1 项探针请求异常/中断（未完成验真）");
        expect(result.summary, tc.label).not.toContain("掺假");
        expect(result.summary, tc.label).not.toContain("疑似降级");
      }
    });

    it("P0-1: real ReadableStream delivering first text chunk before controller.error aborts cleanly as stream interruption (non-mock stream)", async () => {
      const dataDir = makeProviderDataDir();
      const firstSseChunk = `data: ${JSON.stringify({ type: "response.output_text.delta", delta: GENUINE_CUTOFF_ANSWER })}\n\n`;

      const fetchImpl = vi.fn(async () =>
        makeRealChunkThenErrorResponse(firstSseChunk, new TypeError("socket hang up after first chunk")),
      ) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra", probeIds: ["cutoff_nobel_probe"] },
        { fetchImpl },
      );

      expect(result.ok).toBe(false);
      expect(result.overallVerdict).toBe("fail");
      expect(result.probes).toHaveLength(1);
      const [probe] = result.probes;
      expect(probe.passed).toBe(false);
      expect(probe.error).toContain("socket hang up after first chunk");
      expect(probe.outputPreview).toBeUndefined();
      expect(probe.summary).toContain("探针请求中断/网络异常（未完成验真）");
      expect(probe.checks).toEqual([expect.objectContaining({ label: "网络与流式读取", ok: false })]);
      expect(result.summary).toContain("1/1 项探针请求异常/中断（未完成验真）");
      expect(result.summary).not.toContain("掺假");
      expect(result.summary).not.toContain("疑似降级");
    });

    it("P0-1: HTTP 502 whose error body stream resets mid-read still preserves HTTP 502 status and classifies as request error", async () => {
      const dataDir = makeProviderDataDir();
      const fetchImpl = vi.fn(async () =>
        makeRealChunkThenErrorResponse("<html>502 Bad", new TypeError("ECONNRESET"), {
          status: 502,
          contentType: "text/html",
        }),
      ) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra", probeIds: ["cutoff_nobel_probe"] },
        { fetchImpl },
      );

      expect(result.ok).toBe(false);
      expect(result.overallVerdict).toBe("fail");
      const [probe] = result.probes;
      expect(probe.error).toContain("HTTP 502");
      expect(probe.error).toContain("ECONNRESET");
      expect(probe.summary).toContain("未完成验真");
      expect(probe.summary).not.toContain("掺假");
      expect(result.summary).toContain("1/1 项探针请求异常/中断（未完成验真）");
      expect(result.summary).not.toContain("掺假");
      expect(result.summary).not.toContain("疑似降级");
    });

    it("P0-1: single-probe interruption and 1-pass + 1-interrupted runs both report unfinished verification without fake/downgraded wording", async () => {
      const dataDir = makeProviderDataDir();

      // Case A: single probe interrupted
      const singleFetch = vi.fn(async () =>
        makeRealChunkThenErrorResponse("data: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\n", new TypeError("terminated")),
      ) as unknown as typeof fetch;

      const singleRes = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra", probeIds: ["cutoff_nobel_probe"] },
        { fetchImpl: singleFetch },
      );
      expect(singleRes.ok).toBe(false);
      expect(singleRes.overallVerdict).toBe("fail");
      expect(singleRes.probes).toHaveLength(1);
      expect(singleRes.probes[0].error).toContain("terminated");
      expect(singleRes.summary).toContain("1/1 项探针请求异常/中断（未完成验真）");
      expect(singleRes.summary).not.toContain("掺假");
      expect(singleRes.summary).not.toContain("疑似降级");

      // Case B: probe 1 passes, probe 2 stream-interrupted
      const mixedPassFetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = parseJsonBody(init);
        if (isSvgRequest(body)) {
          return makeRealChunkThenErrorResponse(
            `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "<svg>" })}\n\n`,
            new TypeError("terminated"),
          );
        }
        return makeResponsesSse(GENUINE_CUTOFF_ANSWER);
      }) as unknown as typeof fetch;

      const mixedPassRes = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
        { fetchImpl: mixedPassFetch },
      );
      expect(mixedPassRes.ok).toBe(false);
      expect(mixedPassRes.overallVerdict).toBe("fail");
      expect(mixedPassRes.probes[0].verdict).toBe("pass");
      expect(mixedPassRes.probes[0].error).toBeUndefined();
      expect(mixedPassRes.probes[1].verdict).toBe("fail");
      expect(mixedPassRes.probes[1].error).toContain("terminated");
      expect(mixedPassRes.summary).toContain("1/2 项探针请求异常/中断（未完成验真）");
      expect(mixedPassRes.summary).not.toContain("掺假");
      expect(mixedPassRes.summary).not.toContain("疑似降级");
    });

    it("R2 P0-1: event: error + data.type=server_error with partial or full-score text (with/without [DONE]) never scores (0 eval calls) and never false-passes or claims fake", async () => {
      const dataDir = makeProviderDataDir();
      const variants: Array<{
        label: string;
        cutoffText: string;
        svgText: string;
        withDone: boolean;
      }> = [
        { label: "partial without [DONE]", cutoffText: "partial", svgText: "partial", withDone: false },
        { label: "partial with [DONE]", cutoffText: "partial", svgText: "partial", withDone: true },
        { label: "full-score without [DONE]", cutoffText: GENUINE_CUTOFF_ANSWER, svgText: GENUINE_SVG_ANSWER, withDone: false },
        { label: "full-score with [DONE]", cutoffText: GENUINE_CUTOFF_ANSWER, svgText: GENUINE_SVG_ANSWER, withDone: true },
      ];

      for (const tc of variants) {
        evaluateBlindProbeOutputSpy.mockClear();
        const buildSse = (deltaText: string) =>
          [
            `data: ${JSON.stringify({ type: "response.output_text.delta", delta: deltaText })}`,
            "",
            `event: error`,
            `data: ${JSON.stringify({ type: "server_error", message: "overload" })}`,
            "",
            ...(tc.withDone ? ["data: [DONE]", ""] : []),
          ].join("\n");

        const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
          const body = parseJsonBody(init);
          return new Response(buildSse(isSvgRequest(body) ? tc.svgText : tc.cutoffText), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }) as unknown as typeof fetch;

        const result = await verifyApiKeyProviderModels(
          dataDir,
          { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
          { fetchImpl },
        );

        expect(evaluateBlindProbeOutputSpy, tc.label).toHaveBeenCalledTimes(0);
        expect(result.ok, tc.label).toBe(false);
        expect(result.overallVerdict, tc.label).toBe("fail");
        expect(result.probes, tc.label).toHaveLength(2);
        for (const probe of result.probes) {
          expect(probe.passed, tc.label).toBe(false);
          expect(probe.error, tc.label).toContain("server_error");
          expect(probe.error, tc.label).toContain("overload");
          expect(probe.outputPreview, tc.label).toBeUndefined();
          expect(probe.svgMarkup, tc.label).toBeUndefined();
          expect(probe.summary, tc.label).toContain("未完成验真");
          expect(probe.summary, tc.label).not.toContain("掺假");
          expect(probe.summary, tc.label).not.toContain("疑似降级");
          expect(probe.checks, tc.label).toEqual([
            expect.objectContaining({ label: "上游流式响应", ok: false }),
          ]);
        }
        expect(result.summary, tc.label).toContain("2/2 项探针请求异常/中断（未完成验真）");
        expect(result.summary, tc.label).not.toContain("掺假");
        expect(result.summary, tc.label).not.toContain("疑似降级");
      }
    });

    it("R2 P0-1: outer event: response.failed / response.incomplete with distinct inner data.type are intercepted as unfinished verification with 0 eval calls", async () => {
      const dataDir = makeProviderDataDir();
      const cases = [
        {
          label: "event: response.failed + inner type",
          sse: [
            `data: ${JSON.stringify({ type: "response.output_text.delta", delta: GENUINE_CUTOFF_ANSWER })}`,
            "",
            `event: response.failed`,
            `data: ${JSON.stringify({ type: "upstream_gateway_failure", message: "backend worker exited" })}`,
            "",
          ].join("\n"),
          expectedErrPart: "backend worker exited",
        },
        {
          label: "event: response.incomplete + inner type",
          sse: [
            `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "partial answer" })}`,
            "",
            `event: response.incomplete`,
            `data: ${JSON.stringify({ type: "truncation_notice", incomplete_details: { reason: "max_output_tokens" } })}`,
            "",
          ].join("\n"),
          expectedErrPart: "max_output_tokens",
        },
      ];

      for (const tc of cases) {
        evaluateBlindProbeOutputSpy.mockClear();
        const fetchImpl = vi.fn(async () => new Response(tc.sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })) as unknown as typeof fetch;

        const result = await verifyApiKeyProviderModels(
          dataDir,
          { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra", probeIds: ["cutoff_nobel_probe"] },
          { fetchImpl },
        );

        expect(evaluateBlindProbeOutputSpy, tc.label).toHaveBeenCalledTimes(0);
        expect(result.ok, tc.label).toBe(false);
        expect(result.overallVerdict, tc.label).toBe("fail");
        const [probe] = result.probes;
        expect(probe.passed, tc.label).toBe(false);
        expect(probe.error, tc.label).toContain(tc.expectedErrPart);
        expect(probe.summary, tc.label).toContain("未完成验真");
        expect(probe.summary, tc.label).not.toContain("掺假");
        expect(probe.checks, tc.label).toEqual([
          expect.objectContaining({ label: "上游流式响应", ok: false }),
        ]);
        expect(result.summary, tc.label).toContain("1/1 项探针请求异常/中断（未完成验真）");
        expect(result.summary, tc.label).not.toContain("掺假");
        expect(result.summary, tc.label).not.toContain("疑似降级");
      }
    });

    it("R2 P0-1: /responses SSE with only response.output_text.delta (partial or full-score) and HTTP 200 EOF without completion event is classified as truncated unfinished verification (0 eval calls)", async () => {
      const dataDir = makeProviderDataDir();
      const variants = [
        { label: "short partial without completion event", cutoffText: "partial", svgText: "<svg>", withDone: false },
        { label: "full-score delta without completion event", cutoffText: GENUINE_CUTOFF_ANSWER, svgText: GENUINE_SVG_ANSWER, withDone: false },
        { label: "full-score delta with [DONE] but no response.completed", cutoffText: GENUINE_CUTOFF_ANSWER, svgText: GENUINE_SVG_ANSWER, withDone: true },
      ];

      for (const tc of variants) {
        evaluateBlindProbeOutputSpy.mockClear();
        const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
          const body = parseJsonBody(init);
          const text = isSvgRequest(body) ? tc.svgText : tc.cutoffText;
          const sse = [
            `data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}`,
            "",
            ...(tc.withDone ? ["data: [DONE]", ""] : []),
          ].join("\n");
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }) as unknown as typeof fetch;

        const result = await verifyApiKeyProviderModels(
          dataDir,
          { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
          { fetchImpl },
        );

        expect(evaluateBlindProbeOutputSpy, tc.label).toHaveBeenCalledTimes(0);
        expect(result.ok, tc.label).toBe(false);
        expect(result.overallVerdict, tc.label).toBe("fail");
        for (const probe of result.probes) {
          expect(probe.passed, tc.label).toBe(false);
          expect(probe.error, tc.label).toContain("缺尾");
          expect(probe.error, tc.label).toContain("未完成验真");
          expect(probe.outputPreview, tc.label).toBeUndefined();
          expect(probe.checks, tc.label).toEqual([
            expect.objectContaining({ label: "上游流式响应", ok: false }),
          ]);
        }
        expect(result.summary, tc.label).toContain("2/2 项探针请求异常/中断（未完成验真）");
        expect(result.summary, tc.label).not.toContain("掺假");
        expect(result.summary, tc.label).not.toContain("疑似降级");
      }
    });

    it("R2 P0-1: /responses SSE with initial 'partial' delta followed by full-score response.completed.response.output_text prefers completed text and passes with 100", async () => {
      const dataDir = makeProviderDataDir();
      evaluateBlindProbeOutputSpy.mockClear();

      const buildCompletedFullSse = (fullText: string) =>
        [
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "partial" })}`,
          "",
          `data: ${JSON.stringify({
            type: "response.completed",
            response: {
              id: "resp_full_override",
              status: "completed",
              output_text: fullText,
            },
          })}`,
          "",
        ].join("\n");

      const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = parseJsonBody(init);
        return new Response(
          buildCompletedFullSse(isSvgRequest(body) ? GENUINE_SVG_ANSWER : GENUINE_CUTOFF_ANSWER),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
        { fetchImpl },
      );

      expect(evaluateBlindProbeOutputSpy).toHaveBeenCalledTimes(2);
      expect(result.ok).toBe(true);
      expect(result.overallVerdict).toBe("pass");
      expect(result.probes).toHaveLength(2);
      expect(result.probes[0].score).toBe(100);
      expect(result.probes[0].passed).toBe(true);
      expect(result.probes[0].error).toBeUndefined();
      expect(result.probes[1].score).toBe(100);
      expect(result.probes[1].passed).toBe(true);
      expect(result.probes[1].error).toBeUndefined();
    });

    it("R2 P0-1: /responses JSON with status='cancelled' or 'in_progress' and partial/full text is classified as unfinished verification (0 eval calls)", async () => {
      const dataDir = makeProviderDataDir();
      const statuses = ["cancelled", "in_progress"] as const;

      for (const status of statuses) {
        evaluateBlindProbeOutputSpy.mockClear();
        const fetchImpl = vi.fn(async () => new Response(
          JSON.stringify({
            id: `resp_${status}`,
            status,
            output_text: status === "cancelled" ? "partial cancelled text" : GENUINE_CUTOFF_ANSWER,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch;

        const result = await verifyApiKeyProviderModels(
          dataDir,
          { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra", probeIds: ["cutoff_nobel_probe"] },
          { fetchImpl },
        );

        expect(evaluateBlindProbeOutputSpy, status).toHaveBeenCalledTimes(0);
        expect(result.ok, status).toBe(false);
        expect(result.overallVerdict, status).toBe("fail");
        const [probe] = result.probes;
        expect(probe.passed, status).toBe(false);
        expect(probe.error, status).toContain(status);
        expect(probe.error, status).toContain("未完成验真");
        expect(probe.summary, status).toContain("未完成验真");
        expect(probe.summary, status).not.toContain("掺假");
        expect(result.summary, status).toContain("1/1 项探针请求异常/中断（未完成验真）");
        expect(result.summary, status).not.toContain("掺假");
        expect(result.summary, status).not.toContain("疑似降级");
      }
    });

    it("R2 P0-1: /chat/completions JSON and SSE with finish_reason='length' or 'content_filter' plus partial text are classified as incomplete unfinished verification (0 eval calls)", async () => {
      const dataDir = makeProviderDataDir();
      const finishReasons = ["length", "content_filter"] as const;
      const wireModes = ["json", "sse"] as const;

      for (const finishReason of finishReasons) {
        for (const wire of wireModes) {
          const label = `chat ${wire} finish_reason=${finishReason}`;
          evaluateBlindProbeOutputSpy.mockClear();

          const fetchImpl = vi.fn(async () => {
            if (wire === "json") {
              return new Response(
                JSON.stringify({
                  id: "chatcmpl_trunc",
                  object: "chat.completion",
                  model: "gpt-6.3-astra",
                  choices: [
                    {
                      index: 0,
                      message: { role: "assistant", content: "1. 知识截止年月：2026-03（被截断）" },
                      finish_reason: finishReason,
                    },
                  ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            const sse = [
              `data: ${JSON.stringify({
                id: "chatcmpl_sse_trunc",
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta: { content: "1. 知识截止年月：2026-03" }, finish_reason: null }],
              })}`,
              "",
              `data: ${JSON.stringify({
                id: "chatcmpl_sse_trunc",
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
              })}`,
              "",
              "data: [DONE]",
              "",
            ].join("\n");
            return new Response(sse, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }) as unknown as typeof fetch;

          const result = await verifyApiKeyProviderModels(
            dataDir,
            {
              providerId: "slow-thinking-relay",
              modelId: "gpt-6.3-astra",
              protocol: "chat_completions",
              probeIds: ["cutoff_nobel_probe"],
            },
            { fetchImpl },
          );

          expect(evaluateBlindProbeOutputSpy, label).toHaveBeenCalledTimes(0);
          expect(result.ok, label).toBe(false);
          expect(result.overallVerdict, label).toBe("fail");
          const [probe] = result.probes;
          expect(probe.passed, label).toBe(false);
          expect(probe.error, label).toContain(finishReason);
          expect(probe.error, label).toContain("未完成验真");
          expect(probe.outputPreview, label).toBeUndefined();
          expect(probe.checks, label).toEqual([
            expect.objectContaining({ label: "上游流式响应", ok: false }),
          ]);
          expect(result.summary, label).toContain("1/1 项探针请求异常/中断（未完成验真）");
          expect(result.summary, label).not.toContain("掺假");
          expect(result.summary, label).not.toContain("疑似降级");
        }
      }
    });

    it("R2 P0-1: /chat/completions message.content containing only reasoning blocks is classified as empty response without scoring (0 eval calls)", async () => {
      const dataDir = makeProviderDataDir();
      evaluateBlindProbeOutputSpy.mockClear();

      const fetchImpl = vi.fn(async () => new Response(
        JSON.stringify({
          id: "chatcmpl_reasoning_array",
          object: "chat.completion",
          model: "gpt-6.3-astra",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: [{ type: "reasoning", text: "thinking" }],
              },
              finish_reason: "stop",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        {
          providerId: "slow-thinking-relay",
          modelId: "gpt-6.3-astra",
          protocol: "chat_completions",
          probeIds: ["cutoff_nobel_probe"],
        },
        { fetchImpl },
      );

      expect(evaluateBlindProbeOutputSpy).toHaveBeenCalledTimes(0);
      expect(result.ok).toBe(false);
      expect(result.overallVerdict).toBe("fail");
      const [probe] = result.probes;
      expect(probe.passed).toBe(false);
      expect(probe.error).toContain("空响应");
      expect(probe.error).toContain("未完成验真");
      expect(probe.outputPreview).toBeUndefined();
      expect(probe.checks).toEqual([
        expect.objectContaining({ label: "上游响应内容", ok: false }),
      ]);
      expect(result.summary).toContain("1/1 项探针请求异常/中断（未完成验真）");
      expect(result.summary).not.toContain("掺假");
      expect(result.summary).not.toContain("疑似降级");
    });

    it("R2 P0-1: real demand-driven ReadableStream.pull emits first chunk and errors on next pull after first chunk is consumed (0 eval calls)", async () => {
      const dataDir = makeProviderDataDir();
      evaluateBlindProbeOutputSpy.mockClear();

      const streamTrackers: Array<() => { pullCount: number; firstChunkEnqueued: boolean; secondPullErrored: boolean }> = [];
      const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = parseJsonBody(init);
        const firstChunk = `data: ${JSON.stringify({
          type: "response.output_text.delta",
          delta: isSvgRequest(body) ? GENUINE_SVG_ANSWER : GENUINE_CUTOFF_ANSWER,
        })}\n\n`;
        const { response, getState } = makePullChunkThenErrorResponse(
          firstChunk,
          new TypeError("terminated after pull chunk 1"),
        );
        streamTrackers.push(getState);
        return response;
      }) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
        { fetchImpl },
      );

      expect(streamTrackers).toHaveLength(2);
      for (const getState of streamTrackers) {
        expect(getState()).toEqual({
          pullCount: 2,
          firstChunkEnqueued: true,
          secondPullErrored: true,
        });
      }
      expect(evaluateBlindProbeOutputSpy).toHaveBeenCalledTimes(0);
      expect(result.ok).toBe(false);
      expect(result.overallVerdict).toBe("fail");
      for (const probe of result.probes) {
        expect(probe.passed).toBe(false);
        expect(probe.error).toContain("terminated after pull chunk 1");
        expect(probe.outputPreview).toBeUndefined();
        expect(probe.svgMarkup).toBeUndefined();
        expect(probe.summary).toContain("探针请求中断/网络异常（未完成验真）");
        expect(probe.checks).toEqual([
          expect.objectContaining({ label: "网络与流式读取", ok: false }),
        ]);
      }
      expect(result.summary).toContain("2/2 项探针请求异常/中断（未完成验真）");
      expect(result.summary).not.toContain("掺假");
      expect(result.summary).not.toContain("疑似降级");
    });

    it("R2 P0-2: HTTP 502 with newline-only ('\\n') or whitespace-only body falls back probe.error to non-empty 'HTTP 502' (0 eval calls)", async () => {
      const dataDir = makeProviderDataDir();
      for (const whitespaceBody of ["\n", "   \t\r\n  "]) {
        evaluateBlindProbeOutputSpy.mockClear();
        const fetchImpl = vi.fn(async () => new Response(whitespaceBody, {
          status: 502,
          headers: { "content-type": "text/plain" },
        })) as unknown as typeof fetch;

        const result = await verifyApiKeyProviderModels(
          dataDir,
          { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
          { fetchImpl },
        );

        expect(evaluateBlindProbeOutputSpy).toHaveBeenCalledTimes(0);
        expect(result.ok).toBe(false);
        expect(result.overallVerdict).toBe("fail");
        expect(result.probes).toHaveLength(2);
        for (const probe of result.probes) {
          expect(probe.error).toBe("HTTP 502");
          expect(probe.summary).toContain("上游请求失败 (HTTP 502，未完成验真): HTTP 502");
          expect(probe.checks).toEqual([
            expect.objectContaining({ label: "上游响应状态", ok: false }),
          ]);
        }
        expect(result.summary).toContain("2/2 项探针请求异常/中断（未完成验真）");
        expect(result.summary).not.toContain("掺假");
        expect(result.summary).not.toContain("疑似降级");
      }

      // Also verify whitespace-only thrown Error falls back to non-empty default error
      evaluateBlindProbeOutputSpy.mockClear();
      const whitespaceThrowFetch = vi.fn(async () => {
        throw new Error("   \n\t  ");
      }) as unknown as typeof fetch;
      const throwRes = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra", probeIds: ["cutoff_nobel_probe"] },
        { fetchImpl: whitespaceThrowFetch },
      );
      expect(evaluateBlindProbeOutputSpy).toHaveBeenCalledTimes(0);
      expect(throwRes.probes[0].error).toBe("探针请求异常");
      expect(throwRes.summary).toContain("1/1 项探针请求异常/中断（未完成验真）");
      expect(throwRes.summary).not.toContain("掺假");
    });
  });

  describe("3. /responses reasoning: { effort: 'low' }, HTTP 400 strip-and-retry once, and protocol fallback", () => {
    it("sends reasoning: { effort: 'low' } on /responses, strips it once on HTTP 400 parameter error, and omits it on probe 2 (3 requests total)", async () => {
      const dataDir = makeProviderDataDir();
      const recordedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];

      const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
        const body = parseJsonBody(init);
        recordedBodies.push({ url: String(url), body });

        if (recordedBodies.length === 1) {
          return new Response(
            JSON.stringify({ error: { message: "Unknown parameter: 'reasoning.effort'" } }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return makeResponsesSse(isSvgRequest(body) ? GENUINE_SVG_ANSWER : GENUINE_CUTOFF_ANSWER);
      }) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
        { fetchImpl },
      );

      expect(result.ok).toBe(true);
      expect(result.overallVerdict).toBe("pass");
      expect(result.protocolUsed).toBe("responses");
      expect(recordedBodies).toHaveLength(3);

      expect(recordedBodies[0].url).toBe("https://relay.example.com/v1/responses");
      expect(recordedBodies[0].body.reasoning).toEqual({ effort: "low" });

      expect(recordedBodies[1].url).toBe("https://relay.example.com/v1/responses");
      expect(recordedBodies[1].body).not.toHaveProperty("reasoning");

      expect(recordedBodies[2].url).toBe("https://relay.example.com/v1/responses");
      expect(recordedBodies[2].body).not.toHaveProperty("reasoning");
    });

    it("also strips reasoning and retries once on Chinese HTTP 400 unsupported-parameter message", async () => {
      const dataDir = makeProviderDataDir();
      const bodies: Array<Record<string, unknown>> = [];

      const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = parseJsonBody(init);
        bodies.push(body);
        if (bodies.length === 1) {
          return new Response(
            JSON.stringify({ error: "上游渠道不支持参数 reasoning" }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return makeResponsesSse(GENUINE_CUTOFF_ANSWER);
      }) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra", probeIds: ["cutoff_nobel_probe"] },
        { fetchImpl },
      );

      expect(result.ok).toBe(true);
      expect(bodies).toHaveLength(2);
      expect(bodies[0].reasoning).toEqual({ effort: "low" });
      expect(bodies[1]).not.toHaveProperty("reasoning");
    });

    it("does NOT blindly strip reasoning and retry when HTTP 400 is unrelated to reasoning/effort", async () => {
      const dataDir = makeProviderDataDir();
      const bodies: Array<Record<string, unknown>> = [];

      const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = parseJsonBody(init);
        bodies.push(body);
        if (bodies.length === 1) {
          return new Response(
            JSON.stringify({ error: { message: "invalid model: gpt-6.3-astra" } }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ error: { message: "context length exceeded" } }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
        { fetchImpl },
      );

      expect(bodies).toHaveLength(2);
      expect(bodies[0].reasoning).toEqual({ effort: "low" });
      expect(bodies[1].reasoning).toEqual({ effort: "low" });
      expect(result.ok).toBe(false);
      expect(result.overallVerdict).toBe("fail");
      expect(result.summary).toContain("2/2 项探针请求异常/中断（未完成验真）");
      expect(result.summary).not.toContain("掺假");
    });

    it("falls back from /responses to /chat/completions on HTTP 404/405 without sending reasoning on chat_completions", async () => {
      for (const fallbackStatus of [404, 405] as const) {
        const dataDir = makeProviderDataDir();
        const requests: Array<{ url: string; body: Record<string, unknown> }> = [];

        const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
          const urlStr = String(url);
          const body = parseJsonBody(init);
          requests.push({ url: urlStr, body });

          if (urlStr.endsWith("/responses")) {
            return new Response("Not Supported", { status: fallbackStatus });
          }
          return makeChatCompletionJson(isSvgRequest(body) ? GENUINE_SVG_ANSWER : GENUINE_CUTOFF_ANSWER);
        }) as unknown as typeof fetch;

        const result = await verifyApiKeyProviderModels(
          dataDir,
          { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
          { fetchImpl },
        );

        expect(result.ok).toBe(true);
        expect(result.overallVerdict).toBe("pass");
        expect(result.protocolUsed).toBe("chat_completions");
        expect(requests).toHaveLength(3);

        // First attempt hits /responses with reasoning: { effort: "low" }
        expect(requests[0].url).toBe("https://relay.example.com/v1/responses");
        expect(requests[0].body.reasoning).toEqual({ effort: "low" });

        // Fallback and second probe both use /chat/completions without reasoning
        expect(requests[1].url).toBe("https://relay.example.com/v1/chat/completions");
        expect(requests[1].body).not.toHaveProperty("reasoning");
        expect(requests[1].body.max_tokens).toBe(4096);

        expect(requests[2].url).toBe("https://relay.example.com/v1/chat/completions");
        expect(requests[2].body).not.toHaveProperty("reasoning");
        expect(requests[2].body.max_tokens).toBe(12288);
      }
    });

    it("P1-2: does NOT falsely strip reasoning on structured param=max_output_tokens or 'Invalid model: reasoning-lite' errors", async () => {
      const otherParamErr = JSON.stringify({
        error: {
          type: "invalid_request_error",
          param: "max_output_tokens",
          message: "max_output_tokens is too large for this reasoning model",
        },
      });
      const modelNameErr = JSON.stringify({
        error: {
          type: "invalid_request_error",
          message: "Invalid model: reasoning-lite",
        },
      });

      expect(isReasoningParamRejected(400, otherParamErr)).toBe(false);
      expect(isReasoningParamRejected(400, modelNameErr)).toBe(false);

      const dataDir = makeProviderDataDir();
      const bodies: Array<Record<string, unknown>> = [];
      const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = parseJsonBody(init);
        bodies.push(body);
        if (bodies.length === 1) {
          return new Response(otherParamErr, { status: 400, headers: { "content-type": "application/json" } });
        }
        return new Response(modelNameErr, { status: 400, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
        { fetchImpl },
      );

      // Exactly 2 requests (1 per probe, zero false strip-and-retry) and reasoning remains attached on probe 2
      expect(bodies).toHaveLength(2);
      expect(bodies[0].reasoning).toEqual({ effort: "low" });
      expect(bodies[1].reasoning).toEqual({ effort: "low" });
      expect(result.ok).toBe(false);
      expect(result.summary).toContain("2/2 项探针请求异常/中断（未完成验真）");
      expect(result.summary).not.toContain("掺假");
    });

    it("P1-2: strips reasoning and retries once on 'reasoning is not a valid field' and 'reasoning 字段不被允许', and stops after 1 retry when stripped request still returns 400", async () => {
      for (const rejectMsg of ["reasoning is not a valid field", "reasoning 字段不被允许"]) {
        expect(isReasoningParamRejected(400, rejectMsg)).toBe(true);

        const dataDir = makeProviderDataDir();
        const bodies: Array<Record<string, unknown>> = [];
        const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
          const body = parseJsonBody(init);
          bodies.push(body);
          if (bodies.length === 1) {
            return new Response(rejectMsg, { status: 400, headers: { "content-type": "text/plain" } });
          }
          return makeResponsesSse(GENUINE_CUTOFF_ANSWER);
        }) as unknown as typeof fetch;

        const okRes = await verifyApiKeyProviderModels(
          dataDir,
          { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra", probeIds: ["cutoff_nobel_probe"] },
          { fetchImpl },
        );
        expect(okRes.ok, rejectMsg).toBe(true);
        expect(bodies, rejectMsg).toHaveLength(2);
        expect(bodies[0].reasoning).toEqual({ effort: "low" });
        expect(bodies[1]).not.toHaveProperty("reasoning");
      }

      // Stripped retry still returning 400 must stop after 1 retry (2 requests total, no infinite loop)
      const dataDir = makeProviderDataDir();
      const retryBodies: Array<Record<string, unknown>> = [];
      const always400Fetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        retryBodies.push(parseJsonBody(init));
        return new Response("reasoning is not a valid field", {
          status: 400,
          headers: { "content-type": "text/plain" },
        });
      }) as unknown as typeof fetch;

      const failRes = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra", probeIds: ["cutoff_nobel_probe"] },
        { fetchImpl: always400Fetch },
      );
      expect(failRes.ok).toBe(false);
      expect(retryBodies).toHaveLength(2);
      expect(retryBodies[0].reasoning).toEqual({ effort: "low" });
      expect(retryBodies[1]).not.toHaveProperty("reasoning");
      expect(failRes.probes[0].summary).toContain("HTTP 400");
      expect(failRes.summary).toContain("未完成验真");
    });

    it("P1-3: reverse protocol switch (Chat 404 -> Responses reasoning 400 -> Responses stripped stream error) keeps probe 2 on /responses without falling back to known-404 chat_completions", async () => {
      const dataDir = makeProviderDataDir({ modelId: "custom-model-v1" });
      const requests: Array<{ url: string; body: Record<string, unknown> }> = [];

      const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
        const urlStr = String(url);
        const body = parseJsonBody(init);
        requests.push({ url: urlStr, body });

        if (requests.length === 1) {
          // Probe 1 starts on /chat/completions -> 404 triggers switch to /responses
          return new Response("Not Found", { status: 404 });
        }
        if (requests.length === 2) {
          // Probe 1 on /responses with reasoning -> 400 rejects reasoning
          return new Response(
            JSON.stringify({ error: { message: "reasoning is not a valid field" } }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        if (requests.length === 3) {
          // Probe 1 stripped retry on /responses -> stream read throws mid-body
          return makeRealChunkThenErrorResponse(
            `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "partial" })}\n\n`,
            new TypeError("terminated mid-stream"),
          );
        }
        // Probe 2 must stay on /responses (without reasoning) and succeed
        return makeResponsesSse(GENUINE_SVG_ANSWER);
      }) as unknown as typeof fetch;

      const result = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "custom-model-v1" },
        { fetchImpl },
      );

      expect(requests).toHaveLength(4);
      expect(requests[0].url).toBe("https://relay.example.com/v1/chat/completions");
      expect(requests[1].url).toBe("https://relay.example.com/v1/responses");
      expect(requests[1].body.reasoning).toEqual({ effort: "low" });
      expect(requests[2].url).toBe("https://relay.example.com/v1/responses");
      expect(requests[2].body).not.toHaveProperty("reasoning");
      expect(requests[3].url).toBe("https://relay.example.com/v1/responses");
      expect(requests[3].body).not.toHaveProperty("reasoning");

      expect(result.protocolUsed).toBe("responses");
      expect(result.ok).toBe(false);
      expect(result.probes[0].error).toContain("terminated mid-stream");
      expect(result.probes[1].verdict).toBe("pass");
      expect(result.summary).toContain("1/2 项探针请求异常/中断（未完成验真）");
      expect(result.summary).not.toContain("掺假");
    });

    it("R2 P1-2: strips reasoning and retries once for string error + sibling message, unsupported_reasoning_effort code, and 'The reasoning.effort parameter is not supported by this model'", async () => {
      const positiveCases = [
        {
          label: "string error + sibling message",
          body: JSON.stringify({ error: "invalid_request_error", message: "Unknown parameter: reasoning" }),
          contentType: "application/json",
        },
        {
          label: "unsupported_reasoning_effort error code",
          body: JSON.stringify({ error: { code: "unsupported_reasoning_effort", message: "unsupported value" } }),
          contentType: "application/json",
        },
        {
          label: "quoted reasoning.effort parameter not supported by model",
          body: "The 'reasoning.effort' parameter is not supported by this model",
          contentType: "text/plain",
        },
      ];

      for (const tc of positiveCases) {
        expect(isReasoningParamRejected(400, tc.body), tc.label).toBe(true);

        const dataDir = makeProviderDataDir();
        const recordedBodies: Array<Record<string, unknown>> = [];
        const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
          const parsed = parseJsonBody(init);
          recordedBodies.push(parsed);
          if (recordedBodies.length === 1) {
            return new Response(tc.body, {
              status: 400,
              headers: { "content-type": tc.contentType },
            });
          }
          return makeResponsesSse(isSvgRequest(parsed) ? GENUINE_SVG_ANSWER : GENUINE_CUTOFF_ANSWER);
        }) as unknown as typeof fetch;

        const result = await verifyApiKeyProviderModels(
          dataDir,
          { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
          { fetchImpl },
        );

        expect(result.ok, tc.label).toBe(true);
        expect(result.overallVerdict, tc.label).toBe("pass");
        expect(recordedBodies, tc.label).toHaveLength(3);
        expect(recordedBodies[0].reasoning, tc.label).toEqual({ effort: "low" });
        expect(recordedBodies[1], tc.label).not.toHaveProperty("reasoning");
        expect(recordedBodies[2], tc.label).not.toHaveProperty("reasoning");
      }
    });

    it("R2 P1-2: does NOT falsely strip reasoning on missing_required_parameter or FastAPI missing detail for reasoning.effort", async () => {
      const negativeCases = [
        {
          label: "OpenAI param=reasoning.effort + code=missing_required_parameter",
          body: JSON.stringify({
            error: {
              type: "invalid_request_error",
              param: "reasoning.effort",
              code: "missing_required_parameter",
              message: "Missing required parameter: 'reasoning.effort'",
            },
          }),
        },
        {
          label: "FastAPI detail loc=['body','reasoning','effort'] type='missing'",
          body: JSON.stringify({
            detail: [
              {
                loc: ["body", "reasoning", "effort"],
                type: "missing",
                msg: "Field required",
              },
            ],
          }),
        },
        {
          label: "FastAPI detail loc=['body','reasoning','effort'] type='missing' without msg",
          body: JSON.stringify({
            detail: [
              {
                loc: ["body", "reasoning", "effort"],
                type: "missing",
              },
            ],
          }),
        },
      ];

      for (const tc of negativeCases) {
        expect(isReasoningParamRejected(400, tc.body), tc.label).toBe(false);

        const dataDir = makeProviderDataDir();
        const recordedBodies: Array<Record<string, unknown>> = [];
        const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
          const parsed = parseJsonBody(init);
          recordedBodies.push(parsed);
          return new Response(tc.body, {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }) as unknown as typeof fetch;

        const result = await verifyApiKeyProviderModels(
          dataDir,
          { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra" },
          { fetchImpl },
        );

        expect(recordedBodies, tc.label).toHaveLength(2);
        expect(recordedBodies[0].reasoning, tc.label).toEqual({ effort: "low" });
        expect(recordedBodies[1].reasoning, tc.label).toEqual({ effort: "low" });
        expect(result.ok, tc.label).toBe(false);
        expect(result.summary, tc.label).toContain("2/2 项探针请求异常/中断（未完成验真）");
        expect(result.summary, tc.label).not.toContain("掺假");
      }
    });
  });

  describe("4. Relaxed probe maxOutputTokens & kernel/remote long-timeout alignment", () => {
    it("configures cutoff=4096 and svg=12288 in BUILTIN_MODEL_BLIND_PROBES and sends exact token caps over /responses and /chat/completions", async () => {
      const cutoffProbe = BUILTIN_MODEL_BLIND_PROBES.find((p) => p.id === "cutoff_nobel_probe");
      const svgProbe = BUILTIN_MODEL_BLIND_PROBES.find((p) => p.id === "svg_bicycle_animation_probe");
      expect(cutoffProbe).toBeDefined();
      expect(svgProbe).toBeDefined();
      expect(cutoffProbe!.maxOutputTokens).toBe(4096);
      expect(svgProbe!.maxOutputTokens).toBe(12288);
      expect(ModelBlindProbeDefinitionSchema.parse(cutoffProbe).maxOutputTokens).toBe(4096);
      expect(ModelBlindProbeDefinitionSchema.parse(svgProbe).maxOutputTokens).toBe(12288);

      const dataDir = makeProviderDataDir();

      // Verify /responses wire carries max_output_tokens = 4096 / 12288
      const responsesBodies: Array<Record<string, unknown>> = [];
      const responsesFetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = parseJsonBody(init);
        responsesBodies.push(body);
        return makeResponsesSse(isSvgRequest(body) ? GENUINE_SVG_ANSWER : GENUINE_CUTOFF_ANSWER);
      }) as unknown as typeof fetch;

      const respVerify = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra", protocol: "responses" },
        { fetchImpl: responsesFetch },
      );
      expect(respVerify.ok).toBe(true);
      expect(responsesBodies.map((b) => b.max_output_tokens)).toEqual([4096, 12288]);

      // Verify /chat/completions wire carries max_tokens = 4096 / 12288 without reasoning
      const chatBodies: Array<Record<string, unknown>> = [];
      const chatFetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = parseJsonBody(init);
        chatBodies.push(body);
        return makeChatCompletionJson(isSvgRequest(body) ? GENUINE_SVG_ANSWER : GENUINE_CUTOFF_ANSWER);
      }) as unknown as typeof fetch;

      const chatVerify = await verifyApiKeyProviderModels(
        dataDir,
        { providerId: "slow-thinking-relay", modelId: "gpt-6.3-astra", protocol: "chat_completions" },
        { fetchImpl: chatFetch },
      );
      expect(chatVerify.ok).toBe(true);
      expect(chatBodies.map((b) => b.max_tokens)).toEqual([4096, 12288]);
      expect(chatBodies.every((b) => !("reasoning" in b))).toBe(true);
    });

    it("P1-1a: resolves LONG_POLL_TIMEOUT_MS (660_000) in remoteClientTimeout for standard & hyphenless /verify paths and valid commandId / capability payloads", () => {
      expect(LONG_POLL_TIMEOUT_MS).toBe(660_000);
      expect(LONG_TIMEOUT_CAPABILITY_IDS.has("gateway_apikey_provider_verify")).toBe(true);

      const cases: Array<{ path: string; body?: string }> = [
        { path: "/api/api-key-providers/p1/verify" },
        { path: "/api/gateway/api-key-providers/p1/verify" },
        { path: "/api/apikey-providers/p1/verify" },
        { path: "/api/gateway/apikey-providers/p1/verify" },
        {
          path: "/api/capabilities/gateway_apikey_provider_verify/invoke",
          body: JSON.stringify({ input: { providerId: "p1" } }),
        },
        {
          path: "/api/commands/invoke",
          body: JSON.stringify({ commandId: "gateway_apikey_provider_verify", input: { providerId: "p1" } }),
        },
        {
          path: "/api/capabilities/invoke_capability/invoke",
          body: JSON.stringify({
            input: { id: "gateway_apikey_provider_verify", input: { providerId: "p1" } },
          }),
        },
        {
          path: "/api/capabilities/invoke_command/invoke",
          body: JSON.stringify({
            input: { commandId: "gateway_apikey_provider_verify", input: { providerId: "p1" } },
          }),
        },
      ];

      for (const tc of cases) {
        expect(resolveRequestTimeoutMs(tc.path, tc.body), tc.path).toBe(660_000);
        expect(isLongRunningRequest(tc.path, tc.body), tc.path).toBe(true);
      }
    });

    it("P1-1b: SynHubLocalBridge and McpHub call_tool('syn-local__gateway_apikey_provider_verify') use 660s native HTTP long timeout while normal tools stay at 60s", async () => {
      const server = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        if (req.method === "GET" && req.url === "/api/capabilities") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify([
              {
                id: "gateway_apikey_provider_verify",
                moduleId: "gateway",
                title: "模型验真",
                description: "盲测验真",
                inputSchema: { type: "object", properties: { providerId: { type: "string" } } },
                permission: "normal",
                mutating: false,
              },
              {
                id: "kb_search",
                moduleId: "memory",
                title: "知识库检索",
                description: "检索知识库",
                inputSchema: { type: "object", properties: { query: { type: "string" } } },
                permission: "normal",
                mutating: false,
              },
            ]),
          );
          return;
        }
        if (req.method === "POST" && req.url === "/api/capabilities/gateway_apikey_provider_verify/invoke") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ result: { ok: true, overallVerdict: "pass" } }));
          return;
        }
        if (req.method === "POST" && req.url === "/api/capabilities/kb_search/invoke") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ result: { hits: [] } }));
          return;
        }
        res.writeHead(404).end();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
      const kernelBaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      // 1) Direct SynHubLocalBridge: verify uses 660s native http.request (bypasses globalThis.fetch); kb_search stays 60s via globalThis.fetch
      const bridge = new SynHubLocalBridge({
        kernelBaseUrl,
        kernelAuthToken: "local-test-tok",
      });
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      const httpReqSpy = vi.spyOn(http, "request");
      const globalFetchSpy = vi.spyOn(globalThis, "fetch");

      const verifyOutcome = await bridge.invokeTool("gateway_apikey_provider_verify", { providerId: "p1" });
      expect(verifyOutcome).toEqual({ ok: true, value: { ok: true, overallVerdict: "pass" } });
      expect(timeoutSpy).toHaveBeenCalledWith(LONG_POLL_TIMEOUT_MS);
      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(httpReqSpy).toHaveBeenCalledTimes(1);
      expect(httpReqSpy.mock.calls[0][0]).toMatchObject({
        method: "POST",
        path: "/api/capabilities/gateway_apikey_provider_verify/invoke",
        timeout: LONG_POLL_TIMEOUT_MS,
      });

      timeoutSpy.mockClear();
      httpReqSpy.mockClear();
      globalFetchSpy.mockClear();

      const normalOutcome = await bridge.invokeTool("kb_search", { query: "syn" });
      expect(normalOutcome).toEqual({ ok: true, value: { hits: [] } });
      expect(timeoutSpy).toHaveBeenCalledWith(60_000);
      expect(globalFetchSpy).toHaveBeenCalledTimes(1);
      expect(httpReqSpy).not.toHaveBeenCalled();

      // 2) Full McpHub single-step call_tool("syn-local__gateway_apikey_provider_verify") path
      const hubRoot = fs.mkdtempSync(join(tmpdir(), "syn-v0325-hub-"));
      onTestFinished(() => fs.rmSync(hubRoot, { recursive: true, force: true }));
      const hub = new McpHub(join(hubRoot, "lenny"), 5000, 5000, 5000, undefined, {
        stateDir: join(hubRoot, "state"),
        dataDir: hubRoot,
        kernelBaseUrl,
        kernelAuthToken: "local-test-tok",
      });
      try {
        timeoutSpy.mockClear();
        httpReqSpy.mockClear();
        const rpcRes = await hub.rpcHub({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "call_tool",
            arguments: {
              name: "syn-local__gateway_apikey_provider_verify",
              arguments: { providerId: "p1" },
            },
          },
        });
        expect(JSON.parse(rpcRes.result.content[0].text)).toEqual({ ok: true, overallVerdict: "pass" });
        expect(timeoutSpy).toHaveBeenCalledWith(LONG_POLL_TIMEOUT_MS);
        expect(httpReqSpy).toHaveBeenCalledTimes(1);
        expect(httpReqSpy.mock.calls[0][0]).toMatchObject({
          path: "/api/capabilities/gateway_apikey_provider_verify/invoke",
          timeout: LONG_POLL_TIMEOUT_MS,
        });
      } finally {
        hub.close();
      }
    });

    it("executeApiKeyProviderVerify uses LONG_POLL_TIMEOUT_MS (660_000), bypasses globalThis.fetch via native http.request with timeout=660_000, and throws HTTP 502 (not 400/Zod) on truncated HTTP 200 JSON", async () => {
      const sampleVerifyPayload = {
        ok: true,
        providerId: "p1",
        modelId: "gpt-6.3-astra",
        protocolUsed: "responses" as const,
        overallVerdict: "pass" as const,
        totalLatencyMs: 1234,
        summary: "模型「gpt-6.3-astra」全部 2 项盲测探针通过（均分 100 分，耗时 1234ms）",
        probes: [
          {
            probeId: "cutoff_nobel_probe",
            title: "封闭知识截止期与诺贝尔奖探针",
            passed: true,
            score: 100,
            verdict: "pass" as const,
            summary: "知识边界与现代旗舰特征吻合（100 分）",
            checks: [{ label: "有效结构化作答", ok: true }],
            latencyMs: 500,
          },
        ],
      };

      // 4a) Injected fetchImpl path: confirm AbortSignal.timeout receives LONG_POLL_TIMEOUT_MS (660_000), not 90_000
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      let seenUrl = "";
      let seenInit: RequestInit | undefined;

      const injectedFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
        seenUrl = String(url);
        seenInit = init;
        return new Response(JSON.stringify(sampleVerifyPayload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const resViaMock = await executeApiKeyProviderVerify(
        {
          getGatewayBaseUrl: () => "http://127.0.0.1:3460",
          getGatewayToken: () => "gw-secret-token",
          fetchImpl: injectedFetch,
        },
        { providerId: "p1", modelId: "gpt-6.3-astra" },
        { caller: "desktop", headers: { "x-syn-desktop-ui": "1" }, viaCapability: false },
      );

      expect(timeoutSpy).toHaveBeenCalledWith(LONG_POLL_TIMEOUT_MS);
      expect(timeoutSpy).not.toHaveBeenCalledWith(90_000);
      expect(seenUrl).toBe("http://127.0.0.1:3460/api/api-key-providers/p1/verify");
      expect(seenInit?.method).toBe("POST");
      expect(seenInit?.signal).toBeInstanceOf(AbortSignal);
      expect(seenInit?.signal?.aborted).toBe(false);
      const headers = seenInit?.headers as Record<string, string>;
      expect(headers.authorization).toBe("Bearer gw-secret-token");
      expect(headers["x-syn-desktop-ui"]).toBe("1");
      expect(JSON.parse(String(seenInit?.body))).toEqual({ providerId: "p1", modelId: "gpt-6.3-astra" });
      expect(resViaMock.ok).toBe(true);
      expect(resViaMock.overallVerdict).toBe("pass");

      // 4b) Real local HTTP server path without fetchImpl -> proves native http.request is used with timeout=660_000 and globalThis.fetch is NOT called
      timeoutSpy.mockClear();
      const httpReqSpy = vi.spyOn(http, "request");
      const globalFetchSpy = vi.spyOn(globalThis, "fetch");
      let receivedPath = "";
      let receivedBody = "";
      let receivedDesktopHeader: string | string[] | undefined;
      let mode: "ok" | "truncated_200" | "stream_reset_200" = "ok";

      const server = http.createServer(async (req, res) => {
        receivedPath = req.url ?? "";
        receivedDesktopHeader = req.headers["x-syn-desktop-ui"];
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        receivedBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "content-type": "application/json" });
        if (mode === "truncated_200") {
          res.end('{"ok":true,"providerId":"p1"');
          return;
        }
        if (mode === "stream_reset_200") {
          res.flushHeaders();
          res.write('{"ok":true,"providerId":"p1"', () => {
            setTimeout(() => res.destroy(), 15);
          });
          return;
        }
        res.end(JSON.stringify(sampleVerifyPayload));
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
      const port = (server.address() as AddressInfo).port;

      const resViaNodeHttp = await executeApiKeyProviderVerify(
        {
          getGatewayBaseUrl: () => `http://127.0.0.1:${port}`,
          getGatewayToken: () => "gw-node-token",
        },
        { providerId: "p1", modelId: "gpt-6.3-astra" },
        { caller: "agent", viaCapability: true },
      );

      expect(timeoutSpy).toHaveBeenCalledWith(LONG_POLL_TIMEOUT_MS);
      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(httpReqSpy).toHaveBeenCalledTimes(1);
      expect(httpReqSpy.mock.calls[0][0]).toMatchObject({
        method: "POST",
        path: "/api/api-key-providers/p1/verify",
        timeout: LONG_POLL_TIMEOUT_MS,
      });
      expect(receivedPath).toBe("/api/api-key-providers/p1/verify");
      expect(receivedDesktopHeader).toBeUndefined();
      expect(JSON.parse(receivedBody)).toEqual({ providerId: "p1", modelId: "gpt-6.3-astra" });
      expect(resViaNodeHttp.ok).toBe(true);
      expect(resViaNodeHttp.modelId).toBe("gpt-6.3-astra");

      // 4c) Gateway HTTP 200 interrupted / truncated JSON throws HTTP 502 (never 400 validation error)
      for (const brokenMode of ["truncated_200", "stream_reset_200"] as const) {
        mode = brokenMode;
        await expect(
          executeApiKeyProviderVerify(
            {
              getGatewayBaseUrl: () => `http://127.0.0.1:${port}`,
              getGatewayToken: () => "gw-node-token",
            },
            { providerId: "p1", modelId: "gpt-6.3-astra" },
            { caller: "agent", viaCapability: true },
          ),
        ).rejects.toMatchObject({
          status: 502,
          message: expect.stringContaining("账号网关响应中断或返回非完整 JSON"),
        });
      }
    });
  });
});
