#!/usr/bin/env node
import { createBlackboxLogger, installCrashHandlers, mirrorProcessOutput, type BlackboxLogger } from "../shared/blackbox";
import { AlreadyRunningError, renderService, resolveAlreadyRunningExitCode, resolveRealHome, serviceOptions, validateServiceArgs } from "../shared/serviceUnit";
import { parseArgs } from "node:util";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { resolveLegacyLennyDir, resolveMagpieConfigDir } from "../adapters/legacy-magpie/paths";
import { RedlineBlockedError } from "../infra/gateway/redlineGate";
import { SYN_RENEWABLE_PROVIDERS } from "../shared/gatewayVaultProtocol";
import { isNonRotatingExternalClient } from "../shared/providerProfiles";
import { setAccountRenewalOwner } from "../shared/renewalOwnership";
import { pathToFileURL } from "node:url";
import { redactSecrets } from "../shared/redaction";
import { DEFAULT_REFRESH_MS, startGateway, type Options } from "./server";
import { runPluginWorker } from "./pluginWorker";
import { AccountsEngine } from "./accountsEngine";
import { maskAccountSecrets } from "./mcpVault";
import { createMagpieColdBackup, verifyMagpieColdBackup, restoreMagpieColdBackup } from "./magpieCutover";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

let logger: BlackboxLogger;
async function main() {
  const { values: v } = parseArgs({
    options: {
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "3460" },
      "log-dir": { type: "string" },
      "mcp-port": { type: "string", default: "3450" },
      "state-dir": { type: "string" },
      "lenny-home": { type: "string" },
      "config-home": { type: "string" },
      "account-adapter": { type: "string" },
      "refresh-ms": { type: "string" },
      "import-account-stdin": { type: "boolean" },
      "cold-backup-dir": { type: "string" },
      "verify-cold-backup": { type: "string" },
      "restore-cold-backup": { type: "string" },
      dest: { type: "string" },
      ...serviceOptions,
    },
  });
  const offline = [v["import-account-stdin"], v["cold-backup-dir"], v["verify-cold-backup"], v["restore-cold-backup"]].filter(value => value !== undefined);
  if (offline.length > 1 || offline.includes("") || (v.dest !== undefined) !== !!v["restore-cold-backup"] || v.dest === "")
    throw Error("Select one offline action; restore requires --dest");
  const printing = v["print-service"] !== undefined;
  if (printing) {
    if (offline.length) throw Error("Offline actions cannot be part of a service definition");
    validateServiceArgs(v);
  }
  const home = printing ? resolveRealHome(v.home) : homedir();
  const dataDir = join(home, ".syn-v2");
  const stateDir = resolve(v["state-dir"] ?? join(dataDir, "account-gateway"));
  const runtime = {
    host: v.host, port: v.port, "mcp-port": v["mcp-port"], "state-dir": stateDir,
    "lenny-home": resolve(v["lenny-home"] ?? (printing ? resolveLegacyLennyDir({ userHome: home }) : resolveLegacyLennyDir())),
    "config-home": resolve(v["config-home"] ?? (printing ? resolveMagpieConfigDir({ userHome: home }) : resolveMagpieConfigDir())),
    "account-adapter": v["account-adapter"] && resolve(v["account-adapter"]),
    "log-dir": v["log-dir"] && resolve(v["log-dir"]), "refresh-ms": v["refresh-ms"],
  };
  const logDataDir = basename(stateDir) === "account-gateway" ? dirname(stateDir) : stateDir;
  if (printing) {
    const args = Object.entries(runtime).flatMap(([key, value]) => value === undefined ? [] : ["--" + key, value]);
    console.log(renderService("account-gateway", v, home, dataDir, args, runtime["log-dir"] ?? join(logDataDir, "logs")));
    return;
  }
  if (v["verify-cold-backup"] || v["restore-cold-backup"]) {
    const result = v["restore-cold-backup"]
      ? restoreMagpieColdBackup({ backupDir: v["restore-cold-backup"], destDir: v.dest! })
      : verifyMagpieColdBackup({ backupDir: v["verify-cold-backup"]! });
    console.log(JSON.stringify({ ...result, kind: "Magpie 配置片段冷备" }));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (v["cold-backup-dir"]) {
    if (!v["config-home"] || v["import-account-stdin"]) throw Error("Cold backup requires an explicit source directory");
    console.log(JSON.stringify(createMagpieColdBackup({ configHome: runtime["config-home"], backupRoot: resolve(v["cold-backup-dir"]) })));
    return;
  }
  // A stopped gateway and exclusive instance lease are required for offline import.
  if (v["import-account-stdin"]) {
    if (process.stdin.isTTY) throw Error("Expected account JSON on redirected stdin");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const lock = new DatabaseSync(join(stateDir, "instance.lock"));
    try {
      try { lock.exec("BEGIN EXCLUSIVE"); }
      catch (e) {
        if ((e as { errcode?: number }).errcode === 5) throw new AlreadyRunningError("Stop the gateway before offline import");
        throw e;
      }
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of process.stdin) {
          size += chunk.length;
          if (size > 1024 * 1024) throw Error();
          chunks.push(chunk);
        }
        const input = Buffer.concat(chunks);
        const payload = JSON.parse(input.toString()) as Parameters<AccountsEngine["vault"]["import"]>[0] & {
          account?: { provider?: string; accountId?: string };
        };
        const engine = new AccountsEngine({ stateDir, lennyHome: runtime["lenny-home"], configHome: runtime["config-home"] });
        const prov = String(payload?.account?.provider ?? payload?.provider ?? "").trim().toLowerCase();
        const acctId = String(payload?.account?.accountId ?? payload?.accountId ?? "").trim();
        const priorAuth = prov && acctId ? engine.vault.getAccountAuthWithEpoch(prov, acctId) : undefined;
        const priorMeta = prov && acctId
          ? engine.vault.list().find((a) => a.provider === prov && a.accountId.toLowerCase() === acctId.toLowerCase())
          : undefined;
        engine.vault.import(payload);
        try {
          if (prov && acctId && (SYN_RENEWABLE_PROVIDERS as readonly string[]).includes(prov)) {
            const upsertedAuth = engine.vault.getAuth(prov, acctId);
            const hasCursorApiKey = prov === "cursor" && Boolean(upsertedAuth?.key);
            const hasRefresh = Boolean(upsertedAuth?.refresh || upsertedAuth?.refresh_token || upsertedAuth?.key);
            const owner = hasCursorApiKey || (hasRefresh && !isNonRotatingExternalClient(prov)) ? "syn-gateway" : "external";
            setAccountRenewalOwner(engine.dataDir, {
              provider: prov,
              accountId: acctId,
              owner,
            });
          }
        } catch (ownerError) {
          let rollbackDetail = "";
          try {
            if (prov && acctId) {
              if (!priorMeta || !priorAuth) engine.vault.delete(prov, acctId, false);
              else engine.vault.upsert(priorMeta, priorAuth.auth);
            }
          } catch (rollbackErr) {
            rollbackDetail = `; rollback failed: ${redactSecrets(maskAccountSecrets(rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)))}`;
          }
          const ownerMsg = redactSecrets(maskAccountSecrets(ownerError instanceof Error ? ownerError.message : String(ownerError)));
          throw Error(`${ownerMsg}${rollbackDetail}`);
        }
        console.log(JSON.stringify({ ok: true }));
      } catch (error) {
        if (error instanceof RedlineBlockedError) throw error;
        const safeMsg = redactSecrets(maskAccountSecrets(error instanceof Error ? error.message : String(error)));
        throw Error(safeMsg ? `Account import rejected: ${safeMsg}` : "Account import rejected");
      }
    } finally { lock.close(); }
    return;
  }
  logger = createBlackboxLogger({ name: "account-gateway", logsDir: runtime["log-dir"],
    dataDir: logDataDir });
  installCrashHandlers(logger, { component: "account-gateway" });
  mirrorProcessOutput(logger);
  // The local account owner supplies a plugin-compatible login handle in place.
  // The standalone executable never searches private stores for credentials.
  const adapter: Pick<Options, "getAuth" | "setAuth" | "refresh"> = runtime[
    "account-adapter"
  ]
    ? await import(pathToFileURL(runtime["account-adapter"]).href)
    : {};
  const refreshMs = Number(runtime["refresh-ms"] ?? DEFAULT_REFRESH_MS);
  if (
    !Number.isSafeInteger(refreshMs) ||
    refreshMs < 0 ||
    refreshMs > 2147483647
  )
    throw Error();
  const gateway = await startGateway({
    onLog: logger.write,
    getAuth: adapter.getAuth,
    setAuth: adapter.setAuth,
    refresh: adapter.refresh,
    refreshMs,
    host: v.host,
    port: Number(v.port),
    mcpPort: Number(runtime["mcp-port"]),
    stateDir,
    lennyHome: runtime["lenny-home"],
    configHome: runtime["config-home"],
  });
  console.log(JSON.stringify({ port: gateway.port, mcpPort: gateway.mcpPort }));
  const close = () => void gateway.close().then(() => logger.write("info", "Gateway stopped"));
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
}
if (process.argv.includes("--plugin-worker")) {
  void runPluginWorker().catch(() => {
    process.exitCode = 1;
  });
} else {
  logger = createBlackboxLogger({ name: "account-gateway" });
  main().catch(error => {
    if (error instanceof RedlineBlockedError) {
      console.error(error.code + ": " + error.reason);
      process.exitCode = 1;
      return;
    }
    if (error instanceof AlreadyRunningError) {
      logger.write("info", "Account-gateway already running");
      process.exitCode = resolveAlreadyRunningExitCode();
      return;
    }
    if (error?.code === "EADDRINUSE") {
      console.error("端口被占用");
      process.exitCode = 1;
      return;
    }
    if (!process.argv.slice(2).some(arg => /^--(?:print-service|verify-cold-backup|restore-cold-backup|cold-backup-dir)(?:=|$)/.test(arg)))
      logger.write("error", "Gateway startup failed " + error);
    const detail = redactSecrets(maskAccountSecrets(error instanceof Error ? error.message : String(error)));
    console.error(
      detail
        ? `Account gateway startup failed: ${detail}`
        : "Account gateway startup failed. Check arguments, listeners and state directory.",
    );
    process.exitCode = 1;
  });
}
