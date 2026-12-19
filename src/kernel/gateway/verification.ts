import fs from "node:fs";
import type { ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { Rpc } from "../acpRpc";
import { claudeEnvironment } from "../claudeAdapter";
import { resolveNodeCommand } from "../nodeRuntime";
import { spawnDetachedProcess, watchProcessTree, killProcessTree } from "../processTree";
import { read, type Row } from "../../infra/gateway/storage";
import type { UpgradeCheckStep } from "../../shared/protocol";
export type Step = UpgradeCheckStep["step"];
export interface Candidate {
  componentId: string;
  version: string;
  path: string;
}
export interface VerificationContext extends Candidate {
  step: Step;
  cwd: string;
}
export type CustomVerifier = (
  ctx: VerificationContext,
) => Promise<boolean | string | { ok: boolean; detail?: string }>;
// Verifier children own a detached process group. Some embedded runtimes deny ps.
async function cleanGroup(child: ChildProcess, close: () => Promise<void>) {
  try {
    await close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM" || !child.pid || process.platform === "win32")
      throw error;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
    }
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await delay(20);
    }
    throw Error("候选进程未退出");
  }
}
export async function command(
  bin: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
  timeout = 12000,
  input?: string,
  fullEnv = false,
) {
  const child = spawnDetachedProcess(bin, args, cwd, env, fullEnv);
  watchProcessTree(child);
  child.stderr.resume();
  child.stdin.on("error", () => {});
  child.stdin.end(input);
  let size = 0;
  const chunks: Buffer[] = [];
  try {
    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("命令超时")), timeout);
      child.stdout.on("data", (b: Buffer) => {
        size += b.length;
        if (size <= 4 << 20) chunks.push(b);
        else reject(Error("输出超过限制"));
      });
      child.once("error", () => reject(Error("无法启动候选进程")));
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(Buffer.concat(chunks).toString().trim());
        else reject(Error("候选命令失败"));
      });
    });
  } finally {
    await cleanGroup(child, () => killProcessTree(child));
  }
}
export class Verifier {
  private rpc?: Rpc;
  private node = resolveNodeCommand();
  constructor(
    private c: Candidate,
    private cwd: string,
    private config: string,
    private lenny: string,
    private dataDir: string,
  ) {}
  async check(step: Step) {
    const { componentId: id, path } = this.c;
    if (id === "codex-acp" || id === "pi-acp") return this.acp(step);
    const isJs = /\.[cm]?js$/.test(path);
    const run = (...args: string[]) =>
      command(isJs ? this.node.command : path, isJs ? [path, ...args] : args, this.cwd, {
        ...this.node.env,
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
        PI_TELEMETRY: "0",
      });
    if (step === "launch") {
      if (id === "lenny-plugins") {
        const deps = Object.keys(read<Row>(join(path, "package.json"), {}).dependencies ?? {}).filter((k) =>
          /^@magpie-community\/opencode-[\w-]+-auth$/.test(k),
        );
        if (!deps.length) throw Error("插件清单为空");
        for (const dep of deps) {
          const script =
            "import {createRequire} from 'node:module';import {pathToFileURL} from 'node:url';const r=createRequire(process.argv[1]);const m=await import(pathToFileURL(r.resolve(process.argv[2])).href);if(!Object.keys(m).length)process.exit(1)";
          await command(
            this.node.command,
            ["--input-type=module", "-e", script, pathToFileURL(join(path, "package.json")).href, dep],
            this.cwd,
            this.node.env,
          );
        }
      } else {
        const output = await run("--version");
        if (!output.split(/[^\w.-]+/).some((v) => v === this.c.version || v === "v" + this.c.version))
          throw Error("候选程序报告的版本不匹配");
      }
      return "候选程序启动成功";
    }
    if (step === "models") {
      if (id === "official-claude-cli") {
        const requestId = randomUUID();
        const input =
          JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "initialize" } }) +
          "\n";
        const out = await command(
          path,
          ["--print", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json"],
          this.cwd,
          claudeEnvironment(),
          12000,
          input,
          true,
        );
        const response = out
          .split("\n")
          .flatMap((line) => {
            try {
              return [JSON.parse(line)];
            } catch {
              return [];
            }
          })
          .find((r) => r.type === "control_response" && r.response?.request_id === requestId)?.response;
        if (!response?.response?.models?.some((m: Row) => typeof m.value === "string" && m.value))
          throw Error("Claude 未返回模型清单");
      } else if (id === "official-codex-cli") {
        const rpc = new Rpc(
          {
            id: "codex",
            label: "Codex CLI",
            command: path,
            args: ["app-server"],
            installed: true,
            models: [],
            capabilities: { mcp: false, loadSession: false, cancel: false, nativeCompact: false },
          },
          this.cwd,
          this.cwd,
          () => {},
          () => {},
        );
        try {
          await rpc.call("initialize", { clientInfo: { name: "syn-upgrade", version: "1" } }, 12000);
          rpc.send({ method: "initialized", params: {} });
          const page = await rpc.call("model/list", {}, 30000);
          if (!page.data?.some((m: Row) => typeof m.id === "string" && m.id)) throw Error("Codex 未返回模型清单");
        } finally {
          await cleanGroup(rpc.child, () => rpc.close());
        }
      } else if (id === "official-pi-cli") {
        const output = await run("--list-models");
        if (
          !output
            .split("\n")
            .some((line) => /^\S+\s+\S+\s+\S+\s+\S+\s+(?:yes|no)\s+(?:yes|no)\s*$/i.test(line.trim()))
        )
          throw Error("未枚举到模型");
      } else {
        const list = read<Row[]>(join(this.config, "plugin-providers.json"), []);
        const deps =
          id === "lenny-plugins" ? Object.keys(read<Row>(join(path, "package.json"), {}).dependencies ?? {}) : [];
        const configured = read<Row>(join(this.config, "providers.json"), {}).providers ?? [];
        const sourceList: Row[] =
          id === "lenny-plugins"
            ? list.filter((p) => deps.includes("@magpie-community/opencode-" + p.id + "-auth"))
            : [...configured, ...list];
        if (!sourceList.some((p) => typeof p.id === "string" && !p.off && !p.noModels))
          throw Error("配置的提供方清单为空");
      }
      if (id === "official-pi-cli" || id === "official-codex-cli") {
        await this.acp("launch");
        return this.acp("models");
      }
      return "已枚举配置模型";
    }
    throw Error("已移除会消耗额度的在线 tool_call 自检步骤");
  }
  private adapterPath() {
    const id = this.c.componentId === "official-pi-cli" ? "pi-acp" : "codex-acp";
    const active = read<Row>(join(this.dataDir,"gateway/active-versions.json"),{});
    if (active[id]?.path) return active[id].path;
    for (const root of [join(this.dataDir,"gateway/slots",id),join(this.lenny,"vendor",id)]) {
      if (!fs.existsSync(root)) continue;
      for (const version of fs.readdirSync(root).sort((a,b)=>b.localeCompare(a,"en",{numeric:true}))) {
        for (const rel of ["dist/index.js",`node_modules/${id === "codex-acp" ? "@agentclientprotocol/codex-acp" : "pi-acp"}/dist/index.js`]) {
          const file=join(root,version,rel); if(fs.existsSync(file)) return file;
        }
      }
    }
    throw Error("缺少并排 ACP 转接件");
  }

  private activeCliEnvironment(): NodeJS.ProcessEnv {
    const active = read<Row>(join(this.dataDir, "gateway/active-versions.json"), {});
    const pi = active["official-pi-cli"]?.command,
      codex = active["official-codex-cli"]?.command;
    return { ...(pi ? { PI_ACP_PI_COMMAND: pi } : {}), ...(codex ? { CODEX_REAL_BIN: codex } : {}) };
  }
  private async acp(step: Step) {
    if (step === "launch") {
      this.rpc = new Rpc(
        {
          id: "codex",
          label: "Codex",
          command: this.node.command,
          args: [this.c.componentId.startsWith("official-") ? this.adapterPath() : this.c.path],
          installed: true,
          models: [],
          env: {
            ...this.node.env,
            CODEX_PATH: join(this.lenny, "bin/codex"),
            NO_BROWSER: "1",
            ...this.activeCliEnvironment(),
            ...(this.c.componentId === "official-codex-cli" ? { CODEX_PATH: this.c.path, CODEX_REAL_BIN: this.c.path } : {}),
            ...(this.c.componentId === "official-pi-cli" ? { PI_ACP_PI_COMMAND: this.c.path } : {}),
          },
          capabilities: { mcp: true, nativeCompact: false, loadSession: false, cancel: true },
        },
        this.cwd,
        this.cwd,
        (m) => {
          if (m.id != null)
            this.rpc?.send(
              m.method === "session/request_permission"
                ? { id: m.id, result: { outcome: { outcome: "cancelled" } } }
                : { id: m.id, error: { code: -32601, message: "Unsupported" } },
            );
        },
        () => {},
      );
      if ((await this.rpc.init()).protocolVersion !== 1) throw Error("ACP 协议版本无效");
      return "ACP initialize 成功";
    }
    const session = await this.rpc!.call("session/new", {
      cwd: this.cwd,
      mcpServers: [],
    });
    const option = session.configOptions?.find((o: Row) => o.category === "model" || o.id === "model");
    const ids =
      session.models?.availableModels?.map((m: Row) => m.modelId) ??
      option?.options?.flatMap((o: Row) => (o.options ?? [o]).map((v: Row) => v.value));
    if (!session.sessionId || !ids?.some((v: unknown) => typeof v === "string" && v.length))
      throw Error("ACP 会话未返回可用模型");
    return "ACP session/new 返回模型清单";
  }
  async close() {
    const rpc = this.rpc;
    if (rpc) await cleanGroup(rpc.child, () => rpc.close());
  }
}
