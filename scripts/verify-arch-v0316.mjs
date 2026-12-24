import path from "node:path";
import {
  EMPTY_CATCH_L2_L3_DIRS, EMPTY_CATCH_L4_DIRS, EMPTY_TRY_CATCH_RE, VOID_FINALLY_FILE_CEILINGS,
} from "./verify-arch-empty-catch-baselines.mjs";

const EXEC = "no-unguarded-exec-or-open";
const AUTH = "single-sensitive-and-auth-gate";
const PROTOCOL = "protocol-schema-ssot";
const CATCH = "no-new-empty-catch";

// Walk only the discarded expression's call chain. Skip balanced arguments so
// a catch inside the cleanup callback cannot protect the returned promise.
function discardedFinally(ctx, code) {
  const hits = [];
  if (!/\.\s*finally\b/.test(code)) return hits;
  for (const start of code.matchAll(/\bvoid\b\s*(?:[\w$]+|(?=\())/g)) {
    let pos = start.index + start[0].length;
    let pending = -1;
    let groups = 0;
    if (code[pos] === "(" && start[0].trim() === "void") {
      while (code[pos] === "(" && !/^\(\s*(?:async\b|function\b|\([^)]*\)\s*=>)/.test(code.slice(pos))) {
        groups++;
        pos++;
        while (/\s/.test(code[pos])) pos++;
      }
      pos += /^[\w$]+/.exec(code.slice(pos))?.[0].length ?? 0;
    }
    while (pos < code.length) {
      const step = /^\s*(?:!|\??\.\s*([\w$]+)|([([])|\))/.exec(code.slice(pos));
      if (!step) break;
      pos += step[0].length;
      if (step[0].endsWith(")")) {
        if (!groups) break;
        groups--;
      }
      if (step[1] && /^\s*\(/.test(code.slice(pos))) {
        if (step[1] === "finally") pending = pos;
        if (step[1] === "catch" && !/^\s*\(\s*(?:null|undefined)?\s*\)/.test(code.slice(pos))) pending = -1;
      }
      if (step[2]) {
        const end = ctx.findMatchingDelimiter(code, pos - 1, step[2], step[2] === "(" ? ")" : "]");
        if (end < 0) break;
        pos = end + 1;
      }
    }
    if (pending >= 0) hits.push(pending);
  }
  return hits;
}

function checkDiscardedErrors(ctx, rel, parsed, report) {
  const top = rel.split("/")[0];
  // Existing L2–L4 ceilings already include catch (e) { void e; }.
  if (!EMPTY_CATCH_L2_L3_DIRS.has(top) && !EMPTY_CATCH_L4_DIRS.has(top)) {
    for (const m of parsed.code.matchAll(EMPTY_TRY_CATCH_RE)) {
      if (/\bvoid\b/.test(m[0])) report(CATCH, m.index, "Handle the caught error instead of discarding it with void");
    }
  }
  const hits = discardedFinally(ctx, parsed.code);
  const ceiling = VOID_FINALLY_FILE_CEILINGS.get(rel) ?? 0;
  if (hits.length > ceiling) {
    report(CATCH, hits[ceiling], `void promise.finally() count ${hits.length} exceeds ceiling ${ceiling}; catch the returned promise or use then(cleanup, cleanup)`);
  }
}

function block(ctx, code, open) {
  const end = ctx.findMatchingDelimiter(code, open, "{", "}");
  return end < 0 ? "" : code.slice(open + 1, end);
}

// Mask completed sibling blocks but keep offsets so we can inspect the
// actual exit statement of an if without trusting checks in other callbacks.
function scopeBefore(code, pos) {
  let depth = 0;
  let end = pos;
  let prefix = "";
  for (let i = pos - 1; i >= 0; i--) {
    if (code[i] === "}" && depth++ === 0) {
      prefix = code.slice(i + 1, end) + prefix;
      end = i + 1;
    }
    if (code[i] === "{") {
      if (!depth) return code.slice(i + 1, end) + prefix;
      if (--depth === 0) {
        prefix = "{}".padEnd(end - i) + prefix;
        end = i;
      }
    }
  }
  return code.slice(0, end) + prefix;
}

// Match the entire boolean test. In particular, a truthy check on a branch
// that throws is the opposite of a guard.
function matchesTest(term, positive, predicate, before) {
  const [, negated, value, comparison] = /^(!?)(.*?)(===true|!==true|===false)?$/.exec(term);
  if (negated) return !positive && !comparison && predicate(value, before);
  const allowed = positive ? !comparison || comparison === "===true" : comparison === "!==true" || comparison === "===false";
  return allowed && predicate(value, before);
}

// A positive condition must enclose the operation. A negative one must
// terminate before it. Only follow enclosing ifs, never cross a function.
function guardedAt(ctx, code, pos, predicate, rejects, flag) {
  let enclosing = false;
  let flagRequired = false;
  while (pos > 0) {
    const prefix = scopeBefore(code, pos);
    const start = pos - prefix.length;
    let inScope = !enclosing;
    for (const m of [...prefix.matchAll(/(?:^|[;{}])\s*if\s*\(/g)].reverse()) {
      const open = m.index + m[0].length - 1;
      const close = ctx.findMatchingDelimiter(prefix, open, "(", ")");
      if (close < 0) continue;
      const tail = code.slice(start + close + 1, pos).trimStart();
      const condition = prefix.slice(open + 1, close).replace(/\s+/g, "");
      const before = prefix.slice(0, m.index + 1);
      // For an unbraced if the operation itself must be the guarded statement.
      const direct = !enclosing && /^(?:return[ \t]+)?(?:await\s+)?(?:[\w$]+\s*\??\.\s*)*$/.test(tail);
      if ((enclosing && !tail) || direct) {
        inScope = true;
        if (condition === flag) flagRequired = true;
        if (!condition.includes("||") && condition.split("&&").some(term => matchesTest(term, true, predicate, before))) return true;
      } else if (inScope && rejects.test(tail) && /[;\n}]/.test(tail)) {
        // stageTempFileCopy only opens in the matching opts.openWithSystem branch.
        const denial = flagRequired && condition.startsWith(flag + "&&") ? condition.slice(flag.length + 2) : condition;
        if (denial.split("||").some(term => matchesTest(term, false, predicate, before))) return true;
      }
    }
    if (!inScope) break;
    enclosing = true;
    pos = start - 1;
  }
  return false;
}

function guardedPath(ctx, code, pos, arg) {
  if (!arg) return false;
  const call = `isSystemOpenSafePath(${arg.replace(/\s+/g, "")})`;
  return guardedAt(ctx, code, pos, (test, before) => {
    if (test === call) return true;
    return [...before.matchAll(/\bconst\s+([\w$]+)\s*=\s*(isSystemOpenSafePath\s*\([^;]*?\))\s*(?:;|$)/g)]
      .some(m => m[1] === test && m[2].replace(/\s+/g, "") === call);
  }, /^\{?\s*(?:throw|return)\b/, "opts.openWithSystem");
}

function checkOpens(ctx, rel, code, report) {
  if (!rel.startsWith("main/") || !/\bopenPath\s*\(/.test(code)) return;
  const validate = /function\s+validateOpenFilePath\b[^{]*\{/.exec(code);
  const validator = validate ? block(ctx, code, validate.index + validate[0].length - 1) : "";
  for (const m of code.matchAll(/\b(shell\s*\.\s*)?openPath\s*\(/g)) {
    const injected = !m[1];
    if (injected && rel !== "main/fileClipboard.ts") continue;
    const arg = ctx.extractCallArgs(code, m.index + m[0].length - 1)[0]?.trim();
    const prefix = scopeBefore(code, m.index);
    // stageTempFileCopy owns the checks; only its direct callback can delegate.
    if (rel === "main/main.ts" && arg === "p" && /\bstageTempFileCopy\([^;]*\(p\)\s*=>[^;]*$/.test(prefix)) {
      const clipboard = ctx.parsedMap.get(path.join(ctx.srcDir, "main/fileClipboard.ts"));
      if (clipboard && /\bopenPath\s*\(\s*tempPath\s*\)/.test(clipboard.code)) continue;
    }
    const stage = code.lastIndexOf("function stageTempFileCopy(", m.index);
    if (guardedPath(ctx, code, m.index, arg) &&
        (!injected || stage < 0 || guardedPath(ctx, code, m.index, "safeName"))) continue;
    if (!injected && /^[\w$]+$/.test(arg)) {
      const result = /\breturn\s+target\b/.exec(validator);
      if (result && guardedPath(ctx, validator, result.index, "local") && guardedPath(ctx, validator, result.index, "target") &&
          [...prefix.matchAll(/\bconst\s+(\w+)\s*=\s*validateOpenFilePath\s*\(/g)].some(x => x[1] === arg)) continue;
      // The directory IPC checks the same path and rejects non-directories.
      if ([...prefix.matchAll(/!statSync\(\s*(\w+)\s*(?:,[^)]*)?\)\??\.isDirectory\(\)\s*\)\s*throw\b/g)].some(x => x[1] === arg)) continue;
    }
    report(EXEC, m.index, "Guard openPath with isSystemOpenSafePath on the opened path");
  }
}

const PS_EXE = /(?:^|[\\/])(?:powershell|pwsh)\.exe$/i;
const TIMEOUT = /(?:^|[,{])\s*timeout\s*(?=[,}]|:\s*(?:[1-9]|(?!undefined\b|null\b|false\b)[a-zA-Z_$]))/;

function checkPowerShell(ctx, rel, parsed, report, baseLine = 1) {
  const { code, strings } = parsed;
  const restore = s => ctx.reconstructStrings(s, strings);
  const bins = new Set();
  for (const m of code.matchAll(/\bconst\s+(\w+)\s*=\s*(?:await\s+resolveExecutableAsync\(\s*)?"__STR_(\d+)__"/g)) {
    if (PS_EXE.test(strings[m[2]].text)) bins.add(m[1]);
  }
  for (const m of code.matchAll(/\b(\w+)\s*\(\s*(?:"__STR_(\d+)__"|(\w+))\s*,/g)) {
    if (m[2] ? !PS_EXE.test(strings[m[2]].text) : !bins.has(m[3])) continue;
    const args = ctx.extractCallArgs(code, code.indexOf("(", m.index));
    const expand = expr => {
      const name = expr?.trim();
      if (!/^\w+$/.test(name)) return expr ?? "";
      const decl = new RegExp(`\\bconst\\s+${name}\\s*=\\s*([^;]+)`, "g");
      return [...code.slice(0, m.index).matchAll(decl)].at(-1)?.[1] ?? name;
    };
    const argv = restore(expand(args[1]));
    const options = expand(args[2]);
    const issues = [];
    if (!/"-InputFormat"\s*,\s*"None"/i.test(argv.split(/"-(?:File|Command|EncodedCommand)"/i)[0])) issues.push("-InputFormat None");
    // windowsTaskRows injects run: Runner, which sets timeout at the actual exec.
    const runner = rel === "kernel/ops/io.ts" && m[1] === "execute" &&
      /const run:\s*Runner\s*=[\s\S]*?execute\(target, args,\s*\{[^}]*timeout:\s*[1-9]/.test(code);
    if (!runner && !TIMEOUT.test(options)) issues.push("positive timeout");
    const command = argv.split(/"-Command"\s*,\s*/i)[1];
    if (command) {
      const script = restore(expand(command.split(/[,\]]/)[0])) || command;
      if (/\bExpand-Archive\b/i.test(command + script) &&
          !/^"[^"]*\bExpand-Archive\b[^"]*\$env:[^"]*"\s*,?\s*\]?$/i.test(script)) {
        issues.push("avoid -Command with Expand-Archive paths; pass paths as data");
      }
    }
    if (issues.length) report(EXEC, m.index, `PowerShell requires ${issues.join(", ")}`,
      baseLine - 1 + (m[2] ? strings[m[2]].line : ctx.lineAtOffset(parsed.offsets, m.index)));
  }
  for (const s of strings) {
    // selfUpgrade also emits executable JavaScript inside the rollback script.
    if (/\b(?:execFile\w*|spawn\w*)\s*\(\s*["'](?:powershell|pwsh)\.exe/i.test(s.text)) {
      checkPowerShell(ctx, rel, ctx.extractImports(s.text), report, baseLine + s.line - 1);
    }
    if (!/Start-Process/i.test(s.text)) continue;
    const script = s.text.replace(/#[^\n]*/g, "");
    for (const m of script.matchAll(/\bStart-Process\b/gi)) {
      if (!/\bSessionId\s+-(?:gt\s+0|(?:eq|ge)\s+[1-9]\d*)\b/i.test(script.slice(0, m.index))) {
        report(EXEC, 0, "Require interactive SessionId before Start-Process",
          baseLine + s.line - 2 + script.slice(0, m.index).split("\n").length);
      }
    }
  }
}

const SENSITIVE_OWNER = "shared/sensitivePaths.ts";
const ROUTES = new Map([
  ["kernel/modules/conversations.ts", ["approvals"]],
  ["kernel/modules/rooms.ts", ["approve", "export-conclusion"]],
]);

function canAuthorize(value) {
  return /^(?:[\w$]+\??\.)*canAuthorize(?:\(\))?$/.test(value);
}

const REJECT_403 = /^\{?\s*(?:throw|return)\s+(?:(?:httpError|[\w$]+\.status)\s*\(\s*|\{\s*status(?:Code)?\s*:\s*)?403\b/;

function checkAuth(ctx, rel, parsed, report) {
  const { code, strings } = parsed;
  for (const action of ROUTES.get(rel) ?? []) {
    let found = false;
    for (const branch of code.matchAll(/\bif\s*\([^{};]*?\baction\s*===?\s*"__STR_(\d+)__"[^{};]*?\)\s*\{/g)) {
      if (strings[branch[1]].text !== action) continue;
      found = true;
      const body = block(ctx, code, branch.index + branch[0].length - 1);
      // Event payloads also mention canAuthorize. Require a rejecting condition
      // before the operation, never just a metadata field or a neighboring route.
      const writes = [...body.matchAll(/\b(?:resolve|approveConclusion|exportRoomConclusion)\s*\(/g)];
      const sites = writes.length ? writes.map(m => m.index) : [body.length];
      if (sites.some(pos => !guardedAt(ctx, body, pos, canAuthorize, REJECT_403))) {
        report(AUTH, branch.index, `${action} must check canAuthorize and reject unauthorized writes with 403`);
      }
    }
    if (!found) report(AUTH, 0, `Cannot verify canAuthorize for ${action} handler`);
  }
  if (rel === "kernel/projectFileOps.ts" && !/\bisSensitivePath\s*\(/.test(code) &&
      !parsed.imports.some(i => /shared\/sensitivePaths(?:\.js)?$/.test(i.specifier) && !i.typeOnly)) {
    report(AUTH, 0, "Project mutations must check isSensitivePath or use shared/sensitivePaths");
  }
  if (rel === "kernel/agent/configOptions.ts" && !/\bbuildThreadGuardOptions\s*\(/.test(code)) {
    report(AUTH, 0, "Config options must call buildThreadGuardOptions");
  }
  if (rel === SENSITIVE_OWNER || !/id_|gnupg|\.aws|\.ssh|pem|p12|kdbx|\.key\b|\.npmrc/i.test(parsed.text)) return;
  // Count distinct features together in one list, regexp or comparison chain.
  // Normalize grouped alternatives such as id_(?:rsa|ed25519|ecdsa).
  for (const m of code.matchAll(/\[[^\[\];]{0,3000}\]|\/(?:\\.|[^/\n\\])+\/[gimsuy]*|(?:\w+\s*===?\s*"__STR_\d+__"\s*\|\|\s*){2,}\w+\s*===?\s*"__STR_\d+__"/g)) {
    const list = ctx.reconstructStrings(m[0], strings).toLowerCase().replace(/\\/g, "")
      .replace(/(id_|\.)\((?:\?:)?([\w|]+)\)/g, (_, prefix, names) => names.split("|").map(n => prefix + n).join("|"));
    const features = new Set(list.match(/\bid_(?:rsa|ed25519|ecdsa|dsa)\b|\.(?:pem|key|p12|pfx|kdbx|aws|gnupg|ssh|kube|netrc|npmrc|git-credentials)\b|\b(?:credentials?|auth)\.json\b/g));
    if (features.size >= 3) {
      report(AUTH, m.index, `Reuse src/${SENSITIVE_OWNER} instead of duplicating ${[...features].join(", ")}`);
    }
  }
}

// Extract named Zod enums and TypeScript string unions, independent of ordering.
// Keep the field name: unrelated UI states often share a few common literals.
function* enums(parsed) {
  const re = /\b(\w+)\s*\??\s*[:=]\s*(?:z\s*\.\s*enum\s*\(\s*\[([^\]]+)\]|(\|?\s*"__STR_\d+__"(?:\s*\|\s*"__STR_\d+__")+))/g;
  for (const m of parsed.code.matchAll(re)) {
    const values = [...(m[2] ?? m[3]).matchAll(/"__STR_(\d+)__"/g)].map(x => parsed.strings[x[1]].text);
    if (values.length >= 3) yield { name: m[1], key: m[1] + ":" + values.sort().join("|"), pos: m.index };
  }
}

function protocolEnums(ctx) {
  const keys = new Set();
  for (const file of ctx.files) {
    if (!ctx.toPosix(path.relative(ctx.srcDir, file)).startsWith("shared/protocol/")) continue;
    for (const e of enums(ctx.parsedMap.get(file))) keys.add(e.key);
  }
  return keys;
}

function checkProtocol(ctx, parsed, keys, report) {
  const inlineStatus = new Set();
  // Required fields also occur in payloads. Match type syntax, not a single
  // string value, a member access, or a call in an object initializer.
  for (const field of parsed.code.matchAll(/\bkbSync\s*(\?)?\s*:\s*\{/g)) {
    const start = field.index + field[0].length;
    const end = ctx.findMatchingDelimiter(parsed.code, start - 1, "{", "}");
    if (end < 0) continue;
    const body = scopeBefore(parsed.code, end);
    const status = /\bstatus\s*(\?)?\s*:\s*/.exec(body);
    if (!status) continue;
    const rhs = body.slice(status.index + status[0].length);
    const typeRhs = /^(?:string|unknown|any)(?=\s*(?:[;,|&\n]|$))|^\|?\s*"__STR_\d+__"\s*\|(?!\|)/.test(rhs);
    if (!field[1] && !status[1] && !typeRhs) continue;
    inlineStatus.add(start + status.index);
    report(PROTOCOL, field.index, "Use KbSyncPublishResult from shared/protocol for kbSync");
  }
  for (const e of enums(parsed)) {
    if (inlineStatus.has(e.pos)) continue;
    const prefix = parsed.code.slice(0, e.pos);
    const kb = /\b(?:kbSync|KbSyncPublishResult)\s*\??\s*[:=]\s*(?:(?:z\s*\.\s*object\s*\(\s*)?\{[^{}]*$|$)/.test(prefix) &&
      (e.name === "status" || e.name === "state");
    if (kb || e.name === "kbSync") {
      report(PROTOCOL, e.pos, "Use KbSyncPublishResult from shared/protocol for kbSync");
    } else if (keys.has(e.key) && (/^[A-Z]/.test(e.name) || /\/api\/|\b\w*(?:Response|Result)Schema\b/.test(parsed.text))) {
      report(PROTOCOL, e.pos, `Reuse shared/protocol enum for ${e.name}`);
    }
  }
}

export function checkV0316(ctx, active) {
  const keys = active.has(PROTOCOL) ? protocolEnums(ctx) : null;
  if (active.has(AUTH) && !ctx.parsedMap.has(path.join(ctx.srcDir, SENSITIVE_OWNER)) &&
      [...ctx.parsedMap.values()].some(p => p.imports.some(i => /(?:^|\/)sensitivePaths(?:\.js)?$/.test(i.specifier)))) {
    ctx.addViolation(AUTH, path.join(ctx.srcDir, SENSITIVE_OWNER), 1, "Missing canonical sensitive path rules");
  }
  for (const file of ctx.files) {
    const rel = ctx.toPosix(path.relative(ctx.srcDir, file));
    const parsed = ctx.parsedMap.get(file);
    const report = (rule, pos, detail, line = ctx.lineAtOffset(parsed.offsets, pos)) =>
      ctx.addViolation(rule, file, line, detail);
    if (keys && rel.startsWith("renderer/")) checkProtocol(ctx, parsed, keys, report);
    if (active.has(AUTH)) checkAuth(ctx, rel, parsed, report);
    if (active.has(CATCH)) checkDiscardedErrors(ctx, rel, parsed, report);
    if (active.has(EXEC) && !/(?:^|\/)(?:tests?|__tests__|scripts)\/|\.spec\./.test(rel)) {
      checkOpens(ctx, rel, parsed.code, report);
      if (/(?:powershell|pwsh)\.exe|Start-Process/i.test(parsed.text)) checkPowerShell(ctx, rel, parsed, report);
    }
  }
}
