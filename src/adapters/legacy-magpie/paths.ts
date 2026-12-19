import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { GatewayStoragePaths } from "../../shared/contracts/domains";

export interface ResolveMagpiePathsOptions {
  magpieConfigDir?: string;
  lennyDir?: string;
  dataDir?: string;
  stateDir?: string;
  userHome?: string;
  env?: NodeJS.ProcessEnv;
}

export function resolveLegacyUserHome(explicitHome?: string, env: NodeJS.ProcessEnv = process.env): string {
  return explicitHome?.trim() || env.HOME?.trim() || homedir();
}

export function resolveMagpieConfigDir(opts?: { magpieConfigDir?: string; userHome?: string; env?: NodeJS.ProcessEnv }): string {
  const env = opts?.env ?? process.env;
  return opts?.magpieConfigDir?.trim() || env.MAGPIE_CONFIG_DIR?.trim() || path.join(resolveLegacyUserHome(opts?.userHome, env), ".config", "magpie");
}

export function resolveLegacyLennyDir(opts?: { lennyDir?: string; userHome?: string; env?: NodeJS.ProcessEnv }): string {
  const env = opts?.env ?? process.env;
  return opts?.lennyDir?.trim() || env.LENNY_HOME?.trim() || path.join(resolveLegacyUserHome(opts?.userHome, env), ".local", "share", "lenny");
}

function expandLegacyTilde(rawPath: string, userHome: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return userHome;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(userHome, trimmed.slice(2));
  }
  return trimmed;
}

function resolvePlatformAgyStateDir(opts: {
  magpieConfigDir?: string;
  lennyDir?: string;
  userHome?: string;
  configHome: string;
  lennyHome: string;
  env: NodeJS.ProcessEnv;
}): string | undefined {
  const resolvedUserHome = resolveLegacyUserHome(opts.userHome, opts.env);
  const platformFile = resolveLegacyLennyPlatformFile(opts.lennyHome);
  try {
    const st = fs.lstatSync(platformFile, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return undefined;
    const parsed = JSON.parse(fs.readFileSync(platformFile, "utf8")) as {
      paths?: { magpieConfig?: unknown };
      agy?: { stateDir?: unknown };
    };
    const rawStateDir = parsed?.agy?.stateDir;
    if (typeof rawStateDir !== "string" || !rawStateDir.trim() || rawStateDir.includes("\0")) return undefined;

    // Preserve isolated test fixtures that pass a temporary magpieConfigDir containing
    // official-agy/router_state.json without overriding userHome/lennyDir/LENNY_HOME.
    const explicitConfigOverride = Boolean(opts.magpieConfigDir?.trim());
    const explicitLennyOrHomeOverride = Boolean(
      opts.lennyDir?.trim() || opts.userHome?.trim() || opts.env.LENNY_HOME?.trim() || opts.env.HOME?.trim(),
    );
    if (explicitConfigOverride && !explicitLennyOrHomeOverride) {
      const defaultConfigHome = path.join(resolvedUserHome, ".config", "magpie");
      const platformMagpieConfig =
        typeof parsed?.paths?.magpieConfig === "string" && parsed.paths.magpieConfig.trim()
          ? path.resolve(expandLegacyTilde(parsed.paths.magpieConfig, resolvedUserHome))
          : undefined;
      const resolvedConfig = path.resolve(opts.configHome);
      if (
        resolvedConfig !== path.resolve(defaultConfigHome) &&
        resolvedConfig !== platformMagpieConfig &&
        fs.existsSync(path.join(resolvedConfig, "official-agy", "router_state.json"))
      ) {
        return undefined;
      }
    }

    const expanded = expandLegacyTilde(rawStateDir, resolvedUserHome);
    if (!path.isAbsolute(expanded)) return undefined;
    return path.resolve(expanded);
  } catch {
    return undefined;
  }
}

export function resolveMagpiePaths(opts?: ResolveMagpiePathsOptions): GatewayStoragePaths {
  const env = opts?.env ?? process.env;
  const configHome = resolveMagpieConfigDir({ magpieConfigDir: opts?.magpieConfigDir, userHome: opts?.userHome, env });
  const lennyHome = resolveLegacyLennyDir({ lennyDir: opts?.lennyDir, userHome: opts?.userHome, env });
  const dataDir = opts?.dataDir?.trim() || env.SYN_V2_DATA_DIR?.trim() || undefined;
  const stateDir = opts?.stateDir?.trim() || (dataDir ? path.join(dataDir, "account-gateway") : undefined);
  const agyStateDir = resolvePlatformAgyStateDir({
    magpieConfigDir: opts?.magpieConfigDir,
    lennyDir: opts?.lennyDir,
    userHome: opts?.userHome,
    configHome,
    lennyHome,
    env,
  });
  const agyRoot = agyStateDir ?? path.join(configHome, "official-agy");
  const routerStateRel = "official-agy/router_state.json";
  const routerEventsRel = "official-agy/router_events.jsonl";
  const codexRoutesRel = "official-codex/routes.json";
  const selectorOverridesFile =
    env.SYN_SELECTOR_OVERRIDES?.trim() ||
    (dataDir
      ? path.join(dataDir, "modules", "account-gateway", "selector-overrides.json")
      : stateDir && path.basename(stateDir) === "account-gateway"
        ? path.join(path.dirname(stateDir), "modules", "account-gateway", "selector-overrides.json")
        : undefined);

  return {
    configHome,
    lennyHome,
    dataDir,
    stateDir,
    providersFile: path.join(configHome, "providers.json"),
    loginsFile: path.join(configHome, "logins.json"),
    quotasFile: path.join(configHome, "quotas.json"),
    agyQuotasFile: path.join(configHome, "agy-quotas.json"),
    routerStateRel,
    routerStateFile: path.join(agyRoot, "router_state.json"),
    routerEventsRel,
    routerEventsFile: path.join(agyRoot, "router_events.jsonl"),
    agyHomesDir: path.join(agyRoot, "homes"),
    codexDir: path.join(configHome, "official-codex"),
    codexHomesDir: path.join(configHome, "official-codex", "homes"),
    codexRoutesRel,
    codexRoutesFile: path.join(configHome, "official-codex", "routes.json"),
    selectorOverridesFile,
    vaultFile: stateDir ? path.join(stateDir, "vault.enc") : undefined,
    quotasCacheFile: stateDir ? path.join(stateDir, "quotas-cache.json") : undefined,
  };
}

export function resolveLegacyAgyHomesDirs(opts?: { configHome?: string; lennyHome?: string; dataDir?: string }): string[] {
  const dirs: string[] = [];
  if (opts?.configHome) dirs.push(path.join(opts.configHome, "official-agy", "homes"));
  if (opts?.lennyHome) dirs.push(path.join(opts.lennyHome, "agy-homes"), path.join(opts.lennyHome, "official-agy", "homes"));
  if (opts?.dataDir) dirs.push(path.join(opts.dataDir, "agy-homes"));
  return dirs;
}

export const configHome = resolveMagpieConfigDir();
export const lennyHome = resolveLegacyLennyDir();
export const LEGACY_MAGPIE_ACCOUNT_FILES = ["logins.json", "plugin-auth.json"] as const;
export const LEGACY_MAGPIE_LOCK_FILES = ["logins.json.renew.lock", "logins.json.lock", "plugin-auth.json.lock"] as const;
export const LEGACY_MAGPIE_COLD_FILES = [...LEGACY_MAGPIE_ACCOUNT_FILES, "providers.json", "quotas.json", "plugin-providers.json"] as const;
export const LEGACY_PLUGIN_SUBDIRS: Partial<Record<string, string>> = { warp: "opencode-warp-oz", factory: "opencode-factory-pools", devin: "opencode-devin-guard" };

export function resolveLegacyPluginEntryCandidates(configHomeDir: string, source: string): string[] {
  return [LEGACY_PLUGIN_SUBDIRS[source], "node_modules/@magpie-community/opencode-" + source + "-auth"]
    .filter((d): d is string => Boolean(d))
    .map((dir) => path.join(configHomeDir, "plugins", dir, "index.mjs"));
}
export const resolveLegacyPluginAuthFile = (configHomeDir: string) => path.resolve(configHomeDir, "plugin-auth.json");
export const resolveLegacyMcpSigninsFile = (configHomeDir: string) => path.join(configHomeDir, "mcp-signins.json");
export const resolveLegacyAgyRouterPath = (lennyDir: string) => path.join(lennyDir, "adapters", "agy", "agy_account_router.py");
export const resolveLegacyLennyPlatformFile = (lennyDir: string) => path.join(lennyDir, "platform.json");
export const resolveLegacyAgyBinFallback = (homeDir?: string) => path.join(homeDir || homedir(), ".local", "bin", "agy-bin");

export const LEGACY_AGY_HOME_DOT_DIR = ".gemini";
export const LEGACY_AGY_CLI_SUBDIR = "antigravity-cli";
export const LEGACY_AGY_ACP_SUBDIR = "antigravity-acp";
export const LEGACY_AGY_CLI_TOKEN_NAME = "antigravity-oauth-token";
export const LEGACY_AGY_ACP_TOKEN_NAME = "acp_token.json";

export function resolveLegacyAgyHomeTokenPaths(homeDir: string, underDotGemini = false) {
  const dotGemini = path.join(homeDir, LEGACY_AGY_HOME_DOT_DIR);
  const base = underDotGemini ? dotGemini : homeDir;
  const cliDir = path.join(base, LEGACY_AGY_CLI_SUBDIR);
  const acpDir = path.join(base, LEGACY_AGY_ACP_SUBDIR);
  return {
    dotGemini,
    cliDir,
    cliRel: path.join(LEGACY_AGY_CLI_SUBDIR, LEGACY_AGY_CLI_TOKEN_NAME),
    cliTokenFile: path.join(cliDir, LEGACY_AGY_CLI_TOKEN_NAME),
    acpDir,
    acpRel: path.join(LEGACY_AGY_ACP_SUBDIR, LEGACY_AGY_ACP_TOKEN_NAME),
    acpTokenFile: path.join(acpDir, LEGACY_AGY_ACP_TOKEN_NAME),
  };
}

export function resolveExternalCodexModelsCachePath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME ?? homedir();
  return path.join(env.CODEX_HOME || path.join(home, ".codex"), "models_cache.json");
}

export interface ExternalCliCandidatePath {
  provider: string;
  source: string;
  filePath: string;
  rotatingRefresh: boolean;
  recommendedAccessOnly: boolean;
  note: string;
}

export function resolveExternalCliDiscoverySpec(homeDir: string, env: NodeJS.ProcessEnv = process.env) {
  const resolvedHome = path.resolve(homeDir);
  const xdgData = path.resolve(env.XDG_DATA_HOME || path.join(resolvedHome, ".local", "share"));
  const xdgConfig = path.resolve(env.XDG_CONFIG_HOME || path.join(resolvedHome, ".config"));
  const codexHome = path.resolve(env.CODEX_HOME || path.join(resolvedHome, ".codex"));
  const codexAuthFile = path.resolve(resolvedHome, ".codex", "auth.json");
  const factoryAuthFiles = [path.resolve(resolvedHome, ".factory", "auth.v2.file"), path.resolve(resolvedHome, ".factory", "auth.json")];
  const allowedRoots = [
    codexHome, path.join(resolvedHome, ".codex"), path.join(resolvedHome, ".factory"),
    path.join(resolvedHome, ".cursor"), path.join(resolvedHome, ".warp"),
    path.join(resolvedHome, ".gemini", "antigravity-cli"), path.join(resolvedHome, ".gemini", "antigravity-acp"),
    path.join(xdgData, "devin"), path.join(xdgConfig, "cursor"),
  ].map((d) => path.resolve(d));
  const allowedExactFiles = new Set([path.resolve(resolvedHome, ".gemini", "jetski-standalone-oauth-token")]);
  const c = (provider: string, source: string, filePath: string, rotatingRefresh: boolean, recommendedAccessOnly: boolean, note: string): ExternalCliCandidatePath => ({
    provider, source, filePath, rotatingRefresh, recommendedAccessOnly, note,
  });
  const candidates: ExternalCliCandidatePath[] = [
    c("antigravity", "antigravity-cli", path.join(resolvedHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), false, false, "Antigravity CLI 官方 OAuth 凭据（Google 非轮换刷新令牌），可直接安全导入密库。"),
    c("antigravity", "antigravity-acp", path.join(resolvedHome, ".gemini", "antigravity-acp", "acp_token.json"), false, false, "Antigravity ACP 官方凭据，可直接导入密库。"),
    c("antigravity", "jetski-standalone", path.join(resolvedHome, ".gemini", "jetski-standalone-oauth-token"), false, false, "Antigravity 独立客户端 OAuth 凭据，可直接导入密库。"),
    c("codex", "codex-cli", codexAuthFile, true, true, "Codex 官方 CLI 刷新令牌为单次轮换；默认按仅访问模式导入（不夺取官方续期，避免双端撞车），如需 Syn 独立托管续期请使用原生 OAuth 登录。"),
    c("factory", "factory-cli", factoryAuthFiles[0], true, true, "Factory WorkOS 刷新令牌为单次轮换；默认按仅访问模式导入，如需 Syn 托管续期建议使用原生设备码登录。"),
    c("factory", "factory-json", factoryAuthFiles[1], true, true, "Factory 本机凭据（单次轮换刷新令牌），默认按仅访问模式导入。"),
    c("devin", "devin-cli", path.join(xdgData, "devin", "credentials.toml"), false, false, "Devin CLI 本机凭据（静态 windsurf_api_key），可安全快照导入密库。"),
    c("cursor", "cursor-cli-config", path.join(xdgConfig, "cursor", "auth.json"), false, true, "Cursor 本机凭据；默认以 external 方式仅读取不接管续期，避免与官方客户端双刷新者互踢。"),
    c("cursor", "cursor-cli-home", path.join(resolvedHome, ".cursor", "auth.json"), false, true, "Cursor 本机凭据；默认以 external 方式仅读取不接管续期，避免与官方客户端双刷新者互踢。"),
    c("warp", "warp-cli", path.join(resolvedHome, ".warp", "auth.json"), false, true, "Warp 本机凭据；默认以 external 方式仅读取不接管续期，避免与官方客户端双刷新者互踢。"),
  ];
  return { allowedRoots, allowedExactFiles, codexAuthFile, factoryAuthFiles, candidates };
}
