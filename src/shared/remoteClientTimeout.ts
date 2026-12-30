export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const EXTENDED_REQUEST_TIMEOUT_MS = 200_000;
export const LONG_POLL_TIMEOUT_MS = 660_000;
export const BROWSER_ACT_HTTP_TIMEOUT_MS = 120_000;
export const BROWSER_ACT_RELAY_TIMEOUT_MS = 115_000;
export const BROWSER_ACT_TASK_TIMEOUT_MS = 105_000;

const LONG_TIMEOUT_EXACT_PATHS = new Set([
  "/api/threads/wait",
  "/api/ops/backup-run",
  "/api/ops/scan",
  "/api/ops/g4-call",
  "/api/ops/cloud-tasks/dispatch",
  "/api/ops/cloud-tasks/finish",
  "/api/ops/dev-state",
  "/api/ops/dev-state/clean",
  "/api/gateway/plugins/collect",
  "/api/mcp/connections/probe",
  "/api/mcp/gateway/probe-all",
  "/api/gateway/mcp/probe-all",
  "/api/mcp/probe-all",
]);

const LONG_TIMEOUT_PATH_PATTERNS = [
  /^\/api\/rooms\/[^/]+\/(?:blind|judge|mention)$/,
  /^\/api\/threads\/[^/]+\/(?:compact|handoff)$/,
  /^\/api\/memory\/distill\/thread\/[^/]+$/,
  /^\/api\/tools\/[^/]+\/run$/,
  /^\/api\/projects\/[^/]+\/harness-verify\/run$/,
  /^\/api\/upgrade(?:\/.*)?$/,
  /^\/api\/mcp\/gateway\/[^/]+\/probe$/,
  /^\/api\/gateway\/mcp\/services\/[^/]+\/probe$/,
  /^\/api\/mcp\/services\/[^/]+\/probe$/,
  /^\/api\/(?:gateway\/)?api-?key-providers\/[^/]+\/verify$/,
];

export const LONG_TIMEOUT_CAPABILITY_IDS = new Set([
  "wait_threads",
  "fleet_upgrade_check_feed",
  "fleet_upgrade_plan",
  "fleet_upgrade_execute",
  "upgrade_apply",
  "upgrade_rollback",
  "desktop_upgrade_apply",
  "desktop_upgrade_rollback",
  "agent_updates_check",
  "agent_updates_upgrade",
  "gateway_apikey_provider_verify",
  "g4_call",
  "cloud_task_dispatch",
  "cloud_task_finish",
  "ops_scan_run",
  "ops_dev_state",
  "ops_dev_state_clean",
  "ops_backup_run",
  "run_tool",
  "compact_thread",
  "handoff_thread",
  "distill_thread",
  "probe_mcp_connection",
  "gateway_mcp_probe",
  "gateway_mcp_service_probe",
  "gateway_mcp_probe_all",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseJsonBody(body: BodyInit | null | undefined): Record<string, unknown> | undefined {
  if (typeof body !== "string" || !body.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function extractInvokedIds(pathname: string, body: BodyInit | null | undefined): string[] {
  const ids: string[] = [];
  const capMatch = /^\/api\/capabilities\/([^/]+)\/invoke$/.exec(pathname);
  let currentId: string | undefined;
  if (capMatch) {
    try {
      currentId = decodeURIComponent(capMatch[1]);
    } catch {
      currentId = capMatch[1];
    }
    ids.push(currentId);
  }
  const isCommandInvoke = pathname === "/api/commands/invoke";
  if (!capMatch && !isCommandInvoke) return ids;

  const parsed = parseJsonBody(body);
  if (!parsed) return ids;

  const topId = nonEmptyString(parsed.id) ?? nonEmptyString(parsed.commandId);
  if (topId) ids.push(topId);

  let cursorId = currentId ?? topId;
  let cursorObj: Record<string, unknown> | undefined = parsed;
  for (let depth = 0; depth < 8 && cursorObj; depth++) {
    const inner: Record<string, unknown> | undefined = isRecord(cursorObj.input) ? cursorObj.input : undefined;
    const innerId = inner ? (nonEmptyString(inner.id) ?? nonEmptyString(inner.commandId)) : undefined;
    const isWrapper =
      isCommandInvoke ||
      cursorId === "invoke_capability" ||
      cursorId === "invoke_command" ||
      topId === "invoke_capability" ||
      topId === "invoke_command";
    if (!isWrapper) break;
    if (innerId) ids.push(innerId);
    if (depth === 0 && topId && topId !== "invoke_capability" && topId !== "invoke_command") {
      cursorId = topId;
      cursorObj = inner ?? cursorObj;
      continue;
    }
    if (!innerId || !inner) break;
    cursorId = innerId;
    cursorObj = inner;
  }
  return ids;
}

const GAVEL_CONFIRM_PATH_RE = /^\/api\/gavel\/[^/]+\/confirm$/;

function timeoutFloorMs(pathname: string, body?: BodyInit | null): number | undefined {
  if (LONG_TIMEOUT_EXACT_PATHS.has(pathname) || LONG_TIMEOUT_PATH_PATTERNS.some((re) => re.test(pathname))) {
    return LONG_POLL_TIMEOUT_MS;
  }
  if (GAVEL_CONFIRM_PATH_RE.test(pathname) && parseJsonBody(body)?.autoExecute !== false) {
    return LONG_POLL_TIMEOUT_MS;
  }
  const ids = extractInvokedIds(pathname, body);
  if (ids.some((id) => LONG_TIMEOUT_CAPABILITY_IDS.has(id))) return LONG_POLL_TIMEOUT_MS;
  if (/^\/api\/(?:threads\/[^/]+\/retry-load|entries\/[^/]+\/probe)$/.test(pathname)) {
    return EXTENDED_REQUEST_TIMEOUT_MS;
  }
  // The desktop already allows two minutes for an account refresh, including queue time.
  if (pathname === "/api/gateway/quotas/refresh" || ids.includes("gateway_quota_refresh")) return 120_000;
  if (ids.includes("browser_act")) return BROWSER_ACT_HTTP_TIMEOUT_MS;
}

export function isLongRunningRequest(pathname: string, body?: BodyInit | null): boolean {
  return timeoutFloorMs(pathname, body) === LONG_POLL_TIMEOUT_MS;
}

export function resolveRequestTimeoutMs(
  pathname: string,
  body: BodyInit | null | undefined,
  defaultTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): number {
  const floor = timeoutFloorMs(pathname, body);
  return floor === undefined ? defaultTimeoutMs : Math.max(defaultTimeoutMs, floor);
}
