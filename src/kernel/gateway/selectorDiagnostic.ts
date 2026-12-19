import fs from "node:fs";
import path from "node:path";
import { detectSelector } from "../../adapters/external-bridges/lennyMigrationBridge";
import { selectorPath } from "../../infra/gateway/selector";
import { resolveLegacyLennyDir, resolveLegacyUserHome, resolveMagpieConfigDir } from "../../adapters/legacy-magpie/paths";

export interface SelectorClosureInput {
  userHome?: string;
  /** @deprecated Prefer `userHome`; kept as backward-compatible alias for user home directory. */
  home?: string;
  magpieConfigDir?: string;
  dataDir: string;
  lennyDir?: string;
  accountStrategyPath?: string;
  magpieBin?: string;
  hasInjectedCliExecutor?: boolean;
  envPath?: string;
  entriesFile?: string;
  entries?: ReadonlyArray<{ id: string; env?: NodeJS.ProcessEnv }>;
  kernelMode?: string;
  diskMode?: string;
  gatewayMode?: string;
  gatewayOverride?: boolean;
  storageMatches: boolean;
}

export interface ResolvedSelectorClosurePaths {
  userHome: string;
  magpieConfigDir: string;
  lennyDir: string;
  accountStrategyPath: string;
}

export function resolveSelectorClosurePaths(
  d: Pick<SelectorClosureInput, "userHome" | "home" | "magpieConfigDir" | "lennyDir" | "accountStrategyPath">,
): ResolvedSelectorClosurePaths {
  const userHome = resolveLegacyUserHome(d.userHome ?? d.home);
  const magpieConfigDir = resolveMagpieConfigDir({ magpieConfigDir: d.magpieConfigDir, userHome });
  const lennyDir = resolveLegacyLennyDir({ lennyDir: d.lennyDir, userHome });
  const accountStrategyPath = d.accountStrategyPath ?? path.join(lennyDir, "scripts/account_strategy.py");
  return { userHome, magpieConfigDir, lennyDir, accountStrategyPath };
}

export interface MagpieCliResolution {
  command: string;
  resolvedPath?: string;
  executable: boolean;
  source: "injected" | "manifest" | "option" | "path" | "missing";
}

export function resolveMagpieCli(d: Pick<SelectorClosureInput, "dataDir" | "magpieBin" | "hasInjectedCliExecutor" | "envPath">): MagpieCliResolution {
  if (d.hasInjectedCliExecutor) {
    return { command: d.magpieBin ?? "magpie", executable: true, source: "injected" };
  }
  let manifestCommand: string | undefined;
  try {
    const manifestFile = path.join(d.dataDir, "gateway", "active-versions.json");
    const parsed = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
    const candidate = parsed?.["magpie-engine"]?.command;
    if (typeof candidate === "string" && candidate.trim()) manifestCommand = candidate.trim();
  } catch {
    /* Optional active-versions.json manifest under dataDir/gateway. */
  }
  const command = manifestCommand ?? d.magpieBin ?? "magpie";
  const preferredSource: "manifest" | "option" | "path" = manifestCommand
    ? "manifest"
    : d.magpieBin
      ? "option"
      : "path";
  const searchCandidates = path.isAbsolute(command)
    ? [command]
    : (d.envPath ?? process.env.PATH ?? "")
        .split(path.delimiter)
        .filter(Boolean)
        .map((dir) => path.join(dir, command));
  for (const file of searchCandidates) {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) {
        return { command, resolvedPath: file, executable: true, source: preferredSource };
      }
    } catch {
      /* Continue searching PATH. */
    }
  }
  return { command, executable: false, source: "missing" };
}

const NATIVE_SELECTOR_ENTRY_IDS = new Set(["agy", "antigravity", "codex", "lenny"]);

export interface EntrySelectorEnvAudit {
  expectedSelectorFile: string;
  processSelectorOverride?: string;
  processSelectorMatches: boolean;
  entryModeConflicts: string[];
  entryPathConflicts: string[];
}

export function inspectEntrySelectorEnv(
  d: Pick<SelectorClosureInput, "dataDir" | "entries" | "entriesFile">,
  expectedMode: string,
): EntrySelectorEnvAudit {
  const expectedSelectorFile = path.resolve(selectorPath(d.dataDir));
  const rawProcOverride = process.env.SYN_SELECTOR_OVERRIDES?.trim() || undefined;
  const processSelectorMatches = !rawProcOverride || path.resolve(rawProcOverride) === expectedSelectorFile;

  const entryRows: Array<{ id: string; env?: Record<string, string | undefined> }> = [];
  if (d.entries) {
    for (const e of d.entries) entryRows.push({ id: e.id, env: e.env });
  } else {
    const file = d.entriesFile || process.env.SYN_V2_ENTRIES_FILE || path.join(d.dataDir, "entries.json");
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : [];
      for (const item of list) {
        if (item && typeof item.id === "string") entryRows.push({ id: item.id, env: item.env });
      }
    } catch {
      /* Optional entries.json override file. */
    }
  }

  const entryModeConflicts: string[] = [];
  const entryPathConflicts: string[] = [];
  for (const row of entryRows) {
    if (!NATIVE_SELECTOR_ENTRY_IDS.has(row.id) || !row.env) continue;
    const entryMode = row.env.SYN_GATEWAY_BACKEND?.trim();
    if (entryMode && entryMode !== expectedMode) {
      entryModeConflicts.push(`${row.id}:${entryMode}`);
    }
    const entryOverrides = row.env.SYN_SELECTOR_OVERRIDES?.trim();
    if (entryOverrides && path.resolve(entryOverrides) !== expectedSelectorFile) {
      entryPathConflicts.push(`${row.id}:${entryOverrides}`);
    }
  }

  return {
    expectedSelectorFile,
    processSelectorOverride: rawProcOverride,
    processSelectorMatches,
    entryModeConflicts,
    entryPathConflicts,
  };
}

export function inspectSelectorClosure(d: SelectorClosureInput) {
  const paths = resolveSelectorClosurePaths(d);
  const script = paths.accountStrategyPath;
  const detection = detectSelector(script);
  let lines: string[] = [];
  try {
    if (fs.lstatSync(script).isFile()) lines = fs.readFileSync(script, "utf8").split(/\r?\n/);
  } catch {
    /* detection carries the reason */
  }
  const override = process.env.SYN_GATEWAY_BACKEND;
  let diskMode = d.diskMode;
  if (diskMode === undefined) {
    try {
      diskMode = JSON.parse(fs.readFileSync(path.join(d.dataDir, "settings.json"), "utf8"))?.gatewayBackend;
    } catch {
      /* Optional settings.json */
    }
  }
  const expectedMode = override ?? diskMode ?? "magpie";
  const cli = resolveMagpieCli(d);
  const envAudit = inspectEntrySelectorEnv(d, expectedMode);
  const hasEntryConflict =
    !envAudit.processSelectorMatches ||
    envAudit.entryModeConflicts.length > 0 ||
    envAudit.entryPathConflicts.length > 0;

  let readerState: "uninstalled" | "unverifiable" | "predicted";
  let readerDetail: string;
  if (detection.state === "not-applicable") {
    readerState = "uninstalled";
    readerDetail = "未安装（not-applicable）";
  } else if (detection.state === "drifted" || detection.state === "blocked") {
    readerState = "unverifiable";
    readerDetail = `不可验证（${detection.state}: ${detection.reason}）`;
  } else if (hasEntryConflict) {
    readerState = "unverifiable";
    readerDetail = "不可验证（入口或进程选号环境覆盖冲突）";
  } else if (detection.state === "pending") {
    readerState = "predicted";
    readerDetail = "预计 providers.json（迁移 #1 待升级，尚不读取 selector-overrides.json 策略）";
  } else {
    readerState = "predicted";
    readerDetail = `预计 ${expectedMode === "own" ? "selector-overrides.json" : "providers.json"}`;
  }

  return {
    paths,
    script,
    detection,
    lines,
    override,
    diskMode,
    expectedMode,
    cli,
    envAudit,
    hasEntryConflict,
    readerState,
    readerDetail,
  };
}

export function selectorDiagnostic(d: SelectorClosureInput) {
  const c = inspectSelectorClosure(d);
  const selectorEnvDesc = c.envAudit.processSelectorOverride
    ? c.envAudit.processSelectorMatches
      ? "与当前数据目录一致"
      : "覆盖指向其他路径"
    : "默认数据目录路径";
  const entryConflictDesc =
    c.envAudit.entryModeConflicts.length || c.envAudit.entryPathConflicts.length
      ? `冲突(${[...c.envAudit.entryModeConflicts, ...c.envAudit.entryPathConflicts].join(",")})`
      : "一致";

  const summary = [
    "内核写者 " + (d.kernelMode ? `已观测 ${d.kernelMode}` : "未观测"),
    "网关模式 " + (d.gatewayMode ? `已观测 ${d.gatewayMode}` : "未观测"),
    "启动器策略读取 " + c.readerDetail,
    "磁盘 " + (c.diskMode ?? "默认 magpie"),
    `Magpie CLI ${c.cli.executable ? `可执行(${c.cli.source})` : "缺失"}`,
    "overrides v1 " + c.lines.includes("# Syn selector overrides v1"),
    "strategy v1 " + c.lines.includes("# Syn selector strategy v1"),
    "迁移 #1 " + c.detection.state,
    "内核环境覆盖 " + (c.override ?? "无"),
    "网关环境覆盖 " + (d.gatewayOverride === undefined ? "未知" : d.gatewayOverride ? "有" : "无"),
    "SYN_SELECTOR_OVERRIDES " + selectorEnvDesc,
    "入口环境 " + entryConflictDesc,
    "说明：迁移后启动器在 hybrid 和 own 单次原子读取选号快照；配置或策略字段损坏且无有效备份时暂停借号",
  ].join(" · ");

  const warning =
    (d.kernelMode && d.kernelMode !== c.expectedMode) || (d.gatewayMode && d.gatewayMode !== c.expectedMode)
      ? "在空闲窗口按当前配置重启目标节点内核，核对服务环境后重新自检"
      : c.hasEntryConflict
        ? "核对 entries.json 或进程环境中的 SYN_GATEWAY_BACKEND / SYN_SELECTOR_OVERRIDES 覆盖，消除读写分裂后重新自检"
        : c.detection.state === "drifted" || c.detection.state === "blocked"
          ? `选号脚本状态异常（${c.detection.state}：${c.detection.reason}），请恢复或重装迁移 #1 后重新自检`
          : c.expectedMode === "own" && (!d.gatewayMode || !d.storageMatches)
            ? "核对目标网关地址、服务和存储身份"
            : c.expectedMode === "own" && c.detection.state !== "matched"
              ? "在整版安装窗口应用迁移 #1 后重新自检"
              : c.expectedMode !== "own" && !c.cli.executable
                ? "当前策略写者需要可执行 Magpie CLI；请恢复 CLI 或在整版窗口切 own 后重新自检"
                : undefined;

  return { summary, warning, closure: c };
}
