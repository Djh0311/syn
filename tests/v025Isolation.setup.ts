import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Vitest loads setupFiles before importing any test module (and therefore before
// production modules in those tests). Point every host-derived location at a
// private root so import-time HOME/XDG/secret-backend reads cannot touch the
// developer machine even when a module keeps global state.
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "syn-v025-env-"));
const CLEANUP_REGISTRY_KEY = Symbol.for("syn.v025Isolation.cleanupRegistry");
type CleanupRegistry = {
  roots: Set<string>;
  registered: boolean;
};
const globalRegistryHost = globalThis as typeof globalThis & { [CLEANUP_REGISTRY_KEY]?: CleanupRegistry };
const cleanupRegistry: CleanupRegistry = (globalRegistryHost[CLEANUP_REGISTRY_KEY] ??= {
  roots: new Set<string>(),
  registered: false,
});
cleanupRegistry.roots.add(root);

function cleanupOwnedRoots(): void {
  for (const dir of [...cleanupRegistry.roots]) {
    cleanupRegistry.roots.delete(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        process.stderr.write(`[v025Isolation] failed to remove ${dir}: ${String(error)}\n`);
      }
    }
  }
}

if (!cleanupRegistry.registered) {
  cleanupRegistry.registered = true;
  process.once("exit", cleanupOwnedRoots);
  const onSignal = (signal: NodeJS.Signals): void => {
    cleanupOwnedRoots();
    if (process.listenerCount(signal) === 0) {
      process.kill(process.pid, signal);
    }
  };
  process.once("SIGINT", () => onSignal("SIGINT"));
  process.once("SIGTERM", () => onSignal("SIGTERM"));
}
const dirs = {
  HOME: path.join(root, "home"),
  TMPDIR: path.join(root, "tmp"),
  XDG_CONFIG_HOME: path.join(root, "config"),
  XDG_CACHE_HOME: path.join(root, "cache"),
  XDG_DATA_HOME: path.join(root, "share"),
  XDG_STATE_HOME: path.join(root, "state"),
  XDG_RUNTIME_DIR: path.join(root, "run"),
  LENNY_HOME: path.join(root, "lenny"),
  MAGPIE_CONFIG_DIR: path.join(root, "magpie"),
  PI_CODING_AGENT_DIR: path.join(root, "pi-agent"),
  SYN_V2_RADAR_DIR: path.join(root, "radar"),
};
for (const value of Object.values(dirs)) fs.mkdirSync(value, { recursive: true, mode: 0o700 });
fs.chmodSync(dirs.XDG_RUNTIME_DIR, 0o700);
for (const [key, value] of Object.entries(dirs)) process.env[key] = value;
process.env.SYN_SECRET_STORE = "file";
for (const key of [
  "SYN_GATEWAY_BACKEND", "SYN_SELECTOR_OVERRIDES", "SYN_ACP_NO_HOLD_END_TURN", "SYN_V2_ENTRIES_FILE", "SYN_V2_AUTH_TOKEN", "SYN_V2_CLAUDE_BIN",
  "SYN_DEVIN_BIN", "MAGPIE_BIN", "SYN_GATEWAY_URL", "SYN_OWN_GATEWAY_URL", "SYN_OWN_MCP_URL", "SYN_PI_TRUSTED_GATEWAY_ORIGIN",
  "LENNY_GATEWAY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
  "SYN_V2_DATA_DIR", "SYN_V2_PORT", "SYN_V2_CDP_PORT", "SYN_V2_KB_DIR", "SYN_V2_KB_PUBLISH_REMOTE", "SYN_V2_KB_ALLOW_DEFAULT_CENTER",
  "SYN_V2_KB_WRITE_MODE", "SYN_V2_READONLY_MACHINE", "GIT_SSH_COMMAND", "SYN_V2_ALLOW_FAKE_SSH",
]) delete process.env[key];
for (const key of Object.keys(process.env)) {
  if (
    key.startsWith("SYN_FEISHU_") ||
    key.startsWith("SYN_SENTRY_") ||
    key.startsWith("SYN_V2_KB_PRIMARY") ||
    key.startsWith("SYN_V2_RESTIC_")
  ) {
    delete process.env[key];
  }
}
process.env.NO_PROXY = "127.0.0.1,localhost";
