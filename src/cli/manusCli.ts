import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { readLocalCallerToken } from "../infra/localCallerToken";
import {
  ManusConfigSetInput,
  ManusDownloadInput,
  ManusReplyInput,
  ManusStatusInput,
  ManusSubmitInput,
  ManusTasksListInput,
  type ManusConfigStatus,
  type ManusConfigTestOutput,
  type ManusDownloadOutput,
  type ManusReplyOutput,
  type ManusStatusOutput,
  type ManusSubmitOutput,
  type ManusTaskRecord,
  type ManusTasksListOutput,
} from "../shared/contracts/manus";
import { redactSecrets } from "../shared/redaction";
import { getManusSessionHome, manusSessionRoute, resolveDoctorTarget } from "./workbench";
import { doctorOrigin } from "../shared/remoteClient";

/**
 * Compatibility shim note for `~/bin/manus-task`:
 * `~/bin/manus-task` forwards directly to `syn manus "$@"` (i.e. `exec syn manus "$@"`).
 */
export const MANUS_TASK_SHIM_EXAMPLE = "#!/usr/bin/env bash\nexec syn manus \"$@\"\n";

export interface RunManusCliOptions {
  baseUrl?: string;
  token?: string;
  dataDir?: string;
  fetchImpl?: typeof fetch;
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
  stdinText?: string;
}

const HELP_TEXT = [
  "用法: syn manus [--url URL] [--node ID|LABEL] [--data-dir DIR] [--json] <command> [options]",
  "兼容入口: ~/bin/manus-task 直接透传调用 `syn manus \"$@\"`",
  "",
  "子命令:",
  "  submit [--prompt TEXT | TEXT] [--title TITLE] [--task-mode MODE] [--agent-profile PROFILE] [--locale LOCALE]",
  "  status <taskId> [--no-refresh]",
  "  reply <taskId> --message TEXT",
  "  download <taskId> [--target-dir DIR] [--overwrite | --no-overwrite]",
  "  list [--limit N] [--status queued|running|waiting_input|completed|failed|cancelled]",
  "  config [get | test | set [--base-url URL] [--api-key KEY | --api-key-stdin | --clear-key]]",
].join("\n");

function defaultSynDataDir(): string {
  return process.env.SYN_V2_DATA_DIR || path.join(os.homedir(), ".syn-v2");
}

async function readStdinText(override?: string): Promise<string> {
  if (override !== undefined) return override;
  if (process.stdin.isTTY) {
    throw new Error("请通过管道或重定向向 stdin 传入 Manus API Key");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.from(chunk);
    size += buf.length;
    if (size > 256 * 1024) throw new Error("stdin 输入超过 256 KiB 上限");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function resolveConnectionTarget(opts: RunManusCliOptions, explicitUrl?: string, node?: string, explicitDataDir?: string, explicitToken?: string) {
  const dataDir = explicitDataDir ?? opts.dataDir ?? defaultSynDataDir();
  const url = explicitUrl ?? opts.baseUrl ?? (node ? undefined : process.env.SYN_V2_URL);
  if (url) {
    const baseUrl = doctorOrigin(url);
    const token = explicitToken ?? opts.token ?? (await resolveDoctorTarget({ dataDir, url: baseUrl, pairedIdentity: true }, undefined, "cli")).token;
    return { baseUrl, token, dataDir };
  }
  if (opts.fetchImpl && !node) {
    const fallbackUrl = `http://127.0.0.1:${process.env.SYN_V2_PORT || 18940}`;
    return {
      baseUrl: fallbackUrl,
      token: opts.token ?? process.env.SYN_V2_AUTH_TOKEN,
      dataDir,
    };
  }
  const resolved = await resolveDoctorTarget({ dataDir, pairedIdentity: true }, node, "cli");
  return {
    baseUrl: resolved.url.replace(/\/+$/, ""),
    token: explicitToken ?? opts.token ?? resolved.token,
    dataDir,
    nodeId: resolved.nodeId,
  };
}

export async function invokeManusCapability<T = unknown>(
  capabilityId: string,
  input: Record<string, unknown>,
  target: { baseUrl: string; token?: string; fetchImpl?: typeof fetch; manusOriginProof?: string; manusTargetOrigin?: string; manusTargetNode?: string },
): Promise<T> {
  const fetchFn = target.fetchImpl ?? globalThis.fetch;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (target.token) {
    headers.authorization = `Bearer ${target.token}`;
  }
  if (target.manusOriginProof) headers["x-syn-manus-origin"] = target.manusOriginProof;
  if (target.manusTargetOrigin) headers["x-syn-manus-target"] = target.manusTargetOrigin;
  if (target.manusTargetNode) headers["x-syn-manus-node"] = target.manusTargetNode;
  const url = `${target.baseUrl.replace(/\/+$/, "")}/api/capabilities/${encodeURIComponent(capabilityId)}/invoke`;
  const res = await fetchFn(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ input }),
    redirect: "error",
    signal: AbortSignal.timeout(target.manusTargetOrigin ? 60_000 : 45_000),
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
  const row = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
  return ("result" in row ? row.result : parsed) as T;
}

function formatTaskLine(task: ManusTaskRecord): string {
  const label = task.title ? `${task.title} (${task.taskId})` : task.taskId;
  const parts = [`[${task.status}]`, label];
  if (task.downloadDir) parts.push(`dir=${task.downloadDir}`);
  else if (task.artifacts.length > 0) parts.push(`artifacts=${task.artifacts.length}`);
  if (task.error) parts.push(`err=${task.error}`);
  return parts.join(" · ");
}

function formatConfigStatus(status: ManusConfigStatus): string {
  return [
    `configured=${status.configured ? "yes" : "no"}`,
    ...(status.keyHint ? [`key=${status.keyHint}`] : []),
    `baseUrl=${status.baseUrl}`,
    ...(status.lastTestedAt ? [`lastTest=${status.lastTestOk ? "ok" : "fail"}@${status.lastTestedAt}`] : []),
  ].join(" · ");
}

export async function runManusCli(argv: string[], opts: RunManusCliOptions = {}): Promise<number> {
  const stdout = opts.stdout ?? ((s: string) => console.log(s));
  const stderr = opts.stderr ?? ((s: string) => console.error(s));

  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        json: { type: "boolean" },
        url: { type: "string" },
        token: { type: "string" },
        node: { type: "string" },
        "data-dir": { type: "string" },
        prompt: { type: "string" },
        title: { type: "string" },
        "task-mode": { type: "string" },
        "agent-profile": { type: "string" },
        locale: { type: "string" },
        "task-id": { type: "string" },
        "no-refresh": { type: "boolean" },
        message: { type: "string" },
        text: { type: "string" },
        "target-dir": { type: "string" },
        overwrite: { type: "boolean" },
        "no-overwrite": { type: "boolean" },
        limit: { type: "string" },
        status: { type: "string" },
        "base-url": { type: "string" },
        "api-key": { type: "string" },
        "api-key-stdin": { type: "boolean" },
        "clear-key": { type: "boolean" },
      },
    });

    if (values.help || positionals.length === 0) {
      stdout(HELP_TEXT);
      return 0;
    }

    const command = positionals[0];
    const rest = positionals.slice(1);
    if (command === "submit") getManusSessionHome("manus_submit");
    const target = await resolveConnectionTarget(opts, values.url, values.node, values["data-dir"], values.token);
    const invoke = <T>(id: string, input: Record<string, unknown>) => {
      const origin = manusSessionRoute(id, input, target.baseUrl, target.nodeId);
      return invokeManusCapability<T>(id, input, {
        baseUrl: origin?.url ?? target.baseUrl,
        token: origin?.targetOrigin ? readLocalCallerToken(process.env.SYN_V2_DATA_DIR ?? target.dataDir, "cli") ?? undefined : values.token ?? target.token,
        manusOriginProof: origin?.proof,
        manusTargetOrigin: origin?.targetOrigin,
        manusTargetNode: origin?.targetNode,
        fetchImpl: opts.fetchImpl,
      });
    };

    const emit = (payload: unknown, humanText: string) => {
      if (values.json) {
        stdout(JSON.stringify(payload));
      } else {
        stdout(humanText);
      }
    };

    switch (command) {
      case "submit": {
        const prompt = values.prompt ?? rest.join(" ").trim();
        const input = ManusSubmitInput.parse({
          prompt,
          ...(values.title ? { title: values.title } : {}),
          ...(values["task-mode"] ? { taskMode: values["task-mode"] } : {}),
          ...(values["agent-profile"] ? { agentProfile: values["agent-profile"] } : {}),
          ...(values.locale ? { locale: values.locale } : {}),
        });
        const res = await invoke<ManusSubmitOutput>("manus_submit", input);
        emit(res, `已提交 Manus 任务：${formatTaskLine(res.task)}${res.returnTrackingError ? `\n${res.returnTrackingError}` : ""}`);
        return 0;
      }

      case "status": {
        const taskId = values["task-id"] ?? rest[0];
        if (!taskId) throw new Error("缺少 taskId（用法: syn manus status <taskId>）");
        const input = ManusStatusInput.parse({
          taskId,
          refresh: values["no-refresh"] ? false : true,
        });
        const res = await invoke<ManusStatusOutput>("manus_status", input);
        emit(
          res,
          `${formatTaskLine(res.task)}${res.task.outputText ? `\n${res.task.outputText}` : ""}`,
        );
        return 0;
      }

      case "reply": {
        const taskId = values["task-id"] ?? rest[0];
        const msgFromPositional = values["task-id"] ? rest.join(" ") : rest.slice(1).join(" ");
        const message = values.message ?? values.text ?? msgFromPositional.trim();
        if (!taskId) throw new Error("缺少 taskId（用法: syn manus reply <taskId> --message ...）");
        const input = ManusReplyInput.parse({ taskId, message });
        const res = await invoke<ManusReplyOutput>("manus_reply", input);
        emit(res, `已向 Manus 任务发送追问：${formatTaskLine(res.task)}`);
        return 0;
      }

      case "download": {
        const taskId = values["task-id"] ?? rest[0];
        if (!taskId) throw new Error("缺少 taskId（用法: syn manus download <taskId> [--target-dir DIR]）");
        const overwrite = values["no-overwrite"] ? false : values.overwrite ? true : undefined;
        const input = ManusDownloadInput.parse({
          taskId,
          targetDir: values["target-dir"],
          ...(overwrite !== undefined ? { overwrite } : {}),
        });
        if (input.targetDir && !path.posix.isAbsolute(input.targetDir) && !path.win32.isAbsolute(input.targetDir)) {
          input.targetDir = path.resolve(input.targetDir);
        }
        const res = await invoke<ManusDownloadOutput>("manus_download", input);
        emit(
          res,
          `已下载 ${res.files.length} 个产物到 ${res.targetDir}` +
            (res.files.length ? `\n${res.files.map((f) => `  - ${f.name} (${f.sizeBytes}B) -> ${f.path}`).join("\n")}` : ""),
        );
        return 0;
      }

      case "list": {
        const limit = values.limit !== undefined ? Number(values.limit) : undefined;
        const input = ManusTasksListInput.parse({
          ...(limit !== undefined ? { limit } : {}),
          ...(values.status ? { status: values.status } : {}),
        });
        const res = await invoke<ManusTasksListOutput>("manus_tasks_list", input);
        emit(
          res,
          res.tasks.length === 0
            ? "暂无 Manus 任务记录。"
            : [`共 ${res.total} 条 Manus 任务（已裁剪 ${res.truncatedCount} 条）：`, ...res.tasks.map((t) => `  - ${formatTaskLine(t)}`)].join("\n"),
        );
        return 0;
      }

      case "config": {
        const sub = rest[0] ?? "get";
        if (sub === "get") {
          const res = await invoke<ManusConfigStatus>("manus_config_get", {});
          emit(res, formatConfigStatus(res));
          return 0;
        }
        if (sub === "test") {
          const res = await invoke<ManusConfigTestOutput>("manus_config_test", {});
          emit(res, `${res.ok ? "[OK]" : "[FAIL]"} ${res.message} · ${formatConfigStatus(res.status)}`);
          return res.ok ? 0 : 1;
        }
        if (sub === "set") {
          let apiKey = values["api-key"];
          if (values["api-key-stdin"] || apiKey === "-") {
            apiKey = (await readStdinText(opts.stdinText)).trim();
          }
          const input = ManusConfigSetInput.parse({
            ...(apiKey !== undefined ? { apiKey } : {}),
            ...(values["clear-key"] ? { clearKey: true } : {}),
            ...(values["base-url"] ? { baseUrl: values["base-url"] } : {}),
          });
          if (input.apiKey === undefined && !input.clearKey && input.baseUrl === undefined) {
            throw new Error("请至少指定 --api-key、--api-key-stdin、--clear-key 或 --base-url");
          }
          const res = await invoke<ManusConfigStatus>("manus_config_set", input);
          emit(res, `已更新 Manus 配置：${formatConfigStatus(res)}`);
          return 0;
        }
        throw new Error(`未知 config 子命令: ${sub}（支持 get | set | test）`);
      }

      default:
        throw new Error(`未知 manus 子命令: ${command}。运行 syn manus --help 查看用法。`);
    }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    stderr(redactSecrets(rawMsg));
    return 1;
  }
}
