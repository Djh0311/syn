import { loadRuntimeSettings } from "../config";
import type { EventBus } from "../eventBus";
import type { GatewayService } from "../gateway/gatewayService";
import { McpRegistry } from "../mcpRegistry";
import { resolveMainBundleFile, resolveNodeCommand } from "../nodeRuntime";
import type { AcpEngine } from "../acpEngine";
import { registerBuiltinSynMcpServer } from "../agent/types";

export interface McpServerEnvEntry {
  name: string;
  value: string;
}

export interface DefaultMcpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: McpServerEnvEntry[];
}

export interface McpDomainDeps {
  dir: string;
  bus: EventBus;
  customMcpServers?: unknown[];
  getGateway: () => Pick<GatewayService, "getRouting"> &
    Partial<Pick<GatewayService, "listMcpConnections">>;
}

export interface McpDomain {
  readonly mcp: McpRegistry;
  readonly defaultMcp: DefaultMcpServerSpec;
  readonly env: McpServerEnvEntry[];
  readonly botNeedsDefaultMcp: boolean;
  attachEngine(engine: AcpEngine): void;
  publishGatewayMcp(): void;
  listGatewayConnections(): Promise<unknown[]>;
}

/**
 * MCP server registry and session MCP injection domain.
 */
export function createMcpDomain(deps: McpDomainDeps): McpDomain {
  const { dir, bus } = deps;
  const mcp = new McpRegistry(dir, () => bus.emit({ type: "mcp-updated", version: Date.now() }));
  const runtime = resolveNodeCommand();
  const env: McpServerEnvEntry[] = [{ name: "SYN_V2_DATA_DIR", value: dir }];
  if (runtime.env.ELECTRON_RUN_AS_NODE) env.push({ name: "ELECTRON_RUN_AS_NODE", value: "1" });
  const defaultMcp: DefaultMcpServerSpec = {
    name: "syn",
    command: runtime.command,
    args: [resolveMainBundleFile("syn-mcp.cjs")],
    env,
  };
  registerBuiltinSynMcpServer(defaultMcp);
  const configuredBuiltinServers =
    deps.customMcpServers ??
    (process.env.SYN_V2_DISABLE_DEFAULT_MCP === "1" ? [] : [defaultMcp]);
  const botNeedsDefaultMcp =
    deps.customMcpServers === undefined &&
    !configuredBuiltinServers.some(
      (server) => (server as { name?: unknown })?.name === defaultMcp.name,
    );

  return {
    mcp,
    defaultMcp,
    env,
    botNeedsDefaultMcp,
    attachEngine(engine: AcpEngine) {
      engine.setMcpServersProvider((thread) => {
        const managed = mcp.listEnabledForSession().map((c) => {
          const t = c.transport;
          const pairs = (v: Record<string, string> = {}) =>
            Object.entries(v).map(([name, value]) => ({ name, value }));
          return t.type === "stdio"
            ? {
                name: c.name,
                command: t.command,
                args: t.args ?? [],
                env: pairs(t.env),
                ...(t.cwd ? { cwd: t.cwd } : {}),
              }
            : { type: t.type, name: c.name, url: t.url, headers: pairs(t.headers) };
        });
        const rt = loadRuntimeSettings(dir);
        const activeBackend = process.env.SYN_GATEWAY_BACKEND ?? rt.gatewayBackend;
        const ownMcp = (process.env.SYN_OWN_MCP_URL ?? rt.ownMcpUrl)?.trim();
        const autoSynHub =
          activeBackend === "own" &&
          ownMcp &&
          deps.customMcpServers === undefined &&
          process.env.SYN_V2_DISABLE_DEFAULT_MCP !== "1" &&
          !managed.some((s) => s.name === "syn-hub")
            ? [
                {
                  type: "http" as const,
                  name: "syn-hub",
                  url: `${ownMcp.replace(/\/+$/, "")}/mcp/hub`,
                  headers: [],
                },
              ]
            : [];
        const disableDefaultMcp = process.env.SYN_V2_DISABLE_DEFAULT_MCP === "1";
        const shouldInjectDefaultSyn =
          deps.customMcpServers === undefined &&
          !managed.some((s) => s.name === defaultMcp.name) &&
          (!disableDefaultMcp ||
            ((thread?.originKind === "bot" || thread?.originKind === "room") && botNeedsDefaultMcp));
        return [
          ...(shouldInjectDefaultSyn ? [defaultMcp] : []),
          ...autoSynHub,
          ...managed,
        ];
      });
    },
    publishGatewayMcp() {
      bus.emit({ type: "mcp-updated", version: Date.now() });
      bus.emit({ type: "gateway-updated", at: new Date().toISOString() });
    },
    listGatewayConnections() {
      const gateway = deps.getGateway();
      return gateway.listMcpConnections
        ? gateway.listMcpConnections()
        : gateway.getRouting().then((r) => r.mcpConnections);
    },
  };
}
