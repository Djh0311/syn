import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { readLocalCallerToken } from "../infra/localCallerToken";
import { BROWSER_ACT_HTTP_TIMEOUT_MS } from "../shared/remoteClientTimeout";
import {
  BrowserActRequestSchema,
  BrowserActionStepSchema,
  BrowserInspectRequestSchema,
  type BrowserActionStep,
  type BrowserActResult,
  type BrowserInspectResult,
} from "../shared/contracts/browser";

export interface BrowserCliOptions {
  baseUrl?: string;
  dataDir?: string;
  token?: string;
  fetchImpl?: typeof fetch;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  json?: boolean;
}

const USAGE = [
  "Usage:",
  "  syn browser inspect [--space ID] [--diff] [--since SNAPSHOT_ID] [--screenshot] [--max-elements N] [--client ID] [--json]",
  "  syn browser act [--space ID] [--steps-json JSON | --url URL | --click TARGET | --type TEXT [--ref @N|--selector SEL]] [--idempotency-key KEY] [--diff] [--client ID] [--json]",
].join("\n");

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function resolveTarget(
  opts: BrowserCliOptions,
  kernelUrlOverride?: string,
  tokenFlagOverride?: string,
): { baseUrl: string; token?: string } {
  const dataDir = opts.dataDir ?? process.env.SYN_V2_DATA_DIR ?? join(homedir(), ".syn-v2");
  const baseUrl = (
    kernelUrlOverride ??
    opts.baseUrl ??
    process.env.SYN_V2_URL ??
    `http://127.0.0.1:${process.env.SYN_V2_PORT || 18940}`
  ).replace(/\/+$/, "");
  const isLoopback = isLoopbackUrl(baseUrl);
  // Never send local env/file token to a non-loopback target unless explicitly provided via --token / opts.token (B10).
  let token = tokenFlagOverride?.trim() || opts.token?.trim() || undefined;
  if (!token && isLoopback) {
    token = process.env.SYN_V2_AUTH_TOKEN?.trim() || undefined;
  }
  if (!token && isLoopback) {
    try {
      token = readLocalCallerToken(dataDir, "cli") ?? undefined;
    } catch {
      token = undefined;
    }
  }
  return { baseUrl, token };
}

async function invokeBrowserCapability<T>(
  capabilityId: "browser_inspect" | "browser_act",
  input: Record<string, unknown>,
  opts: BrowserCliOptions,
  kernelUrlOverride?: string,
  idempotencyKey?: string,
  tokenFlagOverride?: string,
): Promise<T> {
  const { baseUrl, token } = resolveTarget(opts, kernelUrlOverride, tokenFlagOverride);
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;

  const res = await fetchFn(`${baseUrl}/api/capabilities/${encodeURIComponent(capabilityId)}/invoke`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      input,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }),
    signal: AbortSignal.timeout(BROWSER_ACT_HTTP_TIMEOUT_MS),
  });

  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }

  if (!res.ok) {
    const row = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
    const msg =
      (typeof row.error === "string" && row.error) ||
      (typeof row.message === "string" && row.message) ||
      `Kernel HTTP ${res.status}`;
    throw new Error(msg);
  }

  const envelope = (parsed && typeof parsed === "object" ? parsed : {}) as { result?: T };
  return (envelope.result !== undefined ? envelope.result : parsed) as T;
}

function buildStepsFromFlags(values: {
  "steps-json"?: string;
  url?: string;
  click?: string;
  type?: string;
  ref?: string;
  selector?: string;
  "press-enter"?: boolean;
  press?: string;
  back?: boolean;
  forward?: boolean;
  reload?: boolean;
}): BrowserActionStep[] {
  const steps: BrowserActionStep[] = [];
  if (values["steps-json"]) {
    const raw = JSON.parse(values["steps-json"]);
    const arr = Array.isArray(raw) ? raw : [raw];
    steps.push(...BrowserActionStepSchema.array().parse(arr));
  }
  if (values.url) steps.push({ type: "navigate", url: values.url });
  if (values.click) {
    const target = values.click;
    steps.push(
      target.startsWith("@")
        ? { type: "click", ref: target }
        : { type: "click", selector: target },
    );
  }
  if (values.type !== undefined) {
    steps.push({
      type: "type",
      ...(values.ref ? { ref: values.ref } : {}),
      ...(values.selector ? { selector: values.selector } : {}),
      text: values.type,
      ...(values["press-enter"] ? { pressEnter: true } : {}),
    });
  }
  if (values.press) steps.push({ type: "press", key: values.press });
  if (values.back) steps.push({ type: "back" });
  if (values.forward) steps.push({ type: "forward" });
  if (values.reload) steps.push({ type: "reload" });
  return steps;
}

function formatInspectSummary(res: BrowserInspectResult): string {
  const lines = [
    `[${res.spaceId}] ${res.title || "(untitled)"} — ${res.url}`,
    `mode=${res.controlMode} snapshot=${res.snapshotId} isDiff=${res.isDiff} elements=${res.elements.length}`,
  ];
  if (res.humanRequired) {
    lines.push(`HUMAN_REQUIRED (${res.humanRequired.reason}): ${res.humanRequired.detail}`);
  }
  for (const el of res.elements.slice(0, 20)) {
    lines.push(`  ${el.ref} <${el.tag}> (${el.role}) ${el.name}`);
  }
  return lines.join("\n");
}

function formatActSummary(res: BrowserActResult): string {
  const lines = [
    `[${res.spaceId}] ok=${res.ok} receipt=${res.actionReceiptId}${res.deduplicated ? " (deduplicated)" : ""} url=${res.url}`,
  ];
  if (res.humanRequired) {
    lines.push(`HUMAN_REQUIRED (${res.humanRequired.reason}): ${res.humanRequired.detail}`);
  }
  if (res.error) lines.push(`ERROR: ${res.error}`);
  return lines.join("\n");
}

/**
 * L4 CLI entry point for `syn browser inspect|act`, invoking kernel capabilities
 * strictly over HTTP `/api/capabilities/:id/invoke` without importing L3 kernel modules.
 */
export async function runBrowserCli(argv: string[], opts: BrowserCliOptions = {}): Promise<number> {
  const stdout = opts.stdout ?? ((line: string) => console.log(line));
  const stderr = opts.stderr ?? ((line: string) => console.error(line));

  const sub = argv[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    stdout(USAGE);
    return 0;
  }

  const rest = argv.slice(1);

  try {
    if (sub === "inspect") {
      const { values } = parseArgs({
        args: rest,
        strict: true,
        allowPositionals: false,
        options: {
          space: { type: "string" },
          diff: { type: "boolean" },
          since: { type: "string" },
          screenshot: { type: "boolean" },
          "max-elements": { type: "string" },
          client: { type: "string" },
          "target-client-id": { type: "string" },
          "kernel-url": { type: "string" },
          token: { type: "string" },
          json: { type: "boolean" },
        },
      });
      const maxElements = values["max-elements"] ? Number(values["max-elements"]) : undefined;
      if (maxElements !== undefined && (!Number.isInteger(maxElements) || maxElements <= 0)) {
        throw new Error("--max-elements 必须是正整数");
      }
      const req = BrowserInspectRequestSchema.parse({
        ...(values.space ? { spaceId: values.space } : {}),
        mode: values.diff ? "diff" : "full",
        ...(values.since ? { sinceSnapshotId: values.since } : {}),
        ...(values.screenshot ? { includeScreenshot: true } : {}),
        ...(maxElements !== undefined ? { maxElements } : {}),
        ...(values.client || values["target-client-id"]
          ? { targetClientId: values.client ?? values["target-client-id"] }
          : {}),
      });
      const result = await invokeBrowserCapability<BrowserInspectResult>(
        "browser_inspect",
        req,
        opts,
        values["kernel-url"],
        undefined,
        values.token,
      );
      if (values.json || opts.json) stdout(JSON.stringify(result, null, 2));
      else stdout(formatInspectSummary(result));
      return 0;
    }

    if (sub === "act") {
      const { values } = parseArgs({
        args: rest,
        strict: true,
        allowPositionals: false,
        options: {
          space: { type: "string" },
          "steps-json": { type: "string" },
          url: { type: "string" },
          click: { type: "string" },
          type: { type: "string" },
          ref: { type: "string" },
          selector: { type: "string" },
          "press-enter": { type: "boolean" },
          press: { type: "string" },
          back: { type: "boolean" },
          forward: { type: "boolean" },
          reload: { type: "boolean" },
          "idempotency-key": { type: "string" },
          diff: { type: "boolean" },
          "return-diff": { type: "boolean" },
          client: { type: "string" },
          "target-client-id": { type: "string" },
          "kernel-url": { type: "string" },
          token: { type: "string" },
          json: { type: "boolean" },
        },
      });

      const steps = buildStepsFromFlags(values);
      if (!steps.length) {
        throw new Error("act 需要至少一个操作步骤（--steps-json / --url / --click / --type 等）");
      }
      const req = BrowserActRequestSchema.parse({
        ...(values.space ? { spaceId: values.space } : {}),
        steps,
        ...(values["idempotency-key"] ? { idempotencyKey: values["idempotency-key"] } : {}),
        ...(values.diff || values["return-diff"] ? { returnDiff: true } : {}),
        ...(values.client || values["target-client-id"]
          ? { targetClientId: values.client ?? values["target-client-id"] }
          : {}),
      });
      const result = await invokeBrowserCapability<BrowserActResult>(
        "browser_act",
        req,
        opts,
        values["kernel-url"],
        values["idempotency-key"],
        values.token,
      );
      if (values.json || opts.json) stdout(JSON.stringify(result, null, 2));
      else stdout(formatActSummary(result));
      return 0;
    }

    stderr(`未知子命令: ${sub}\n${USAGE}`);
    return 1;
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
