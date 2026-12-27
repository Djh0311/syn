#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { execFileSync, spawnSync } from "node:child_process";
import { acquireMigrationLockDir, isProcessAlive, patchNativePython } from "./switch-lenny-native-patches.mjs";

const groups = {
  pi: ["bin/lenny-pi-acp"],
  agy: ["bin/agy-acp", "scripts/start_agy.py", "adapters/agy/magpie_accounts.py", "adapters/agy/agy_account_router.py", "adapters/agy/acp_bridge.py"],
  codex: ["bin/codex-acp", "bin/codex", "scripts/start_codex.py"],
};
const allEntries = Object.values(groups).flat();
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const under = (dir, root) => dir === root || dir.startsWith(root + path.sep);
const protectedLenny = [path.join(homedir(), ".local/share/lenny")];
const protectedMagpie = [path.join(homedir(), ".config/magpie")];
const safeDir = (dir, { optional = false, confirmedRoot, readOnly = false } = {}) => {
  const abs = path.resolve(dir);
  if (abs === path.parse(abs).root || (!readOnly && protectedMagpie.some(root => under(abs, root))) ||
      (protectedLenny.some(root => under(abs, root)) && !(confirmedRoot && under(abs, confirmedRoot))))
    throw Error("Refusing a protected directory");
  let cur = path.parse(abs).root;
  for (const part of path.relative(cur, abs).split(path.sep)) {
    cur = path.join(cur, part);
    const stat = fs.lstatSync(cur, {throwIfNoEntry:false});
    if (optional && !stat) break;
    if (!stat?.isDirectory()) throw Error("Expected plain directory: " + cur);
  }
  return abs;
};
function preflightConfig(root, values) {
  let configured = values["config-home"];
  if (configured === undefined) {
    const file = path.join(root, "platform.json");
    if (!fs.lstatSync(file,{throwIfNoEntry:false})) throw Error("Missing platform.json; provide --config-home");
    try { configured = JSON.parse(read(file).data.toString())?.paths?.magpieConfig; }
    catch { throw Error("Invalid platform.json; provide --config-home"); }
  }
  if (typeof configured !== "string" || !path.isAbsolute(configured)) throw Error("Expected an absolute Magpie config path");
  // Read metadata only. Do not let this path authorize writes to protected dirs.
  const config = safeDir(configured,{readOnly:true});
  const keep = ["official-codex", "plugins", "providers.json"].map(name=>path.join(config,name));
  for (const [i,file] of keep.entries()) {
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if (!(i===2 ? stat?.isFile() : stat?.isDirectory())) throw Error("Missing required Magpie configuration: "+file);
  }
  const agy=path.join(config,"official-agy");
  if (fs.lstatSync(agy,{throwIfNoEntry:false})?.isDirectory()) keep.push(agy);
  return { configHome:config, preserve:keep };
}
function preflightProcesses() {
  const result = spawnSync("pgrep", ["-f", String.raw`start_codex\.py|agy_account_router|acp_bridge\.py|codex.*app-server`],
    {stdio:"ignore",timeout:5000});
  if (result.status===0) throw Error("先退出所有 AGY/Codex 线程，再切换 Syn 入口");
  if (result.error || result.status!==1) throw Error("无法完成 AGY/Codex 进程预检（pgrep）");
}
function read(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) throw Error("Expected regular entry: " + file);
    return { data:fs.readFileSync(fd), mode:stat.mode & 0o777 };
  } finally { fs.closeSync(fd); }
}
function atomic(file, data, mode) {
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, data, {mode:0o600, flag:"wx"});
    fs.chmodSync(temp, mode);
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, {force:true}); }
}
const origin = (raw) => {
  const u = new URL(raw);
  if (u.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) || !u.port ||
    ["3425", "3430", "3446"].includes(u.port) || u.username || u.password || u.pathname !== "/" || u.search || u.hash)
    throw Error("Expected a credential-free Syn loopback origin");
  return u.origin;
};
function enableSyn(original, gateway, file = groups.pi[0]) {
  const shell = original.data.toString("utf8");
  if (!Buffer.from(shell).equals(original.data)) throw Error(file + " is not UTF-8");
  const newline = shell.includes("\r\n") ? "\r\n" : "\n";
  if (file.endsWith(".py")) {
    const source = newline === "\n" ? shell : shell.replaceAll("\r\n", "\n");
    return {data:Buffer.from(patchNativePython(file, source).replaceAll("\n", newline)), mode:original.mode};
  }
  const lines = shell.split(newline);
  if (lines.length < 2 || !/^#![^\r\n]*(?:sh|bash|zsh)\s*$/.test(lines[0])) throw Error(file + " is not a supported shell launcher");
  const exports = 'export SYN_GATEWAY_URL="'+gateway+'"' + (file === groups.pi[0] ? ' LENNY_GATEWAY="'+gateway+'/v1"' : '');
  if (file !== groups.pi[0]) {
    if (!lines.some(line => /^exec[ \t]/.test(line))) throw Error("Missing exec anchor: " + file);
    return {data:Buffer.from([lines[0], '# Syn gateway cutover v2', exports, ...lines.slice(1)].join(newline)), mode:original.mode};
  }
  const injected = [lines[0], '# Syn gateway cutover v2', exports,
    ...lines.slice(1).flatMap(line => /^([ \t]*)exec[ \t]/.test(line) ? [line.match(/^[ \t]*/)[0] + exports, line] : [line])].join(newline);
  return {data:Buffer.from(injected), mode:original.mode};
}

const CORRUPT_LOCK_GRACE_MS = 5_000;
const sameInode = (a,b) => a && b && a.dev === b.dev && a.ino === b.ino;
function acquireLock(file) {
  const temp = file + "." + randomUUID() + ".tmp";
  const current = () => fs.lstatSync(file, {throwIfNoEntry:false});
  const unlinkOwned = stat => { if (sameInode(stat, current())) fs.unlinkSync(file); };
  try {
    // Publish a complete JSON record atomically; an interrupted writer cannot
    // leave an empty lock looking like a fresh owner.
    fs.writeFileSync(temp, JSON.stringify({pid:process.pid, createdAt:Date.now()}), {flag:"wx",mode:0o600});
    for (let i=0;i<6;i++) {
      try { fs.linkSync(temp, file); }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        const stat = current();
        if (!stat) continue;
        if (!stat.isFile() || stat.size>1024) throw Error("Invalid entry switch lock");
        let record;
        try {
          const fd=fs.openSync(file,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
          try { if (!sameInode(stat,fs.fstatSync(fd))) continue; record=JSON.parse(fs.readFileSync(fd,"utf8")); }
          finally { fs.closeSync(fd); }
        } catch (err) { if (err.code === "ENOENT") continue; if (!(err instanceof SyntaxError)) throw err; }
        const {pid}=record ?? {};
        // Never blindly unlink a lock held by a live PID regardless of age.
        let stale = false;
        if (Number.isSafeInteger(pid) && pid > 0) {
          stale = !isProcessAlive(pid);
        } else {
          stale = Date.now() - stat.mtimeMs > CORRUPT_LOCK_GRACE_MS;
        }
        if (!stale) throw Error("Entry switch is already locked");
        try { unlinkOwned(stat); } catch (err) { if(err.code!=="ENOENT") throw err; }
        continue;
      }
      const stat=fs.lstatSync(temp);
      return {
        assertOwned() { if (!sameInode(stat,current())) throw Error("Entry switch lock expired or was replaced"); },
        release() { unlinkOwned(stat); },
      };
    }
    throw Error("Entry switch lock changed repeatedly");
  } finally {fs.rmSync(temp,{force:true});}
}
function runCli() {
  const { values } = parseArgs({ options: { mode: {type:"string"}, "lenny-home": {type:"string"}, "gateway-url": {type:"string"},
    entries: {type:"string"}, "config-home": {type:"string"}, "dry-run": {type:"boolean"}, "backup-dir": {type:"string"}, "confirm-real-lenny-home": {type:"boolean"} } });
  const mode = values.mode;
  const selection = values.entries ?? "all";
  if (selection !== "all" && !Object.hasOwn(groups, selection)) throw Error("Expected --entries pi|agy|codex|all");
  const entries = selection === "all" ? allEntries : groups[selection];
  if (!["status","syn","magpie"].includes(mode) || !values["lenny-home"]) throw Error("Expected --mode status|syn|magpie and --lenny-home DIR");
  if (values["confirm-real-lenny-home"] && mode === "status") throw Error("--confirm-real-lenny-home is only valid with syn or magpie");
  const gateway = origin(values["gateway-url"] ?? "http://127.0.0.1:3460");
  const candidate = path.resolve(values["lenny-home"]);
  const confirmedRoot = values["confirm-real-lenny-home"] && protectedLenny.includes(candidate) ? candidate : undefined;
  const root = safeDir(candidate,{confirmedRoot});
  const config = mode === "magpie" ? undefined : preflightConfig(root, values);
  if (mode === "syn") preflightProcesses();
  const backup = safeDir(values["backup-dir"] ?? path.join(root, ".syn-entry-backup-v2"),{optional:true,confirmedRoot});
  if (under(root,backup) || (config && (under(backup,config.configHome) || under(config.configHome,backup))) || allEntries.some(file => under(backup,path.dirname(path.join(root,file))))) throw Error("Backup directory overlaps entry paths");
  const paths = entries.map(rel => path.join(root,rel));
  const writable = mode !== "status" && !values["dry-run"];
  const lock = writable ? acquireLock(path.join(root,".syn-entry-switch.lock")) : undefined;
  try {
    paths.forEach(file => safeDir(path.dirname(file),{confirmedRoot}));
    const current=paths.map(read), manifestPath=path.join(backup,"manifest.json");
    safeDir(backup,{optional:true,confirmedRoot});
    let manifest;
    const records = new Map();
    if (fs.lstatSync(manifestPath,{throwIfNoEntry:false})) {
      safeDir(backup,{confirmedRoot});
      manifest=JSON.parse(read(manifestPath).data.toString());
      if (manifest.version!==2 || manifest.root!==root || !Array.isArray(manifest.entries) || !manifest.entries.length ||
          !manifest.entries.every(row=>allEntries.includes(row?.file)) || new Set(manifest.entries.map(row=>row.file)).size!==manifest.entries.length)
        throw Error("Invalid or foreign backup manifest");
      origin(manifest.gateway);
      manifest.entries.forEach((record,i)=>records.set(record.file,{record,i}));
    }
    const original=entries.map((file,i)=>{
      const saved=records.get(file);
      if (!saved) {
        if (/Syn gateway cutover v|SYN_GATEWAY_(?:AGY|CODEX)_(?:BEGIN|END)/.test(current[i].data.toString()))
          throw Error("Syn entry detected without its original backup: "+file);
        return current[i];
      }
      const {record,i:index}=saved, row=read(path.join(backup,String(index)));
      if (hash(row.data)!==record.original || !Number.isInteger(record.mode) || record.mode<0 || record.mode>0o777 || !/^[0-9a-f]{64}$/.test(record.syn))
        throw Error("Backup integrity check failed: "+file);
      return {...row,mode:record.mode};
    });
    const kinds=current.map((row,i)=>row.mode!==original[i].mode?"modified":hash(row.data)===hash(original[i].data)?"magpie":
      hash(row.data)===records.get(entries[i])?.record.syn?"syn":"modified");
    const active=kinds.every(k=>k===kinds[0])?kinds[0]:"mixed";
    const result={mode:active,requested:mode,dryRun:!!values["dry-run"],backupDir:backup,...config,
      ...(active==="syn"&&{gatewayUrl:manifest.gateway}), entries:Object.fromEntries(entries.map((file,i)=>[file,kinds[i]]))};
    if (mode==="status") return result;
    if (kinds.includes("modified")) throw Error("Entry changed since backup; refusing to overwrite: "+entries.filter((_,i)=>kinds[i]==="modified").join(", "));
    if (mode==="syn" && manifest && gateway!==manifest.gateway) throw Error("Use the original gateway URL for this backup generation");
    const hasLatestCodexAgentsPatch = (text) =>
      text.includes("SYN_CODEX_SKIP_GLOBAL_AGENTS_MD") &&
      text.includes("SYN_CODEX_MANAGED_GLOBAL_RULES_FILE");
    const needsCodexAgentsPatchUpgrade = (file, i) =>
      mode === "syn" &&
      file === "scripts/start_codex.py" &&
      kinds[i] === "syn" &&
      !hasLatestCodexAgentsPatch(current[i].data.toString("utf8"));
    const hasCodexUpgrade = entries.some((file, i) => needsCodexAgentsPatchUpgrade(file, i));
    if (active===mode && !hasCodexUpgrade) return result;
    const upgradedManifestSyn = new Map();
    const desired=mode==="magpie"?original:original.map((row,i)=>{
      // Already switched files remain byte-for-byte unchanged unless a known
      // idempotent patch upgrade (e.g., Codex global AGENTS isolation) is needed.
      if (kinds[i]==="syn") {
        if (!needsCodexAgentsPatchUpgrade(entries[i], i)) return current[i];
        const refreshed = enableSyn(row, gateway, entries[i]);
        upgradedManifestSyn.set(entries[i], hash(refreshed.data));
        return refreshed;
      }
      const patched=enableSyn(row,gateway,entries[i]), saved=records.get(entries[i]);
      if (saved && hash(patched.data)!==saved.record.syn) {
        if (entries[i] === "scripts/start_codex.py" && hasLatestCodexAgentsPatch(patched.data.toString("utf8"))) {
          upgradedManifestSyn.set(entries[i], hash(patched.data));
          return patched;
        }
        throw Error("Patch changed; choose a fresh backup directory after restoring: "+entries[i]);
      }
      return patched;
    });
    if (!writable) return hasCodexUpgrade ? { ...result, upgradeNeeded: [...upgradedManifestSyn.keys()] } : result;
    // For a mixed generation the files that are still in Magpie mode must
    // reproduce their original patch hash before any subset is switched.
    const pending=entries.flatMap((file,i)=>records.has(file)?[]:[{file,i}]);
    let publishedManifest = manifest;
    if (mode==="syn" && pending.length) {
      const previous=manifest?.entries ?? [];
      const publish=dir=>{
        pending.forEach(({i},j)=>{
          lock.assertOwned();
          atomic(path.join(dir,String(previous.length+j)),original[i].data,0o600);
        });
        const next={version:2,root,gateway,entries:[...previous,...pending.map(({file,i})=>
          ({file,original:hash(original[i].data),mode:original[i].mode,syn:hash(desired[i].data)}))]};
        lock.assertOwned();
        atomic(path.join(dir,"manifest.json"),JSON.stringify(next),0o600);
        publishedManifest = next;
      };
      if (manifest) publish(backup);
      else {
        safeDir(path.dirname(backup),{confirmedRoot});
        if (fs.lstatSync(backup,{throwIfNoEntry:false})) throw Error("Backup directory must not exist yet");
        const tmp=fs.mkdtempSync(backup+".");
        try {
          publish(tmp);
          lock.assertOwned();
          fs.renameSync(tmp,backup);
        } finally {fs.rmSync(tmp,{force:true,recursive:true});}
      }
    }
    const done=[], failed=[];
    const matches=(live,row)=>live.mode===row.mode&&hash(live.data)===hash(row.data);
    const rollbackDone=()=>{
      const rollbackFailed=[];
      if (mode==="syn") for (const i of [...done].reverse()) {
        try {
          lock.assertOwned();
          if (!matches(read(paths[i]),desired[i])) throw Error("Entry changed after write");
          atomic(paths[i],current[i].data,current[i].mode);
        } catch {rollbackFailed.push(entries[i]);}
      }
      return rollbackFailed;
    };
    for (const [i,row] of desired.entries()) {
      try {
        lock.assertOwned();
        const live=read(paths[i]);
        if (!matches(live,current[i])) throw Error("Entry changed during cutover");
        if (!matches(live,row)) {atomic(paths[i],row.data,row.mode);done.push(i);}
      } catch {failed.push(entries[i]); if(mode==="syn")break;}
    }
    if (failed.length) {
      const rollbackFailed=rollbackDone();
      throw Error("Entry switch failed: "+failed.join(", ")+(rollbackFailed.length?"; rollback not applied: "+rollbackFailed.join(", "):""));
    }
    if (mode==="syn" && upgradedManifestSyn.size && publishedManifest) {
      try {
        const refreshedManifest = {
          ...publishedManifest,
          entries: publishedManifest.entries.map((row) =>
            upgradedManifestSyn.has(row.file) ? { ...row, syn: upgradedManifestSyn.get(row.file) } : row,
          ),
        };
        lock.assertOwned();
        atomic(manifestPath, JSON.stringify(refreshedManifest), 0o600);
      } catch (err) {
        const rollbackFailed = rollbackDone();
        const detail = err instanceof Error ? err.message : String(err);
        throw Error(
          "Manifest upgrade failed: " +
            detail +
            (rollbackFailed.length ? "; rollback not applied: " + rollbackFailed.join(", ") : ""),
        );
      }
    }
    const {gatewayUrl: _previousGateway, ...report} = result;
    return {...report,mode,entries:Object.fromEntries(entries.map(file=>[file,mode])),...(mode==="syn"&&{gatewayUrl:gateway}),...(upgradedManifestSyn.size&&{upgradedEntries:[...upgradedManifestSyn.keys()]})};
  } finally {lock?.release();}
}

// ============================================================================
// C4 Migration #3 (`v0.2.5` WP-5 / `N-10` / `D-2` / `P-24`):
// Switches `bin/lenny-pi-acp` + `adapters/pi/lenny-magpie.mjs` atomically to
// Syn's own loopback gateway without overwriting caller env vars, without any
// Magpie bypass switch (`D-2`), and preserving non-Syn host behavior.
// ============================================================================

export const PI_MIGRATION_FILES = Object.freeze([
  "bin/lenny-pi-acp",
  "adapters/pi/lenny-magpie.mjs",
]);

const PI_LAUNCHER_V3_BEGIN = "# SYN_PI_CUTOVER_V3_BEGIN";
const PI_LAUNCHER_V3_END = "# SYN_PI_CUTOVER_V3_END";
const PI_ADAPTER_V3_MARKER = "// SYN_PI_ADAPTER_V3_BEGIN:";
const PI_ADAPTER_V4_MARKER = "// SYN_PI_ADAPTER_V4_BEGIN:";

export function resolvePiMigrationGatewayOrigin(dataDir) {
  // The persisted runtime setting is authoritative.  A caller shell may carry a
  // deliberately unreachable SYN_OWN_GATEWAY_URL during isolation tests and must
  // not relabel an already patched launcher as upstream.
  let raw = null;
  if (typeof dataDir === "string" && path.isAbsolute(dataDir)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8"));
      if (typeof cfg?.ownGatewayUrl === "string" && cfg.ownGatewayUrl.trim()) raw = cfg.ownGatewayUrl.trim();
    } catch {
      /* fall through to env/default */
    }
  }
  if (!raw) raw = process.env.SYN_OWN_GATEWAY_URL;
  return origin(raw || "http://127.0.0.1:3460");
}

function stripPiLauncherPatches(normalized) {
  const lines = normalized.split("\n");
  const out = [];
  let inV3 = false;
  let sawV3 = false;
  let sawV2 = false;
  let v2Gateway = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === PI_LAUNCHER_V3_BEGIN) {
      if (inV3) throw Error("Pi 启动器补丁块嵌套漂移: bin/lenny-pi-acp");
      inV3 = true;
      sawV3 = true;
      continue;
    }
    if (line === PI_LAUNCHER_V3_END) {
      if (!inV3) throw Error("Pi 启动器补丁块结束标记漂移: bin/lenny-pi-acp");
      inV3 = false;
      continue;
    }
    if (inV3) continue;

    if (line === "# Syn gateway cutover v2") {
      sawV2 = true;
      const next = lines[i + 1] ?? "";
      const m = /^export SYN_GATEWAY_URL="([^"]+)" LENNY_GATEWAY="([^"]+)\/v1"$/.exec(next);
      if (!m || m[1] !== m[2]) {
        throw Error("Pi 启动器 v0.2.4 补丁行漂移: bin/lenny-pi-acp");
      }
      v2Gateway = m[1];
      i += 1;
      continue;
    }
    if (sawV2) {
      const preExec = /^([ \t]*)export SYN_GATEWAY_URL="([^"]+)" LENNY_GATEWAY="([^"]+)\/v1"$/.exec(line);
      if (preExec && /^([ \t]*)exec[ \t]/.test(lines[i + 1] ?? "") && preExec[2] === v2Gateway && preExec[3] === v2Gateway) {
        continue;
      }
    }
    out.push(line);
  }
  if (inV3) throw Error("Pi 启动器补丁块未闭合漂移: bin/lenny-pi-acp");
  return { stripped: out.join("\n"), sawV3, sawV2, v2Gateway };
}

export function patchPiLauncher(source, gatewayOrigin = "http://127.0.0.1:3460") {
  const gw = origin(gatewayOrigin);
  const hasCrlf = source.includes("\r\n");
  const normalized = hasCrlf ? source.replaceAll("\r\n", "\n") : source;
  const { stripped, sawV3, sawV2, v2Gateway } = stripPiLauncherPatches(normalized);
  const lines = stripped.split("\n");
  if (lines.length < 2 || !/^#![^\r\n]*(?:sh|bash|zsh)\s*$/.test(lines[0])) {
    throw Error("Pi 启动器不是受支持的 shell 脚本漂移: bin/lenny-pi-acp");
  }
  if (!lines.some((line) => /^[ \t]*exec[ \t]/.test(line))) {
    throw Error("Pi 启动器缺少 exec 锚点漂移: bin/lenny-pi-acp");
  }

  const v3Block = [
    PI_LAUNCHER_V3_BEGIN,
    'if [ -z "${LENNY_GATEWAY:-}" ]; then',
    '  export SYN_GATEWAY_URL="${SYN_GATEWAY_URL:-' + gw + '}"',
    '  export SYN_PI_TRUSTED_GATEWAY_ORIGIN="' + gw + '"',
    '  export LENNY_GATEWAY="${SYN_GATEWAY_URL%/}/v1"',
    'fi',
    PI_LAUNCHER_V3_END,
  ];
  const v3Text = [lines[0], ...v3Block, ...lines.slice(1)].join("\n");

  let version;
  if (!sawV3 && !sawV2) {
    version = "unpatched-upstream";
  } else if (sawV3 && !sawV2 && normalized === v3Text) {
    version = "v0.2.5-pi-cutover-v3";
  } else if (sawV2 && !sawV3 && v2Gateway) {
    const v2Exports = `export SYN_GATEWAY_URL="${v2Gateway}" LENNY_GATEWAY="${v2Gateway}/v1"`;
    const expectedV2 = [
      lines[0],
      "# Syn gateway cutover v2",
      v2Exports,
      ...lines.slice(1).flatMap((line) =>
        /^([ \t]*)exec[ \t]/.test(line) ? [line.match(/^[ \t]*/)[0] + v2Exports, line] : [line],
      ),
    ].join("\n");
    if (normalized !== expectedV2) {
      throw Error("Pi 启动器 v0.2.4 补丁内容被外部修改漂移: bin/lenny-pi-acp");
    }
    version = "v0.2.4-pi-cutover-v2";
  } else if (sawV3 && !sawV2) {
    const trusted = /^\s*export SYN_PI_TRUSTED_GATEWAY_ORIGIN="([^"]+)"$/m.exec(normalized)?.[1];
    if (trusted) {
      try {
        const trustedGw = origin(trusted);
        const trustedBlock = [
          PI_LAUNCHER_V3_BEGIN,
          'if [ -z "${LENNY_GATEWAY:-}" ]; then',
          '  export SYN_GATEWAY_URL="${SYN_GATEWAY_URL:-' + trustedGw + '}"',
          '  export SYN_PI_TRUSTED_GATEWAY_ORIGIN="' + trustedGw + '"',
          '  export LENNY_GATEWAY="${SYN_GATEWAY_URL%/}/v1"',
          'fi',
          PI_LAUNCHER_V3_END,
        ];
        const trustedText = [lines[0], ...trustedBlock, ...lines.slice(1)].join("\n");
        if (normalized === trustedText && trustedGw !== gw) {
          version = "v0.2.5-pi-cutover-v3-retarget";
        }
      } catch {
        /* fall through to drift */
      }
    }
    if (!version) throw Error("Pi 启动器补丁块内容漂移: bin/lenny-pi-acp");
  } else {
    throw Error("Pi 启动器补丁块内容漂移: bin/lenny-pi-acp");
  }

  return {
    version,
    stripped,
    text: hasCrlf ? v3Text.replaceAll("\n", "\r\n") : v3Text,
  };
}

// Inline effort & adaptive-Anthropic helpers kept 100% aligned with `src/shared/modelEfforts.ts`
// so `scripts/switch-lenny-entries.mjs` remains standalone with zero runtime TS imports.
const PI_ADAPTER_EFFORT_HELPERS = [
  "const SYN_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']",
  "const SYN_MODEL_PREFIX_RES = [",
  "  /^custom:magpie\\//i,",
  "  /^lenny:model\\//i,",
  "  /^lenny\\//i,",
  "  /^apikey\\/[^/]+\\//i,",
  "  /^group\\/lenny-u-/i,",
  "  /^pure[-_]labor\\//i,",
  "  /^(?:openrouter|opencode|omp|codex|agy|antigravity|devin|cursor|factory|droid|warp|jarvis|magpie|windsurf|cline|kilo|kiro|amp|claude-code)\\//i,",
  "  /^(?:google-ai-ultra|google-ai-plan|google-antigravity|zhipuai-coding-plan|zhipu-coding-plan|coding-plan|vertex|bedrock|azure|fireworks|together|groq|cerebras|siliconflow|dashscope|volcengine|ark|cloudflare|github-copilot|copilot)\\//i,",
  "  /^(?:anthropic|openai|google|meta|meta-llama|deepseek|deepseek-ai|qwen|alibaba|zhipu|zhipuai|z-ai|xai|x-ai|moonshot|moonshotai|minimax|mistral|mistralai|cognition)\\//i,",
  "]",
  "function synStripModelPrefixes(modelId) {",
  "  if (typeof modelId !== 'string') return ''",
  "  let bare = modelId.trim()",
  "  for (let i = 0; i < 12; i++) {",
  "    const prev = bare",
  "    for (const re of SYN_MODEL_PREFIX_RES) bare = bare.replace(re, '')",
  "    if (bare === prev) break",
  "  }",
  "  return bare.replace(/(?:\\[[a-z0-9_-]+\\])+$/i, '').replace(/--[a-z0-9_-]+$/i, '').replace(/@\\d+[km]$/i, '').replace(/-(?:fast|lightning|priority|turbo)$/i, '').trim().toLowerCase()",
  "}",
  "function synIsAdaptiveAnthropicModel(modelId) {",
  "  const bare = synStripModelPrefixes(modelId)",
  "  if (!bare) return false",
  "  return /^claude-(?:opus|sonnet|haiku|fable)-(?:[5-9]|[1-9]\\d)(?:[-.@]|$)/.test(bare) ||",
  "    /^claude-(?:[5-9]|[1-9]\\d)(?:[.-]\\d+)?-(?:opus|sonnet|haiku|fable)(?:[-.@]|$)/.test(bare) ||",
  "    /^claude-(?:opus|sonnet)-4[.-](?:[6-9]|[1-9]\\d)(?:[-.@]|$)/.test(bare) ||",
  "    /^claude-4[.-](?:[6-9]|[1-9]\\d)-(?:opus|sonnet)(?:[-.@]|$)/.test(bare)",
  "}",
  "function synRequiresAnthropicNoTemperature(modelId) {",
  "  const bare = synStripModelPrefixes(modelId)",
  "  if (!bare) return false",
  "  return /^claude-(?:opus|sonnet|haiku|fable)-(?:[5-9]|[1-9]\\d)(?:[-.@]|$)/.test(bare) ||",
  "    /^claude-(?:[5-9]|[1-9]\\d)(?:[.-]\\d+)?-(?:opus|sonnet|haiku|fable)(?:[-.@]|$)/.test(bare) ||",
  "    /^claude-(?:opus|sonnet|haiku|fable)-4[.-](?:[7-9]|[1-9]\\d)(?:[-.@]|$)/.test(bare) ||",
  "    /^claude-4[.-](?:[7-9]|[1-9]\\d)-(?:opus|sonnet|haiku|fable)(?:[-.@]|$)/.test(bare)",
  "}",
  "function synAnthropicCompat(m, id, api) {",
  "  const targetId = id || (m && m.id) || ''",
  "  if ((api && api !== 'anthropic-messages') || !synIsAdaptiveAnthropicModel(targetId)) return undefined",
  "  const compat = { forceAdaptiveThinking: true }",
  "  if (synRequiresAnthropicNoTemperature(targetId)) compat.supportsTemperature = false",
  "  return compat",
  "}",
  "function synNormalizePiThinkingLevel(raw) {",
  "  if (typeof raw !== 'string') return null",
  "  const s = raw.trim().toLowerCase()",
  "  if (!s) return null",
  "  if (s === 'none' || s === 'off' || s === 'default' || s === 'disabled') return 'off'",
  "  if (s === 'thinking') return 'medium'",
  "  if (s === 'ultra' || s === 'extra-high' || s === 'extra_high') return 'xhigh'",
  "  if (SYN_THINKING_LEVELS.includes(s)) return s",
  "  if (typeof toPiLevel === 'function') {",
  "    const mapped = toPiLevel(s)",
  "    if (SYN_THINKING_LEVELS.includes(mapped)) return mapped",
  "  }",
  "  return null",
  "}",
  "function synFilterPiLevels(api, rawLevels, modelId) {",
  "  const set = new Set()",
  "  for (const raw of rawLevels) {",
  "    const lvl = synNormalizePiThinkingLevel(raw)",
  "    if (lvl) set.add(lvl)",
  "  }",
  "  const ordered = SYN_THINKING_LEVELS.filter(l => set.has(l))",
  "  const bare = synStripModelPrefixes(modelId)",
  "  const isGoogle = api === 'google-generative-ai' || (!api && /^gemini\\b/.test(bare))",
  "  if (isGoogle) {",
  "    const isGemini25 = /^gemini-2[.-]5(?:[.-]|$)/.test(bare)",
  "    return ordered.filter(l => l !== 'max' && (!isGemini25 || l !== 'xhigh'))",
  "  }",
  "  return ordered",
  "}",
  "function synMakeThinkingLevelMap(api, rawLevels, modelId) {",
  "  const levels = synFilterPiLevels(api, rawLevels, modelId)",
  "  if (!levels.some(l => l !== 'off')) return null",
  "  const base = typeof makeThinkingLevelMap === 'function' ? makeThinkingLevelMap(levels) : null",
  "  const map = {}",
  "  for (const l of SYN_THINKING_LEVELS) {",
  "    map[l] = levels.includes(l) ? (base && typeof base[l] === 'string' ? base[l] : (l === 'off' ? 'none' : l)) : null",
  "  }",
  "  return map",
  "}",
];

const PI_ADAPTER_BASE_ENTRY_V3_LEGACY = [
  "function baseEntry(m, id, name) {",
  "  const rawContext = m.context_length ?? m.context_window ?? m.max_input_tokens ?? null",
  "  const rawOutput = m.max_output_tokens ?? null",
  "  return {",
  "    type: 'chat',",
  "    id,",
  "    name,",
  "    vendor: m.vendor ?? null,",
  "    reasoning: false,",
  "    input: Array.isArray(m.modalities?.input) ? ((m.modalities.input || []).includes('image') ? ['text', 'image'] : ['text']) : [],",
  "    modalitiesKnown: Array.isArray(m.modalities?.input),",
  "    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },",
  "    contextWindow: (typeof rawContext === 'number' && rawContext > 0) ? rawContext : null,",
  "    maxTokens: (typeof rawOutput === 'number' && rawOutput > 0) ? rawOutput : null,",
  "    rawContextLength: (typeof rawContext === 'number' && rawContext > 0) ? rawContext : null,",
  "    rawMaxOutputTokens: (typeof rawOutput === 'number' && rawOutput > 0) ? rawOutput : null,",
  "    serviceTiers: Array.isArray(m.service_tiers) ? m.service_tiers : null,",
  "    snapshotVersion: typeof m.snapshot_version === 'string' ? m.snapshot_version : null,",
  "  }",
  "}",
].join("\n");

const PI_ADAPTER_LENNY_MODELS_V3_LEGACY = [
  "  // 3a. Syn C3 canonical models (lenny/<slug>) from :3460 /v1/models",
  "  for (const m of served.filter(m => typeof m?.id === 'string' && m.id.startsWith('lenny/'))) {",
  "    const slug = m.id.slice('lenny/'.length)",
  "    if (!slug || seenIds.has(slug)) continue",
  "    seenIds.add(slug)",
  "    const item = baseEntry(m, slug, m.display_name || slug)",
  "    item.samplingParams = { model: m.id }",
  "    const rawEfforts = Array.isArray(m.reasoning_levels) ? m.reasoning_levels : []",
  "    const piLevels = EXTENDED_LEVELS.filter(l => rawEfforts.some(e => toPiLevel(e) === l))",
  "    const hasReasoning = Boolean(m.reasoning) || rawEfforts.some(e => e !== 'off' && e !== 'none' && e !== 'default')",
  "    if (hasReasoning && piLevels.some(l => l !== 'off')) {",
  "      item.reasoning = true",
  "      item.thinkingLevelMap = makeThinkingLevelMap(piLevels)",
  "    }",
  "    out.push(item)",
  "  }",
  "",
  "  // 3b. Uncovered raw models in Lenny's 4 subscriptions (non-Syn host compatibility)",
  "  for (const m of served.filter(m => typeof m?.id === 'string' && !isGroup(m) && !m.id.startsWith('lenny/'))) {",
  "    const provider = m.id.split('/')[0]",
  "    if (!SOURCES.has(provider) || covered.has(m.id) || seenIds.has(m.id)) continue",
  "    seenIds.add(m.id)",
  "    const item = baseEntry(m, m.id, (m.display_name || m.id) + ' (' + provider + ')')",
  "    item.samplingParams = { model: m.id }",
  "    const rawEfforts = Array.isArray(m.reasoning_levels) ? m.reasoning_levels : []",
  "    const piLevels = EXTENDED_LEVELS.filter(l => rawEfforts.some(e => toPiLevel(e) === l))",
  "    if (m.reasoning && piLevels.some(l => l !== 'off')) {",
  "      item.reasoning = true",
  "      item.thinkingLevelMap = makeThinkingLevelMap(piLevels)",
  "    }",
  "    out.push(item)",
  "  }",
].join("\n");

const PI_ADAPTER_BASE_ENTRY_V3 = [
  ...PI_ADAPTER_EFFORT_HELPERS,
  "function baseEntry(m, id, name) {",
  "  const rawContext = m.context_length ?? m.context_window ?? m.max_input_tokens ?? null",
  "  const rawOutput = m.max_output_tokens ?? null",
  "  const api = typeof m.protocol === 'string' && m.protocol ? m.protocol : undefined",
  "  const compat = synAnthropicCompat(m, id, api)",
  "  return {",
  "    type: 'chat',",
  "    id,",
  "    name,",
  "    ...(compat ? { compat } : {}),",
  "    vendor: m.vendor ?? null,",
  "    reasoning: false,",
  "    input: Array.isArray(m.modalities?.input) ? ((m.modalities.input || []).includes('image') ? ['text', 'image'] : ['text']) : [],",
  "    modalitiesKnown: Array.isArray(m.modalities?.input),",
  "    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },",
  "    contextWindow: (typeof rawContext === 'number' && rawContext > 0) ? rawContext : null,",
  "    maxTokens: (typeof rawOutput === 'number' && rawOutput > 0) ? rawOutput : null,",
  "    rawContextLength: (typeof rawContext === 'number' && rawContext > 0) ? rawContext : null,",
  "    rawMaxOutputTokens: (typeof rawOutput === 'number' && rawOutput > 0) ? rawOutput : null,",
  "    serviceTiers: Array.isArray(m.service_tiers) ? m.service_tiers : null,",
  "    snapshotVersion: typeof m.snapshot_version === 'string' ? m.snapshot_version : null,",
  "  }",
  "}",
].join("\n");

const PI_ADAPTER_LENNY_MODELS_V3 = [
  "  // 3a. Syn C3 canonical models (lenny/<slug>, including apikey/pure-labor/*) from :3460 /v1/models",
  "  for (const m of served.filter(m => typeof m?.id === 'string' && m.id.startsWith('lenny/'))) {",
  "    const slug = m.id.slice('lenny/'.length)",
  "    if (!slug || seenIds.has(slug)) continue",
  "    seenIds.add(slug)",
  "    const item = baseEntry(m, slug, m.display_name || slug)",
  "    item.samplingParams = { model: m.id }",
  "    const rawEfforts = Array.isArray(m.reasoning_levels) ? m.reasoning_levels : []",
  "    const hasReasoning = Boolean(m.reasoning) || rawEfforts.some(e => e !== 'off' && e !== 'none' && e !== 'default')",
  "    const thinkingMap = hasReasoning ? synMakeThinkingLevelMap(item.api, rawEfforts, slug) : null",
  "    if (thinkingMap) {",
  "      item.reasoning = true",
  "      item.thinkingLevelMap = thinkingMap",
  "    }",
  "    out.push(item)",
  "  }",
  "",
  "  // 3b. Uncovered raw models in Lenny's 4 subscriptions (non-Syn host compatibility)",
  "  for (const m of served.filter(m => typeof m?.id === 'string' && !isGroup(m) && !m.id.startsWith('lenny/'))) {",
  "    const provider = m.id.split('/')[0]",
  "    if (!SOURCES.has(provider) || covered.has(m.id) || seenIds.has(m.id)) continue",
  "    seenIds.add(m.id)",
  "    const item = baseEntry(m, m.id, (m.display_name || m.id) + ' (' + provider + ')')",
  "    item.samplingParams = { model: m.id }",
  "    const rawEfforts = Array.isArray(m.reasoning_levels) ? m.reasoning_levels : []",
  "    const thinkingMap = m.reasoning ? synMakeThinkingLevelMap(item.api, rawEfforts, m.id) : null",
  "    if (thinkingMap) {",
  "      item.reasoning = true",
  "      item.thinkingLevelMap = thinkingMap",
  "    }",
  "    out.push(item)",
  "  }",
].join("\n");

export const PI_ADAPTER_SECTIONS = [
  {
    id: "gateway-sources",
    anchor: [
      "const GATEWAY = process.env.LENNY_GATEWAY || 'http://127.0.0.1:3425/v1'",
      "const CACHE = join(process.env.PI_CODING_AGENT_DIR || join(HOME, '.pi', 'agent'), 'lenny-models.json')",
      "export const SOURCES = new Set(['factory', 'cursor', 'devin', 'warp', 'grok', 'chatgpt-web'])",
    ].join("\n"),
    replacement: [
      "function synLoopbackOrigin(raw) {",
      "  try {",
      "    const u = new URL(raw)",
      "    if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || !u.port || u.username || u.password || u.search || u.hash) return null",
      "    return u.origin",
      "  } catch { return null }",
      "}",
      "function synTrustedEndpoint() {",
      "  const rawGateway = process.env.LENNY_GATEWAY",
      "  const rawOrigin = process.env.SYN_GATEWAY_URL || process.env.SYN_PI_TRUSTED_GATEWAY_ORIGIN",
      "  if (!rawOrigin) return null",
      "  const trusted = synLoopbackOrigin(rawOrigin)",
      "  if (!trusted) throw new Error('Syn Pi gateway must use one credential-free loopback origin')",
      "  const endpointRaw = rawGateway || trusted.replace(/\\/+$/, '') + '/v1'",
      "  const endpoint = new URL(endpointRaw)",
      "  if (endpoint.origin !== trusted || endpoint.pathname !== '/v1' || endpoint.search || endpoint.hash || endpoint.username || endpoint.password) {",
      "    throw new Error('Syn Pi discovery and inference endpoint must share the trusted loopback origin')",
      "  }",
      "  return endpoint.origin + '/v1'",
      "}",
      "const SYN_ENDPOINT = synTrustedEndpoint()",
      "const SYN_LOOPBACK_GATEWAY = Boolean(SYN_ENDPOINT)",
      "const GATEWAY = SYN_ENDPOINT || process.env.LENNY_GATEWAY || 'http://127.0.0.1:3425/v1'",
      "const CACHE = join(process.env.PI_CODING_AGENT_DIR || join(HOME, '.pi', 'agent'), SYN_LOOPBACK_GATEWAY ? 'syn-lenny-models.json' : 'lenny-models.json')",
      "export const SOURCES = new Set(['factory', 'cursor', 'devin', 'warp'])",
    ].join("\n"),
  },
  {
    id: "gateway-key",
    anchor: [
      "function gatewayKey() {",
      "  const catalog = readJson(join(LENNY, 'unified-catalog.json'), {})",
      "  return (catalog.customModels || []).find(m => m.apiKey)?.apiKey",
      "}",
    ].join("\n"),
    replacement: [
      "function gatewayKey() {",
      "  if (SYN_LOOPBACK_GATEWAY) return 'syn-loopback'",
      "  const catalog = readJson(join(LENNY, 'unified-catalog.json'), {})",
      "  return (catalog.customModels || []).find(m => m.apiKey)?.apiKey",
      "}",
    ].join("\n"),
  },
  {
    id: "base-entry",
    anchor: [
      "function baseEntry(m, id, name) {",
      "  return {",
      "    type: 'chat',",
      "    id,",
      "    name,",
      "    reasoning: false,",
      "    input: (m.modalities?.input || []).includes('image') ? ['text', 'image'] : ['text'],",
      "    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },",
      "    contextWindow: m.context_length || m.context_window || m.max_input_tokens || 128000,",
      "    maxTokens: m.max_output_tokens || 32768,",
      "  }",
      "}",
    ].join("\n"),
    replacement: [
      ...PI_ADAPTER_EFFORT_HELPERS,
      "function synLennyHeaders(m) {",
      "  const h = {}",
      "  if (m && typeof m.headers === 'object' && m.headers) Object.assign(h, m.headers)",
      "  const tid = process.env.X_SYN_THREAD_ID || process.env.SYN_THREAD_ID",
      "  const sid = process.env.X_LENNY_SESSION || process.env.LENNY_SESSION || process.env.SYN_SESSION_ID",
      "  const cid = process.env.X_SYN_CALL_ID || process.env.SYN_CALL_ID",
      "  if (tid) h['X-Syn-Thread-Id'] = tid",
      "  if (sid) h['x-lenny-session'] = sid",
      "  if (cid) h['x-syn-call-id'] = cid",
      "  return Object.keys(h).length ? h : undefined",
      "}",
      "function synModelBaseUrl(api) {",
      "  const origin = GATEWAY.replace(/\\/v1\\/?$/, '')",
      "  if (api === 'google-generative-ai') return origin + '/v1beta'",
      "  if (api === 'anthropic-messages') return origin",
      "  if (api === 'openai-responses' || api === 'openai-completions') return origin + '/v1'",
      "  return undefined",
      "}",
      "function baseEntry(m, id, name) {",
      "  const rawContext = m.context_length ?? m.context_window ?? m.max_input_tokens ?? null",
      "  const rawOutput = m.max_output_tokens ?? null",
      "  const api = typeof m.protocol === 'string' && m.protocol ? m.protocol : undefined",
      "  const baseUrl = SYN_LOOPBACK_GATEWAY && api ? synModelBaseUrl(api) : undefined",
      "  const headers = SYN_LOOPBACK_GATEWAY ? synLennyHeaders(m) : undefined",
      "  const compat = synAnthropicCompat(m, id, api)",
      "  return {",
      "    type: 'chat',",
      "    id,",
      "    name,",
      "    ...(api ? { api } : {}),",
      "    ...(baseUrl ? { baseUrl } : {}),",
      "    ...(headers ? { headers } : {}),",
      "    ...(compat ? { compat } : {}),",
      "    vendor: m.vendor ?? null,",
      "    reasoning: false,",
      "    input: Array.isArray(m.modalities?.input) ? ((m.modalities.input || []).includes('image') ? ['text', 'image'] : ['text']) : [],",
      "    modalitiesKnown: Array.isArray(m.modalities?.input),",
      "    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },",
      "    contextWindow: (typeof rawContext === 'number' && rawContext > 0) ? rawContext : null,",
      "    maxTokens: (typeof rawOutput === 'number' && rawOutput > 0) ? rawOutput : null,",
      "    rawContextLength: (typeof rawContext === 'number' && rawContext > 0) ? rawContext : null,",
      "    rawMaxOutputTokens: (typeof rawOutput === 'number' && rawOutput > 0) ? rawOutput : null,",
      "    serviceTiers: Array.isArray(m.service_tiers) ? m.service_tiers : null,",
      "    snapshotVersion: typeof m.snapshot_version === 'string' ? m.snapshot_version : null,",
      "  }",
      "}",
    ].join("\n"),
  },
  {
    id: "lenny-models",
    anchor: [
      "  // 3. Uncovered raw models in Lenny's subscriptions",
      "  for (const m of served.filter(m => !isGroup(m))) {",
      "    const provider = m.id.split('/')[0]",
      "    if (!SOURCES.has(provider) || covered.has(m.id) || seenIds.has(m.id)) continue",
      "    seenIds.add(m.id)",
      "    const item = baseEntry(m, m.id, (m.display_name || m.id) + ' (' + provider + ')')",
      "    item.samplingParams = { model: m.id }",
      "    const rawEfforts = Array.isArray(m.reasoning_levels) ? m.reasoning_levels : []",
      "    const piLevels = EXTENDED_LEVELS.filter(l => rawEfforts.some(e => toPiLevel(e) === l))",
      "    if (m.reasoning && piLevels.some(l => l !== 'off')) {",
      "      item.reasoning = true",
      "      item.thinkingLevelMap = makeThinkingLevelMap(piLevels)",
      "    }",
      "    out.push(item)",
      "  }",
    ].join("\n"),
    replacement: [
      "  // 3a. Syn C3 canonical models (lenny/<slug>, including apikey/pure-labor/*) from :3460 /v1/models",
      "  for (const m of served.filter(m => typeof m?.id === 'string' && m.id.startsWith('lenny/'))) {",
      "    const slug = m.id.slice('lenny/'.length)",
      "    if (!slug || seenIds.has(slug)) continue",
      "    seenIds.add(slug)",
      "    const item = baseEntry(m, slug, m.display_name || slug)",
      "    item.samplingParams = { model: m.id }",
      "    if (typeof m.protocol === 'string' && m.protocol) item.api = m.protocol",
      "    const rawEfforts = Array.isArray(m.reasoning_levels) ? m.reasoning_levels : []",
      "    const hasReasoning = Boolean(m.reasoning) || rawEfforts.some(e => e !== 'off' && e !== 'none' && e !== 'default')",
      "    const thinkingMap = hasReasoning ? synMakeThinkingLevelMap(item.api, rawEfforts, slug) : null",
      "    if (thinkingMap) {",
      "      item.reasoning = true",
      "      item.thinkingLevelMap = thinkingMap",
      "    }",
      "    out.push(item)",
      "  }",
      "",
      "  // 3b. Uncovered raw models in Lenny's 4 subscriptions (non-Syn host compatibility)",
      "  for (const m of served.filter(m => typeof m?.id === 'string' && !isGroup(m) && !m.id.startsWith('lenny/'))) {",
      "    const provider = m.id.split('/')[0]",
      "    if (!SOURCES.has(provider) || covered.has(m.id) || seenIds.has(m.id)) continue",
      "    seenIds.add(m.id)",
      "    const item = baseEntry(m, m.id, (m.display_name || m.id) + ' (' + provider + ')')",
      "    item.samplingParams = { model: m.id }",
      "    const rawEfforts = Array.isArray(m.reasoning_levels) ? m.reasoning_levels : []",
      "    const thinkingMap = m.reasoning ? synMakeThinkingLevelMap(item.api, rawEfforts, m.id) : null",
      "    if (thinkingMap) {",
      "      item.reasoning = true",
      "      item.thinkingLevelMap = thinkingMap",
      "    }",
      "    out.push(item)",
      "  }",
    ].join("\n"),
  },
];

const PI_ADAPTER_V4_LEGACY_BASE_ENTRY = [
  "function synLennyHeaders(m) {",
  "  const h = {}",
  "  if (m && typeof m.headers === 'object' && m.headers) Object.assign(h, m.headers)",
  "  const tid = process.env.X_SYN_THREAD_ID || process.env.SYN_THREAD_ID",
  "  const sid = process.env.X_LENNY_SESSION || process.env.LENNY_SESSION || process.env.SYN_SESSION_ID",
  "  const cid = process.env.X_SYN_CALL_ID || process.env.SYN_CALL_ID",
  "  if (tid) h['X-Syn-Thread-Id'] = tid",
  "  if (sid) h['x-lenny-session'] = sid",
  "  if (cid) h['x-syn-call-id'] = cid",
  "  return Object.keys(h).length ? h : undefined",
  "}",
  "function synModelBaseUrl(api) {",
  "  const origin = GATEWAY.replace(/\\/v1\\/?$/, '')",
  "  if (api === 'google-generative-ai') return origin + '/v1beta'",
  "  if (api === 'anthropic-messages') return origin",
  "  if (api === 'openai-responses' || api === 'openai-completions') return origin + '/v1'",
  "  return undefined",
  "}",
  "function baseEntry(m, id, name) {",
  "  const rawContext = m.context_length ?? m.context_window ?? m.max_input_tokens ?? null",
  "  const rawOutput = m.max_output_tokens ?? null",
  "  const api = typeof m.protocol === 'string' && m.protocol ? m.protocol : undefined",
  "  const baseUrl = SYN_LOOPBACK_GATEWAY && api ? synModelBaseUrl(api) : undefined",
  "  const headers = SYN_LOOPBACK_GATEWAY ? synLennyHeaders(m) : undefined",
  "  return {",
  "    type: 'chat',",
  "    id,",
  "    name,",
  "    ...(api ? { api } : {}),",
  "    ...(baseUrl ? { baseUrl } : {}),",
  "    ...(headers ? { headers } : {}),",
  "    vendor: m.vendor ?? null,",
  "    reasoning: false,",
  "    input: Array.isArray(m.modalities?.input) ? ((m.modalities.input || []).includes('image') ? ['text', 'image'] : ['text']) : [],",
  "    modalitiesKnown: Array.isArray(m.modalities?.input),",
  "    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },",
  "    contextWindow: (typeof rawContext === 'number' && rawContext > 0) ? rawContext : null,",
  "    maxTokens: (typeof rawOutput === 'number' && rawOutput > 0) ? rawOutput : null,",
  "    rawContextLength: (typeof rawContext === 'number' && rawContext > 0) ? rawContext : null,",
  "    rawMaxOutputTokens: (typeof rawOutput === 'number' && rawOutput > 0) ? rawOutput : null,",
  "    serviceTiers: Array.isArray(m.service_tiers) ? m.service_tiers : null,",
  "    snapshotVersion: typeof m.snapshot_version === 'string' ? m.snapshot_version : null,",
  "  }",
  "}",
].join("\n");

const PI_ADAPTER_V4_LEGACY_LENNY_MODELS = [
  "  // 3a. Syn C3 canonical models (lenny/<slug>) from :3460 /v1/models",
  "  for (const m of served.filter(m => typeof m?.id === 'string' && m.id.startsWith('lenny/'))) {",
  "    const slug = m.id.slice('lenny/'.length)",
  "    if (!slug || seenIds.has(slug)) continue",
  "    seenIds.add(slug)",
  "    const item = baseEntry(m, slug, m.display_name || slug)",
  "    item.samplingParams = { model: m.id }",
  "    if (typeof m.protocol === 'string' && m.protocol) item.api = m.protocol",
  "    const rawEfforts = Array.isArray(m.reasoning_levels) ? m.reasoning_levels : []",
  "    const piLevels = EXTENDED_LEVELS.filter(l => rawEfforts.some(e => toPiLevel(e) === l))",
  "    const hasReasoning = Boolean(m.reasoning) || rawEfforts.some(e => e !== 'off' && e !== 'none' && e !== 'default')",
  "    if (hasReasoning && piLevels.some(l => l !== 'off')) {",
  "      item.reasoning = true",
  "      item.thinkingLevelMap = makeThinkingLevelMap(piLevels)",
  "    }",
  "    out.push(item)",
  "  }",
  "",
  "  // 3b. Uncovered raw models in Lenny's 4 subscriptions (non-Syn host compatibility)",
  "  for (const m of served.filter(m => typeof m?.id === 'string' && !isGroup(m) && !m.id.startsWith('lenny/'))) {",
  "    const provider = m.id.split('/')[0]",
  "    if (!SOURCES.has(provider) || covered.has(m.id) || seenIds.has(m.id)) continue",
  "    seenIds.add(m.id)",
  "    const item = baseEntry(m, m.id, (m.display_name || m.id) + ' (' + provider + ')')",
  "    item.samplingParams = { model: m.id }",
  "    const rawEfforts = Array.isArray(m.reasoning_levels) ? m.reasoning_levels : []",
  "    const piLevels = EXTENDED_LEVELS.filter(l => rawEfforts.some(e => toPiLevel(e) === l))",
  "    if (m.reasoning && piLevels.some(l => l !== 'off')) {",
  "      item.reasoning = true",
  "      item.thinkingLevelMap = makeThinkingLevelMap(piLevels)",
  "    }",
  "    out.push(item)",
  "  }",
].join("\n");

const PI_ADAPTER_V4_LEGACY_SECTIONS = PI_ADAPTER_SECTIONS.map((sec) => {
  if (sec.id === "base-entry") return { ...sec, replacement: PI_ADAPTER_V4_LEGACY_BASE_ENTRY };
  if (sec.id === "lenny-models") return { ...sec, replacement: PI_ADAPTER_V4_LEGACY_LENNY_MODELS };
  return sec;
});

const PI_ADAPTER_V3_SECTIONS = PI_ADAPTER_SECTIONS.map((sec) => {
  if (sec.id === "base-entry") return { ...sec, replacement: PI_ADAPTER_BASE_ENTRY_V3 };
  if (sec.id === "lenny-models") return { ...sec, replacement: PI_ADAPTER_LENNY_MODELS_V3 };
  return sec;
});

const PI_ADAPTER_V3_LEGACY_SECTIONS = PI_ADAPTER_SECTIONS.map((sec) => {
  if (sec.id === "base-entry") return { ...sec, replacement: PI_ADAPTER_BASE_ENTRY_V3_LEGACY };
  if (sec.id === "lenny-models") return { ...sec, replacement: PI_ADAPTER_LENNY_MODELS_V3_LEGACY };
  return sec;
});

function stripPiAdapterBlocks(normalized) {
  const lines = normalized.split("\n");
  const out = [];
  let activeId = null;
  let activeVersion = null;
  let markerVersion = null;
  let blockCount = 0;
  let origSha256 = null;

  for (const line of lines) {
    const beginV3 = line.startsWith("// SYN_PI_ADAPTER_V3_BEGIN:");
    const beginV4 = line.startsWith("// SYN_PI_ADAPTER_V4_BEGIN:");
    if (beginV3 || beginV4) {
      if (activeId) throw Error("Pi 适配器补丁块嵌套漂移: adapters/pi/lenny-magpie.mjs");
      const ver = beginV4 ? "V4" : "V3";
      if (markerVersion && markerVersion !== ver) {
        throw Error("Pi 适配器补丁块版本混用漂移: adapters/pi/lenny-magpie.mjs");
      }
      markerVersion = ver;
      activeVersion = ver;
      activeId = line.slice((beginV4 ? PI_ADAPTER_V4_MARKER : PI_ADAPTER_V3_MARKER).length);
      blockCount += 1;
      continue;
    }
    const endV3 = line.startsWith("// SYN_PI_ADAPTER_V3_END:");
    const endV4 = line.startsWith("// SYN_PI_ADAPTER_V4_END:");
    if (endV3 || endV4) {
      const ver = endV4 ? "V4" : "V3";
      const prefix = endV4 ? "// SYN_PI_ADAPTER_V4_END:" : "// SYN_PI_ADAPTER_V3_END:";
      const endId = line.slice(prefix.length);
      if (!activeId || activeVersion !== ver || endId !== activeId) {
        throw Error("Pi 适配器补丁块结束标记漂移: adapters/pi/lenny-magpie.mjs");
      }
      activeId = null;
      activeVersion = null;
      continue;
    }
    if (activeId) {
      if (line.startsWith("// SYN_ORIG_SHA256:")) {
        origSha256 = line.slice("// SYN_ORIG_SHA256:".length).trim();
      } else if (line.startsWith("// SYN_ORIG:")) {
        out.push(line.slice("// SYN_ORIG:".length));
      }
      continue;
    }
    if (line.startsWith("// SYN_ORIG:") || line.startsWith("// SYN_ORIG_SHA256:")) {
      throw Error("Pi 适配器补丁块外残留原始注释漂移: adapters/pi/lenny-magpie.mjs");
    }
    out.push(line);
  }
  if (activeId) throw Error("Pi 适配器补丁块未闭合漂移: adapters/pi/lenny-magpie.mjs");
  const stripped = out.join("\n");
  if (origSha256 && hash(Buffer.from(stripped, "utf8")) !== origSha256) {
    throw Error("Pi 适配器 SYN_ORIG_SHA256 校验失败漂移: adapters/pi/lenny-magpie.mjs");
  }
  return { stripped, blockCount, markerVersion, origSha256 };
}

function applyPiAdapterSections(stripped, sections = PI_ADAPTER_SECTIONS, tag = "V4") {
  let current = stripped;
  const origDigest = hash(Buffer.from(stripped, "utf8"));
  for (const [idx, sec] of sections.entries()) {
    const parts = current.split(sec.anchor);
    if (parts.length !== 2) {
      throw Error(`Pi 适配器缺少精确锚点漂移 (${sec.id}): adapters/pi/lenny-magpie.mjs`);
    }
    const origComments = sec.anchor
      .split("\n")
      .map((l) => `// SYN_ORIG:${l}`)
      .join("\n");
    const wrapped = [
      `// SYN_PI_ADAPTER_${tag}_BEGIN:${sec.id}`,
      ...(idx === 0 ? [`// SYN_ORIG_SHA256:${origDigest}`] : []),
      origComments,
      sec.replacement,
      `// SYN_PI_ADAPTER_${tag}_END:${sec.id}`,
    ].join("\n");
    current = parts[0] + wrapped + parts[1];
  }
  return current;
}

export function patchPiAdapter(source, generation = "V4") {
  const hasCrlf = source.includes("\r\n");
  const normalized = hasCrlf ? source.replaceAll("\r\n", "\n") : source;
  const { stripped, blockCount, markerVersion } = stripPiAdapterBlocks(normalized);
  const v4Text = applyPiAdapterSections(stripped, PI_ADAPTER_SECTIONS, "V4");
  const withPrevBaseUrl = (sections) =>
    sections.map((s) =>
      s.id === "base-entry"
        ? {
            ...s,
            replacement: s.replacement.replace(
              "  if (api === 'anthropic-messages') return origin\n  if (api === 'openai-responses'",
              "  if (api === 'anthropic-messages' || api === 'openai-responses'",
            ),
          }
        : s,
    );
  const v4PrevText = applyPiAdapterSections(stripped, withPrevBaseUrl(PI_ADAPTER_SECTIONS), "V4");
  const v4LegacyText = applyPiAdapterSections(stripped, PI_ADAPTER_V4_LEGACY_SECTIONS, "V4");
  const v4LegacyPrevText = applyPiAdapterSections(stripped, withPrevBaseUrl(PI_ADAPTER_V4_LEGACY_SECTIONS), "V4");
  const v3Text = applyPiAdapterSections(stripped, PI_ADAPTER_V3_SECTIONS, "V3");
  const v3LegacyText = applyPiAdapterSections(stripped, PI_ADAPTER_V3_LEGACY_SECTIONS, "V3");

  let version;
  if (blockCount === 0 && !normalized.includes(PI_ADAPTER_V3_MARKER) && !normalized.includes(PI_ADAPTER_V4_MARKER)) {
    version = "unpatched-upstream";
  } else if (
    markerVersion === "V3" &&
    blockCount === PI_ADAPTER_SECTIONS.length &&
    (normalized === v3Text || normalized === v3LegacyText)
  ) {
    version = "v0.2.5-pi-adapter-v3";
  } else if (markerVersion === "V4" && blockCount === PI_ADAPTER_SECTIONS.length && normalized === v4Text) {
    version = "v0.3.6-pi-adapter-v4";
  } else if (
    markerVersion === "V4" &&
    blockCount === PI_ADAPTER_SECTIONS.length &&
    (normalized === v4PrevText || normalized === v4LegacyText || normalized === v4LegacyPrevText)
  ) {
    version = "v0.3.6-pi-adapter-v4-prev";
  } else {
    throw Error("Pi 适配器补丁块内容漂移: adapters/pi/lenny-magpie.mjs");
  }

  const outText = generation === "V3" ? v3Text : v4Text;
  return {
    version,
    stripped,
    text: hasCrlf ? outText.replaceAll("\n", "\r\n") : outText,
  };
}

export function restorePiAdapterOriginal(source) {
  const hasCrlf = source.includes("\r\n");
  const { version, stripped } = patchPiAdapter(source);
  return {
    version,
    sha256: hash(Buffer.from(stripped, "utf8")),
    text: hasCrlf ? stripped.replaceAll("\n", "\r\n") : stripped,
  };
}

export function candidatePiFile(relFile, source, gatewayOrigin = "http://127.0.0.1:3460", generation = "V4") {
  if (relFile === "bin/lenny-pi-acp") return patchPiLauncher(source, gatewayOrigin);
  if (relFile === "adapters/pi/lenny-magpie.mjs") return patchPiAdapter(source, generation);
  throw Error("未知的 Pi 迁移文件: " + relFile);
}

function assertDirectAncestors(targetPath, stopRoot) {
  const resolvedStop = path.resolve(stopRoot);
  const chain = [];
  let cur = path.resolve(targetPath);
  for (;;) {
    chain.unshift(cur);
    if (cur === resolvedStop) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const rootStat = fs.lstatSync(resolvedStop, { throwIfNoEntry: false });
  if (rootStat?.isSymbolicLink()) throw Error("需要直接目录而非符号链接");
  for (const item of chain.slice(0, -1)) {
    const st = fs.lstatSync(item, { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || !st.isDirectory())) throw Error("目录路径包含符号链接或非目录项");
  }
}

function inspectPiFile(lennyRoot, relFile, gatewayOrigin) {
  const root = path.resolve(lennyRoot);
  const target = path.resolve(root, relFile);
  assertDirectAncestors(target, root);
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink() || !stat.isFile() || fs.realpathSync(target) !== target) {
    throw Error("需要普通文件及直接路径: " + relFile);
  }
  if (!(stat.mode & 0o444)) throw Error("Pi 迁移目标文件不可读: " + relFile);
  const original = fs.readFileSync(target);
  const textUtf8 = original.toString("utf8");
  if (!Buffer.from(textUtf8, "utf8").equals(original)) {
    throw Error("Pi 迁移目标文件不是有效 UTF-8: " + relFile);
  }
  const plan = candidatePiFile(relFile, textUtf8, gatewayOrigin);
  return {
    relFile,
    target,
    original,
    mode: stat.mode & 0o7777,
    dev: stat.dev,
    ino: stat.ino,
    ...plan,
  };
}

export function detectPiGatewayMigration(lennyRoot, dataDir) {
  if (typeof lennyRoot !== "string" || !path.isAbsolute(lennyRoot)) {
    return { state: "blocked", reason: "迁移需要显式绝对路径" };
  }
  const root = path.resolve(lennyRoot);
  const rootStat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!rootStat) return { state: "not-applicable", reason: "未安装 Lenny Pi 组件" };
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { state: "blocked", reason: "lennyRoot 不是直接普通目录" };
  }
  const existence = PI_MIGRATION_FILES.map((rel) => fs.lstatSync(path.join(root, rel), { throwIfNoEntry: false }));
  if (existence.every((st) => !st)) {
    return { state: "not-applicable", reason: "未安装 Lenny Pi 组件" };
  }
  if (existence.some((st) => !st)) {
    return { state: "blocked", reason: "Lenny Pi 启动器或适配器文件缺失不完整" };
  }
  try {
    const gatewayOrigin = resolvePiMigrationGatewayOrigin(dataDir);
    const plans = PI_MIGRATION_FILES.map((rel) => inspectPiFile(root, rel, gatewayOrigin));
    if (plans.every((p) => p.original.equals(Buffer.from(p.text, "utf8")))) {
      return { state: "matched", reason: "v0.2.5-pi-gateway-v3" };
    }
    const launcherPlan = plans.find((p) => p.relFile === "bin/lenny-pi-acp");
    const adapterPlan = plans.find((p) => p.relFile === "adapters/pi/lenny-magpie.mjs");
    const launcherMatched = ["v0.2.5-pi-cutover-v3", "v0.2.5-pi-cutover-v3-retarget"].includes(launcherPlan?.version);
    const adapterMatched = ["v0.2.5-pi-adapter-v3", "v0.3.6-pi-adapter-v4", "v0.3.6-pi-adapter-v4-prev"].includes(adapterPlan?.version);
    if ((launcherMatched && !adapterMatched) || (!launcherMatched && adapterMatched)) {
      return { state: "drifted", reason: "Lenny Pi 启动器与适配器补丁版本不一致漂移" };
    }
    if (launcherPlan?.version === "v0.2.4-pi-cutover-v2") {
      return { state: "pending", reason: "v0.2.4-pi-cutover-v2" };
    }
    if (launcherPlan?.version === "v0.2.5-pi-cutover-v3-retarget") {
      return { state: "pending", reason: "v0.2.5-pi-cutover-v3-retarget" };
    }
    if (adapterPlan?.version === "v0.2.5-pi-adapter-v3" || adapterPlan?.version === "v0.3.6-pi-adapter-v4-prev") {
      return { state: "pending", reason: adapterPlan.version };
    }
    return { state: "pending", reason: launcherPlan?.version === "unpatched-upstream" ? "unpatched-upstream" : (launcherPlan?.version ?? "unpatched-upstream") };
  } catch (e) {
    const msg = e?.message ?? String(e);
    const drift = /漂移/.test(msg);
    return { state: drift ? "drifted" : "blocked", reason: msg };
  }
}

export function preflightPiGatewayMigration(lennyRoot, backupRoot, dataDir) {
  if (typeof backupRoot !== "string" || !path.isAbsolute(backupRoot)) {
    return { state: "blocked", reason: "备份目录需要显式绝对路径" };
  }
  const detection = detectPiGatewayMigration(lennyRoot, dataDir);
  if (!["pending", "matched", "not-applicable"].includes(detection.state)) return detection;
  try {
    const root = path.resolve(lennyRoot);
    const backups = path.resolve(backupRoot);
    if (under(root, backups) || PI_MIGRATION_FILES.some((rel) => under(backups, path.dirname(path.join(root, rel))))) {
      return { state: "blocked", reason: "备份目录与 Pi 迁移目标目录重叠" };
    }
    const bst = fs.lstatSync(backups, { throwIfNoEntry: false });
    if (bst && (bst.isSymbolicLink() || !bst.isDirectory())) {
      return { state: "blocked", reason: "备份路径不是普通目录" };
    }
    if (detection.state === "pending") {
      const gatewayOrigin = resolvePiMigrationGatewayOrigin(dataDir);
      for (const rel of PI_MIGRATION_FILES) {
        const plan = inspectPiFile(root, rel, gatewayOrigin);
        const stage = stageValidatedPiFile(plan.target, Buffer.from(plan.text, "utf8"), plan.mode, rel, fs.mkdtempSync(path.join(tmpdir(), "syn-pi-preflight-")));
        stage.cleanup();
      }
    }
    return detection;
  } catch (e) {
    return { state: "blocked", reason: e?.message ?? String(e) };
  }
}

function acquirePiMigrationLock(lennyRoot, receipts) {
  const root = path.resolve(lennyRoot);
  const lockDir = path.join(root, ".syn-pi-migration.lock");
  const ownerFile = path.join(lockDir, "owner.json");
  return acquireMigrationLockDir({
    lockDir,
    lockLabel: "Pi 迁移锁",
    metadata: {
      lennyRoot: root,
      targets: receipts.map((r) => ({ target: r.target, beforeSha256: r.beforeSha256, afterSha256: r.afterSha256 })),
    },
    validateBeforeReclaim: (owner) => {
      for (const r of receipts) {
        const st = fs.lstatSync(r.target, { throwIfNoEntry: false });
        if (!st || st.isSymbolicLink() || !st.isFile()) {
          throw Error("Pi 迁移遗留锁恢复失败：目标文件异常");
        }
        const curHash = hash(fs.readFileSync(r.target));
        if (curHash !== r.beforeSha256 && curHash !== r.afterSha256) {
          throw Error("Pi 迁移遗留锁恢复失败：目标文件内容与回执不符");
        }
      }
      // Stale-lock recovery is provenance-based, never a blind recursive delete.
      const lockStat = fs.lstatSync(lockDir, { throwIfNoEntry: false });
      const ownerStat = fs.lstatSync(ownerFile, { throwIfNoEntry: false });
      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      if (
        !lockStat || !lockStat.isDirectory() || lockStat.isSymbolicLink() ||
        (uid !== undefined && lockStat.uid !== uid) || (lockStat.mode & 0o077) !== 0 ||
        !ownerStat || !ownerStat.isFile() || ownerStat.isSymbolicLink() ||
        (uid !== undefined && ownerStat.uid !== uid) || (ownerStat.mode & 0o077) !== 0 ||
        !owner || owner.lennyRoot !== root || typeof owner.token !== "string" || !owner.token ||
        !Array.isArray(owner.targets) || owner.targets.length !== receipts.length ||
        !receipts.every((r) => owner.targets.some((t) => t.target === r.target && t.beforeSha256 === r.beforeSha256 && t.afterSha256 === r.afterSha256))
      ) {
        throw Error("Pi 迁移遗留锁来源无法证明，已阻塞且未删除未知目录");
      }
      const entries = fs.readdirSync(lockDir);
      if (!entries.every((name) => name === "owner.json")) {
        throw Error("Pi 迁移遗留锁包含未知条目，已阻塞且未递归删除");
      }
    },
  });
}

function stageValidatedPiFile(targetFile, bytes, mode, relFile, stagingParent = null) {
  const parent = stagingParent ?? path.dirname(targetFile);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(parent, ".syn-pi-stage-"));
  try {
    const staged = path.join(dir, path.basename(targetFile));
    fs.writeFileSync(staged, bytes, { flag: "wx", mode: 0o600 });
    if (relFile.endsWith(".mjs") || relFile.endsWith(".js")) {
      execFileSync(process.execPath, ["--check", staged], { stdio: "pipe" });
    } else if (process.platform !== "win32") {
      execFileSync("sh", ["-n", staged], { stdio: "pipe" });
    }
    fs.chmodSync(staged, mode);
    return {
      dir,
      staged,
      cleanup() {
        fs.rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function assertSafePiBackupRoot(backupRoot) {
  const resolved = path.resolve(backupRoot);
  if (resolved === path.parse(resolved).root) throw Error("备份根不能是文件系统根目录");
  const parts = resolved.split(path.sep).filter(Boolean);
  let cur = path.parse(resolved).root;
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  for (const [index, part] of parts.entries()) {
    cur = path.join(cur, part);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) {
      if (index !== parts.length - 1) throw Error("备份路径中间祖先不存在");
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw Error("备份路径祖先包含符号链接或非目录项");
    if ((st.mode & 0o002) !== 0 && (st.mode & 0o1000) === 0) throw Error("备份路径祖先允许其他用户写入");
    if (uid !== undefined && index > 0 && st.uid !== uid && st.uid !== 0) throw Error("备份路径祖先归属不可信");
  }
  const existing = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (existing && uid !== undefined && existing.uid !== uid) throw Error("备份根归属不可信");
  if (existing && (existing.mode & 0o077) !== 0) throw Error("备份根权限必须为用户私有");
}

function writeExclusiveNoFollow(file, data, mode = 0o600) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
  try { fs.writeFileSync(fd, data); }
  finally { fs.closeSync(fd); }
}

function safePiBackupPrefix(relFile) {
  return "pi__" + relFile.replaceAll("/", "__") + ".bak.";
}

export function preparePiGatewayMigration(lennyRoot, backupRoot, dataDir) {
  const check = preflightPiGatewayMigration(lennyRoot, backupRoot, dataDir);
  if (["matched", "not-applicable"].includes(check.state)) return [];
  if (check.state !== "pending") throw Error(check.reason);

  const root = path.resolve(lennyRoot);
  const backups = path.resolve(backupRoot);
  const gatewayOrigin = resolvePiMigrationGatewayOrigin(dataDir);
  const allPlans = PI_MIGRATION_FILES.map((rel) => inspectPiFile(root, rel, gatewayOrigin));
  if (allPlans.every((p) => p.original.equals(Buffer.from(p.text, "utf8")))) return [];
  const plans = allPlans;

  for (const plan of plans) {
    const s = stageValidatedPiFile(plan.target, Buffer.from(plan.text, "utf8"), plan.mode, plan.relFile);
    s.cleanup();
  }

  assertSafePiBackupRoot(backups);
  fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
  fs.chmodSync(backups, 0o700);
  assertSafePiBackupRoot(backups);

  const writtenBackups = [];
  try {
    const receipts = [];
    for (const plan of plans) {
      const backupId = safePiBackupPrefix(plan.relFile) + randomUUID();
      const backupFile = path.join(backups, backupId);
      writeExclusiveNoFollow(backupFile, plan.original, 0o600);
      writtenBackups.push(backupFile);
      receipts.push({
        version: 0,
        migration: 3,
        target: plan.target,
        beforeVersion: plan.version,
        beforeSha256: hash(plan.original),
        beforeMode: plan.mode,
        backupId,
        afterSha256: hash(Buffer.from(plan.text, "utf8")),
        status: "prepared",
      });
    }
    return receipts;
  } catch (err) {
    for (const f of writtenBackups) fs.rmSync(f, { force: true });
    throw err;
  }
}

export function finishPiGatewayMigration(lennyRoot, backupRoot, receipts, restore, dataDir, hooks = {}) {
  if (!receipts.length) return [];
  const root = path.resolve(lennyRoot);
  const backups = path.resolve(backupRoot);
  const gatewayOrigin = resolvePiMigrationGatewayOrigin(dataDir);
  const allowedByTarget = new Map(PI_MIGRATION_FILES.map((rel) => [path.resolve(root, rel), rel]));

  if (new Set(receipts.map((r) => r.target)).size !== receipts.length) {
    throw Error("重复的 Pi 迁移回执目标");
  }
  const expectedTargets = new Set(PI_MIGRATION_FILES.map((rel) => path.resolve(root, rel)));
  if (receipts.length !== expectedTargets.size || receipts.some((r) => !expectedTargets.has(r.target))) {
    throw Error("Pi 迁移回执不是完整的双文件事务代次");
  }

  const verified = receipts.map((r) => {
    const relFile = allowedByTarget.get(r.target);
    const prefix = relFile ? safePiBackupPrefix(relFile) : "";
    if (
      !relFile ||
      r.version !== 0 ||
      r.migration !== 3 ||
      typeof r.backupId !== "string" ||
      !r.backupId.startsWith(prefix) ||
      !/^[\da-f-]{36}$/.test(r.backupId.slice(prefix.length)) ||
      !Number.isInteger(r.beforeMode) ||
      r.beforeMode < 0 ||
      r.beforeMode > 0o7777
    ) {
      throw Error("无效的 Pi 迁移回执");
    }
    const backupFile = path.resolve(backups, r.backupId);
    const bst = fs.lstatSync(backupFile, { throwIfNoEntry: false });
    if (!bst || bst.isSymbolicLink() || !bst.isFile() || fs.realpathSync(backupFile) !== backupFile) {
      throw Error("Pi 迁移备份不是原始普通文件");
    }
    const backupBytes = fs.readFileSync(backupFile);
    const backupText = backupBytes.toString("utf8");
    const afterText = candidatePiFile(relFile, backupText, gatewayOrigin).text;
    let afterBytes = Buffer.from(afterText, "utf8");
    let afterSha = hash(afterBytes);
    if (restore && afterSha !== r.afterSha256 && relFile === "adapters/pi/lenny-magpie.mjs") {
      const v3Text = candidatePiFile(relFile, backupText, gatewayOrigin, "V3").text;
      const v3Bytes = Buffer.from(v3Text, "utf8");
      if (hash(v3Bytes) === r.afterSha256) {
        afterBytes = v3Bytes;
        afterSha = r.afterSha256;
      }
    }
    if (hash(backupBytes) !== r.beforeSha256 || afterSha !== r.afterSha256) {
      throw Error("Pi 迁移内容与回执不符");
    }
    return { r, relFile, backupBytes, afterBytes };
  });

  const releaseLock = acquirePiMigrationLock(root, receipts);
  const stages = [];
  const appliedUndo = [];
  try {
    const ops = [];
    for (const item of verified) {
      const current = inspectPiFile(root, item.relFile, gatewayOrigin);
      const actualHash = hash(current.original);
      if (current.mode !== item.r.beforeMode || (actualHash !== item.r.beforeSha256 && actualHash !== item.r.afterSha256)) {
        throw Error("外部变更，已停止写入: " + item.relFile);
      }
      const desiredHash = restore ? item.r.beforeSha256 : item.r.afterSha256;
      const desiredBytes = restore ? item.backupBytes : item.afterBytes;
      if (actualHash !== desiredHash) {
        const stage = stageValidatedPiFile(current.target, desiredBytes, item.r.beforeMode, item.relFile);
        stages.push(stage);
        ops.push({ ...item, current, actualHash, desiredHash, stage });
      }
    }

    hooks.beforeReplace?.();

    for (const op of ops) {
      const latest = fs.lstatSync(op.current.target);
      if (
        latest.isSymbolicLink() ||
        !latest.isFile() ||
        fs.realpathSync(op.current.target) !== op.current.target ||
        latest.dev !== op.current.dev ||
        latest.ino !== op.current.ino ||
        (latest.mode & 0o7777) !== op.r.beforeMode ||
        hash(fs.readFileSync(op.current.target)) !== op.actualHash
      ) {
        throw Error("并发修改，已停止写入: " + op.relFile);
      }
    }

    try {
      for (const op of ops) {
        fs.renameSync(op.stage.staged, op.current.target);
        appliedUndo.push(op);
      }
    } catch (err) {
      for (const done of appliedUndo.reverse()) {
        try {
          const rb = stageValidatedPiFile(done.current.target, done.current.original, done.r.beforeMode, done.relFile);
          try {
            fs.renameSync(rb.staged, done.current.target);
          } finally {
            rb.cleanup();
          }
        } catch {
          /* preserve primary failure */
        }
      }
      throw err;
    }

    return receipts.map((r) => ({ ...r, status: restore ? "restored" : "applied" }));
  } finally {
    for (const s of stages) s.cleanup();
    releaseLock();
  }
}

const isCliEntry =
  Boolean(process.argv[1]) &&
  path.basename(process.argv[1]) === "switch-lenny-entries.mjs" &&
  (() => {
    try {
      return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
    } catch {
      return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
    }
  })();

if (isCliEntry) {
  try {
    console.log(JSON.stringify(runCli()));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
