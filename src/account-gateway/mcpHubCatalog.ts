import fs from "node:fs";
import path, { join } from "node:path";
import { z } from "zod";
import type { GatewayMcpConnection } from "../shared/protocol";
import { fail, isRow, type Row } from "../infra/gateway/storage";
import { metadata, type Shape } from "./metadata";
import { McpVault, atomicWriteSync, withSyncLock } from "./mcpVault";
import { McpOAuthManager, safeMcpUrl } from "./mcpOAuth";
import { HttpMcpGuard } from "./mcpHttpGuard";
import { StdioMcpGuard, type McpLog } from "./mcpStdioGuard";

export type McpHubOptions = {
  stateDir?: string;
  dataDir?: string;
  configHome?: string;
  fetch?: typeof fetch;
  kernelBaseUrl?: string;
  kernelAuthToken?: string;
  codeModeWorkerPath?: string;
  codeModeExecPath?: string;
  codeModeElectronRunAsNode?: boolean;
  codeModeIdleRecycleMs?: number;
};
export type McpHubConnection = GatewayMcpConnection;
export type McpServiceConfig = {
  id: string;
  name?: string;
  description?: string;
  enabled?: boolean;
  allowWrite?: boolean;
  transport: "stdio" | "http" | "sse";
  url?: string;
  command?: string | string[];
  args?: string[];
  startupTimeout?: number;
  local?: boolean;
};

export const manifest = z.object({
  id: z
    .string()
    .regex(/^[a-z\d][\w.-]{0,100}$/i)
    .optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  enabled: z.boolean().optional(),
  allowWrite: z.boolean().optional(),
  authType: z.string().optional(),
  transport: z.string().optional(),
  command: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
  args: z.array(z.string()).optional(),
  argv: z.array(z.string()).min(1).optional(),
  execArgv: z.array(z.string()).optional(),
  nodeDir: z.string().optional(),
  url: z.string().optional(),
  startupTimeout: z.number().positive().optional(),
  local: z.boolean().optional(),
  bridge: z.unknown().optional(),
});
export const serviceConfig = manifest.extend({
  id: z.string().regex(/^[a-z\d][\w.-]{0,100}$/i),
  transport: z.enum(["stdio", "http", "sse"]),
});
export type Manifest = z.infer<typeof manifest>;
export type Kind = "stdio" | "http" | "sse" | "bridge" | "custom";

export class HubHttpGuard extends HttpMcpGuard {
  inFlight = 0;
  override async request(frame: Row) {
    this.inFlight++;
    try { return await super.request(frame); }
    finally { this.inFlight--; }
  }
}

export type Entry = {
  info: GatewayMcpConnection;
  guard?: StdioMcpGuard | HttpMcpGuard;
  kind: Kind;
  url?: string;
  command?: string[];
  inlineSource?: string;
  cwd?: string;
  startupTimeout?: number;
  source: "disk" | "library" | "custom";
  legacyNoTarget?: boolean;
  previouslyConnected?: boolean;
  expectsOAuth?: boolean;
  lastError?: string;
  lastCheckedAt?: string;
};

const MANIFEST_SHAPE: Shape = {
  authType: true,
  id: true,
  name: true,
  description: true,
  transport: true,
  enabled: true,
  command: true,
  args: true,
  argv: true,
  execArgv: true,
  nodeDir: true,
  url: true,
  startupTimeout: true,
  local: true,
  bridge: { $scalar: true, url: true },
};
const LIBRARY_SHAPE: Shape = {
  authType: true,
  name: true,
  transport: true,
  url: true,
  command: true,
  args: true,
  startupTimeout: true,
  local: true,
  description: true,
  enabled: true,
  allowWrite: true,
};
const overrideFields = z.object({
  url: z.string().optional(),
  description: z.string().optional(),
  transport: z.enum(["http", "sse"]).optional(),
});
export type OverrideFields = z.infer<typeof overrideFields>;

const OVERRIDE_SERVICE_SHAPE: Shape = {
  id: true,
  name: true,
  description: true,
  enabled: true,
  allowWrite: true,
  transport: true,
  url: true,
  command: true,
  args: true,
  startupTimeout: true,
  local: true,
};
const libraryEntry = z.object({
  authType: z.string().optional(),
  name: z.string().min(1),
  transport: z.string().optional(),
  url: z.string().optional(),
  command: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
  args: z.array(z.string()).optional(),
  startupTimeout: z.number().positive().optional(),
  local: z.boolean().optional(),
  description: z.string().optional(),
  enabled: z.boolean().optional(),
  allowWrite: z.boolean().optional(),
});

export interface CatalogState {
  entries: Map<string, Entry>;
  overridesEnabled: Record<string, boolean>;
  overridesAllowWrite: Record<string, boolean>;
  overridesFields: Record<string, OverrideFields>;
  customConfigs: McpServiceConfig[];
}

function isNodeBinaryArg(arg: string): boolean {
  const base = path.posix.basename(arg.trim().replace(/\\/g, "/")).toLowerCase();
  return base === "node" || base === "node.exe";
}

function nodeExecutable(nodeDir?: string) {
  if (nodeDir) {
    for (const candidate of [
      join(nodeDir, "bin", "node"),
      join(nodeDir, process.platform === "win32" ? "node.exe" : "node"),
    ])
      if (fs.existsSync(candidate)) return candidate;
  }
  return process.execPath;
}

export function stdioArgv(s: {
  argv?: string[];
  execArgv?: string[];
  nodeDir?: string;
  command?: string | string[];
  args?: string[];
}) {
  if (s.argv?.length) {
    if (s.nodeDir || s.execArgv?.length) {
      const firstIsNode = isNodeBinaryArg(s.argv[0]);
      const rest = firstIsNode ? s.argv.slice(1) : s.argv;
      const exe = s.nodeDir
        ? nodeExecutable(s.nodeDir)
        : firstIsNode && path.isAbsolute(s.argv[0].replace(/\\/g, "/"))
          ? s.argv[0]
          : nodeExecutable();
      return [exe, ...(s.execArgv ?? []), ...rest];
    }
    return [...s.argv];
  }
  if (s.command)
    return Array.isArray(s.command)
      ? [...s.command]
      : [s.command, ...(s.args ?? [])];
  return undefined;
}

function manifestUrl(s: Manifest) {
  const bridge = s.bridge;
  const bridgeUrl =
    bridge && typeof bridge === "object" && !Array.isArray(bridge)
      ? (bridge as { url?: unknown }).url
      : typeof bridge === "string"
        ? bridge
        : undefined;
  const raw = s.url ?? (typeof bridgeUrl === "string" ? bridgeUrl : undefined);
  if (!raw) return undefined;
  try {
    return safeMcpUrl(raw).href;
  } catch {
    return undefined;
  }
}

export function checkedServiceUrl(raw: string) {
  let url: URL;
  try { url = safeMcpUrl(raw); } catch { return fail("Invalid service URL"); }
  return url.href;
}

export function decodeURIComponentSafe(value: string) {
  try { return decodeURIComponent(value); } catch { return value; }
}

export function publicEntryUrl(e: Entry, vault: McpVault) {
  if (!e.url) return undefined;
  try {
    const u = safeMcpUrl(e.url);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return vault.redact(u.href);
  } catch {
    return undefined;
  }
}

function overrideDir(stateDir?: string) {
  return stateDir ? join(stateDir, "mcp") : undefined;
}

function loadOverrides(stateDir: string | undefined, state: CatalogState) {
  const dir = overrideDir(stateDir);
  if (!dir || !stateDir || !fs.existsSync(join(dir, "overrides.json"))) return;
  try {
    const raw = metadata(stateDir, "mcp/overrides.json", {
      enabled: { "*": true },
      allowWrite: { "*": true },
      fields: { "*": { url: true, description: true, transport: true } },
      services: OVERRIDE_SERVICE_SHAPE,
    });
    if (raw && typeof raw === "object") {
      const enabled = (raw as Row).enabled;
      if (enabled && typeof enabled === "object")
        for (const [id, value] of Object.entries(enabled))
          if (typeof value === "boolean") state.overridesEnabled[id] = value;
      const allowWrite = (raw as Row).allowWrite;
      if (allowWrite && typeof allowWrite === "object")
        for (const [id, value] of Object.entries(allowWrite))
          if (typeof value === "boolean") state.overridesAllowWrite[id] = value;
      const fields = (raw as Row).fields;
      if (isRow(fields)) for (const [id, value] of Object.entries(fields)) {
        const parsed = overrideFields.safeParse(value);
        if (!parsed.success) continue;
        try {
          const { url, description, transport } = parsed.data;
          state.overridesFields[id] = {
            url: url === undefined ? undefined : checkedServiceUrl(url),
            description,
            ...(transport ? { transport } : {}),
          };
        } catch { /* Ignore malformed overrides. */ }
      }
      const services = (raw as Row).services;
      if (Array.isArray(services))
        for (const item of services) {
          const parsed = serviceConfig.safeParse(item);
          if (parsed.success) state.customConfigs.push(parsed.data);
        }
    }
  } catch {
    /* Overrides are optional state; a malformed file is ignored. */
  }
}

export function persistOverrides(stateDir: string | undefined, state: CatalogState) {
  const dir = overrideDir(stateDir);
  if (!dir) return;
  const body = JSON.stringify(
    {
      enabled: state.overridesEnabled,
      ...(Object.keys(state.overridesAllowWrite).length ? { allowWrite: state.overridesAllowWrite } : {}),
      fields: state.overridesFields,
      services: state.customConfigs,
    },
    null,
    2,
  );
  withSyncLock(join(dir, "overrides.lock"), () =>
    atomicWriteSync(join(dir, "overrides.json"), body, 0o600),
  );
}

function loadDisk(root: string, entries: Map<string, Entry>) {
  const dir = join(root, "mcp/services");
  if (!fs.existsSync(dir)) return;
  const files = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const f of files) {
    if (
      !f.isFile() ||
      !/\.json$/.test(f.name) ||
      /(?:^|[._-])(?:auth|oauth|credentials?|tokens?|env)(?=[._-]|$)/i.test(f.name)
    )
      continue;
    try {
      const raw = metadata(root, "mcp/services/" + f.name, MANIFEST_SHAPE);
      const s = manifest.parse({ ...raw, id: raw.id ?? f.name.slice(0, -5) });
      const id = s.id!,
        name = s.name || id,
        description = s.description ?? "";
      const command = stdioArgv(s);
      const url = manifestUrl(s);
      let inlineSource: string | undefined;
      const transportText = s.transport ?? "";
      let kind: Kind;
      if (url) kind = /sse/i.test(transportText) ? "sse" : "http";
      else if (command?.[0]) kind = "stdio";
      else if (s.bridge !== undefined || transportText === "bridge")
        kind = "bridge";
      else if (/sse|http/i.test(transportText)) kind = "http";
      else if (transportText === "stdio") kind = "stdio";
      else kind = "custom";
      const legacyNoTarget = (kind === "http" || kind === "bridge") && !url;
      const info: GatewayMcpConnection = {
        id,
        name,
        description,
        transport: kind,
        enabled: s.enabled !== false,
        status: "stopped",
        toolCount: null,
        detail: legacyNoTarget
          ? "使用原桥接，本机尚未代理"
          : "尚未连接",
      };
      entries.set(id, {
        info,
        kind,
        url,
        command,
        inlineSource,
        cwd: dir,
        startupTimeout: s.startupTimeout,
        source: "disk",
        expectsOAuth: s.authType === "oauth",
        legacyNoTarget,
      });
    } catch {
      /* Ignore incomplete manifests. */
    }
  }
}

function stableId(entries: Map<string, Entry>, name: string) {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "service";
  let id = base,
    i = 2;
  while (entries.has(id)) id = base + "-" + i++;
  return id;
}

// A native library definition wins over a legacy disk bridge entry matched
// case-insensitively by name; the disk id stays stable across the swap.
function applyLibraryEntry(entries: Map<string, Entry>, s: z.infer<typeof libraryEntry>) {
  const lower = s.name.trim().toLowerCase();
  const matched = [...entries.values()].find(
    (e) =>
      e.info.id.toLowerCase() === lower ||
      (e.info.name ?? "").toLowerCase() === lower,
  );
  const url = s.url ? safeMcpUrl(s.url).href : undefined;
  const command = stdioArgv(s);
  const id = matched?.info.id ?? stableId(entries, s.name.trim());
  const description = s.description ?? "";
  if (matched) {
    if (matched.source !== "disk") return;
    if (url) {
      matched.kind = /sse/i.test(s.transport ?? "") ? "sse" : "http";
      matched.url = url;
      matched.command = undefined;
    } else if (command?.[0]) {
      matched.kind = "stdio";
      matched.command = command;
      matched.url = undefined;
    } else return;
    matched.source = "library";
    if (s.authType !== undefined) matched.expectsOAuth = s.authType === "oauth";
    matched.inlineSource = undefined;
    matched.legacyNoTarget = false;
    matched.info.transport = matched.kind;
    matched.info.detail = "尚未连接";
    if (s.description !== undefined) matched.info.description = s.description;
    if (s.enabled !== undefined) matched.info.enabled = s.enabled;
    if (s.startupTimeout) matched.startupTimeout = s.startupTimeout;
    return;
  }
  let kind: Kind;
  if (url) kind = /sse/i.test(s.transport ?? "") ? "sse" : "http";
  else if (command?.[0]) kind = "stdio";
  else kind = "custom";
  entries.set(id, {
    info: {
      id,
      name: s.name.trim(),
      description,
      transport: kind,
      enabled: s.enabled !== false,
      ...(s.allowWrite !== undefined ? { allowWrite: s.allowWrite } : {}),
      status: "stopped",
      toolCount: null,
      detail: "尚未连接",
    },
    kind,
    url,
    command,
    startupTimeout: s.startupTimeout,
    source: "library",
    expectsOAuth: s.authType === "oauth",
  });
}

function loadLibrary(root: string, entries: Map<string, Entry>) {
  const list: unknown[] = [];
  for (const [file, key] of [
    ["library.json", "mcp"],
    ["mcp/library.json", "services"],
  ] as const) {
    try {
      const wrapped = metadata(root, file, { [key]: LIBRARY_SHAPE });
      const rawEntries = isRow(wrapped) ? wrapped[key] : undefined;
      if (Array.isArray(rawEntries)) {
        list.push(...rawEntries);
        continue;
      }
      if (file === "mcp/library.json") {
        const bare = metadata(root, file, LIBRARY_SHAPE);
        if (Array.isArray(bare)) list.push(...bare);
        else if (isRow(bare)) list.push(bare);
      }
    } catch {
      /* Ignore unreadable or absent library manifest. */
    }
  }
  for (const raw of list) {
    try {
      applyLibraryEntry(entries, libraryEntry.parse(raw));
    } catch {
      /* Ignore incomplete library entries. */
    }
  }
}

export function addCustomService(entries: Map<string, Entry>, config: McpServiceConfig) {
  const s = serviceConfig.parse(config);
  const url = s.url ? safeMcpUrl(s.url).href : undefined;
  const command = stdioArgv(s);
  const kind: Kind =
    s.transport === "stdio" ? "stdio" : s.transport === "sse" ? "sse" : "http";
  const name = s.name || s.id;
  entries.set(s.id, {
    info: {
      id: s.id,
      name,
      description: s.description ?? "",
      transport: kind,
      enabled: s.enabled !== false,
      ...(s.allowWrite !== undefined ? { allowWrite: s.allowWrite } : {}),
      status: "stopped",
      toolCount: null,
      detail: "尚未连接",
    },
    kind,
    url,
    command,
    startupTimeout: s.startupTimeout,
    source: "custom",
  });
}

export function applyEntryFields(e: Entry, { url, description, transport }: OverrideFields) {
  if (transport && url !== undefined) {
    e.kind = transport;
    e.url = url;
    e.command = undefined;
    e.inlineSource = undefined;
    e.info.transport = transport;
    if (e.legacyNoTarget) e.info.detail = "尚未连接";
    e.legacyNoTarget = false;
  } else if (url !== undefined && (e.kind === "http" || e.kind === "sse" || e.kind === "bridge")) {
    e.url = url;
    if (e.kind === "bridge") e.kind = "http";
    e.info.transport = e.kind;
    if (e.legacyNoTarget) e.info.detail = "尚未连接";
    e.legacyNoTarget = false;
  }
  if (description !== undefined) e.info.description = description;
}

export function hydrateCatalogEntries(
  lenny: string,
  opts: McpHubOptions | undefined,
  state: CatalogState,
  onBeforeOverrides?: (entries: ReadonlyMap<string, Entry>) => void,
) {
  loadOverrides(opts?.stateDir, state);
  loadDisk(lenny, state.entries);
  const roots = [opts?.configHome, lenny].filter(
    (r, i, a): r is string => !!r && a.indexOf(r) === i,
  );
  for (const root of roots) loadLibrary(root, state.entries);
  for (const config of state.customConfigs) {
    // Discovered services must remain present even if a stale custom id collides.
    if (!state.entries.has(config.id)) addCustomService(state.entries, config);
  }
  onBeforeOverrides?.(state.entries);
  for (const e of state.entries.values()) {
    if (Object.hasOwn(state.overridesEnabled, e.info.id))
      e.info.enabled = state.overridesEnabled[e.info.id];
    if (Object.hasOwn(state.overridesAllowWrite, e.info.id))
      e.info.allowWrite = state.overridesAllowWrite[e.info.id];
    const fields = state.overridesFields[e.info.id];
    if (fields && e.source !== "custom") applyEntryFields(e, fields);
  }
}

export interface GuardBuildContext {
  vault: McpVault;
  oauth: McpOAuthManager;
  temporaryGuards: Map<Entry, NonNullable<Entry["guard"]>>;
  initMs?: number;
  requestMs?: number;
  onLog?: McpLog;
  fetchImpl?: typeof fetch;
}

export function buildEntryGuard(e: Entry, ctx: GuardBuildContext) {
  ctx.temporaryGuards.get(e)?.close();
  e.guard?.close();
  e.guard = undefined;
  if (!e.info.enabled || e.legacyNoTarget) return;
  const id = e.info.id;
  if ((e.kind === "http" || e.kind === "sse") && e.url) {
    e.guard = new HubHttpGuard(
      id,
      e.url,
      e.kind,
      ctx.vault,
      ctx.oauth,
      (url, init) => {
        // A shared rotation can finish after this transport was closed.
        init?.signal?.throwIfAborted();
        return (ctx.fetchImpl ?? fetch)(url, init);
      },
      e.startupTimeout ?? ctx.initMs,
      ctx.requestMs,
    );
  } else if (e.kind === "stdio" && e.command?.[0]) {
    e.guard = new StdioMcpGuard(
      e.command[0],
      e.command.slice(1),
      e.startupTimeout ?? ctx.initMs,
      ctx.requestMs,
      e.cwd,
      ctx.onLog && ((level, msg) => ctx.onLog!(level, id + " " + msg)),
      {
        env: () => {
          const env = ctx.vault.get(id)?.env;
          if (!env) return undefined;
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(env))
            if (typeof v === "string") out[k] = v;
          return Object.keys(out).length ? out : undefined;
        },
        inlineSource: e.inlineSource,
        redact: (text) => ctx.vault.redact(text, id),
      },
    );
  }
}
