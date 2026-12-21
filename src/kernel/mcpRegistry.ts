import { loadOrCreateProtectedKey } from "../infra/secretStore";
import { sealGcm, unsealGcm } from "../infra/secretBox";
import { withModuleFileLock } from "./moduleHost";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { watchProcessTree, killProcessTree } from "./processTree";
import path from "node:path";
import { z } from "zod";
import { createModuleStorage } from "../infra/gateway/moduleStorage";
import { defaultGovernanceDataDir } from "./gavelGate";
import { isMcpCredentialField, isMcpUrlLoginParameter, reviewMcpInstall } from "../shared/externalInstallReview";
import { maskKnownSecrets } from "./ops/opsSanitizeGuard";

const fields = z.record(z.string(), z.string());
const transport = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("stdio"),
    command: z.string().min(1),
    args: z.string().array().optional(),
    cwd: z.string().optional(),
    env: fields.optional(),
  }),
  z.object({
    type: z.enum(["http", "sse"]),
    url: z.string().min(1),
    headers: fields.optional(),
  }),
]);
const config = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1),
  description: z.string().optional(),
  enabled: z.boolean().default(true),
  timeoutMs: z.int().positive().max(120000).default(15000),
  transport,
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type SynMcpConnectionConfig = z.infer<typeof config>;
type Transport = SynMcpConnectionConfig["transport"];
const box = z.object({
  id: z.uuid(),
  iv: z.string(),
  tag: z.string(),
  ciphertext: z.string(),
});
type Box = z.infer<typeof box>;
const hidden = "[REDACTED]";
const fault = (statusCode: number, message: string) => Object.assign(Error(message), { statusCode });
function secrets(t: Transport) {
  return t.type === "stdio" ? t.env : t.headers;
}
function validate(c: SynMcpConnectionConfig) {
  const t = c.transport;
  if (t.type !== "stdio") {
    const url = new URL(z.url({ protocol: /^https?$/ }).parse(t.url));
    if (url.username || url.password) throw fault(400, "Use headers for authentication");
  }
  return c;
}
function assertInstallReview(c: SynMcpConnectionConfig, old?: SynMcpConnectionConfig) {
  const current = c.transport;
  const previous = old?.transport;
  const retainStoredLoginUrl = current.type !== "stdio" && previous?.type === current.type &&
    new URL(current.url).href === new URL(previous.url).href;
  const review = reviewMcpInstall(current, { retainStoredLoginUrl });
  if (review.blockers.length) throw fault(403, review.blockers.join("；"));
}
function publicConfig(c: SynMcpConnectionConfig) {
  const copy = structuredClone(c),
    dict = secrets(copy.transport);
  if (dict) for (const key of Object.keys(dict)) dict[key] = hidden;
  return copy;
}
function restoreTransport(t: Transport, old?: SynMcpConnectionConfig) {
  const prior = old?.transport;
  const visible = old && publicConfig(old).transport;
  let restored = false;
  function field(value: string, shown?: string, original?: string) {
    if (!value.includes(hidden)) return value;
    if (value !== shown || original === undefined) throw fault(400, "含已遮蔽内容，不能原样保存");
    restored = true;
    return original;
  }
  let sameTarget = false;
  if (t.type === "stdio") {
    const previous = prior?.type === "stdio" ? prior : undefined;
    const shown = visible?.type === "stdio" ? visible : undefined;
    t.command = field(t.command, shown?.command, previous?.command);
    if (t.cwd !== undefined) t.cwd = field(t.cwd, shown?.cwd, previous?.cwd);
    if (t.args) t.args = t.args.map((arg, i) => field(arg, shown?.args?.[i], previous?.args?.[i]));
    sameTarget =
      previous !== undefined &&
      t.command === previous.command &&
      t.cwd === previous.cwd &&
      JSON.stringify(t.args ?? []) === JSON.stringify(previous.args ?? []);
  } else {
    const previous = prior && prior.type !== "stdio" && prior.type === t.type ? prior : undefined;
    t.url = field(t.url, visible && visible.type === t.type ? visible.url : undefined, previous?.url);
    const href = new URL(z.url({ protocol: /^https?$/ }).parse(t.url)).href;
    sameTarget = previous !== undefined && href === new URL(previous.url).href;
  }
  const changed = () => fault(400, "目标已改变，请重新填写凭据");
  if (restored && !sameTarget) throw changed();
  const dict = secrets(t),
    saved = prior && secrets(prior);
  for (const [key, value] of Object.entries(dict ?? {})) {
    if (value !== hidden) continue;
    if (!sameTarget) throw changed();
    if (!saved || !Object.hasOwn(saved, key)) throw fault(400, "Missing saved MCP value");
    dict![key] = saved[key];
  }
}
const init = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "syn-probe", version: "1" },
  },
};
const info = z.object({ name: z.string().min(1), version: z.string().optional() });
const tool = z.object({ name: z.string(), description: z.string().optional() });
type ProbeData = {
  serverInfo?: z.infer<typeof info>;
  tools?: z.infer<typeof tool>[];
  statusCode?: number;
};
function probeCredentialValues(t: Transport): string[] {
  const values: string[] = [];
  for (const [name, value] of Object.entries(secrets(t) ?? {})) {
    if (!isMcpCredentialField(name) || !value) continue;
    values.push(value);
    if (/^(?:proxy-)?authorization$/i.test(name)) {
      const material = /^(?:Bearer|Basic)\s+(.+)$/i.exec(value)?.[1];
      if (material) values.push(material);
    }
    if (/^cookie$/i.test(name)) {
      for (const pair of value.split(";")) {
        const index = pair.indexOf("=");
        const name = pair.slice(0, index).trim();
        if (index < 0 || /^(?:theme|lang|locale|timezone|tz)$/i.test(name)) continue;
        values.push(pair.slice(index + 1).trim().replace(/^"(.*)"$/, "$1"));
      }
    }
  }
  if (t.type !== "stdio") {
    const url = new URL(t.url);
    for (const [name, value] of url.searchParams) {
      if (isMcpUrlLoginParameter(name, url)) values.push(value);
    }
  }
  return values;
}

function publicProbeData(data: ProbeData, credentials: readonly string[]): ProbeData {
  const mask = (text: string) => maskKnownSecrets(text, credentials);
  return {
    ...data,
    ...(data.serverInfo && {
      serverInfo: {
        name: mask(data.serverInfo.name),
        ...(data.serverInfo.version !== undefined && { version: mask(data.serverInfo.version) }),
      },
    }),
    ...(data.tools && {
      tools: data.tools.map(tool => ({
        name: mask(tool.name),
        ...(tool.description !== undefined && { description: mask(tool.description) }),
      })),
    }),
  };
}

function initializeInfo(raw: string, _t: Transport) {
  const response = z
    .object({
      jsonrpc: z.literal("2.0"),
      id: z.literal(init.id),
      result: z.object({ serverInfo: info }),
      error: z.never().optional(),
    })
    .parse(JSON.parse(raw));
  const server = response.result.serverInfo;
  return {
    serverInfo: {
      name: server.name,
      ...(server.version === undefined ? {} : { version: server.version }),
    },
  };
}

async function readHandshake(res: Response, t: Exclude<Transport, { type: "stdio" }>): Promise<ProbeData> {
  const stream = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "text/event-stream";
  if (!res.body || (t.type === "sse" && !stream)) {
    await res.body?.cancel();
    throw Error("Missing MCP handshake");
  }
  const reader = res.body.getReader(),
    decoder = new TextDecoder();
  let bytes = 0,
    buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 65536) throw Error("MCP handshake exceeds 64 KiB");
      buffer += decoder.decode(value, { stream: true });
      if (stream) {
        let delimiter;
        while ((delimiter = /\r?\n\r?\n/.exec(buffer))) {
          const lines = buffer.slice(0, delimiter.index).split(/\r?\n/);
          buffer = buffer.slice(delimiter.index + delimiter[0].length);
          const data = lines
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).replace(/^ /, ""))
            .join("\n");
          if (!data.trim()) continue;
          if (t.type === "sse" && lines.some((line) => /^event: *endpoint$/.test(line))) {
            const endpoint = new URL(data, t.url);
            if (endpoint.origin !== new URL(t.url).origin) throw Error("Invalid MCP endpoint");
            return {};
          }
          return initializeInfo(data, t);
        }
      }
    }
    if (stream) throw Error("Missing MCP handshake");
    return initializeInfo(buffer + decoder.decode(), t);
  } finally {
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}
async function stdioProbe(t: Extract<Transport, { type: "stdio" }>, timeout: number): Promise<ProbeData> {
  const posix = process.platform !== "win32";
  const child = spawn(t.command, t.args ?? [], {
    cwd: t.cwd,
    shell: false,
    detached: posix,
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(?:PATH|SystemRoot|HOME|USER|USERNAME|USERPROFILE|LANG|LC_ALL|NVM_DIR|TMP|TEMP|TMPDIR|XDG_[A-Z0-9_]+)$/i.test(key) &&
        !/TOKEN|KEY|SECRET|PASS|AUTH|COOKIE|CREDENTIAL|^(?:SYN|ANTHROPIC|OPENAI|CLAUDE|CODEX|GEMINI|AWS|GH)_/i.test(key))),
      ...t.env,
    },
  });
  watchProcessTree(child, 250);
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<ProbeData>((resolve, reject) => {
      const fail = () => reject(Error("MCP stdio session failed"));
      child.once("error", fail);
      child.once("close", fail);
      child.stdin.on("error", fail);
      timer = setTimeout(() => reject(Error("MCP probe timed out")), timeout);
      let buffer = "",
        received = 0,
        initialized = false,
        serverInfo: ProbeData["serverInfo"];
      const send = (msg: unknown) => child.stdin.write(JSON.stringify(msg) + "\n");
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        received += chunk.length;
        if (received > 2_000_000) return fail();
        buffer += chunk;
        let end: number;
        try {
          while ((end = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, end).trim();
            buffer = buffer.slice(end + 1);
            if (!line) continue;
            let msg;
            try { msg = JSON.parse(line); } catch { continue; }
            if (msg.jsonrpc !== "2.0") return fail();
            if (msg.id === 1 && !initialized) {
              serverInfo = info.parse(msg.result?.serverInfo);
              initialized = true;
              send({ jsonrpc: "2.0", method: "notifications/initialized" });
              send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
            } else if (msg.id === 2 && initialized)
              resolve({
                serverInfo,
                tools: tool.array().parse(msg.result?.tools),
              });
          }
        } catch {
          fail();
        }
      });
      send(init);
    });
  } finally {
    clearTimeout(timer);
    try {
      await killProcessTree(child);
    } finally {
      // Reap the probe group even if platform process enumeration fails.
      if (posix && child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      child.stdin.destroy();
      child.stdout.destroy();
      await closed;
    }
  }
}
export class McpRegistry {
  private store;
  constructor(private dataDir = defaultGovernanceDataDir(), private onChanged?: () => void) {
    this.store = createModuleStorage(dataDir, "mcp");
  }
  private rows() {
    return this.store.readJson("connections.json", box.array()) ?? [];
  }
  private key(existingCiphertext: boolean) {
    const legacyPointerPath = this.store.resolve("mcp-seal.json");
    this.store.ensure();
    return loadOrCreateProtectedKey({ dataDir: this.dataDir, purpose: "kernel-mcp-seal",
      scope: path.resolve(this.dataDir), legacyPointerPath, existingCiphertext }).key;
  }
  private seal(c: SynMcpConnectionConfig): Box {
    const { nonceB64, tagB64, dataB64 } = sealGcm(this.key(this.rows().length > 0), JSON.stringify(c), c.id);
    return {
      id: c.id,
      iv: nonceB64,
      tag: tagB64,
      ciphertext: dataB64,
    };
  }
  private open(row: Box) {
    return config.parse(JSON.parse(unsealGcm(this.key(true), row, row.id).toString("utf8")));
  }
  private find(id: string, rows = this.rows()) {
    const b = rows.find((row) => row.id === id);
    if (!b) throw fault(404, "Unknown MCP connection");
    return b;
  }
  private prepare(raw: unknown, old?: SynMcpConnectionConfig, probe = false) {
    const input = z.record(z.string(), z.unknown()).parse(raw);
    const c = config.parse({
      ...old,
      ...input,
      id: old?.id ?? randomUUID(),
      createdAt: old?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
    });
    if (input.transport !== undefined) restoreTransport(c.transport, old);
    validate(c);
    const changedTransport = input.transport !== undefined && JSON.stringify(c.transport) !== JSON.stringify(old?.transport);
    if (probe || !old || changedTransport || (c.enabled && !old.enabled)) assertInstallReview(c, old);
    return c;
  }
  private unique(c: SynMcpConnectionConfig, rows: Box[]) {
    for (const row of rows) {
      if (row.id === c.id) continue;
      let existing: SynMcpConnectionConfig;
      try { existing = this.open(row); } catch { continue; }
      if (existing.name === c.name) throw fault(409,"Duplicate MCP name");
    }
  }
  /** Kernel-only plaintext view; never serialize into API responses or logs. */
  listEnabledForSession() {
    const result: SynMcpConnectionConfig[] = [];
    for (const row of this.rows()) {
      try { const c = this.open(row); if (c.enabled) result.push(validate(c)); }
      catch { console.warn("Skipping unavailable managed MCP connection"); }
    }
    return result;
  }
  list() {
    return this.rows().map((row) => {
      try {
        return publicConfig(this.open(row));
      } catch {
        return { id: row.id, name: "(需重新填写凭据)", locked: true as const, enabled: false };
      }
    });
  }
  get(id: string) {
    return publicConfig(this.open(this.find(id)));
  }
  private save(input: unknown, id?: string) {
    return withModuleFileLock(this.store, "connections.json", () => {
      const rows = this.rows();
      let old: SynMcpConnectionConfig | undefined;
      if (id !== undefined) {
        const row = this.find(id,rows);
        try { old = this.open(row); }
        catch {
          const complete = z.object({name:z.string().trim().min(1),transport}).safeParse(input);
          if (!complete.success || JSON.stringify(input).includes(hidden))
            throw fault(400,"连接已锁定，请重新填写完整名称、传输配置和凭据，不能使用 [REDACTED] 占位符");
        }
      }
      const c = this.prepare(input, old);
      if (id !== undefined) c.id = id;
      this.unique(c, rows);
      this.store.writeJson("connections.json", [...rows.filter((b) => b.id !== c.id), this.seal(c)]);
      this.onChanged?.();
      return publicConfig(c);
    });
  }
  create(input: unknown) {
    return this.save(input);
  }
  update(id: string, patch: unknown) {
    return this.save(patch, id);
  }
  delete(id: string) {
    return withModuleFileLock(this.store, "connections.json", () => {
      const rows = this.rows(),
        b = this.find(id, rows);
      this.store.writeJson(
        "connections.json",
        rows.filter((r) => r !== b),
      );
      this.onChanged?.();
      return b;
    });
  }
  restoreFromTrash(snapshot: unknown) {
    return withModuleFileLock(this.store, "connections.json", () => {
      const b = box.parse(snapshot),
        c = validate(this.open(b)),
        rows = this.rows();
      if (rows.some((r) => r.id === b.id)) throw fault(409, "Duplicate MCP id");
      if (c.enabled) assertInstallReview(c, c);
      this.unique(c, rows);
      this.store.writeJson("connections.json", [...rows, b]);
      this.onChanged?.();
      return publicConfig(c);
    });
  }
  async probeMcpConnection(candidate: unknown, existingId?: string) {
    const c = this.prepare(candidate, existingId ? this.open(this.find(existingId)) : undefined, true);
    const start = Date.now(),
      config = publicConfig(c),
      t = c.transport;
    const credentials = probeCredentialValues(t);
    let reachable = false,
      statusCode: number | undefined;
    try {
      let data: ProbeData = {};
      if (t.type === "stdio") {
        data = await stdioProbe(t, c.timeoutMs);
      } else {
        const res = await fetch(t.url, {
          method: t.type === "http" ? "POST" : "GET",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            ...t.headers,
          },
          body: t.type === "http" ? JSON.stringify(init) : undefined,
          signal: AbortSignal.timeout(c.timeoutMs),
          redirect: "manual",
        });
        reachable = true;
        statusCode = res.status;
        if (!res.ok) {
          await res.body?.cancel();
          const statusText = maskKnownSecrets(res.statusText.split(/[\r\n]/, 1)[0], credentials).slice(0, 160);
          throw Error("MCP HTTP " + res.status + " " + statusText);
        }
        data = await readHandshake(res, t);
      }
      return {
        ok: true,
        reachable: true,
        latencyMs: Date.now() - start,
        ...publicProbeData(data, credentials),
        statusCode,
        config,
      };
    } catch (e) {
      return {
        ok: false,
        reachable,
        statusCode,
        latencyMs: Date.now() - start,
        error: e instanceof Error && (e.message === "MCP probe timed out" || /^MCP HTTP [1-5]\d\d /.test(e.message)) ? e.message : "MCP probe failed",
        config,
      };
    }
  }
}
export function probeMcpConnection(candidate: unknown, existingId?: string, dataDir?: string) {
  return new McpRegistry(dataDir).probeMcpConnection(candidate, existingId);
}
