import { accessSync, constants, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { APP_VERSION } from "./appVersion";

export { APP_VERSION };

export const ALREADY_RUNNING_EXIT_CODE = 78;
export class AlreadyRunningError extends Error {}
export function isAlreadyRunningError(error: unknown) {
  return error instanceof AlreadyRunningError || (error as NodeJS.ErrnoException | null)?.code === "EADDRINUSE";
}
export function resolveAlreadyRunningExitCode() {
  return process.env.SYN_V2_ALREADY_RUNNING_EXIT_CODE === "0" ? 0 : ALREADY_RUNNING_EXIT_CODE;
}
function checked(value: string) {
  if (/[^\u0009\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(value))
    throw Error("Invalid character in service configuration");
  return value;
}
export function validateServiceArgs(values: Record<string, unknown>) {
  for (const value of Object.values(values)) if (typeof value === "string") checked(value);
}
export function resolveRealHome(explicitHome?: string) {
  if (explicitHome !== undefined) return path.resolve(checked(explicitHome));
  if (process.platform !== "win32") {
    try { return os.userInfo().homedir; } catch { /* Fall back when user lookup is unavailable. */ }
  }
  return os.homedir();
}
interface NodeLocationOptions {
  execPath?: string;
  realHome?: string;
}
function supportedNode(file: string) {
  try {
    accessSync(file, constants.X_OK);
    if (!statSync(file).isFile()) return false;
    const version = execFileSync(file, ["--version"], { encoding: "utf8", timeout: 2000,
      killSignal: "SIGKILL", maxBuffer: 1024, stdio: ["ignore", "pipe", "ignore"],
      env: { SystemRoot: process.env.SystemRoot } });
    return Number(/^v(\d+)\./.exec(version)?.[1]) >= 22;
  } catch { return false; }
}
function inspectNode(bin: string, platform: NodeJS.Platform, realHome?: string) {
  const normalized = bin.replaceAll("\\", "/");
  const cellar = /^(\/opt\/homebrew|\/usr\/local)\/Cellar\/node(?:@[^/]+)?\/[^/]+\//.exec(normalized);
  const managed = /(?:^|\/)(?:\.nvm\/versions\/node|\.fnm|\.local\/share\/fnm|fnm_multishells|\.volta\/tools\/image|\.asdf\/installs\/nodejs|\.local\/share\/mise\/installs\/node|\.nodenv\/versions|tmp|var\/folders|AppData\/Local\/Temp|agy-cli-homes)(?:\/|$)/i;
  const embedded = /(?:^|\/)(?:electron|poracode|code|syn-v2)(?:\.exe|\.app)?$|\.app\/Contents\/(?:MacOS|Frameworks)\/|\/resources\/app\.asar(?:\.unpacked)?\//i;
  const stable = !cellar && !managed.test(normalized) && !embedded.test(normalized);
  const candidates = platform === "darwin" ? [
    ...(cellar ? [cellar[1] + "/bin/node"] : []), "/opt/homebrew/bin/node", "/usr/local/bin/node",
  ] : platform === "linux" ? [path.join(realHome ?? resolveRealHome(), ".local/node24/bin/node"), "/usr/local/bin/node", "/usr/bin/node"] : [];
  const resolved = stable ? bin : candidates.find(supportedNode) ?? bin;
  return { stable, original: bin, resolved, ...(!stable ? {
    warning: "当前 Node 路径属于易变动目录，建议显式指定稳定 Node 路径（--node-bin，Node 主版本须至少为 22）",
  } : {}) };
}
export function inspectNodeBinStability(nodeBin: string, platform = process.platform) {
  return inspectNode(nodeBin, platform);
}
export function resolveStableNodeBin(explicitNodeBin?: string, platform = process.platform, options: NodeLocationOptions = {}) {
  if (explicitNodeBin !== undefined) return (platform === "win32" ? path.win32 : path).resolve(checked(explicitNodeBin));
  const location = inspectNode(options.execPath ?? process.execPath, platform, options.realHome);
  if (!location.stable && location.resolved === location.original) throw Error(location.warning);
  return location.resolved;
}
export function buildServicePath(realHome: string, platform: NodeJS.Platform, nodeBin: string, explicitPath?: string) {
  const dirs = explicitPath === undefined ? [] : checked(explicitPath).split(":");
  if (dirs.some(dir => !path.isAbsolute(dir))) throw Error("Service PATH requires absolute directories");
  return [...new Set([...dirs, path.dirname(nodeBin), path.join(realHome, ".local/bin"),
    ...(platform === "darwin" ? ["/opt/homebrew/bin", "/opt/homebrew/sbin"] : [path.join(realHome, ".local/node24/bin")]),
    "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":");
}
export function getAppVersion() { return APP_VERSION; }
export function resolveVersionedScript(dataDir: string, version: string, fileName: string) {
  for (const part of [version, fileName]) {
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._+-]*$/.test(checked(part))) throw Error("Invalid versioned script path");
  }
  return path.join(dataDir, "versions", version, fileName);
}

export const serviceOptions = {
  "print-service": { type: "string" }, home: { type: "string" }, path: { type: "string" },
  version: { type: "string" }, "node-bin": { type: "string" }, "script-path": { type: "string" },
} as const;
interface Unit {
  name: "kernel" | "account-gateway" | "bridge";
  home: string;
  dataDir: string;
  logsDir: string;
  args: string[];
  servicePath: string;
}
function environment(unit: Unit) {
  return { HOME: unit.home, PATH: unit.servicePath, SYN_V2_DATA_DIR: unit.dataDir, SYN_V2_LAUNCHED_BY: "service",
    ...(unit.name === "kernel" ? { SYN_V2_DISABLE_AUTO_MAGPIE: "1" } : {}) };
}
export function renderSystemdUnit(unit: Unit) {
  const literal = (s: string) => checked(s).replaceAll("%", "%%");
  const quote = (s: string) => '"' + literal(s).replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
  // WorkingDirectory takes a raw path, unlike the word lists in ExecStart and Environment.
  if (/[\\\s]$/.test(unit.home)) throw Error("Unsupported trailing character in WorkingDirectory");
  return ["[Unit]", "Description=Syn " + literal(unit.name), "StartLimitIntervalSec=0", "", "[Service]", "Type=simple",
    "ExecStart=" + unit.args.map(arg => quote(arg).replaceAll("$", () => "$$")).join(" "),
    ...Object.entries(environment(unit)).map(([key, value]) => "Environment=" + quote(key + "=" + value)),
    "Restart=on-failure", "RestartSec=5", "RestartPreventExitStatus=" + ALREADY_RUNNING_EXIT_CODE,
    "WorkingDirectory=" + literal(unit.home), "", "[Install]", "WantedBy=default.target"].join("\n");
}
export function renderLaunchdPlist(unit: Unit) {
  const xml = (s: string) => checked(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
  const string = (s: string) => "<string>" + xml(s) + "</string>";
  const log = string(path.join(unit.logsDir, unit.name + "-launchd.log"));
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<plist version="1.0"><dict>',
    "<key>Label</key>" + string("syn." + unit.name),
    "<key>ProgramArguments</key><array>", ...unit.args.map(string), "</array>",
    "<key>EnvironmentVariables</key><dict>",
    ...Object.entries({ ...environment(unit), SYN_V2_ALREADY_RUNNING_EXIT_CODE: "0" })
      .map(([key, value]) => "<key>" + key + "</key>" + string(value)), "</dict>",
    "<key>RunAtLoad</key><true/>", "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
    "<key>ThrottleInterval</key><integer>10</integer>", "<key>StandardOutPath</key>" + log,
    "<key>StandardErrorPath</key>" + log, "</dict></plist>"].join("\n");
}
export function renderService(name: Unit["name"], values: Partial<Record<keyof typeof serviceOptions, string>>,
  home: string, dataDir: string, args: string[], logsDir = path.join(dataDir, "logs")) {
  const format = values["print-service"];
  if (format !== "systemd" && format !== "launchd") throw Error("Expected systemd or launchd");
  const platform = format === "launchd" ? "darwin" : "linux";
  const node = resolveStableNodeBin(values["node-bin"], platform);
  const script = values["script-path"] === undefined ? resolveVersionedScript(dataDir, values.version ?? getAppVersion(), name + ".cjs")
    : path.resolve(checked(values["script-path"]));
  const unit = { name, home, dataDir, logsDir, args: [node, script, ...args],
    servicePath: buildServicePath(home, platform, node, values.path) };
  return format === "systemd" ? renderSystemdUnit(unit) : renderLaunchdPlist(unit);
}

// Keep user-supplied arguments in their original encoding (including systemd
// specifiers and XML entities). Only Node and its script are version-managed.
export function mergeServiceDefinition(format: "systemd" | "launchd", current: string, generated: string) {
  if (format === "systemd") {
    const section = /(^\[Service\][^\S\n]*\n)([\s\S]*?)(?=^\[|(?![\s\S]))/m;
    const word = String.raw`(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:\\.|[^\s"'\\])+)`;
    const start = new RegExp("^([ \\t]*ExecStart[ \\t]*=[ \\t]*)" + word + "[ \\t]+" + word + "(?=\\s|$)", "m");
    const prefix = generated.match(start)?.[0];
    const body = current.match(section)?.[2];
    if (!body || !prefix || !start.test(body) || (body.match(/^\s*ExecStart\s*=/gm)?.length !== 1))
      throw Error("无法安全合并 systemd ExecStart");
    // An empty Environment= resets all prior assignments. Inspect complete
    // words so a quoted value containing " PATH=" is not treated as a variable.
    let hasPath = false;
    for (const [, fields] of body.replace(/\\\r?\n/g, " ").matchAll(/^[ \t]*Environment[ \t]*=(.*)$/gm)) {
      if (!fields.trim()) hasPath = false;
      else if (fields.match(new RegExp(word, "g"))?.some(field => /^["']?PATH=/.test(field))) hasPath = true;
    }
    const managed = (generated.match(/^Environment=.*$/gm) ?? [])
      .filter(line => !hasPath || !line.startsWith('Environment="PATH='));
    // Later assignments win, including over earlier multi-variable directives.
    const names = managed.map(line => line.slice('Environment="'.length).split("=")[0]);
    const single = new RegExp('^Environment="(?:' + names.join("|") + ')=(?:[^"\\\\]|\\\\.)*"\\r?\\n', "gm");
    const updated = body.replace(single, "").replace(start, () => prefix).trimEnd() +
      "\n" + managed.join("\n") + "\n";
    return current.replace(section, (_, heading) => heading + updated);
  }
  const args = /(<key>ProgramArguments<\/key>\s*<array>\s*)(<string>[\s\S]*?<\/string>\s*<string>[\s\S]*?<\/string>)/;
  const prefix = generated.match(args)?.[2];
  if (!prefix || !args.test(current)) throw Error("无法安全合并 launchd ProgramArguments");
  const updated = current.replace(args, (_, opening) => opening + prefix);
  const dict = /(<key>EnvironmentVariables<\/key>\s*<dict>)([\s\S]*?)<\/dict>/;
  const managed = generated.match(dict)![2];
  if (!dict.test(updated)) {
    if (updated.includes("EnvironmentVariables")) throw Error("无法安全合并 launchd EnvironmentVariables");
    return updated.replace(/<\/dict>\s*<\/plist>\s*$/, () => "<key>EnvironmentVariables</key><dict>" + managed + "</dict></dict></plist>");
  }
  return updated.replace(dict, (_, opening, contents: string) => {
    const additions = [];
    for (const entry of managed.matchAll(/<key>(\w+)<\/key><string>[\s\S]*?<\/string>/g)) {
      const assignment = new RegExp("<key>" + entry[1] + "</key>\\s*<string>[\\s\\S]*?</string>", "g");
      if (entry[1] === "PATH" && /<key>PATH<\/key>/.test(contents)) continue;
      contents = contents.replace(assignment, "");
      additions.push(entry[0]);
    }
    return opening + contents.trimEnd() + "\n" + additions.join("\n") + "\n</dict>";
  });
}

// Set-ScheduledTask changes the registered definition without starting or
// stopping the bridge. Preserve its triggers, principal and trailing arguments.
export function renderBridgeTaskUpdate(node: string, script: string) {
  const literal = (s: string) => "'" + checked(s).replaceAll("'", "''") + "'";
  if (/"/.test(node + script)) throw Error("Windows 命令路径非法");
  return [
    "$ErrorActionPreference = 'Stop'",
    "$task = Get-ScheduledTask -TaskName 'SynV2Bridge' -TaskPath '\\'",
    "if ($task.Actions.Count -ne 1) { throw 'Unexpected SynV2Bridge actions' }",
    "$action = $task.Actions[0]",
    String.raw`$match = [regex]::Match($action.Arguments, '^(?:"[^"]*bridge\.cjs"|\S*bridge\.cjs)(?=\s|$)', 'IgnoreCase')`,
    "if (!$match.Success) { throw 'Unexpected SynV2Bridge command' }",
    "$action.Execute = " + literal(node),
    "$action.Arguments = " + literal('"' + script + '"') + " + $action.Arguments.Substring($match.Length)",
    "Set-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -Action $action | Out-Null",
  ].join("\r\n");
}

// Return only the version from the registered action. Do not print its trailing arguments.
const bridgeTask = String.raw`$ErrorActionPreference='Stop'
$task=Get-ScheduledTask -TaskPath '\' -TaskName 'SynV2Bridge'
if ($task.Actions.Count -ne 1) { throw 'Unexpected SynV2Bridge actions' }
$action=$task.Actions[0]
$m=[regex]::Match($action.Arguments,'^(?:"([^"]+)"|(\S+))(?=\s|$)')
$script=($m.Groups[1].Value+$m.Groups[2].Value)
$v=[regex]::Match($script,'(?i)^(.*\\versions\\)([a-z0-9][a-z0-9._+-]{0,63})\\((?:dist\\main\\)?bridge\.cjs)$')
if (!$v.Success) { throw 'Unversioned SynV2Bridge action' }`;

function runTaskCommand(command:string) {
  try {
    return execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-InputFormat","None","-EncodedCommand",
      Buffer.from(command,"utf16le").toString("base64")],{stdio:["ignore","pipe","pipe"],encoding:"utf8",timeout:8000}).trim();
  } catch { throw Error("无法核对或更新 Windows SynV2Bridge 任务"); }
}
export type BridgeObservation = {version:string;sha256:string;logonType?:string};
export function inspectWindowsBridge(): BridgeObservation {
  const response = runTaskCommand(bridgeTask + "\n[Console]::Write($v.Groups[2].Value+' '+(Get-FileHash -LiteralPath $script).Hash+' '+$task.Principal.LogonType)");
  return parseBridgeInspectionOutput(response);
}
export function parseBridgeInspectionOutput(response: string): BridgeObservation {
  const match = /^([a-z0-9][a-z0-9._+-]{0,63}) ([a-f0-9]{64})(?: ([a-z0-9_]+))?$/i.exec(response.trim());
  if (!match) throw Error("Windows Bridge 版本或摘要无效");
  return {version:match[1],sha256:match[2].toLowerCase(), ...(match[3] && {logonType:match[3]})};
}

export function renderBridgeSwitch(previous:BridgeObservation, next:BridgeObservation, sourceWin?:string) {
  for (const value of [previous,next]) {
    if (!/^[a-z0-9][a-z0-9._+-]{0,63}$/i.test(value.version) || !/^[a-f0-9]{64}$/.test(value.sha256))
      throw Error("Windows Bridge 版本或摘要无效");
  }
  return bridgeTask + "\n" + [
    "if ($v.Groups[2].Value -ne '"+previous.version+"' -or (Get-FileHash -LiteralPath $script).Hash -ne '"+previous.sha256+"') { throw 'Task changed' }",
    "$target=$v.Groups[1].Value+'"+next.version+"\\'+$v.Groups[3].Value",
    ...(sourceWin ? [
      "$source='"+checked(sourceWin).replaceAll("'","''")+"'",
      "if ((Get-FileHash -LiteralPath $source).Hash -ne '"+next.sha256+"') { throw 'Source changed' }",
      "if (!(Test-Path -LiteralPath $target)) { [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null; [IO.File]::Copy($source,$target,$false) }",
    ] : []),
    "if ((Get-FileHash -LiteralPath $target).Hash -ne '"+next.sha256+"') { throw 'Bridge digest mismatch' }",
    "if ($target -ne $script) { $action.Arguments='\"'+$target+'\"'+$action.Arguments.Substring($m.Length); Set-ScheduledTask -TaskName 'SynV2Bridge' -TaskPath '\\' -Action $action | Out-Null }",
  ].join("\n");
}

export function updateWindowsBridgeFromWsl(previous:BridgeObservation, next:BridgeObservation, source?:string) {
  const win = source && execFileSync("wslpath",["-w",source],{encoding:"utf8",stdio:["ignore","pipe","pipe"],timeout:3000}).trim();
  runTaskCommand(renderBridgeSwitch(previous,next,win));
}
