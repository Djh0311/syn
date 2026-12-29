import { DEFAULT_PURE_LABOR_PRIMARY_MODEL } from "../../shared/contracts/apiKeyProviders";
import { resolvePureLaborDefaultsHotConfig } from "../../shared/contracts/unifiedConfig";
import { readCommittedUnifiedConfig } from "../../infra/config/unifiedConfigStore";
import { readApiKeyGroupPoliciesUnlocked, resolveCredentialStorePaths } from "../../infra/gateway/credentialBundleOwner";
import { parseStoredApiKeyGroupPolicies } from "../../infra/gateway/apiKeyBundleHelpers";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { attachBoundedJsonLines, Rpc, type RpcData } from "../acpRpc";
import type { Entry } from "../acpEntries";
import { httpError } from "../db";
import { findExecutable, pathCandidates } from "../processHelpers";
import { pureLaborContainerBridge } from "./pureLaborContainerBridge";
import { PURE_LABOR_REQUEST_MAX } from "./pureLaborProxyPolicy";

const exec = promisify(execFile);
const CODEX_ACP = "/opt/codex-acp/node_modules/@agentclientprotocol/codex-acp/dist/index.js";
const NODE = "/usr/local/bin/node";
export const PURE_LABOR_CONTAINER_CWD = "/workspace";

export function resolvePureLaborContainerDefaults(dataDir?: string) {
  if (!dataDir) return resolvePureLaborDefaultsHotConfig().primaryModel;
  let primary;
  try {
    primary = resolvePureLaborDefaultsHotConfig(readCommittedUnifiedConfig(dataDir).domains["roles-and-preferences"]).primaryModel;
  } catch {
    primary = resolvePureLaborDefaultsHotConfig().primaryModel;
  }
  try {
    let first = readApiKeyGroupPoliciesUnlocked(dataDir).pure_labor?.modelOrder.at(0);
    // The legacy reader synthesizes a non-empty order. Disambiguate an explicit identical first tier.
    if (first?.modelId === DEFAULT_PURE_LABOR_PRIMARY_MODEL.modelId && first.effort === DEFAULT_PURE_LABOR_PRIMARY_MODEL.effort) {
      const { apiMetaFile } = resolveCredentialStorePaths(dataDir);
      const raw = fs.existsSync(apiMetaFile) ? fs.readFileSync(apiMetaFile, "utf8").trim() : "";
      first = raw ? parseStoredApiKeyGroupPolicies(JSON.parse(raw)).pure_labor?.modelOrder[0] : undefined;
    }
    return first ? { modelId: first.modelId, effort: first.effort ?? primary.effort } : primary;
  } catch {
    return primary;
  }
}

export function pureLaborContainerArgs(input: {
  dataDir?: string;
  name: string;
  workspaceDir: string;
  image: string;
  readOnly: boolean;
  model?: string;
  effort?: string;
}): string[] {
  const { name, workspaceDir, image, readOnly } = input;
  const defaults = input.model && input.effort !== undefined ? undefined : resolvePureLaborContainerDefaults(input.dataDir);
  const model = input.model ?? defaults?.modelId;
  const effort = input.effort ?? defaults?.effort;
  if (!path.isAbsolute(workspaceDir) || /[,"\r\n]/.test(workspaceDir) || !/^[a-z0-9][a-z0-9._/-]*(?::[a-zA-Z0-9._-]+|@sha256:[0-9a-f]{64})?$/.test(image)) {
    throw httpError(409, "苦力 Codex 的沙箱路径或本地镜像配置无效");
  }
  const uid = typeof process.getuid === "function" && process.getuid() !== 0 ? process.getuid() : 1000;
  const gid = typeof process.getgid === "function" && process.getgid() !== 0 ? process.getgid() : 1000;
  return [
    "run", "--rm", "-i", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL",
    "--security-opt", "no-new-privileges", "--pids-limit", "256", "--memory", "2g",
    "--name", name, "--user", `${uid}:${gid}`, "--init",
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=512m,mode=1777",
    "--tmpfs", "/state:rw,nosuid,nodev,size=256m,mode=1777",
    "--mount", `type=bind,source=${workspaceDir},target=${PURE_LABOR_CONTAINER_CWD},bind-propagation=rprivate${readOnly ? ",readonly" : ""}`,
    "--workdir", PURE_LABOR_CONTAINER_CWD,
    "--env", "HOME=/state/home", "--env", "CODEX_HOME=/state/codex", "--env", "CODEX_PATH=/usr/local/bin/codex",
    "--env", "SYN_LABOR_CODEX_LOCAL=syn-local-only",
    "--env", "SYN_LABOR_CODEX_MODEL=" + model, "--env", "SYN_LABOR_CODEX_EFFORT=" + effort,
    "--entrypoint", NODE, image, "-e", pureLaborContainerBridge,
  ];
}

function dockerHostArgs(): string[] {
  if (process.platform === "win32") return ["--host", "npipe:////./pipe/docker_engine"];
  const macSocket = path.join(os.homedir(), ".docker", "run", "docker.sock");
  return ["--host", "unix://" + (process.platform === "darwin" && fs.existsSync(macSocket) ? macSocket : "/var/run/docker.sock")];
}

function dockerRuntime() {
  const command = findExecutable(pathCandidates(process.platform === "win32" ? "docker.exe" : "docker"));
  if (!command) throw httpError(503, "本机没有苦力 Codex 所需的 Docker 隔离环境");
  const host = dockerHostArgs();
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: os.homedir(), USERPROFILE: process.env.USERPROFILE };
  return { command, host, env };
}

export async function probePureLaborSandbox(): Promise<{
  ok: boolean; image: string; summary: string; suggestion?: string;
}> {
  const image = process.env.SYN_PURE_LABOR_IMAGE?.trim() || "syn-pure-labor:local";
  const deadline = Date.now() + 2500;
  let runtime: ReturnType<typeof dockerRuntime>;
  try {
    runtime = dockerRuntime();
  } catch {
    return { ok: false, image, summary: "未安装 Docker，苦力隔离沙箱不可用", suggestion: "安装 Docker 并启动本机 Docker daemon，再构建苦力镜像" };
  }
  const { command, host, env } = runtime;
  const inspect = async (args: string[]) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new Error("Docker 探测超时");
    await exec(command, [...host, ...args], { timeout, windowsHide: true, env, maxBuffer: 64 * 1024 });
  };
  try {
    await inspect(["info", "--format", "{{.ID}}"]);
  } catch {
    return { ok: false, image, summary: "本机 Docker daemon 未启动、无权限或连接超时", suggestion: "启动 Docker，确认当前用户可运行 docker info 后重新自检" };
  }
  if (!/^[a-z0-9][a-z0-9._/-]*(?::[a-zA-Z0-9._-]+|@sha256:[0-9a-f]{64})?$/.test(image)) {
    return { ok: false, image, summary: "苦力镜像名称无效", suggestion: "将 SYN_PURE_LABOR_IMAGE 设为有效本地镜像标签后重新自检" };
  }
  try {
    await inspect(["image", "inspect", image]);
    return { ok: true, image, summary: "Docker 在线且苦力本地镜像已就绪：" + image };
  } catch {
    return { ok: false, image, summary: "Docker 在线，但苦力镜像缺失或检查超时：" + image,
      suggestion: "预装 node:22-bookworm-slim 后运行 node scripts/build-pure-labor-image.mjs --image " + image + " 离线构建镜像" };
  }
}

async function dockerEngineId({ command, host, env }: ReturnType<typeof dockerRuntime>): Promise<string> {
  try {
    const result = await exec(command, [...host, "info", "--format", "{{.ID}}"], { timeout: 7_000, windowsHide: true, env });
    const id = result.stdout.trim();
    if (/^[a-zA-Z0-9:_-]{1,128}$/.test(id)) return id;
  } catch {
    throw httpError(503, "无法核实苦力 Codex 原 Docker 宿主，已保留工作副本");
  }
  throw httpError(503, "无法核实苦力 Codex 原 Docker 宿主，已保留工作副本");
}

const LABOR_CONTAINER_LABEL = "com.syn.pure-labor";

function ownerScope(dataDir: string) {
  return createHash("sha256").update(os.hostname()).update(path.resolve(dataDir)).digest("hex");
}

// The caller owns the kernel lease for dataDir. Older containers lack PID
// labels, so require a matching local reservation and Docker engine for them.
export async function cleanupOrphanPureLaborContainers(
  dataDir: string,
  reservations: ReadonlyMap<string, string> = new Map(),
): Promise<Set<string>> {
  const stopped = new Set<string>();
  try {
    const runtime = dockerRuntime();
    const { command, host, env } = runtime;
    const engine = await dockerEngineId(runtime);
    const format = '{{.Names}}|{{.Label "com.syn.pure-labor"}}|{{.Label "com.syn.pure-labor.pid"}}|{{.Label "com.syn.pure-labor.scope"}}';
    const { stdout } = await exec(command, [...host, "ps", "-a", "--filter", "label=" + LABOR_CONTAINER_LABEL, "--format", format],
      { timeout: 7_000, windowsHide: true, env });
    const seen = new Set<string>();
    for (const row of stdout.trim().split(/\r?\n/)) {
      const [name, label, pid, scope] = row.split("|");
      seen.add(name);
      if (name !== label || !/^syn-pure-labor-[a-f0-9-]{36}$/.test(name)) continue;
      if (scope ? scope !== ownerScope(dataDir) : reservations.get(name) !== engine) continue;
      if (pid) {
        if (!/^[1-9]\d*$/.test(pid)) continue;
        try { process.kill(Number(pid), 0); continue; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue; }
      }
      await stopIsolatedCodex(name, engine);
      stopped.add(name);
    }
    for (const [name, id] of reservations) {
      if (!seen.has(name) && id === engine) {
        await stopIsolatedCodex(name, engine);
        stopped.add(name);
      }
    }
  } catch {
    // Docker is optional. Unconfirmed reservations stay sealed for explicit review.
    return stopped;
  }
  return stopped;
}

export async function stopIsolatedCodex(name: string, expectedEngineId: string): Promise<void> {
  if (!/^syn-pure-labor-[a-f0-9-]{36}$/.test(name)) throw httpError(409, "苦力 Codex 沙箱登记无效");
  const runtime = dockerRuntime();
  if (await dockerEngineId(runtime) !== expectedEngineId)
    throw httpError(409, "苦力 Codex Docker 宿主已经变化，已保留工作副本");
  const { command, host, env } = runtime;
  const options = { timeout: 10_000, windowsHide: true, env };
  const absent = /no such (?:container|object)/i;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const check = await exec(command, [...host, "container", "inspect", "--format", '{{index .Config.Labels "com.syn.pure-labor"}}', name], options);
      if (check.stdout.trim() !== name) throw httpError(409, "苦力 Codex 容器身份无法核实，已保留工作副本");
      await exec(command, [...host, "container", "rm", "--force", name], options);
      return;
    } catch (error) {
      if ((error as { status?: number }).status === 409) throw error;
      const diagnostic = String((error as { stderr?: string }).stderr ?? "");
      if (absent.test(diagnostic)) return;
      // --rm races an explicit stop when the attached bridge exits unexpectedly.
      if (!/removal .*in progress|already being removed|marked for removal/i.test(diagnostic) || attempt === 5) break;
      await delay(100 * 2 ** attempt);
    }
  }
  throw httpError(503, "未能确认苦力 Codex 沙箱已停止，已保留工作副本");
}

type IsolatedCodexInput = {
  workspaceDir: string;
  dataDir: string;
  relayOrigin: string;
  token: string;
  model: string;
  effort: string;
  readOnly: boolean;
  receive: (message: RpcData) => void;
  onExit: () => void;
  containerName?: string;
  beforeCreate?: (engineId: string) => void;
  onStartupStopped?: () => Promise<void>;
};

export async function startIsolatedCodex(input: IsolatedCodexInput) {
  const runtime = dockerRuntime();
  const { command: docker, host, env: dockerEnv } = runtime;
  const image = process.env.SYN_PURE_LABOR_IMAGE?.trim() || "syn-pure-labor:local";
  const name = input.containerName ?? "syn-pure-labor-" + randomUUID();
  const args = pureLaborContainerArgs({ name, dataDir: input.dataDir, workspaceDir: input.workspaceDir, image, model: input.model, effort: input.effort, readOnly: input.readOnly });
  const engineId = await dockerEngineId(runtime);
  input.beforeCreate?.(engineId);
  let containerId: string;
  try {
    const result = await exec(docker, [...host, "create", "--label", LABOR_CONTAINER_LABEL + "=" + name,
      "--label", LABOR_CONTAINER_LABEL + ".pid=" + process.pid,
      "--label", LABOR_CONTAINER_LABEL + ".scope=" + ownerScope(input.dataDir), ...args.slice(1)], { timeout: 25_000, windowsHide: true, env: dockerEnv });
    containerId = result.stdout.trim();
    if (!/^[a-f0-9]{64}$/.test(containerId)) throw Error("Missing Docker container identity");
  } catch {
    await stopIsolatedCodex(name, engineId);
    await input.onStartupStopped?.();
    throw httpError(503, "苦力 Codex 隔离环境不可用，请检查 Docker 和预装镜像");
  }
  // Creation cannot run the worker. Once started, removal of this exact
  // container prevents even a delayed start after kernel recovery.
  const child = spawn(docker, [...host, "start", "-a", "-i", containerId], { windowsHide: true, stdio: "pipe", env: dockerEnv });
  child.stderr.resume();
  child.stdin.on("error", () => {});
  const requests = new Map<number, http.ClientRequest>();
  function destroyRequests() {
    for (const request of requests.values()) request.destroy();
    requests.clear();
  }
  let removal: Promise<void> | undefined;
  const close = () => (removal ??= (async () => {
    destroyRequests();
    try {
      await stopIsolatedCodex(name, engineId);
      child.stdin.end();
    } catch (error) {
      removal = undefined;
      throw error;
    }
  })());
  const write = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
  let running = false;
  let exited = false;
  const onExit = () => {
    if (exited) return;
    exited = true;
    destroyRequests();
    if (running && !removal) input.onExit();
  };
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(httpError(503, "苦力 Codex 隔离环境启动超时")), 25_000);
    const failed = () => {
      clearTimeout(timer);
      onExit();
      reject(httpError(503, "苦力 Codex 隔离环境不可用，请检查 Docker 和预装镜像"));
    };
    child.once("error", failed);
    child.once("close", failed);
    child.once("exit", failed);
    attachBoundedJsonLines(child.stdout, line => {
      let message: { ready?: unknown; id?: number; cancel?: boolean; body?: string };
      try { message = JSON.parse(line); } catch { return; }
      if (!message || typeof message !== "object") return;
      if (message.ready === true) {
        clearTimeout(timer);
        running = true;
        resolve();
        return;
      }
      const { id, body, cancel } = message;
      if (typeof id !== "number" || !Number.isSafeInteger(id)) return;
      if (cancel) {
        requests.get(id)?.destroy();
        requests.delete(id);
        return;
      }
      if (requests.has(id) || requests.size >= 4 || typeof body !== "string" || Buffer.byteLength(body) > PURE_LABOR_REQUEST_MAX) return;
      const request = http.request(new URL("/v1/responses", input.relayOrigin), {
        method: "POST",
        headers: {
          authorization: "Bearer " + input.token,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      }, response => {
        write({ id, status: response.statusCode ?? 502, headers: response.headers });
        response.on("data", (chunk: Buffer) => {
          if (write({ id, chunk: chunk.toString("base64") })) return;
          response.pause();
          child.stdin.once("drain", () => response.resume());
        });
        response.on("end", () => write({ id, end: true }));
        response.on("error", () => write({ id, abort: true }));
      });
      requests.set(id, request);
      request.on("error", () => write({ id, abort: true }));
      request.on("close", () => requests.delete(id));
      request.end(body);
    }, failed, PURE_LABOR_REQUEST_MAX * 6 + 1024);
  });
  try {
    await ready;
    if (exited) throw httpError(503, "苦力 Codex 桥接已退出");
    const entry: Entry = {
      id: "pure-labor-codex",
      label: "苦力 Codex",
      command: docker,
      args: [...host, "exec", "-i", containerId, NODE, CODEX_ACP],
      installed: true,
      models: [],
      capabilities: { loadSession: false, mcp: false, cancel: true, nativeCompact: false },
    };
    const rpc = new Rpc(entry, input.workspaceDir, input.dataDir, input.receive, onExit, dockerEnv, true);
    return { rpc, close };
  } catch (error) {
    await close();
    await input.onStartupStopped?.();
    throw error;
  }
}

export async function newIsolatedCodexSession(rpc: Pick<Rpc, "call">, timeout?: number) {
  const session = await rpc.call("session/new", { cwd: PURE_LABOR_CONTAINER_CWD, mcpServers: [] }, timeout);
  // Docker provides the filesystem and network boundary. The ACP default
  // would try to start a second sandbox and block local tool execution.
  await rpc.call("session/set_mode", { sessionId: session.sessionId, modeId: "agent-full-access" }, timeout);
  return { ...session, modes: undefined, configOptions: undefined };
}
