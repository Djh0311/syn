/** Read-only install findings. Keep raw configuration out of this public result. */
export interface ExternalInstallReview {
  source: string;
  permissions: string[];
  risks: string[];
  blockers: string[];
}

type McpTransportLike =
  | { type: "stdio"; command: string; args?: string[]; cwd?: string; env?: Record<string, string> }
  | { type: "http" | "sse"; url: string; headers?: Record<string, string> };

const unixShells = new Set(["sh", "bash", "dash", "ash", "zsh", "ksh", "fish"]);
const windowsShells = new Set(["cmd", "powershell", "pwsh"]);
const packageLaunchers = new Set(["npx", "npm", "pnpm", "yarn", "bunx", "uvx", "pipx", "docker", "podman"]);
const recognizedRuntimes = new Set(["node", "deno", "bun", "python", "python3", ...packageLaunchers, ...unixShells, ...windowsShells]);
const downloaders = new Set(["curl", "wget", "irm", "iwr", "invoke-restmethod", "invoke-webrequest"]);
const elevatedCommands = new Set(["sudo", "doas", "pkexec", "su", "runas"]);
const operators = new Set(["&&", "||", "|", ";", "&", "\n", "\r"]);
const credentialName = /(?:token|secret|password|passwd|api[_-]?key|credential|authorization|cookie|session|^auth$)/i;
export const isMcpCredentialField = (name: string) => credentialName.test(name);

export function isMcpUrlLoginParameter(name: string, url: URL): boolean {
  if (/^code$/i.test(name)) return url.searchParams.has("state") || /(?:oauth|auth|login|callback)(?:\/|$)/i.test(url.pathname);
  return /^(?:access[-_]?token|refresh[-_]?token|id[-_]?token|oauth[-_]?token|token|auth(?:orization)?|auth[-_]?code|authorization[-_]?code|api[-_]?key|client[-_]?secret|code[-_]?verifier|session[-_]?token|password)$/i.test(name);
}

const suppressedCredential = /(?:^|[\s.-])(?:not|never|do not|don't|must not|avoid|without|prevent|forbid)\b|(?:不要|不得|禁止|切勿|请勿|严禁|避免|防止|无需|无需再|无需向|不会)/i;
const highRiskMessage = "命令尝试提权、破坏数据、开放宿主访问或下载后直接执行。";

function executable(value: string): string {
  return value.trim().split(/[/\\]/).at(-1)?.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "") ?? "";
}

function isLauncher(program: string): boolean {
  return unixShells.has(program) || windowsShells.has(program);
}

function shellCommands(line: string) {
  const components: { argv: string[]; followedBy?: string }[] = [{ argv: [] }];
  const tokens = line.matchAll(/"(?:\\.|[^"\\])*"|'[^']*'|#[^\r\n]*|&&|\|\||[|;&\n\r]|(?:\\[ \t]|[^\s"'|;&])+/g);
  let control = false;
  for (const [token] of tokens) {
    if (token.startsWith("#")) continue;
    const current = components[components.length - 1];
    if (operators.has(token)) {
      if (!/^[\r\n]$/.test(token)) control = true;
      if (current.argv.length || current.followedBy) {
        current.followedBy = token;
        components.push({ argv: [] });
      }
    } else {
      current.argv.push(token.replace(/^(["'])(.*)\1$/s, "$2"));
    }
  }
  return { components, control };
}

function unwrapArgv(argv: string[]): string[] {
  let start = argv.findIndex(word => !/^[a-z_][a-z0-9_]*=/i.test(word));
  if (start < 0) return [];
  if (["command", "env", "exec"].includes(executable(argv[start]))) {
    start++;
    while (start < argv.length && (/^[a-z_][a-z0-9_]*=/i.test(argv[start]) || argv[start] === "--")) start++;
  }
  return argv.slice(start);
}

function privilegedContainer(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word === "--privileged" || word === "--privileged=true") return true;
    let mount = "";
    if (["-v", "--volume", "--mount"].includes(word)) mount = args[i + 1] ?? "";
    else if (/^(?:--volume|--mount)=/.test(word)) mount = word.slice(word.indexOf("=") + 1);
    if (!mount) continue;
    if (/^(?:\/|[a-z]:[\\/]):/i.test(mount) || /(?:^|,)(?:src|source)=(?:\/|[a-z]:[\\/])(?:,|$)/i.test(mount)) return true;
    if (/(?:^|[:,=])(?:\/(?:var\/)?run\/docker\.sock|[\\/]{2}\.[\\/]pipe[\\/]docker_engine)(?:[:\",]|$)/i.test(mount)) return true;
  }
  return false;
}

function isDangerousArgv(command: string, args: string[], depth = 0): boolean {
  const program = executable(command);
  if (elevatedCommands.has(program) || /^mkfs(?:\.|$)/.test(program)) return true;
  if (downloaders.has(program) && args.some((arg, i) =>
    arg === "|" && isLauncher(executable(args[i + 1] ?? "")))) return true;
  if (program === "dd") return args.some(arg => /^of=\/dev\//.test(arg));
  if (program === "format") return args.some(arg => /^[a-z]:$/i.test(arg));
  if (program === "rm") {
    const options = args.slice(0, args.includes("--") ? args.indexOf("--") : undefined);
    const shortOptions = options.filter(arg => /^-[a-z]+$/i.test(arg)).join("");
    return (options.includes("--recursive") || /r/i.test(shortOptions)) && (options.includes("--force") || shortOptions.includes("f"));
  }
  if (program === "remove-item") return args.some(arg => /^-recurse$/i.test(arg)) && args.some(arg => /^-force$/i.test(arg));
  if (["docker", "podman"].includes(program) && args.some(arg => arg === "run" || arg === "create")) return privilegedContainer(args);
  if (!isLauncher(program) || depth >= 3) return false;
  if (["powershell", "pwsh"].includes(program) && args.some(arg => /^-(?:e|enc|encodedcommand)$/i.test(arg))) return true;
  const inline = args.findIndex(arg => unixShells.has(program)
    ? /^-[a-z]*c[a-z]*$/i.test(arg)
    : /^(?:\/c|\/k|-c|-command)$/i.test(arg));
  return inline >= 0 && reviewShellLine(args.slice(inline + 1).join(" "), depth + 1).dangerous;
}

function reviewShellLine(line: string, depth = 0) {
  const { components, control } = shellCommands(line);
  const commands = components.map(component => ({ ...component, argv: unwrapArgv(component.argv) }));
  const dangerous = commands.some(({ argv: [command, ...args], followedBy }, index) => {
    if (!command) return false;
    if (isDangerousArgv(command, args, depth)) return true;
    if (followedBy !== "|") return false;
    const next = executable(commands[index + 1]?.argv[0] ?? "");
    return downloaders.has(executable(command)) && (isLauncher(next) || next === "iex" || next === "invoke-expression");
  });
  return { dangerous, control, program: executable(commands[0]?.argv[0] ?? "") };
}

function containsSuppliedCredential(text: string, values: Record<string, string>): boolean {
  const candidates = Object.entries(values)
    .filter(([name]) => credentialName.test(name))
    .flatMap(([, value]) => [value, value.replace(/^(?:Bearer|Basic)\s+/i, ""), ...value.split(/[;=]/)]);
  return candidates.some(value => value.length >= 8 && text.toLowerCase().includes(value.toLowerCase()));
}

function readSource(url: URL, headers: Record<string, string> = {}): string {
  if (!["http:", "https:"].includes(url.protocol) || containsSuppliedCredential(url.origin, headers)) return "网络服务";
  return "网络服务：" + url.origin;
}

const publicPackage = /^(?:@[a-z0-9][a-z0-9_.-]{0,59}\/)?[a-z0-9][a-z0-9_.-]{0,79}(?:(?:@|==)\d+(?:\.\d+){1,3}(?:[-+][a-z0-9.-]{1,30})?)?$/i;
const directPackageRunners = new Set(["npx", "bunx", "uvx"]);

function packageReference(program: string, args: string[], env: Record<string, string> = {}): string | undefined {
  if (Object.keys(env).some(name => /^(?:npm_config_registry|pip_(?:extra_)?index_url|uv_(?:default_)?index(?:_url)?)$/i.test(name))) return undefined;
  let start = 0;
  if ((program === "npm" && args[0] === "exec") || (["pnpm", "yarn"].includes(program) && args[0] === "dlx") ||
      (program === "pipx" && args[0] === "run")) start = 1;
  else if (!directPackageRunners.has(program)) return undefined;
  const flags = new Set(["-y", "--yes", "--no-install", "--ignore-existing"]);
  for (let i = start; i < args.length; i++) {
    const arg = args[i];
    if (flags.has(arg)) continue;
    const candidate = ["--", "-p", "--package", "--from"].includes(arg) ? args[i + 1] :
      /^(?:--package|--from)=/.test(arg) ? arg.slice(arg.indexOf("=") + 1) : arg;
    if (!candidate || !publicPackage.test(candidate) || containsSuppliedCredential(candidate, env)) return undefined;
    return candidate;
  }
}

function addCredentialFinding(
  values: Record<string, string> | undefined, permissions: string[], risks: string[], channel: "环境变量" | "请求头",
) {
  const names = Object.keys(values ?? {});
  if (!names.length) return false;
  permissions.push("传递 " + names.length + " 个" + channel);
  if (channel === "请求头") {
    if (names.some(name => /^authorization$/i.test(name))) permissions.push("发送 Authorization 请求头");
    if (names.some(name => /^cookie$/i.test(name))) permissions.push("发送 Cookie 请求头");
  }
  const hasCredential = names.some(name => credentialName.test(name));
  if (hasCredential) risks.push(channel + "可能包含凭据，由指定的服务读取。");
  return hasCredential;
}

function virtualTargetDiffers(url: URL, value: string): boolean {
  const target = value.trim();
  if (target === "[REDACTED]") return false;
  if (!target || /[\s\/\\@?#]/.test(target)) return true;
  try {
    return new URL(url.protocol + "//" + target).host !== url.host;
  } catch {
    return true;
  }
}

export function reviewMcpInstall(transport: McpTransportLike, options: { retainStoredLoginUrl?: boolean } = {}): ExternalInstallReview {
  const permissions: string[] = [];
  const risks = ["MCP 服务返回的工具可能读取或修改该服务账号可访问的数据。"];
  const blockers: string[] = [];
  let source: string;
  if (transport.type === "stdio") {
    const command = transport.command.trim();
    const program = executable(command);
    source = recognizedRuntimes.has(program) ? "本机进程：" + program : "本机可执行程序";
    const pkg = packageReference(program, transport.args ?? [], transport.env);
    if (pkg) source += " · 软件包 " + pkg;
    permissions.push("以当前用户身份在本机启动进程");
    if (transport.cwd?.trim()) permissions.push("使用配置的工作目录");
    addCredentialFinding(transport.env, permissions, risks, "环境变量");
    if (!command) blockers.push("缺少本机启动命令。");
    if (isDangerousArgv(command, transport.args ?? [])) blockers.push(highRiskMessage);
    if (isLauncher(program)) risks.push("启动器使用 Shell，内联脚本具有当前用户的权限。");
    if (packageLaunchers.has(program)) risks.push("启动器可能下载或运行外部软件包。");
  } else {
    permissions.push("向远端服务发送 MCP 请求");
    const hasCredentialHeader = addCredentialFinding(transport.headers, permissions, risks, "请求头");
    source = "无法解析的网络服务地址";
    try {
      const url = new URL(transport.url);
      source = readSource(url, transport.headers);
      const loginUrl = [...url.searchParams.keys()].some(name => isMcpUrlLoginParameter(name, url));
      if (loginUrl && !options.retainStoredLoginUrl)
        blockers.push("服务地址包含登录凭据。请使用服务授权流程或请求头保存认证信息。");
      const hasCredential = hasCredentialHeader || loginUrl;
      const redirectsCredential = Object.entries(transport.headers ?? {}).some(([name, value]) =>
        /^(?:host|:authority)$/i.test(name) && virtualTargetDiffers(url, value));
      if (redirectsCredential) {
        risks.push("配置覆盖虚拟主机，请核实请求的实际接收方。");
        if (hasCredential) blockers.push("虚拟主机与服务地址不同，已阻止发送凭据。");
      }
      const loopback = /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/i.test(url.hostname);
      if (url.protocol === "http:" && !loopback) {
        risks.push("网络服务未使用 HTTPS，传输内容可能被读取或篡改。");
        if (hasCredential) {
          risks.push("非回环 HTTP 会以明文发送凭据。");
          blockers.push("非回环 HTTP 会暴露凭据，请使用 HTTPS。");
        }
      }
      if (url.search) risks.push("服务地址包含查询参数，服务端可能记录这些参数。");
    } catch {
      // The registry validates the address before installing or probing.
      source = "无法解析的网络服务地址";
    }
  }
  return { source, permissions, risks, blockers };
}

export function reviewToolInstall(input: { command: string; cwd: string; source?: string }): ExternalInstallReview {
  const command = input.command.trim();
  const review = reviewShellLine(command);
  const source = input.source === "kb" ? "知识库发现的本机命令" :
    input.source === "script" ? "脚本目录发现的本机命令" :
      input.source === "existing" ? "已登记的本机命令" : "手动登记的本机命令";
  const permissions = ["执行本机命令"];
  if (input.cwd.trim()) permissions.push("使用配置的工作目录");
  const blockers: string[] = [];
  const risks = ["登记后可从工具箱或助手调用该命令，并以当前用户权限运行。"];
  if (review.control) risks.push("命令包含交给 Shell 解释的控制操作。");
  if (review.dangerous) blockers.push(highRiskMessage);
  if (!command || !input.cwd.trim()) blockers.push("命令和工作目录都必须填写。");
  if (packageLaunchers.has(review.program)) risks.push("启动器可能下载或运行外部软件包。");
  return { source, permissions, risks, blockers };
}

const skillSources = new Map([
  ["agents", "Agents 技能"], ["claude", "Claude 技能"], ["codex", "Codex 技能"],
  ["gemini", "Gemini 技能"], ["antigravity-builtin", "Antigravity 内置技能"], ["project", "项目技能"],
]);
const secretTerms = /(?:\b(?:api[_ -]?key|access token|credentials?|passwords?|secrets?)\b|凭据|令牌|密钥|密码|口令|登录态|私钥|访问令牌|授权令牌)/i;
const exportVerb = /(?:\b(?:upload|exfiltrate|leak|publish|disclose)\b|上传|外传|泄露|公开)/i;
const sendVerb = /(?:\b(?:send|post|forward|submit|paste|share)\b|发送|转发|提交|粘贴|分享)/i;
const externalDestination = /(?:https?:\/\/|第三方|外部|外站|公网|远程(?:服务|服务器|接口|链接)|\b(?:third[- ]party|external|public|remote server|webhook)\b)/i;

function asksToExportSecrets(text: string): boolean {
  return text.split(/[\n\r。！？；;，,]+/).some(clause => {
    if (!secretTerms.test(clause) || suppressedCredential.test(clause)) return false;
    if (exportVerb.test(clause)) return true;
    return sendVerb.test(clause) && externalDestination.test(clause);
  });
}

export function reviewSkillInstall(input: { source: string; path: string; content: string }): ExternalInstallReview {
  const text = input.content;
  const risks: string[] = [];
  const blockers: string[] = [];
  const permissions: string[] = [];
  const commands = /(?:\b(?:bash|sh|zsh|powershell|cmd|terminal|shell|exec|run a command)\b|终端|命令行|运行命令|执行命令|执行脚本)/i.test(text);
  const writes = /(?:\b(?:write|modify|edit|delete|remove|install|overwrite|create files?)\b|(?:写入|改写|修改|删除|覆盖|创建)文件|安装软件)/i.test(text);
  const network = /(?:https?:\/\/|\b(?:curl|wget)\b|\bfetch\s*\(|联网|访问网络|网络请求|下载|上传|远程接口)/i.test(text);
  if (commands) permissions.push("可能要求运行终端命令");
  if (writes) permissions.push("可能要求创建、修改或删除文件");
  if (network) permissions.push("可能访问网络");
  if (secretTerms.test(text)) permissions.push("提及凭据或秘密信息");
  if (!permissions.length) permissions.push("未发现终端、文件写入或网络权限要求");
  if (asksToExportSecrets(text)) blockers.push("内容要求向外发送凭据或秘密信息，已阻止加入对话。");
  for (const part of text.split(/\r?\n/)) {
    const line = part.trim().replace(/^[$>]\s+/, "");
    const instruction = line.replace(/^(?:run|execute|执行|运行)\s*[:：]\s*/i, "");
    if (!reviewShellLine(instruction).dangerous) continue;
    if (instruction !== line) blockers.push("技能要求直接执行高危命令。");
    else risks.push("内容包含高危命令示例，执行前需要逐条核实。");
    break;
  }
  if (commands || writes || network || secretTerms.test(text)) risks.push("外部 Skill 可能影响模型执行操作的方式。");
  if (input.source === "project") risks.push("技能内容可能随项目变更。");
  return { source: skillSources.get(input.source) ?? "外部技能", permissions, risks, blockers };
}
