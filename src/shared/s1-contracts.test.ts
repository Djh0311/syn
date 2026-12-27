import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkSecrets,
  containsSyncCredential,
  isPresignedUrl,
  preserveTransportText,
  preserveTransportValue,
  redactSecrets,
  redactValue,
} from "./redaction";
import { isPublicMcpOAuthUrl } from "./urlPolicy";
import { decodePercentRuns, stripUserPath } from "./pathPrivacy";
import {
  ErrorEnvelope,
  STRUCTURED_ERROR_CODES,
  StructuredHttpError,
  classifyErrorCause,
  createDesktopProxyErrorEnvelope,
  resolveHttpStatusFromError,
  sanitizePublicErrorCode,
  toHttpErrorPayload,
} from "./errorEnvelope";
import {
  KNOWN_EFFORT_LEVELS,
  hasPrebakedEffortModelId,
  isDoubleEffortModelId,
  normalizeVendorName,
  parseModelIdentity,
  sanitizeDoubleEffortModelId,
  splitHyphenEffortSuffix,
  splitLegacyModelEffort,
  stripModelEffortSuffix,
  toBracketedEffortModelId,
} from "./modelIdentity";
import {
  estimateModelCostFromRate,
  isKnownZeroMultiplierAgyModel,
  isRecognizedAgyStepModel,
  lookupModelRate,
} from "./modelRules";
import { normalizeTaskExitStatus } from "./taskExitCode";
import {
  AGY_OAUTH_SCOPES,
  NATIVE_QUOTA_STALE_MS,
  PLUGIN_QUOTA_STALE_MS,
  getProviderFreshnessBudgetMs,
  isNonRotatingExternalClient,
  isQuotaTimestampStale,
  isSingleMachineResidentProvider,
} from "./providerProfiles";
import {
  BotRecord,
  CreateBotRequest,
  CreateThreadRequest,
  PROTOCOL_VERSION,
  QueueMessageRequest,
  SafeSettings,
  SafeSettingsPatch,
  SendBotMessageRequest,
  SendMessageRequest,
  ThreadRecord,
  UpdateBotRequest,
  UpdateThreadRequest,
  isKbDirectWriteProtectedDoc,
} from "./protocol";
import { readDesktopUpgradeState } from "./desktopUpgrade";
import { RemoteKernelClient } from "./remoteClient";

const tempDirs: string[] = [];
function makeTempDir(prefix = "syn-s1-shared-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("S1-0 L0 Contracts & Redaction Split", () => {
  it("F-001/F-005: preserves presigned URLs, --max-tokens, k8s-secret, ?token=, and 16-digit IDs while catching real keys", () => {
    const runwayUrl =
      "https://storage.runwayml.com/upload/video.mp4?Expires=1700000000&sig=9f86d081884c7d659a2feaa0c55ad015&token=eyJhbGciOiJIUzI1NiJ9.payload1234567890123456.sig";
    const s3Url =
      "https://runwayml.s3.amazonaws.com/uploads/video.mp4?X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261201%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Security-Token=FQoGZXIvYXdzEBYaDKfakeSessionTokenValue&X-Amz-Signature=0123456789abcdef";

    expect(isPresignedUrl(runwayUrl)).toBe(true);
    expect(isPresignedUrl(s3Url)).toBe(true);
    expect(preserveTransportText(runwayUrl)).toBe(runwayUrl);

    const transportPayload = {
      uploadUrl: runwayUrl,
      uploadToken: "up-tok-12345",
      nextPageToken: "page-2",
    };
    expect(preserveTransportValue(transportPayload)).toEqual(transportPayload);
    expect(redactValue(transportPayload)).toEqual(transportPayload);
    expect(redactSecrets(runwayUrl)).toBe(runwayUrl);
    expect(redactSecrets(s3Url)).toBe(s3Url);

    const benignSamples = [
      "claude --max-tokens=4096 --model opus",
      "kubectl get secret k8s-secret -n prod",
      "https://example.com/download?file=a.zip&token=publicShareToken123&sig=abc123",
      "task_id=1234567890123452",
      "订单号 4242-4242-4242-4242",
      runwayUrl,
      s3Url,
    ];
    for (const sample of benignSamples) {
      expect(checkSecrets(sample), sample).toEqual({ ok: true, matches: [] });
      expect(containsSyncCredential(sample), sample).toBe(false);
    }

    expect(redactSecrets("claude --max-tokens=4096 --model opus")).toBe(
      "claude --max-tokens=4096 --model opus",
    );
    expect(redactSecrets("kubectl get secret k8s-secret -n prod")).toBe(
      "kubectl get secret k8s-secret -n prod",
    );

    const highConfidenceSecrets = [
      "sk-proj-abcdefghijklmnopqrstuvwxyz012345",
      "ghp_abcdefghijklmnopqrstuvwxyz012345",
      "xoxb-1234567890-abcdefghij",
      "AKIAIOSFODNN7EXAMPLE",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwMTIzNDU2Nzg5MCJ9.signature123",
      "syn_cli_abcdefghijklmnopqrstuvwxyz",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----",
    ];
    for (const secret of highConfidenceSecrets) {
      expect(checkSecrets(secret).ok, secret).toBe(false);
      expect(containsSyncCredential(secret), secret).toBe(true);
      expect(redactSecrets(secret)).not.toContain(secret.slice(0, 20));
    }
  });

  it("F-006: allows standard OAuth URLs, preserves legitimate error codes, and does not truncate %25 filenames", () => {
    expect(
      isPublicMcpOAuthUrl(
        "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&response_type=code&redirect_uri=http://127.0.0.1:3425/cb&nonce=n1&login_hint=user@example.com&hd=example.com&prompt=consent&access_type=offline&resource=https://api.example.com/mcp",
      ),
    ).toBe(true);
    expect(isPublicMcpOAuthUrl("https://auth.example.com/authorize?client_secret=leaked")).toBe(false);

    expect(sanitizePublicErrorCode("missing-secret")).toBe("missing-secret");
    expect(sanitizePublicErrorCode("invalid_api_key")).toBe("invalid_api_key");
    expect(sanitizePublicErrorCode("cookie_expired")).toBe("cookie_expired");
    expect(sanitizePublicErrorCode("sk-proj-abcdefghijklmnopqrstuvwxyz012345")).toBe("redacted_code");

    expect(stripUserPath("Error in 100%2580_report.md")).toBe("Error in 100%2580_report.md");
    expect(stripUserPath("/home/alice/docs/100%2580_report.md")).toBe(
      "/home/<user>/docs/100%80_report.md",
    );
    expect(decodePercentRuns("100%2580_report.md")).toBe("100%80_report.md");
  });

  it("F-084/F-082/F-085/F-081: enforces single-source modelIdentity, modelRules, providerProfiles, SafeSettings, and error mapping", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(KNOWN_EFFORT_LEVELS).toHaveLength(11);
    expect(KNOWN_EFFORT_LEVELS).toContain("persistent");
    expect(splitLegacyModelEffort("claude-opus-4-6[high]")).toEqual({
      modelId: "claude-opus-4-6",
      effort: "high",
    });
    expect(splitHyphenEffortSuffix("qwen-max")).toBeNull();
    expect(splitHyphenEffortSuffix("gemini-ultra")).toBeNull();
    expect(splitHyphenEffortSuffix("gem-high")).toEqual({ baseId: "gem", effort: "high" });
    expect(parseModelIdentity("openai/gpt-5.4-fast")).toMatchObject({
      providerPrefix: "openai",
      baseModelId: "gpt-5.4",
      serviceTier: "fast",
    });
    expect(normalizeVendorName("cognition/swe-1")).toBe("Cognition");

    expect(isRecognizedAgyStepModel("deepseek-r1")).toBe(true);
    expect(isRecognizedAgyStepModel("qwen-max")).toBe(true);
    expect(isKnownZeroMultiplierAgyModel("gemini-4-hydrogen-preview")).toBe(true);
    expect(isKnownZeroMultiplierAgyModel("gemini-pro-orchestrator-neon")).toBe(true);
    expect(lookupModelRate("gemini-pro-orchestrator")).not.toBeNull();
    expect(lookupModelRate("o3-mini")).not.toBeNull();
    expect(lookupModelRate("swe-1.5")).not.toBeNull();
    expect(
      estimateModelCostFromRate(null, {
        uncachedInputTokens: 1000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 500,
      }),
    ).toEqual({
      estimatedUsd: null,
      cacheSavingsUsd: 0,
      pricingMissing: true,
    });

    // [旧预期：cursor 为 plugin(75m) → 新预期：Batch 3 切原生后 cursor 为 native(45m)，warp 保持 plugin(75m) → 依据：Delivery 4]
    expect(NATIVE_QUOTA_STALE_MS).toBe(45 * 60_000);
    expect(PLUGIN_QUOTA_STALE_MS).toBe(75 * 60_000);
    expect(getProviderFreshnessBudgetMs("agy")).toBe(45 * 60_000);
    expect(getProviderFreshnessBudgetMs("cursor")).toBe(45 * 60_000);
    expect(getProviderFreshnessBudgetMs("warp")).toBe(75 * 60_000);
    expect(AGY_OAUTH_SCOPES).toContain("https://www.googleapis.com/auth/cclog");
    expect(isNonRotatingExternalClient("cursor")).toBe(true);
    expect(isNonRotatingExternalClient("warp")).toBe(true);
    expect(isNonRotatingExternalClient("codex")).toBe(false);
    expect(isSingleMachineResidentProvider("cursor")).toBe(true);
    expect(isQuotaTimestampStale(new Date(1_000_000).toISOString(), "agy", 1_000_000 + 40 * 60_000)).toBe(false);
    expect(isQuotaTimestampStale(new Date(1_000_000).toISOString(), "agy", 1_000_000 + 46 * 60_000)).toBe(true);
    expect(isQuotaTimestampStale(new Date(1_000_000).toISOString(), "warp", 1_000_000 + 70 * 60_000)).toBe(false);
    expect(isQuotaTimestampStale(new Date(1_000_000).toISOString(), "warp", 1_000_000 + 76 * 60_000)).toBe(true);

    const unified = {
      defaultScheduleEntryId: "codex",
      defaultScheduleModelId: null,
      projectDefaultAgents: { p1: "codex" },
      spotlightShortcut: "Alt+Space",
      spotlightEnabled: true,
      audioChimes: false,
      preventSleepWhileWorking: true,
    };
    expect(SafeSettings.parse(unified)).toEqual(unified);
    expect(SafeSettingsPatch.parse(unified)).toEqual(unified);
    expect(() => SafeSettingsPatch.parse({ unknownExtraKey: true })).toThrow();

    expect(isKbDirectWriteProtectedDoc("体检.md")).toBe(true);
    expect(isKbDirectWriteProtectedDoc("想法台账.md")).toBe(true);
    expect(isKbDirectWriteProtectedDoc("我是谁.md")).toBe(false);

    const notFoundErr = new StructuredHttpError({
      message: "线程不存在",
      code: STRUCTURED_ERROR_CODES.THREAD_NOT_FOUND,
    });
    expect(resolveHttpStatusFromError(notFoundErr)).toBe(404);
    expect(resolveHttpStatusFromError({ code: STRUCTURED_ERROR_CODES.ROUTE_RETIRED })).toBe(410);
    expect(resolveHttpStatusFromError({ code: STRUCTURED_ERROR_CODES.GAVEL_REQUIRED })).toBe(428);
    expect(resolveHttpStatusFromError({ code: STRUCTURED_ERROR_CODES.GATEWAY_TIMEOUT })).toBe(504);
    expect(toHttpErrorPayload(notFoundErr)).toMatchObject({
      status: 404,
      body: { code: "THREAD_NOT_FOUND", status: 404 },
    });
  });

  it("F-019: readDesktopUpgradeState never renames corrupt desktop-state.json on read", () => {
    const dir = makeTempDir("syn-desktop-ro-");
    const upgradeDir = path.join(dir, "desktop-upgrade");
    fs.mkdirSync(upgradeDir, { recursive: true });
    const stateFile = path.join(upgradeDir, "desktop-state.json");
    fs.writeFileSync(stateFile, "{corrupt json");

    const view = readDesktopUpgradeState(dir);
    expect(view.backups).toEqual([]);
    expect(fs.existsSync(stateFile)).toBe(true);
    expect(fs.readdirSync(upgradeDir).some((n) => n.includes(".corrupt-"))).toBe(false);
  });

  it("F-075: RemoteKernelClient preserves structured codes and partial runtime configOptions on validation error", async () => {
    const client = new RemoteKernelClient("http://127.0.0.1:3420", {
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: "Unsupported effort",
            code: "missing-secret",
            runtime: {
              model: "gpt-5",
              cliVersion: "1.2.3",
              configOptions: [
                {
                  id: "reasoning_effort",
                  name: "思考强度",
                  category: "thought_level",
                  type: "select",
                  interactive: true,
                  currentValue: "medium",
                  options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }],
                },
              ],
              updatedAt: "not-an-iso-timestamp",
            },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        ),
    });

    await expect(client.health()).rejects.toMatchObject({
      status: 409,
      code: "missing-secret",
      runtimeValidationError: expect.stringContaining("updatedAt"),
      runtime: {
        model: "gpt-5",
        cliVersion: "1.2.3",
        configOptions: [expect.objectContaining({ id: "reasoning_effort", currentValue: "medium" })],
      },
    });
  });

  it("Known Issue #4 + single-source modelIdentity: strips hyphen/bracket effort without touching -ultra/-max", () => {
    for (const model of [
      "gemini-3.8-flash-high",
      "gemini-3-pro-high",
      "gemini-3-flash-low",
      "gemini-4-flash-high",
      "gemini-flash-high",
      "gemini-pro-orchestrator",
      "gemini-pro-orchestrator-neon-high",
      "gemini-3-ultra",
      "gemini-3-ultra-high",
      "gemini-4-hydrogen-high",
      "gemini-3.8-flash[high]",
      "google/gemini-3-pro-high",
      // Subscription-included AGY models (v026.stage1a-kernel.test.ts)
      "claude-opus-4-6",
      "claude-opus-5-5[high]",
      "gpt-5.4",
    ]) {
      expect(isKnownZeroMultiplierAgyModel(model), model).toBe(true);
    }

    for (const meteredOrUnknown of [
      "gemini-4-argon",
      "gemini-4-argon-high",
      "gemini-4-carbon",
      "gemini-4-carbon[high]",
      "gemini-9-mystery",
      "gemini-9-mystery-high",
      "qwen-max",
      "deepseek-r1",
    ]) {
      expect(isKnownZeroMultiplierAgyModel(meteredOrUnknown), meteredOrUnknown).toBe(false);
    }

    expect(stripModelEffortSuffix("gemini-3.8-flash-high")).toEqual({
      modelId: "gemini-3.8-flash",
      effort: "high",
      syntax: "hyphen",
    });
    expect(stripModelEffortSuffix("gemini-3-ultra")).toEqual({ modelId: "gemini-3-ultra" });
    expect(stripModelEffortSuffix("qwen-max")).toEqual({ modelId: "qwen-max" });
    expect(hasPrebakedEffortModelId("gemini-3.8-flash-high")).toBe(true);
    expect(hasPrebakedEffortModelId("gemini-3-ultra")).toBe(false);
    expect(hasPrebakedEffortModelId("qwen-max")).toBe(false);
    expect(isDoubleEffortModelId("gemini-4-neon-xhigh[xhigh]")).toBe(true);
    expect(isDoubleEffortModelId("claude-opus[high][high]")).toBe(true);
    expect(isDoubleEffortModelId("claude-fable-5-2[1m][high]")).toBe(false);
    expect(isDoubleEffortModelId("qwen-max[high]")).toBe(false);
    expect(sanitizeDoubleEffortModelId("gemini-4-neon-xhigh[xhigh][high]")).toBe("gemini-4-neon-xhigh");
    expect(sanitizeDoubleEffortModelId("claude-opus[high][high]")).toBe("claude-opus[high]");
    expect(toBracketedEffortModelId("gpt-5-high")).toBe("gpt-5[high]");
    expect(toBracketedEffortModelId("qwen-max")).toBe("qwen-max");
  });

  it("Protocol v1 orthogonal optional effort field is accepted across Thread, Message, and Bot schemas", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    const reqUuid = "11111111-1111-4111-8111-111111111111";
    const ts = "2026-12-07T00:00:00.000Z";

    expect(
      CreateThreadRequest.parse({
        projectId: "p1",
        entryId: "codex",
        modelId: "gpt-5.4",
        effort: "high",
        workflowIds: [],
      }).effort,
    ).toBe("high");
    expect(
      CreateThreadRequest.parse({
        projectId: "p1",
        entryId: "codex",
        effort: null,
        workflowIds: [],
      }).effort,
    ).toBeNull();
    expect(UpdateThreadRequest.parse({ modelId: "gpt-5.4", effort: "medium" }).effort).toBe("medium");
    expect(UpdateThreadRequest.parse({ effort: null }).effort).toBeNull();
    expect(
      SendMessageRequest.parse({
        requestId: reqUuid,
        text: "hello",
        workflowIds: [],
        effort: "xhigh",
      }).effort,
    ).toBe("xhigh");
    expect(
      QueueMessageRequest.parse({
        requestId: reqUuid,
        text: "queued",
        workflowIds: [],
        effort: null,
      }).effort,
    ).toBeNull();
    expect(
      CreateBotRequest.parse({
        name: "helper",
        mode: "persistent",
        entryId: "claude-cli",
        modelId: "opus",
        effort: "high",
      }).effort,
    ).toBe("high");
    expect(UpdateBotRequest.parse({ effort: null }).effort).toBeNull();
    expect(
      SendBotMessageRequest.parse({
        requestId: reqUuid,
        text: "ping",
        effort: "low",
      }).effort,
    ).toBe("low");
    expect(
      BotRecord.parse({
        botId: "b1",
        name: "helper",
        mode: "persistent",
        entryId: "claude-cli",
        effort: "high",
        maxNativeCompacts: 1,
        compactTriggerRatio: 0.8,
        postCompactRolloverRatio: 0.5,
        fallbackRolloverRatio: 0.7,
        recipeFile: "b1.md",
        nativeCompactCount: 0,
        status: "idle",
        createdAt: ts,
        updatedAt: ts,
      }).effort,
    ).toBe("high");
    expect(
      ThreadRecord.parse({
        threadId: "t1",
        projectId: "p1",
        entryId: "codex",
        title: "test",
        status: "idle",
        archived: false,
        lastActivityAt: ts,
        createdAt: ts,
        updatedAt: ts,
        effort: "medium",
      }).effort,
    ).toBe("medium");
  });

  it("F-083: normalizeTaskExitStatus evaluates benign launchd exit codes (0/15/-15) even when failed=true", () => {
    expect(normalizeTaskExitStatus({ kind: "launchd", exitCode: 15, failed: true })).toMatchObject({
      status: "idle",
      failed: false,
      exitCode: 15,
    });
    expect(normalizeTaskExitStatus({ kind: "launchd", exitCode: -15, failed: true })).toMatchObject({
      status: "idle",
      failed: false,
      exitCode: -15,
    });
    expect(normalizeTaskExitStatus({ kind: "launchd", exitCode: 0, failed: true })).toMatchObject({
      status: "ok",
      failed: false,
      exitCode: 0,
    });
    expect(
      normalizeTaskExitStatus({ source: "launchd", lastStatus: "PID - / LastExitStatus 15", failed: true }),
    ).toMatchObject({
      status: "idle",
      failed: false,
      exitCode: 15,
    });
    expect(normalizeTaskExitStatus({ kind: "launchd", exitCode: 78, failed: true })).toMatchObject({
      status: "failed",
      failed: true,
      exitCode: 78,
    });
    expect(
      normalizeTaskExitStatus({ kind: "launchd", exitCode: 15, lastStatus: "Error: crashed", failed: true }),
    ).toMatchObject({
      status: "failed",
      failed: true,
      exitCode: 15,
    });
    expect(normalizeTaskExitStatus({ source: "cron", lastExitCode: 15, failed: true })).toMatchObject({
      status: "failed",
      failed: true,
      exitCode: 15,
    });
  });

  it("F-076: ErrorEnvelope & RemoteKernelClient preserve desktop_proxy 504 timeout and 502 EHOSTUNREACH", async () => {
    const strict504 = createDesktopProxyErrorEnvelope({
      code: "gateway_timeout",
      status: 504,
      message: "请求内核超时，请稍后重试",
    });
    expect(() => ErrorEnvelope.parse(strict504)).not.toThrow();
    expect(strict504).toMatchObject({
      category: "timeout",
      source: "desktop_proxy",
      action: "retry",
      code: "gateway_timeout",
      status: 504,
      retryable: true,
    });

    const strict502 = createDesktopProxyErrorEnvelope({
      code: "EHOSTUNREACH",
      status: 502,
      message: "内核连接失败 (EHOSTUNREACH): connect EHOSTUNREACH",
    });
    expect(() => ErrorEnvelope.parse(strict502)).not.toThrow();
    expect(strict502).toMatchObject({
      category: "network",
      source: "desktop_proxy",
      action: "retry",
      code: "EHOSTUNREACH",
      status: 502,
      retryable: true,
    });

    expect(classifyErrorCause({ code: "gateway_timeout", status: 504, message: "timed out" })).toMatchObject({
      category: "timeout",
      source: "gateway",
      action: "retry",
    });
    expect(classifyErrorCause({ code: "upstream_unreachable", status: 502, message: "unreachable" })).toMatchObject({
      category: "network",
      source: "upstream",
      action: "retry",
    });

    // Legacy proxyTimeout.ts 504 payload (without callId/action, with retryable: true)
    const client504 = new RemoteKernelClient("http://127.0.0.1:3420", {
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: "请求内核超时，请稍后重试",
            code: "gateway_timeout",
            status: 504,
            errorEnvelope: {
              code: "gateway_timeout",
              status: 504,
              category: "timeout",
              retryable: true,
              source: "desktop_proxy",
              redactedText: "请求内核超时，请稍后重试",
            },
          }),
          { status: 504, headers: { "content-type": "application/json" } },
        ),
    });
    await expect(client504.health()).rejects.toMatchObject({
      status: 504,
      code: "gateway_timeout",
      errorEnvelope: {
        category: "timeout",
        source: "desktop_proxy",
        action: "retry",
        code: "gateway_timeout",
        status: 504,
      },
    });

    // Legacy proxyTimeout.ts 502 EHOSTUNREACH payload
    const client502 = new RemoteKernelClient("http://127.0.0.1:3420", {
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: "内核连接失败 (EHOSTUNREACH): connect EHOSTUNREACH 10.0.0.2:3420",
            code: "EHOSTUNREACH",
            status: 502,
            errorEnvelope: {
              code: "EHOSTUNREACH",
              status: 502,
              category: "network",
              retryable: true,
              source: "desktop_proxy",
              redactedText: "内核连接失败 (EHOSTUNREACH): connect EHOSTUNREACH 10.0.0.2:3420",
            },
          }),
          { status: 502, headers: { "content-type": "application/json" } },
        ),
    });
    await expect(client502.health()).rejects.toMatchObject({
      status: 502,
      code: "EHOSTUNREACH",
      errorEnvelope: {
        category: "network",
        source: "desktop_proxy",
        action: "retry",
        code: "EHOSTUNREACH",
        status: 502,
      },
    });
  });
});
