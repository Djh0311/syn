#!/usr/bin/env node
import fs from "node:fs";
import { runIncrementalBackup, getBackupStatus, restoreBackup } from "../kernel/backup";
import { getAppVersion } from "../shared/serviceUnit";
import { DEFAULT_PROBE_TIMEOUT_MS, normalizeProbeTimeoutMs, detectVersionMismatch,readUpgradeState, listInstalledVersions, stageVersion, probeVersion } from "../shared/selfUpgrade";
import { detectDesktopFileLocks, readDesktopUpgradeState } from "../shared/desktopUpgrade";
import { readRenewalOwnershipStatus, setAccountRenewalOwner, setDefaultRenewalOwner, RenewalOwner } from "../shared/renewalOwnership";
import { containsSyncCredential, createRedactionExit, isSensitiveKey } from "../shared/redaction";

const cliRedactionExit = createRedactionExit("mcp-cli");
import { GatewaySyncBundle } from "../shared/gatewayVaultProtocol";
import path from "node:path";
import os from "node:os";
import { applyMigrationsOrdered, detectAllMigrations, reconcileInterruptedMigrations, restoreMigrationsReverse, type MigrationId } from "../adapters/external-bridges/lennyMigrationBridge";
import { assertMachineWritable, assertNotClaudeTeamSource, guardAccount } from "../infra/gateway/redlineGate";
import { isGatewayReadOnly, defaultDataDir, loadGatewayRuntimeSettings as loadRuntimeSettings } from "../infra/gateway/runtimeSettings";
import { checkMarkdownDirectory } from "../kernel/memory/renewals";
import { migrateLegacyDistillFiles } from "../kernel/memory/legacyDistillMigration";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { z } from "zod";
import { runOfflineDoctor } from "../kernel/doctor";
import { DoctorReport, gatewayControlCapabilities } from "../shared/protocol";
import { RemoteHttpError } from "../shared/remoteClient";
import { readLocalCallerToken } from "../infra/localCallerToken";
import { invoke, resolveDoctorTarget, stampMessageInvocationInput, capabilityTools as tools, gatewayControlTools } from "./workbench";
import { runManusCli } from "./manusCli";
import { runBrowserCli } from "./browserCli";

const CURRENT_DB_SCHEMA_VERSION = 1;

function isReadOnlyMachine(dir: string = defaultDataDir()): boolean {
  if (process.env.SYN_V2_READONLY_MACHINE === "1") return true;
  if (isGatewayReadOnly(dir)) return true;
  try {
    const identity = JSON.parse(fs.readFileSync(path.join(path.resolve(dir), "machine.json"), "utf8"));
    return identity?.readOnlyMode === true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

function validateSyncBundle(input: unknown) {
  function checkNode(value: unknown): void {
    if (typeof value === "string" && containsSyncCredential(value)) {
      throw Error("Sensitive sync data");
    }
    if (Array.isArray(value)) value.forEach(checkNode);
    else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (child === undefined) continue;
        if (isSensitiveKey(key) || /^(?:headers|env|access|refresh|key|renewal[-_]?ownership)$/i.test(key)) {
          if (key !== "key" || typeof child !== "string") throw Error("Sensitive sync data");
        }
        if (key === "provider" || key === "source") {
          assertNotClaudeTeamSource({ provider: child });
        }
        checkNode(key);
        checkNode(child);
      }
    }
  }
  checkNode(input);
  const b = GatewaySyncBundle.parse(input);
  if (b.schemaVersion === 2) {
    for (const part of [b.selectorOverrides.order, b.selectorOverrides.excluded]) {
      for (const [provider, ids] of Object.entries(part)) {
        guardAccount(provider);
        for (const id of ids) guardAccount(provider, id);
      }
    }
    b.accountRoster.forEach((a) => guardAccount(a.provider, a.accountId, a));
  }
  return b;
}

async function detectActiveKernelTarget(dataDir: string, explicitUrl?: string) {
  const remoteUrl = explicitUrl ?? process.env.SYN_V2_URL;
  if (remoteUrl) {
    const resolved = await resolveDoctorTarget({ url: remoteUrl, dataDir }, undefined, "cli");
    return {
      url: resolved.url,
      token: process.env.SYN_V2_AUTH_TOKEN ?? readLocalCallerToken(dataDir, "cli") ?? undefined,
    };
  }
  if (!fs.existsSync(path.join(dataDir, "auth.json"))) return null;
  const lockFile = path.join(dataDir, "kernel.lock");
  if (!fs.existsSync(lockFile)) return null;
  let lockPid: number | undefined;
  try {
    const owner = JSON.parse(fs.readFileSync(lockFile, "utf8")) as { pid?: unknown };
    if (typeof owner?.pid === "number" && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
      lockPid = owner.pid;
    }
  } catch {
    return null;
  }
  if (!lockPid) return null;
  const localOrigin = `http://127.0.0.1:${process.env.SYN_V2_PORT || 18940}`;
  try {
    const probe = await fetch(`${localOrigin}/api/health`, {
      redirect: "error",
      signal: AbortSignal.timeout(400),
    });
    if (!probe.ok) return null;
    const health = (await probe.json().catch(() => null)) as { pid?: unknown; machine?: { machineId?: unknown } } | null;
    if (typeof health?.pid === "number" && health.pid !== lockPid) return null;
    try {
      const machineRaw = JSON.parse(fs.readFileSync(path.join(dataDir, "machine.json"), "utf8")) as { machineId?: unknown };
      if (
        typeof machineRaw?.machineId === "string" &&
        typeof health?.machine?.machineId === "string" &&
        machineRaw.machineId !== health.machine.machineId
      ) {
        return null;
      }
    } catch {
      /* machine.json optional */
    }
    const resolved = await resolveDoctorTarget({ dataDir }, undefined, "cli");
    return {
      url: resolved.url,
      token: process.env.SYN_V2_AUTH_TOKEN ?? readLocalCallerToken(dataDir, "cli") ?? undefined,
    };
  } catch {
    return null;
  }
}

const commands: Record<string, Record<string, string>> = {
  ops:{"devices":"ops_devices","device":"ops_device_detail","scan":"ops_scan_run","kb-summary":"ops_kb_summary_write","certs":"ops_certs_check","certs-sync":"ops_certs_sync","monitors":"ops_monitors","alerts":"ops_alerts","alerts-dispatch":"ops_alerts_dispatch","config":"ops_config_get","config-update":"ops_config_update","schedules":"ops_schedules","backup-card":"ops_backup_card","logs":"ops_service_logs","backup-run":"ops_backup_run","service-action":"ops_service_action","g4-call":"g4_call","clip-hub":"clip_hub_query","intel-radar":"intel_radar_query"},
  capabilities:{list:"list_capabilities",catalog:"list_capability_catalog"}, cap:{invoke:"invoke_capability"},
  gavel:{list:"list_gavel_tickets",reject:"reject_gavel_ticket"},
  audit:{list:"list_audit_log",undo:"undo_action"},trash:{list:"list_trash",restore:"restore_trash_item"},
  tokens:{list:"list_tokens",issue:"issue_token",revoke:"revoke_token"},
  memory: { materials:"list_distill_materials", digest: "get_distill_digest", "resolve-distill": "resolve_distill_item", "morning-report":"get_morning_report","morning-undo":"undo_morning_change","morning-decide":"decide_morning_item",context: "get_startup_context", distill: "distill_thread" },
  kb: { search: "kb_search", read: "kb_read", write: "kb_write" },
  modules:{list:"list_modules",recover:"recover_module"}, jobs:{list:"list_jobs",retry:"retry_job",cancel:"cancel_job"},
  settings:{get:"get_settings",update:"update_settings"},
  mcp:{list:"list_mcp_connections",create:"create_mcp_connection",update:"update_mcp_connection",delete:"delete_mcp_connection",probe:"probe_mcp_connection"},
  notifications:{replay:"replay_notifications",ack:"ack_notifications",dispatch:"dispatch_notification"},
  workflows: {create:"create_workflow",update:"update_workflow",delete:"delete_workflow", list: "workflows_list" },
  renewals: {create:"create_renewal",update:"update_renewal",delete:"delete_renewal","mark-renewed":"mark_renewal_renewed", reconcile: "reconcile_gateway_renewals", list: "renewals_list" },
  overview: { list: "list_overview_items", refresh: "refresh_overview" },
  gateway: { order:"gateway_account_set_order","alias":"gateway_account_alias","preferred":"gateway_account_set_preferred","lock":"gateway_account_lock","pool":"gateway_account_pool_toggle","delete":"gateway_account_delete","login":"gateway_account_login","import":"gateway_account_import","reset-quota":"gateway_account_reset_quota","refresh":"gateway_quota_refresh","accounts":"gateway_accounts_list","live-feed":"gateway_live_feed","login-status":"gateway_login_status","login-cancel":"gateway_login_cancel",status: "gateway_status", quotas: "gateway_quotas", routing: "gateway_routing", "realtime-state": "gateway_realtime_state" }, usage: { ledger:"usage_ledger","agy-metering":"usage_agy_metering","": "usage_summary" },
  nodes: { list: "list_nodes" }, entries: { list: "list_entries" },
  remote: { tools: "query_remote_tools", invoke: "invoke_remote_tool" },
  worktree: {cleanup:"thread_worktree_cleanup",get:"get_thread_worktree",merge:"merge_thread_worktree",abort:"abort_thread_worktree_merge",discard:"discard_thread_worktree"},
  projects: { "git-info":"get_project_git_info", list: "list_projects", get: "get_project", create: "create_project" },
  threads: {"cancel-auto-resume":"cancel_auto_resume",fork:"fork_thread",handoff:"handoff_thread", list: "list_threads", read: "read_thread", create: "create_thread", send: "send_message", queue: "queue_message",
    wait: "wait_threads", cancel: "cancel_thread", archive: "update_thread", rename: "update_thread" },
  terminals: { list: "list_terminals", read: "read_terminal" },
  schedules: { list: "list_schedules", create: "create_schedule", enable: "update_schedule", disable: "update_schedule", run: "run_schedule", delete: "delete_schedule" },
  tools: { list: "list_tools", create: "create_tool", start: "start_tool", stop: "stop_tool", run: "run_tool", logs: "read_tool_logs", delete: "delete_tool" },
  bots: {create:"create_bot",update:"update_bot",delete:"delete_bot", list: "list_bots", send: "send_bot_message" }, notify: { "": "notify_user" }, preview: { "": "open_file_preview" },
  cmd: { list: "list_commands", invoke: "invoke_command" },
};

commands.ops["cloud-tasks"] = "cloud_compute_tasks";
commands.ops["cloud-dispatch"] = "cloud_task_dispatch";
commands.ops["cloud-finish"] = "cloud_task_finish";

for (const [name, spec] of Object.entries(gatewayControlCapabilities)) commands[spec.group][spec.command] = name;

const commandSchemas = new Map<string, z.ZodObject>([...tools].map(([name, tool]) => [name, tool.schema]));
for (const [name, { schema }] of gatewayControlTools)
  commandSchemas.set(name, schema.extend({ node: z.string().optional() }));
const readThreadBaseSchema = commandSchemas.get("read_thread");
if (readThreadBaseSchema) {
  commandSchemas.set(
    "read_thread",
    readThreadBaseSchema.extend({
      itemId: z.string().min(1).optional(),
      around: z.number().int().min(0).max(30).optional(),
      userOnly: z.boolean().optional(),
      tail: z.number().int().positive().optional(),
      beforeItemId: z.string().min(1).optional(),
      maxChars: z.number().int().positive().optional(),
    }),
  );
}

const defaultOwnerHint = "默认归属只支持 magpie 或 external，把账号交给 Syn 必须逐个用 syn renewal set 登记。";
const localUsage = [
  "backup run [--dest DIR]", "backup status [--dest DIR] [--verify]",
  "backup restore [--from DIR]", "upgrade status",
  "upgrade stage --version VER --from DIR [--overwrite]", "upgrade test --version VER [--node-bin PATH] [--probe-timeout-ms MS]",
  "upgrade apply --version VER [--from DIR] [--node-bin PATH] [--probe-timeout-ms MS] [--skip-probe] [--apply-service] [--windows-bridge]",
  "upgrade rollback [--version VER] [--node-bin PATH] [--probe-timeout-ms MS] [--skip-probe] [--apply-service] [--windows-bridge]",
  "upgrade desktop-status [--install-dir DIR]",
  "upgrade desktop-apply --version VER --from DIR --install-dir DIR [--url URL] [--gavel-ticket ID] [--idempotency-key KEY]",
  "upgrade desktop-rollback [--install-dir DIR] [--backup-id ID] [--url URL] [--gavel-ticket ID] [--idempotency-key KEY]",
  "renewal show", "renewal set --provider P --account-id A --owner O [--label L] [--note N]",
  "renewal set-default --owner magpie|external",
  "migrate status [--ids 1,2,3] [--lenny-home DIR] [--backup-root DIR]",
  "migrate apply [--ids 1,2,3] --lenny-home DIR --backup-root DIR --data-dir DIR",
  "migrate reconcile [--lenny-home DIR] [--backup-root DIR] [--from-backups]",
  "migrate restore --lenny-home DIR --backup-root DIR --data-dir DIR",
];
const localFlags = {
  dest: {type:"string"}, from: {type:"string"}, version: {type:"string"}, "node-bin": {type:"string"}, "probe-timeout-ms": {type:"string"},
  "install-dir": {type:"string"}, "backup-id": {type:"string"},
  provider: {type:"string"}, "account-id": {type:"string"}, owner: {type:"string"}, label: {type:"string"}, note: {type:"string"},
  "site-id": {type:"string"}, name: {type:"string"}, "base-url": {type:"string"}, adapter: {type:"string"}, cron: {type:"string"}, timezone: {type:"string"}, day: {type:"string"}, limit: {type:"string"}, "no-feishu": {type:"boolean"},
  verify: {type:"boolean"}, overwrite: {type:"boolean"},
  "skip-probe": {type:"boolean"}, "apply-service": {type:"boolean"}, "windows-bridge":{type:"boolean"},
  ids: {type:"string"}, "lenny-home": {type:"string"}, "backup-root": {type:"string"}, "from-backups": {type:"boolean"},
  "kb-dir": {type:"string"}, "backup-dir": {type:"string"}, "dry-run": {type:"boolean"},
  "include-free": {type:"boolean"}, "resync-ignored": {type:"boolean"},
  "user-only": {type:"boolean"},
} as const;

const help = ["syn [--node ID|LABEL] [--url URL] [--data-dir DIR] [--json] GROUP COMMAND [options]",
  "  syn doctor [--node ID|LABEL] [--url URL] [--data-dir DIR] [--json]",
  "  syn remote tools --target-node ID|LABEL --name NAME [--json]",
  "  syn remote invoke --target-node ID|LABEL --name NAME --source-project-id ID --target-project-id ID [--input JSON] [--json]",
  ...localUsage.map(line => "  syn " + line + " [--data-dir DIR] [--json]"),
  "    " + defaultOwnerHint,
  ...Object.entries(commands).map(([name, group]) => "  syn " + name + " " + Object.keys(group).join("|")),
  "  syn gateway sync-export|sync-apply [--gateway-url URL] (stdout / stdin JSON)",
  "  syn kb check-secrets [--dir PATH]",
  "Usage range: --range 24h|7d|30d|90d (default: 30d)",
  "Use --project-id, --entry-id, --text and other named fields in kebab-case.",
  "MCP: syn mcp gateway-update SERVICE_ID [--service-url URL] [--enabled true|false] [--description TEXT].",
  "MCP credentials: use --credentials-stdin with a JSON object containing headers or env. For create/update/probe also supply the public --transport JSON.",
  "Ops secrets: use --secrets-stdin with a JSON object, or use one secret flag followed by - to read its value from stdin.",
  "Token revocation: use --token-id ID or --token - to read the raw token from stdin.",
  "Example: syn threads send THREAD_ID --text 'Review this project'"].join("\n");

const opsSecretFlags = {
  "feishu-webhook-url": "feishuWebhookUrl",
  "feishu-signing-secret": "feishuSigningSecret",
  "sentry-token": "sentryToken",
} as const;
const opsSecretKeys = Object.values(opsSecretFlags);
const opsSecrets = z.strictObject({
  feishuWebhookUrl: z.string().nullish(), feishuSigningSecret: z.string().nullish(), sentryToken: z.string().nullish(),
});
const mcpCredentials = z.strictObject({ headers: z.record(z.string(), z.string()).optional(), env: z.record(z.string(), z.string()).optional() });
const mcpTransportCommands = new Set(["create_mcp_connection", "update_mcp_connection", "probe_mcp_connection"]);
class SecretInputError extends Error {}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
function hasTransportCredentials(transport: unknown) {
  return object(transport) && [transport.headers, transport.env].some(fields =>
    object(fields) && Object.values(fields).some(value => value !== "" && value != null));
}
function hasArgvSecrets(name: string, input: Record<string, unknown>, depth = 0): boolean {
  if (name === "ops_config_update") return opsSecretKeys.some(key => input[key] != null && input[key] !== "");
  if (name === "revoke_token") return input.token != null && input.token !== "";
  if (mcpTransportCommands.has(name)) return hasTransportCredentials(input.transport);
  if (name === "gateway_mcp_update") return hasTransportCredentials(input);
  if (name !== "invoke_capability" && name !== "invoke_command") return false;
  if (!object(input.input)) return false;
  if (depth > 8) throw new SecretInputError("Too many nested invocations.");
  return hasArgvSecrets(String(name === "invoke_capability" ? input.id : input.commandId), input.input, depth + 1);
}
async function secretStdin() {
  if (process.stdin.isTTY) throw new SecretInputError("请用管道或重定向传入秘密，例如 … < secret.json");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    if ((size += bytes.length) > 1024 * 1024) throw new SecretInputError("Secret input exceeds 1 MiB.");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}
async function secretJson<T>(schema: z.ZodType<T>, flag: string) {
  const raw = await secretStdin();
  try { return schema.parse(JSON.parse(raw)); }
  catch { throw new SecretInputError("Invalid JSON or unsupported fields for --" + flag + "."); }
}

async function main() {
  const invokedAs = path.basename(process.argv[1] ?? "").replace(/\.(?:c?js|mjs|ts)$/i, "");
  if (invokedAs === "manus-task") {
    process.exitCode = await runManusCli(process.argv.slice(2));
    return;
  }
  if (process.argv[2] === "manus") {
    process.exitCode = await runManusCli(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === "browser") {
    process.exitCode = await runBrowserCli(process.argv.slice(3));
    return;
  }
  const globals = { "gavel-ticket":{type:"string"},"idempotency-key":{type:"string"}, help: { type: "boolean", short: "h" }, json: { type: "boolean" }, node: { type: "string" },
    url: { type: "string" }, "data-dir": { type: "string" } } as const;
  const fields = new Map<string, string>();
  for (const schema of commandSchemas.values()) for (const key of Object.keys(schema.shape)) {
    // --url always selects the Kernel; --service-url updates an MCP endpoint.
    if (key !== "node") fields.set(key === "url" ? "service-url" : key.replace(/[A-Z]/g, c => "-" + c.toLowerCase()), key);
  }
  const options: Record<string, { type: "string" }> = Object.fromEntries([...fields.keys()].map(key => [key, { type: "string" }]));
  const { values, positionals, tokens } = parseArgs({ options: { ...options, ...localFlags, ...globals, "gateway-url":{type:"string"}, dir:{type:"string"}, "credentials-stdin": {type:"boolean"}, "secrets-stdin": {type:"boolean"} }, allowPositionals: true, tokens: true });
  // The dynamically generated capability flags are not part of the static token union.
  const argvOptions = tokens as ReturnType<typeof parseArgs<ParseArgsConfig & { tokens: true }>>["tokens"];
  if (values.help || !positionals.length) { console.log(help); return; }
  const group = positionals.shift()!;
  if (group === "doctor") {
    if (positionals.length || Object.keys(values).some(k => !["node","url","data-dir","json"].includes(k)))
      throw Error("Unexpected option for doctor");
    try {
      const target = await resolveDoctorTarget({url: values.url, dataDir: values["data-dir"]}, values.node);
      const report = await target.client.invokeCapability("doctor").then(r=>{
        const report = DoctorReport.parse(r.result);
        const comparison = detectVersionMismatch({runningVersion:report.version,cliVersion:getAppVersion()});
        if (!comparison.consistent) {
          let check = report.checks.find(c=>c.id === "version_consistency");
          if (!check) {
            check = {id:"version_consistency",label:"组件版本",category:"integrity",status:"warn",summary:""};
            report.checks.push(check);
          }
          if (check.status === "ok") check.summary = "";
          check.summary = [check.summary,comparison.summary].filter(Boolean).join("。");
          if (check.status !== "fail") check.status = "warn";
          if (report.overall === "ok") { report.overall = "warn"; report.summary = "有项目需要留意"; }
        }
        return report;
      }).catch(error => {
        if (!target.local) throw error;
        return runOfflineDoctor({ dataDir: values["data-dir"] ?? defaultDataDir(), kernelUrl: target.url,
          doctorError: error instanceof RemoteHttpError && [401,403].includes(error.status)
            ? "内核已响应，但本机配对令牌无效或已撤销" : undefined });
      });
      const mark = {ok:"通过",warn:"留意",fail:"失败"};
      const flags = (c: {alive?: boolean | null; ready?: boolean | null}) =>
        [c.alive != null && ("活着：" + (c.alive ? "是" : "否")), c.ready != null && ("能干活：" + (c.ready ? "是" : "否"))].filter(Boolean).join(" / ");
      const extraLines = report.migrations && !report.checks.some(c => c.id === "c4_migrations")
        ? ["[通过] C4 迁移注册表 · " + report.migrations.items.map(i => `#${i.id} ${i.name}=${i.state}（${i.reason}）`).join("；")]
        : [];
      console.log(values.json ? cliRedactionExit.businessJson(report) : cliRedactionExit.diagnosticText([report.summary + " · " + flags(report),
        ...report.checks.map(c => "[" + mark[c.status] + "] " + c.label + " " + flags(c) + " · " + c.summary +
          (c.suggestion ? "。建议：" + c.suggestion : "")),
        ...extraLines].join("\n")));
      process.exitCode = report.ok ? 0 : 1;
    } catch {
      console.error("无法对指定机器自检，请核对节点名称、地址与鉴权。");
      process.exitCode = 1;
    }
    return;
  }
  const action = commands[group] && Object.hasOwn(commands[group], "") ? "" : positionals.shift() ?? "";
  if (["backup", "upgrade", "renewal", "migrate"].includes(group)) {
    const command = group + " " + action;
    const usage = localUsage.find(line => line === command || line.startsWith(command + " "));
    if (!usage || positionals.length) throw Error("Unknown command. See syn --help.");
    const allowed = new Set(["json", "data-dir", ...(group==="upgrade" && ["apply","rollback","desktop-apply","desktop-rollback"].includes(action)?["url","idempotency-key","gavel-ticket"]:[]), ...(["backup","renewal","migrate"].includes(group)?["url"]:[]), ...Array.from(usage.matchAll(/--([a-z-]+)/g), m => m[1])]);
    if (Object.keys(values).some(key => !allowed.has(key))) throw Error("Unexpected option for " + command);
    const dataDir = values["data-dir"] ?? defaultDataDir();
    const required = (value: string | undefined, flag: string) => {
      if (!value) throw Error("Expected --" + flag);
      return value;
    };
    const parsedProbeTimeoutMs = values["probe-timeout-ms"] !== undefined
      ? normalizeProbeTimeoutMs(values["probe-timeout-ms"])
      : undefined;
    const probeTimeoutMs = parsedProbeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const switching = { dataDir, nodeBin: values["node-bin"], skipProbe: values["skip-probe"], probeTimeoutMs: parsedProbeTimeoutMs, updateWindowsBridge:values["windows-bridge"], updateServiceFiles: values["apply-service"] };
    let result;
    try {
      const onlineTarget = await detectActiveKernelTarget(dataDir, values.url);
      if (["backup run","backup restore","upgrade stage","upgrade test","renewal set","renewal set-default","migrate apply","migrate reconcile","migrate restore"].includes(command))
        assertMachineWritable(isReadOnlyMachine(defaultDataDir()) || isReadOnlyMachine(dataDir));
      if ((switching.updateServiceFiles || switching.updateWindowsBridge) && path.resolve(dataDir) !== path.resolve(defaultDataDir()))
        throw Error("--apply-service 仅允许对默认数据目录执行，避免测试目录改写本机服务");
      if (onlineTarget && [
        "backup restore",
        "renewal set",
        "renewal set-default",
        "migrate apply",
        "migrate reconcile",
        "migrate restore",
        "upgrade stage",
      ].includes(command)) {
        throw Error("内核正在运行或已指定远程节点，禁止通过本地 CLI 绕过内核治理直接修改本地盘状态");
      }
      switch (command) {
        case "backup run":
          if (onlineTarget) {
            if (values.dest) {
              throw Error("在线内核已运行或已指定远程节点，禁止使用 --dest 绕过内核写盘；请省略 --dest 由内核执行备份");
            }
            result = await invoke("ops_backup_run", {}, "cli", { url: values.url, dataDir });
          } else {
            result = runIncrementalBackup({ dataDir, destDir: values.dest });
          }
          break;
        case "backup status":
          result = getBackupStatus({ dataDir, destDir: values.dest, verify: values.verify });
          if (result.integrityOk === false) process.exitCode = 1;
          break;
        case "backup restore": result = restoreBackup({ dataDir, backupDir: values.from,
          maxSupportedDbVersion: CURRENT_DB_SCHEMA_VERSION }); break;
        case "upgrade status": result = { ...readUpgradeState(dataDir), installedVersions: listInstalledVersions(dataDir) }; break;
        case "upgrade stage": result = stageVersion({ dataDir, version: required(values.version, "version"),
          sourceDir: required(values.from, "from"), overwrite: values.overwrite }); break;
        case "upgrade test":
          result = await probeVersion({ dataDir, version: required(values.version, "version"), nodeBin: values["node-bin"], timeoutMs: probeTimeoutMs });
          if (!result.ok) process.exitCode = 1;
          break;
        case "upgrade apply":
        case "upgrade rollback":
          result=await invoke("upgrade_"+action,{version:action==="apply"?required(values.version,"version"):values.version,
            sourceDir:values.from,nodeBin:switching.nodeBin,skipProbe:switching.skipProbe,probeTimeoutMs:switching.probeTimeoutMs,updateWindowsBridge:switching.updateWindowsBridge,updateServiceFiles:switching.updateServiceFiles},
            "cli",{url:values.url,dataDir,idempotencyKey:values["idempotency-key"],gavelTicketId:values["gavel-ticket"]});
          break;
        case "upgrade desktop-status": {
          const state = readDesktopUpgradeState(dataDir, { installDir: values["install-dir"] });
          const targetDir = values["install-dir"] ?? state.installDir ?? undefined;
          const lockReport = targetDir
            ? detectDesktopFileLocks(targetDir, {
                dataDir,
                exeRelPath: state.exeRelPath ?? undefined,
                asarRelPath: state.asarRelPath ?? undefined,
              })
            : null;
          result = { state, lockReport };
          break;
        }
        case "upgrade desktop-apply":
          result = await invoke(
            "desktop_upgrade_apply",
            {
              version: required(values.version, "version"),
              packageDir: required(values.from, "from"),
              installDir: required(values["install-dir"], "install-dir"),
            },
            "cli",
            { url: values.url, dataDir, idempotencyKey: values["idempotency-key"], gavelTicketId: values["gavel-ticket"] },
          );
          break;
        case "upgrade desktop-rollback":
          result = await invoke(
            "desktop_upgrade_rollback",
            {
              ...(values["install-dir"] ? { installDir: values["install-dir"] } : {}),
              ...(values["backup-id"] ? { backupId: values["backup-id"] } : {}),
            },
            "cli",
            { url: values.url, dataDir, idempotencyKey: values["idempotency-key"], gavelTicketId: values["gavel-ticket"] },
          );
          break;
        case "migrate status":
        case "migrate apply":
        case "migrate reconcile":
        case "migrate restore": {
          const home = path.resolve(process.env.HOME ?? os.homedir());
          const lennyRoot = path.resolve(values["lenny-home"] ?? process.env.LENNY_HOME ?? path.join(home, ".local/share/lenny"));
          const backupRoot = path.resolve(values["backup-root"] ?? path.join(dataDir, "modules", "migrations", "backups"));
          const ids = values.ids ? values.ids.split(",").map((x) => Number(x.trim()) as MigrationId) : undefined;
          const ctx = { home, lennyRoot, dataDir: path.resolve(dataDir), backupRoot, platform: process.platform };
          if (action === "status") result = { items: await detectAllMigrations(ctx, ids) };
          else if (action === "apply") {
            if (!values["lenny-home"]) throw Error("Expected --lenny-home");
            if (!values["backup-root"]) throw Error("Expected --backup-root");
            if (!values["data-dir"]) throw Error("Expected --data-dir");
            result = await applyMigrationsOrdered(ctx, ids);
          } else if (action === "reconcile") {
            result = await reconcileInterruptedMigrations(ctx, { fromBackups: values["from-backups"] === true });
            if (!result.ok) process.exitCode = 1;
          }
          else {
            if (!values["lenny-home"]) throw Error("Expected --lenny-home");
            if (!values["backup-root"]) throw Error("Expected --backup-root");
            if (!values["data-dir"]) throw Error("Expected --data-dir");
            result = { receipts: await restoreMigrationsReverse(ctx) };
          }
          break;
        }
        case "renewal show":
          result = readRenewalOwnershipStatus(dataDir);
          if (!result.valid) process.exitCode = 1;
          break;
        case "renewal set": result = setAccountRenewalOwner(dataDir, { provider: required(values.provider, "provider"),
          accountId: required(values["account-id"], "account-id"), owner: RenewalOwner.parse(values.owner), label: values.label, note: values.note }); break;
        case "renewal set-default":
          if (values.owner !== "magpie" && values.owner !== "external") throw Error(defaultOwnerHint);
          result = setDefaultRenewalOwner(dataDir, values.owner);
          break;
      }
      const safeLocalResult = cliRedactionExit.businessValue(result);
      console.log(cliRedactionExit.businessText(JSON.stringify(safeLocalResult, null, values.json ? undefined : 2)));
    } catch (error) {
      if(error instanceof RemoteHttpError) throw error;
      const message = cliRedactionExit.diagnosticText(error instanceof Error ? error.message : "本地命令失败");
      console.error(values.json ? JSON.stringify({ error: message }) : message);
      process.exitCode = 1;
    }
    return;
  }
  for (const key of Object.keys(localFlags))
    if (Object.hasOwn(values, key) && !fields.has(key)) throw Error("Unexpected option --" + key);
  // Explicit daemon URL is the legacy offline path. Normal CLI commands go through Kernel audit.
  if (values["gateway-url"] && group === "gateway" && ["sync-export", "sync-apply"].includes(action)) {
    if (positionals.length || Object.keys(values).some(k => !["gateway-url", "json"].includes(k)))
      throw Error("Unexpected option");
    const url = new URL(values["gateway-url"] ?? "http://127.0.0.1:3460");
    if (!["http:", "https:"].includes(url.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
      throw Error("Invalid gateway URL");
    const apply = action === "sync-apply";
    if (apply) assertMachineWritable(isReadOnlyMachine(defaultDataDir()));
    let body: string | undefined;
    if (apply) {
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of process.stdin) {
        length += chunk.length;
        if (length > 8 * 1024 * 1024) throw Error("Bundle too large");
        chunks.push(chunk);
      }
      body = JSON.stringify(validateSyncBundle(JSON.parse(Buffer.concat(chunks).toString())));
    }
    const response = await fetch(url.origin + "/api/sync/" + (apply ? "apply" : "export"), {
      method: apply ? "POST" : "GET", body, headers: { "content-type": "application/json" },
      redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Error("Sync failed");
    const result = await response.json();
    console.log(JSON.stringify(apply ? z.object({ ok: z.literal(true) }).parse(result) : validateSyncBundle(result), null, 2));
    return;
  }
  if (values["gateway-url"] !== undefined) throw Error("Unexpected option --gateway-url");
  if (group==="kb" && action==="check-secrets") {
    if (positionals.length || Object.keys(values).some(k=>!["dir","data-dir"].includes(k))) throw Error("Unexpected option for local scan");
    const dataDir=values["data-dir"] ?? defaultDataDir();
    const defaultKb=fs.existsSync(path.join(dataDir,"kb")) ? path.join(dataDir,"kb") : fs.existsSync(path.join(dataDir,"kb-sandbox")) ? path.join(dataDir,"kb-sandbox") : path.join(dataDir,"kb");
    const directory=values.dir ?? process.env.SYN_V2_KB_DIR ?? loadRuntimeSettings(dataDir).kbDir ?? defaultKb;
    try {
      const hits=checkMarkdownDirectory(directory);
      for (const hit of hits) console.log(cliRedactionExit.diagnosticText(hit));
      process.exitCode=hits.length ? 1 : 0;
    } catch {
      console.error("本地预检未完成，请检查扫描目录、链接和读取权限。");
      process.exitCode=2;
    }
    return;
  }
  if (group==="kb" && action==="migrate-legacy-distill") {
    if (positionals.length || Object.keys(values).some(k=>!["kb-dir","backup-dir","data-dir","dry-run","json"].includes(k)))
      throw Error("Unexpected option for legacy distill migration");
    const dataDir=values["data-dir"] ?? defaultDataDir();
    const defaultKb=fs.existsSync(path.join(dataDir,"kb")) ? path.join(dataDir,"kb") : fs.existsSync(path.join(dataDir,"kb-sandbox")) ? path.join(dataDir,"kb-sandbox") : path.join(dataDir,"kb");
    const kbDir=values["kb-dir"] ?? process.env.SYN_V2_KB_DIR ?? loadRuntimeSettings(dataDir).kbDir ?? defaultKb;
    const backupDir=values["backup-dir"] ?? path.join(dataDir,"modules","memory","legacy-distill-backups");
    try {
      if (values["dry-run"] !== true) {
        assertMachineWritable(isReadOnlyMachine(defaultDataDir()) || isReadOnlyMachine(dataDir));
        const onlineTarget = await detectActiveKernelTarget(dataDir);
        if (onlineTarget) {
          throw Error("内核正在运行，禁止通过本地 CLI 绕过内核治理直接迁移遗留沉淀文件");
        }
      }
      const result=migrateLegacyDistillFiles({kbDir,dataDir,backupDir,dryRun:values["dry-run"]===true});
      console.log(JSON.stringify(result, null, values.json ? undefined : 2));
      if (result.skipped.some(s=>/备份校验失败|迁入目标校验失败/.test(s.reason))) process.exitCode=1;
    } catch (error) {
      console.error(cliRedactionExit.diagnosticText(error instanceof Error ? error.message : "遗留沉淀迁移失败"));
      process.exitCode=1;
    }
    return;
  }
  if (values.dir!==undefined) throw Error("Unexpected option --dir");
  const name = Object.hasOwn(commands, group) && Object.hasOwn(commands[group], action) && commands[group][action];
  if (!name) throw Error("Unknown command. See syn --help.");
  const schema = commandSchemas.get(name)!;
  const isOpsUpdate = name === "ops_config_update";
  const isMcpTransport = mcpTransportCommands.has(name);
  const isGatewayMcp = name === "gateway_mcp_update";
  if (values["secrets-stdin"] && !isOpsUpdate) throw Error("Unexpected option --secrets-stdin");
  if (values["credentials-stdin"] && !(isMcpTransport || isGatewayMcp)) throw Error("Unexpected option --credentials-stdin");
  if (isGatewayMcp && (Object.hasOwn(values, "headers") || Object.hasOwn(values, "env")))
    throw new SecretInputError("Use --credentials-stdin instead of --headers or --env.");
  // Inspect every occurrence, not just the last value retained by parseArgs.
  for (const token of argvOptions) {
    if (token.kind !== "option" || !token.value) continue;
    const flag: string = token.name;
    if (isOpsUpdate && Object.hasOwn(opsSecretFlags, flag) && token.value !== "-")
      throw new SecretInputError("Use --secrets-stdin or --" + flag + " - instead of a secret in argv.");
    if (name === "revoke_token" && flag === "token" && token.value !== "-")
      throw new SecretInputError("Use --token - or --token-id instead of a raw token in argv.");
    if (isMcpTransport && flag === "transport" && /^[{[]/.test(token.value.trimStart()) && hasTransportCredentials(JSON.parse(token.value)))
      throw new SecretInputError("Use --credentials-stdin instead of credentials in --transport.");
  }
  const properties = z.toJSONSchema(schema, { io: "input" }).properties!;
  const args: Record<string, unknown> = { node: values.node };
  for (const [flag, key] of fields) {
    const value = (values as Record<string, unknown>)[flag];
    if (typeof value === "boolean") {
      const property = properties[key];
      if (!property || typeof property !== "object" || property.type !== "boolean")
        throw Error("Unexpected option --" + flag);
      args[key] = value;
      continue;
    }
    if (typeof value !== "string") continue;
    const property = properties[key];
    if (!property || typeof property !== "object") throw Error("Unexpected option --" + flag);
    if ((key==="transport" || key==="payload" || key==="bundle" || key==="targetOverride") && /^[{[]/.test(value.trimStart())) {args[key]=JSON.parse(value);continue}
    switch (property.type) {
      case "integer": case "number": args[key] = Number(value); break;
      case "object": case "boolean": args[key] = JSON.parse(value); break;
      case "array": args[key] = value.startsWith("[") ? JSON.parse(value) : value.split(","); break;
      default: args[key] = value;
    }
  }
  if (name === "wait_threads" && positionals.length) args.threadIds = positionals.splice(0);
  if (name === "gateway_sync_apply" && args.bundle === undefined) {
    if (process.stdin.isTTY) throw Error("Expected the non-secret bundle on stdin or --bundle");
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length; if (size > 512 * 1024) throw Error("Bundle too large");
      chunks.push(chunk);
    }
    try { args.bundle = JSON.parse(Buffer.concat(chunks).toString()); } catch { throw Error("Invalid sync bundle"); }
  }
  const keys =
    name === "read_thread"
      ? ["threadId", "itemId"]
      : ["serviceId","id","itemId","tokenId","threadId", "terminalId", "toolId", "scheduleId", "botId", "projectId", "commandId", "text", "title", "relPath", "path", "action"];
  for (const key of keys) if (positionals.length && key in properties && args[key] === undefined) args[key] = positionals.shift();
  if (positionals.length) throw Error("Too many positional arguments");
  if (action === "archive") args.archived = true;
  if (group === "threads" && action === "rename" && !args.title) throw Error("Expected --title");
  if (action === "enable" || action === "disable") args.enabled = action === "enable";
  if (name === "invoke_capability" || name === "invoke_command") {
    for (const token of argvOptions) {
      if (token.kind !== "option" || token.name !== "input" || typeof token.value !== "string") continue;
      if (hasArgvSecrets(name, { ...args, input: JSON.parse(token.value) }))
        throw new SecretInputError("Use the dedicated command with stdin for secret input, not --input.");
    }
  }
  if (isOpsUpdate) {
    const single = opsSecretKeys.filter(key => args[key] === "-");
    if (single.length > 1 || (single.length && values["secrets-stdin"]))
      throw new SecretInputError("Use either --secrets-stdin or one secret flag with -, not both.");
    if (values["secrets-stdin"]) Object.assign(args, await secretJson(opsSecrets, "secrets-stdin"));
    else if (single.length) args[single[0]] = (await secretStdin()).replace(/[\r\n]+$/, "");
  }
  if (name === "revoke_token" && args.token === "-") args.token = (await secretStdin()).replace(/[\r\n]+$/, "");
  if (values["credentials-stdin"]) {
    if (isMcpTransport && !object(args.transport))
      throw new SecretInputError("Supply public --transport JSON with --credentials-stdin.");
    const credentials = await secretJson(mcpCredentials, "credentials-stdin");
    if (object(args.transport) && isMcpTransport) {
      for (const [field, patch] of Object.entries(credentials)) {
        const existing = args.transport[field];
        args.transport[field] = { ...(object(existing) ? existing : {}), ...patch };
      }
    } else Object.assign(args, credentials);
  }
  const parsed = schema.safeParse(args);
  if (!parsed.success) throw Error(name === "gateway_mcp_update" ? "Invalid or missing fields: gateway patch" : "Invalid or missing fields: " + parsed.error.issues.map(i => i.path.join(".")).join(", "));
  const stampedInput = stampMessageInvocationInput(name, parsed.data as Record<string, unknown>, "cli");
  const result = await invoke(name, stampedInput, "cli", { url: values.url, dataDir: values["data-dir"],gavelTicketId:values["gavel-ticket"],idempotencyKey:values["idempotency-key"] });
  // F-001: Separate CLI stdout business preservation (Tier 2/3) from stderr diagnostic redaction (Tier 1).
  const safeResult =
    name === "issue_token"
      ? cliRedactionExit.targeted(result, "cli").unwrap()
      : cliRedactionExit.businessValue(result);
  const outText = JSON.stringify(safeResult, null, values.json ? undefined : 2);
  console.log(name === "issue_token" ? outText : cliRedactionExit.businessText(outText));
}
export function formatCliErrorOutput(error: unknown, jsonMode = process.argv.includes("--json")): string {
  if (error instanceof SecretInputError) {
    const message = cliRedactionExit.diagnosticText(error.message);
    return jsonMode ? JSON.stringify({ error: message }) : message;
  }
  const errObj = error && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
  if (errObj?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
    const message = cliRedactionExit.diagnosticText("Unexpected option");
    return jsonMode ? JSON.stringify({ error: message }) : message;
  }
  if (error instanceof RemoteHttpError) {
    const rawEnvelope = error.errorEnvelope;
    return JSON.stringify(
      cliRedactionExit.diagnosticValue({
        status: error.status,
        code: error.code,
        ticket: error.ticket,
        ruleId: error.ruleId,
        reason: error.reason,
        moduleId: error.moduleId,
        retryAfterMs: error.retryAfterMs,
        error: error.message,
        ...(rawEnvelope !== undefined ? { errorEnvelope: rawEnvelope } : {}),
      }),
    );
  }
  const rawEnvelope =
    errObj && "errorEnvelope" in errObj && errObj.errorEnvelope && typeof errObj.errorEnvelope === "object"
      ? errObj.errorEnvelope
      : undefined;
  const msg = cliRedactionExit.diagnosticText(String(errObj?.message || "Syn request failed."));
  const errCode = typeof errObj?.code === "string" ? cliRedactionExit.diagnosticText(errObj.code) : undefined;
  const errStatus = typeof errObj?.status === "number" ? errObj.status : undefined;
  if (rawEnvelope) {
    return JSON.stringify(
      cliRedactionExit.diagnosticValue({
        error: msg,
        ...(errCode ? { code: errCode } : {}),
        ...(errStatus !== undefined ? { status: errStatus } : {}),
        errorEnvelope: rawEnvelope,
      }),
    );
  }
  return jsonMode
    ? JSON.stringify({ error: msg, ...(errCode ? { code: errCode } : {}), ...(errStatus !== undefined ? { status: errStatus } : {}) })
    : msg;
}

if (!(globalThis as { __vitest_worker__?: unknown }).__vitest_worker__) {
  main().catch((error) => {
    console.error(formatCliErrorOutput(error));
    process.exitCode = 1;
  });
}
