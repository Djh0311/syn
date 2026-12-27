import { compareAgentVersions } from "../shared/contracts/agentUpdates";
import { annotateModelCatalog } from "../infra/gateway/ssot";
import { FileProjectionCache } from "../infra/fileProjectionCache";
import { readUnifiedConfigLocal } from "../infra/config/unifiedConfigStore";
import { defaultClaudeModels, detectClaudeBinary } from "./claudeAdapter";
import { findExecutable } from "./processHelpers";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { AcpEntryDescriptor, AcpModelDescriptor } from "../shared/protocol";

export function detectDevinBinary(env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): string | undefined {
  if (env.SYN_DEVIN_BIN !== undefined) {
    const explicit = env.SYN_DEVIN_BIN.trim();
    if (!explicit) return undefined;
    return findExecutable([explicit]);
  }
  const names = process.platform === "win32" ? ["devin.exe", "devin.cmd", "devin"] : ["devin"];
  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const dirs = [path.join(homeDir, ".local", "bin"), ...pathDirs];
  return findExecutable(dirs.flatMap((d) => names.map((n) => path.join(d, n))));
}

function sameFileIdentity(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

export function isOfficialDevinCommand(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const base = path.basename(command || "").toLowerCase();
  if (base === "devin" || base === "devin.exe" || base === "devin.cmd") return true;
  const detected = detectDevinBinary(env);
  return !!detected && path.isAbsolute(command) && sameFileIdentity(command, detected);
}

export function isOfficialDevinEntry(entry: Pick<AcpEntryDescriptor, "id" | "command">): boolean {
  // Identity belongs to the final executable, not merely to a well-known entry
  // id. This catches active-slot replacement, differently named symlinks and
  // SYN_DEVIN_BIN, and prevents a pool id from laundering an official binary
  // into pool automation semantics.
  if (entry.id === "devin" || entry.id === "devin-cli") return true;
  return isOfficialDevinCommand(entry.command || "");
}

export function detectFactoryBinary(env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): string | undefined {
  if (env.SYN_FACTORY_BIN !== undefined) {
    const explicit = env.SYN_FACTORY_BIN.trim();
    return explicit ? findExecutable([explicit]) : undefined;
  }
  const names = process.platform === "win32" ? ["droid.exe", "droid.cmd", "droid"] : ["droid"];
  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const dirs = [...new Set([path.join(homeDir, ".local", "bin"), ...pathDirs, "/usr/local/bin", "/opt/homebrew/bin"])];
  return findExecutable(dirs.flatMap((d) => names.map((n) => path.join(d, n))));
}

export function isOfficialFactoryCommand(command: string, env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): boolean {
  const base = path.basename(command || "").toLowerCase();
  if (base === "droid" || base === "droid.exe" || base === "droid.cmd") return true;
  const detected = detectFactoryBinary(env, homeDir);
  return !!detected && path.isAbsolute(command) && sameFileIdentity(command, detected);
}

export function isOfficialFactoryEntry(entry: Pick<AcpEntryDescriptor, "id" | "command">): boolean {
  if (entry.id === "factory" || entry.id === "droid") return true;
  return isOfficialFactoryCommand(entry.command || "");
}

export function detectCursorBinary(env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): string | undefined {
  if (env.SYN_CURSOR_BIN !== undefined) {
    const explicit = env.SYN_CURSOR_BIN.trim();
    return explicit ? findExecutable([explicit]) : undefined;
  }
  const names = process.platform === "win32"
    ? ["cursor-agent.exe", "cursor-agent.cmd", "agent.exe", "agent.cmd", "agent"]
    : ["agent", "cursor-agent"];
  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const dirs = [...new Set([path.join(homeDir, ".local", "bin"), ...pathDirs, "/usr/local/bin", "/opt/homebrew/bin"])];
  return findExecutable(dirs.flatMap((d) => names.map((n) => path.join(d, n))));
}

export function isOfficialCursorCommand(command: string, env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): boolean {
  const base = path.basename(command || "").toLowerCase();
  if (["agent", "agent.exe", "agent.cmd", "cursor-agent", "cursor-agent.exe", "cursor-agent.cmd"].includes(base)) return true;
  const detected = detectCursorBinary(env, homeDir);
  return !!detected && path.isAbsolute(command) && sameFileIdentity(command, detected);
}

export function isOfficialCursorEntry(entry: Pick<AcpEntryDescriptor, "id" | "command">): boolean {
  if (entry.id === "cursor" || entry.id === "cursor-agent") return true;
  return isOfficialCursorCommand(entry.command || "");
}

export function isLegacySunsetEntryId(id: string): boolean {
  const clean = id.trim();
  return clean === "hermes" || /^hermes[:-]/i.test(clean);
}

function listNvmBinDirs(homeDir: string): string[] {
  const versionsDir = path.join(homeDir, ".nvm", "versions", "node");
  try {
    if (!fs.existsSync(versionsDir)) return [];
    return fs
      .readdirSync(versionsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => compareAgentVersions(b, a))
      .map((v) => path.join(versionsDir, v, "bin"));
  } catch {
    return [];
  }
}

export function detectOpenCodeBinary(env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): string | undefined {
  if (env.SYN_OPENCODE_BIN !== undefined) {
    const explicit = env.SYN_OPENCODE_BIN.trim();
    if (!explicit) return undefined;
    return findExecutable([explicit]);
  }
  const names = process.platform === "win32" ? ["opencode.exe", "opencode.cmd", "opencode"] : ["opencode"];
  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const dirs = [
    ...new Set([
      ...pathDirs,
      path.join(homeDir, ".opencode", "bin"),
      path.join(homeDir, ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      path.join(homeDir, ".bun", "bin"),
      ...[
        env.PNPM_HOME?.trim(),
        path.join(homeDir, ".local", "share", "pnpm"),
        path.join(homeDir, "Library", "pnpm"),
        path.join(homeDir, ".npm-global", "bin"),
        env.NVM_BIN?.trim(),
      ].filter((d): d is string => Boolean(d)),
      ...listNvmBinDirs(homeDir),
    ]),
  ];
  return findExecutable(dirs.flatMap((d) => names.map((n) => path.join(d, n))));
}

export function detectOmpBinary(env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): string | undefined {
  if (env.SYN_OMP_BIN !== undefined) {
    const explicit = env.SYN_OMP_BIN.trim();
    return explicit ? findExecutable([explicit]) : undefined;
  }
  const names = process.platform === "win32" ? ["omp.exe", "omp.cmd", "omp"] : ["omp"];
  const dirs = [
    ...(env.PATH ?? "").split(path.delimiter).filter(Boolean),
    path.join(homeDir, ".local", "bin"), path.join(homeDir, ".bun", "bin"),
    path.join(homeDir, ".omp", "bin"), "/opt/homebrew/bin", "/usr/local/bin",
    ...listNvmBinDirs(homeDir),
  ];
  return findExecutable(dirs.flatMap((d) => names.map((n) => path.join(d, n))));
}

function isOpenCodeBinaryName(command: string): boolean {
  return /^(?:opencode|opencode\.exe|opencode\.cmd)$/i.test(path.basename(command || ""));
}

export function isOfficialOpenCodeCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
): boolean {
  if (isOpenCodeBinaryName(command)) return true;
  const detected = detectOpenCodeBinary(env, homeDir);
  return !!detected && path.isAbsolute(command) && sameFileIdentity(command, detected);
}

export function isOfficialOpenCodeEntry(
  entry: Pick<AcpEntryDescriptor, "id" | "command">,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
): boolean {
  if (entry.id === "opencode" || /^opencode[:-]/i.test(entry.id)) return true;
  return isOfficialOpenCodeCommand(entry.command || "", env, homeDir);
}

function applyEntryIdentity<T extends Entry>(entry: T): T {
  if (isOfficialDevinEntry(entry)) {
    entry.isolated = true;
    entry.automationAllowed = false;
    if (!entry.args?.length && /^(?:devin|devin\.exe|devin\.cmd)$/i.test(path.basename(entry.command))) {
      entry.args = ["acp", "--process-model", "in-process"];
    }
    if (!entry.label || /^devin$/i.test(entry.label.trim())) {
      entry.label = "Devin（官方 CLI）";
    }
  } else if (isOfficialFactoryEntry(entry)) {
    entry.isolated = true;
    entry.automationAllowed ??= true;
    if (!entry.args?.length && /^(?:droid|droid\.exe|droid\.cmd)$/i.test(path.basename(entry.command))) {
      entry.args = ["acp", "--no-telemetry", "--no-cloud-sync"];
    }
    entry.capabilities = {
      nativeCompact: entry.capabilities?.nativeCompact ?? false,
      mcp: entry.capabilities?.mcp ?? true,
      loadSession: entry.capabilities?.loadSession ?? true,
      cancel: entry.capabilities?.cancel ?? true,
    };
    if (!entry.label || /^(?:factory|droid)$/i.test(entry.label.trim())) {
      entry.label = "Factory（官方 CLI）";
    }
  } else if (isOfficialCursorEntry(entry)) {
    entry.isolated = true;
    entry.automationAllowed ??= true;
    if (!entry.args?.length && /^(?:agent|agent\.exe|agent\.cmd|cursor-agent|cursor-agent\.exe|cursor-agent\.cmd)$/i.test(path.basename(entry.command))) {
      entry.args = ["acp"];
    }
    entry.capabilities = {
      nativeCompact: entry.capabilities?.nativeCompact ?? false,
      mcp: entry.capabilities?.mcp ?? true,
      loadSession: entry.capabilities?.loadSession ?? true,
      cancel: entry.capabilities?.cancel ?? true,
    };
    if (!entry.label || /^(?:cursor|cursor-agent)$/i.test(entry.label.trim())) {
      entry.label = "Cursor（官方 CLI）";
    }
  } else if (entry.id === "omp") {
    entry.isolated = true;
    entry.automationAllowed ??= true;
    if (!entry.args?.length) entry.args = ["acp"];
    if (!entry.label) entry.label = "OMP";
  } else if (isOfficialOpenCodeEntry(entry)) {
    entry.isolated = true;
    entry.automationAllowed ??= true;
    if (!entry.args?.length && isOpenCodeBinaryName(entry.command)) {
      entry.args = ["acp"];
    }
    entry.capabilities = {
      nativeCompact: entry.capabilities?.nativeCompact ?? false,
      mcp: entry.capabilities?.mcp ?? true,
      loadSession: entry.capabilities?.loadSession ?? true,
      cancel: entry.capabilities?.cancel ?? true,
    };
    if (!entry.label || /^opencode$/i.test(entry.label.trim())) {
      entry.label = "OpenCode";
    }
  }
  return entry;
}
const Entry = AcpEntryDescriptor.extend({
  installed: z.boolean().default(true),
  models: z.unknown().optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  mcpServers: z.array(z.json()).optional(),
  label: z.string().optional(),
});
export type Entry = AcpEntryDescriptor & {
  args?: string[];
  env?: NodeJS.ProcessEnv;
  mcpServers?: unknown[];
};
const activeVersionsSchema = z.record(z.string(), z.union([z.string(), z.object({ command: z.string() })]));
const activeVersionsCache = new FileProjectionCache<Record<string, string | { command: string }>>({
  maxEntries: 8,
  freeze: false,
  rejectSymlink: false,
});

function readActiveVersionsCached(filePath: string): Record<string, string | { command: string }> | undefined {
  try {
    return activeVersionsCache.getOrProject(filePath, (bytes) =>
      activeVersionsSchema.parse(JSON.parse(bytes.toString("utf8"))),
    );
  } catch {
    return undefined;
  }
}

function readLocalMachineIdForEntries(dataDir: string): string | undefined {
  try {
    const raw = fs.readFileSync(path.join(dataDir, "machine.json"), "utf8");
    const id = (JSON.parse(raw) as { machineId?: unknown })?.machineId;
    return typeof id === "string" && id.trim() ? id.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function resolveLocalCliPathOverride(
  dataDir: string,
  machineId: string,
  entryId: string,
): string | undefined {
  const mid = machineId.trim();
  const eid = entryId.trim();
  if (!dataDir || !mid || !eid) return undefined;
  const local = readUnifiedConfigLocal(dataDir, mid);
  const raw = local?.cliPaths?.[eid] ?? (eid === "claude-cli" ? local?.cliPaths?.claude : undefined);
  const candidate = typeof raw === "string" ? raw.trim() : "";
  if (!candidate) return undefined;
  const found = findExecutable([candidate]);
  if (found) return found;
  return path.isAbsolute(candidate) && fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()
    ? candidate
    : undefined;
}

export function entries(
  dir: string,
  custom: Entry[] = [],
  file = process.env.SYN_V2_ENTRIES_FILE || path.join(dir, "entries.json"),
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
  machineId?: string,
) {
  const bin = path.join(os.homedir(), ".local/share/lenny/bin");
  const pi = fs.existsSync(path.join(bin, "lenny-pi-acp"));
  const activeVersionsPath = path.join(dir, "gateway/active-versions.json");
  // get() checks cached slot manifest keyed by file stat; already constructed runners hold a snapshot.
  const result = new class extends Map<string, Entry> {
    override get(id: string): Entry | undefined {
      const canonical = super.get(id) ?? (id === "claude-cli" ? super.get("claude") : undefined);
      const entry = canonical && canonical.id !== id ? { ...canonical, id } : canonical;
      if (!entry) return;
      const resolvedMachineId = machineId?.trim() || readLocalMachineIdForEntries(dir);
      if (resolvedMachineId) {
        const localOverride = resolveLocalCliPathOverride(dir, resolvedMachineId, id);
        if (localOverride) return applyEntryIdentity({ ...entry, command: localOverride, installed: true });
      }
      try {
        const slots = readActiveVersionsCached(activeVersionsPath);
        const slot = slots?.[id] ?? (id === "claude-cli" ? slots?.claude : undefined), command = typeof slot === "string" ? slot : slot?.command;
        if (command && path.isAbsolute(command) && fs.statSync(command).isFile()) return applyEntryIdentity({ ...entry, command, installed: true });
      } catch { /* No valid active slot: retain the configured command. */ }
      return applyEntryIdentity(entry);
    }
  }();
  for (const [id, name] of [
    ["agy", "agy-acp"],
    ["codex", "codex-acp"],
    ["lenny", pi ? "lenny-pi-acp" : "lenny-acp"],
  ]) {
    const command = path.join(bin, name),
      mcp = name !== "lenny-pi-acp";
    result.set(id, {
      id,
      label: id,
      command,
      installed: fs.existsSync(command),
      models: [],
      capabilities: { nativeCompact: name === "codex-acp" || name === "agy-acp", mcp, loadSession: true, cancel: true },
      ...(!mcp ? { capabilityNote: "pi-acp 0.0.34 不透传 mcpServers（已由 syn CLI 补齐）" } : {}),
    });
  }
  const claudeBin = detectClaudeBinary();
  result.set("claude", {
    id: "claude",
    label: "Claude Team",
    command: claudeBin || "claude",
    installed: !!claudeBin,
    transport: "claude-cli",
    isolated: true,
    supportsTerminalFallback: true,
    automationAllowed: true,
    capabilitySource: "static_seed",
    capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
    models: defaultClaudeModels(),
  });
  const devinBin = detectDevinBinary(env, homeDir);
  result.set("devin", {
    id: "devin",
    label: "Devin（官方 CLI）",
    command: devinBin || "devin",
    args: ["acp", "--process-model", "in-process"],
    installed: !!devinBin,
    isolated: true,
    automationAllowed: false,
    capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
    models: [],
  });
  const factoryBin = detectFactoryBinary(env, homeDir);
  result.set("factory", {
    id: "factory",
    label: "Factory（官方 CLI）",
    command: factoryBin || "droid",
    args: ["acp", "--no-telemetry", "--no-cloud-sync"],
    installed: !!factoryBin,
    isolated: true,
    automationAllowed: true,
    capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
    models: [],
  });
  const cursorBin = detectCursorBinary(env, homeDir);
  result.set("cursor", {
    id: "cursor",
    label: "Cursor（官方 CLI）",
    command: cursorBin || "agent",
    args: ["acp"],
    installed: !!cursorBin,
    isolated: true,
    automationAllowed: true,
    capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
    models: [],
  });
  const opencodeBin = detectOpenCodeBinary(env, homeDir);
  result.set("opencode", {
    id: "opencode",
    label: "OpenCode",
    command: opencodeBin || "opencode",
    args: ["acp"],
    installed: Boolean(opencodeBin),
    isolated: true,
    automationAllowed: true,
    capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
    models: [],
  });
  const ompBin = detectOmpBinary(env, homeDir);
  result.set("omp", {
    id: "omp", label: "OMP", command: ompBin || "omp", args: ["acp"],
    installed: Boolean(ompBin), isolated: true, automationAllowed: true,
    capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
    models: [],
  });
  if (fs.existsSync(file)) {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const rawItems = (Array.isArray(data) ? data : data.entries) as Array<Record<string, unknown>>;
    const activeItems = rawItems.filter((raw) => {
      const rawId = typeof raw?.id === "string" ? raw.id : "";
      const rawCmd = typeof raw?.command === "string" ? raw.command : "";
      const isLegacyHermes =
        isLegacySunsetEntryId(rawId) || /^(?:hermes|hermes\.exe|hermes\.cmd)$/i.test(path.basename(rawCmd));
      return !isLegacyHermes;
    });
    for (const item of z.array(Entry).parse(activeItems))
      result.set(item.id, {
        ...item,
        label: item.label ?? item.id,
        models: [],
        defaultModelId: undefined,
      });
  }
  for (const item of custom) result.set(item.id, { ...item, models: [], defaultModelId: undefined });
  for (const item of result.values()) {
    if (path.basename(item.command) === "lenny-pi-acp") {
      item.capabilities = { ...item.capabilities, mcp: false };
      item.capabilityNote = "pi-acp 0.0.34 不透传 mcpServers（已由 syn CLI 补齐）";
    }
  }
  for (const entry of result.values()) {
    entry.automationAllowed ??= true;
    if (entry.id === "claude" || entry.id === "claude-cli" || entry.transport === "claude-cli") Object.assign(entry, {
      transport: "claude-cli", isolated: true, supportsTerminalFallback: true });
    applyEntryIdentity(entry);
  }
  return result;
}
export const describe = (entry: Entry) => AcpEntryDescriptor.parse({...entry,models:annotateModelCatalog(entry.models)});

export type EnabledLennyModel = {
  id: string; key: string; name: string; vendor: string; enabledSources: string[];
  efforts?: string[]; defaultEffort?: string;
};
export function lennyModels(enabled: EnabledLennyModel[], raw: AcpModelDescriptor[]) {
  const probed = new Map(raw.map(m => [m.modelId.replace(/^lenny(?::model)?\//, ""), m]));
  return enabled
    .filter((m) => !/^swe-/i.test(m.key))
    .map(m => {
    const p = probed.get(m.key);
    const efforts = m.efforts?.length ? m.efforts : p?.efforts;
    const defaultEffort = m.defaultEffort ?? p?.defaultEffort;
    return {
      ...p,
      modelId: p?.modelId ?? "lenny/" + m.key,
      name: m.name,
      group: m.vendor,
      ...(efforts?.length ? { efforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    };
  });
}
export function agyCatalogModels(file = path.join(os.homedir(), ".local/share/lenny/agy-catalog.json")) {
  try {
    const catalog = JSON.parse(fs.readFileSync(file, "utf8"));
    return AcpModelDescriptor.array().parse(catalog.models.map((m: {modelId?: string; id?: string; name: string}) =>
      ({ modelId: m.modelId ?? m.id, name: m.name })));
  } catch { return []; }
}
