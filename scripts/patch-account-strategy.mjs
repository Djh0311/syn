import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { acquireMigrationLockDir } from "./switch-lenny-native-patches.mjs";

const wrapper = `# Syn selector overrides v1
class _SynOrder(list):
    pass

def _syn_settings():
    import os
    try:
        file = Path(os.environ.get("SYN_SELECTOR_OVERRIDES") or Path.home() / ".syn-v2/modules/account-gateway/selector-overrides.json")
        data = json.loads(file.read_text())
        for key in ("order", "excluded"):
            for users in data.get(key, {}).values():
                if not isinstance(users, list) or not all(isinstance(u, str) for u in users):
                    return {}
        return data
    except Exception:
        return {}

def excluded_accounts(provider_id):
    return {u.lower() for u in _syn_settings().get("excluded", {}).get(provider_id, [])}

def provider_setting(config_dir, provider_id):
    routing, original = _magpie_provider_setting(config_dir, provider_id)
    order = _SynOrder(u.lower() for u in _syn_settings().get("order", {}).get(provider_id, original))
    order.excluded = excluded_accounts(provider_id)
    return routing, order

def _magpie_provider_setting(config_dir, provider_id):`;

const legacyStrategyV1 = `    # Read strategy only when the kernel and the launcher use the own backend.
    import os
    mode = os.environ.get("SYN_GATEWAY_BACKEND")
    if not mode:
        try:
            overrides = Path(os.environ.get("SYN_SELECTOR_OVERRIDES") or Path.home() / ".syn-v2/modules/account-gateway/selector-overrides.json")
            mode = json.loads((overrides.parents[2] / "settings.json").read_text()).get("gatewayBackend")
        except (OSError, ValueError, IndexError, AttributeError):
            pass
    if mode == "own" and provider_id in ("antigravity", "codex"):
        strategies = _syn_settings().get("strategy", {})
        value = strategies.get(provider_id) if isinstance(strategies, dict) else None
        if value in ("", "order", "drain", "rotate", "usage", "pace"):
            routing = value
    return routing, order
# Syn selector strategy v1`;

const legacyReaderV1 = `def _syn_settings():
    import os
    file = Path(os.environ.get("SYN_SELECTOR_OVERRIDES") or Path.home() / ".syn-v2/modules/account-gateway/selector-overrides.json")
    backups = []
    if file.parent.name == "account-gateway" and file.parent.parent.name == "modules":
        directory = file.parents[2] / "gateway" / "backups"
        backups = [directory / "latest-selector.json", *sorted(directory.glob("[0-9]*-*.json"), reverse=True)]
    damaged = False
    for candidate in [file, *backups]:
        try:
            data = json.loads(candidate.read_text())
            for key in ("order", "excluded"):
                if not isinstance(data.get(key), dict) or any(
                    not isinstance(users, list) or not all(isinstance(u, str) for u in users)
                    for users in data[key].values()
                ):
                    raise ValueError()
            return data
        except FileNotFoundError:
            continue
        except (OSError, ValueError, TypeError, AttributeError):
            if candidate == file or candidate.name == "latest-selector.json":
                damaged = True
    if damaged:
        raise RuntimeError("选号配置损坏，暂停借号") from None
    return {}
`;

const legacyReaderV2 = `def _syn_settings():
    import os
    data_dir = Path(os.environ.get("SYN_V2_DATA_DIR") or Path.home() / ".syn-v2")
    file = Path(os.environ.get("SYN_SELECTOR_OVERRIDES") or data_dir / "modules/account-gateway/selector-overrides.json")
    backups = []
    if file.parent.name == "account-gateway" and file.parent.parent.name == "modules":
        directory = file.parents[2] / "gateway" / "backups"
        backups = [directory / "latest-selector.json", *sorted(directory.glob("[0-9]*-*.json"), reverse=True)]
    damaged = False
    for candidate in [file, *backups]:
        try:
            data = json.loads(candidate.read_text())
            if not isinstance(data, dict):
                raise ValueError()
            for key in ("order", "excluded"):
                if not isinstance(data.get(key), dict) or any(
                    not isinstance(users, list) or not all(isinstance(u, str) for u in users)
                    for users in data[key].values()
                ):
                    raise ValueError()
            if "strategy" in data and data["strategy"] is not None:
                st = data["strategy"]
                if not isinstance(st, dict) or any(
                    k not in ("antigravity", "codex") or not isinstance(v, str) or v not in ("", "order", "drain", "rotate", "usage", "pace")
                    for k, v in st.items()
                ):
                    raise ValueError()
            return data
        except FileNotFoundError:
            continue
        except (OSError, ValueError, TypeError, AttributeError):
            if candidate == file or candidate.name == "latest-selector.json":
                damaged = True
    if damaged:
        raise RuntimeError("选号配置损坏，暂停借号") from None
    return {}
`;

// Atomic single-snapshot reader + strict validation distinguishing absent legacy `strategy`/`locked` from corrupted entries.
const legacyReaderV3 = `def _syn_settings():
    import os
    data_dir = Path(os.environ.get("SYN_V2_DATA_DIR") or Path.home() / ".syn-v2")
    file = Path(os.environ.get("SYN_SELECTOR_OVERRIDES") or data_dir / "modules/account-gateway/selector-overrides.json")
    backups = []
    if file.parent.name == "account-gateway" and file.parent.parent.name == "modules":
        directory = file.parents[2] / "gateway" / "backups"
        backups = [directory / "latest-selector.json", *sorted(directory.glob("[0-9]*-*.json"), reverse=True)]
    damaged = False
    for candidate in [file, *backups]:
        try:
            data = json.loads(candidate.read_text())
            if not isinstance(data, dict):
                raise ValueError()
            for key in ("order", "excluded"):
                if not isinstance(data.get(key), dict) or any(
                    not isinstance(users, list) or not all(isinstance(u, str) for u in users)
                    for users in data[key].values()
                ):
                    raise ValueError()
            if "strategy" in data:
                st = data["strategy"]
                if not isinstance(st, dict) or any(
                    k not in ("antigravity", "codex") or not isinstance(v, str) or v not in ("", "order", "drain", "rotate", "usage", "pace")
                    for k, v in st.items()
                ):
                    raise ValueError()
            return data
        except FileNotFoundError:
            continue
        except (OSError, ValueError, TypeError, AttributeError):
            if candidate == file or candidate.name == "latest-selector.json":
                damaged = True
    if damaged:
        raise RuntimeError("选号配置损坏，暂停借号") from None
    return {}
`;

const reader = `def _syn_settings():
    import os
    data_dir = Path(os.environ.get("SYN_V2_DATA_DIR") or Path.home() / ".syn-v2")
    file = Path(os.environ.get("SYN_SELECTOR_OVERRIDES") or data_dir / "modules/account-gateway/selector-overrides.json")
    backups = []
    if file.parent.name == "account-gateway" and file.parent.parent.name == "modules":
        directory = file.parents[2] / "gateway" / "backups"
        backups = [directory / "latest-selector.json", *sorted(directory.glob("[0-9]*-*.json"), reverse=True)]
    damaged = False
    for candidate in [file, *backups]:
        try:
            data = json.loads(candidate.read_text())
            if not isinstance(data, dict):
                raise ValueError()
            for key in ("order", "excluded"):
                if not isinstance(data.get(key), dict) or any(
                    not isinstance(users, list) or not all(isinstance(u, str) for u in users)
                    for users in data[key].values()
                ):
                    raise ValueError()
            if "strategy" in data:
                st = data["strategy"]
                if not isinstance(st, dict) or any(
                    k not in ("antigravity", "codex") or not isinstance(v, str) or v not in ("", "order", "drain", "rotate", "usage", "pace")
                    for k, v in st.items()
                ):
                    raise ValueError()
            if "locked" in data:
                lk = data["locked"]
                if not isinstance(lk, dict) or any(
                    not isinstance(k, str) or not isinstance(v, str)
                    for k, v in lk.items()
                ):
                    raise ValueError()
            return data
        except FileNotFoundError:
            continue
        except (OSError, ValueError, TypeError, AttributeError):
            if candidate == file or candidate.name == "latest-selector.json":
                damaged = True
    if damaged:
        raise RuntimeError("选号配置损坏，暂停借号") from None
    return {}
`;

const oldProviderBody = `def provider_setting(config_dir, provider_id):
    routing, original = _magpie_provider_setting(config_dir, provider_id)
    order = _SynOrder(u.lower() for u in _syn_settings().get("order", {}).get(provider_id, original))
    order.excluded = excluded_accounts(provider_id)
    return routing, order`;

const legacyAtomicProviderBody = `def provider_setting(config_dir, provider_id):
    routing, original = _magpie_provider_setting(config_dir, provider_id)
    snap = _syn_settings()
    order = _SynOrder(u.lower() for u in snap.get("order", {}).get(provider_id, original))
    order.excluded = {u.lower() for u in snap.get("excluded", {}).get(provider_id, [])}
    # Read strategy only when the kernel and the launcher use the own backend.
    import os
    mode = os.environ.get("SYN_GATEWAY_BACKEND")
    if not mode:
        try:
            data_dir = Path(os.environ.get("SYN_V2_DATA_DIR") or Path.home() / ".syn-v2")
            overrides = Path(os.environ.get("SYN_SELECTOR_OVERRIDES") or data_dir / "modules/account-gateway/selector-overrides.json")
            mode = json.loads((overrides.parents[2] / "settings.json").read_text()).get("gatewayBackend")
        except (OSError, ValueError, IndexError, AttributeError):
            pass
    if mode == "own" and provider_id in ("antigravity", "codex"):
        strategies = snap.get("strategy")
        value = strategies.get(provider_id) if isinstance(strategies, dict) else None
        if value in ("", "order", "drain", "rotate", "usage", "pace"):
            routing = value
    order.strategy = routing
    return routing, order
# Syn selector strategy v1`;

const atomicProviderBody = `def provider_setting(config_dir, provider_id):
    routing, original = _magpie_provider_setting(config_dir, provider_id)
    snap = _syn_settings()
    order = _SynOrder(u.lower() for u in snap.get("order", {}).get(provider_id, original))
    order.excluded = {u.lower() for u in snap.get("excluded", {}).get(provider_id, [])}
    locked_map = snap.get("locked")
    locked_id = locked_map.get(provider_id) if isinstance(locked_map, dict) else None
    order.locked = locked_id.strip().lower() if isinstance(locked_id, str) and locked_id.strip() else None
    # Read strategy only when the kernel and the launcher use the own backend.
    import os
    mode = os.environ.get("SYN_GATEWAY_BACKEND")
    if not mode:
        try:
            data_dir = Path(os.environ.get("SYN_V2_DATA_DIR") or Path.home() / ".syn-v2")
            overrides = Path(os.environ.get("SYN_SELECTOR_OVERRIDES") or data_dir / "modules/account-gateway/selector-overrides.json")
            mode = json.loads((overrides.parents[2] / "settings.json").read_text()).get("gatewayBackend")
        except (OSError, ValueError, IndexError, AttributeError):
            pass
    if mode == "own" and provider_id in ("antigravity", "codex"):
        strategies = snap.get("strategy")
        value = strategies.get(provider_id) if isinstance(strategies, dict) else None
        if value in ("", "order", "drain", "rotate", "usage", "pace"):
            routing = value
    order.strategy = routing
    return routing, order
# Syn selector strategy v1`;

const oldReader = wrapper.slice(wrapper.indexOf("def _syn_settings"), wrapper.indexOf("\ndef excluded_accounts"));
const header = "def provider_setting(config_dir, provider_id):";
const originalSort = "    indexed = list(enumerate(items))";
const patchedSort = '    excluded = getattr(order, "excluded", set())\n    indexed = [(i, item) for i, item in enumerate(items) if user(item).lower() not in excluded]';
const patchedSortV2 = '    excluded = getattr(order, "excluded", set())\n    locked = getattr(order, "locked", None)\n    indexed = [(i, item) for i, item in enumerate(items) if user(item).lower() not in excluded and (not locked or user(item).lower() == locked)]';
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

function replaceLine(text, line, replacement) {
  const lines = text.split("\n");
  const index = lines.indexOf(line);
  if (index < 0 || lines.lastIndexOf(line) !== index) throw Error("选号脚本锚点漂移");
  lines[index] = replacement;
  return lines.join("\n");
}

function candidate(raw) {
  if (/\r(?!\n)/.test(raw)) throw Error("选号脚本混合行尾漂移");
  const hasCrlf = raw.includes("\r\n");
  const hasBareLf = /(?:^|[^\r])\n/.test(raw);
  if (hasCrlf && hasBareLf) throw Error("选号脚本混合行尾漂移");
  const crlf = hasCrlf;
  let text = raw.replaceAll("\r\n", "\n");
  const v1 = text.split("\n").includes("# Syn selector overrides v1");
  const v2 = text.split("\n").includes("# Syn selector strategy v1");
  if (!v1) {
    if (v2 || /def _syn_settings|def _magpie_provider_setting/.test(text)) throw Error("选号脚本标记不完整");
    text = replaceLine(replaceLine(text, header, wrapper), originalSort, patchedSort);
  }
  // Normalize supported v2/v1 readers, sort blocks, and provider_setting bodies before comparing the complete v1 preimage.
  if (text.includes(reader)) text = text.replace(reader, oldReader);
  else if (text.includes(legacyReaderV3)) text = text.replace(legacyReaderV3, oldReader);
  else if (text.includes(legacyReaderV2)) text = text.replace(legacyReaderV2, oldReader);
  else if (text.includes(legacyReaderV1)) text = text.replace(legacyReaderV1, oldReader);
  const hadSortV2 = text.includes(patchedSortV2);
  if (hadSortV2) text = text.replace(patchedSortV2, patchedSort);
  let upgradedCurrent = false;
  if (v2) {
    if (text.includes(atomicProviderBody)) {
      text = text.replace(atomicProviderBody, oldProviderBody);
      upgradedCurrent = hadSortV2;
    } else if (text.includes(legacyAtomicProviderBody)) {
      text = text.replace(legacyAtomicProviderBody, oldProviderBody);
    } else if (text.includes(legacyStrategyV1)) {
      text = text.replace(legacyStrategyV1, "    return routing, order");
    } else {
      throw Error("策略函数内容漂移");
    }
  }
  if (!text.includes(wrapper) || !text.includes(patchedSort)) throw Error("选号配置读取器或排序函数漂移");
  // Compare the normalized v1 preimage, including code outside the insertion site.
  // Accepted preimages: 8,628B Mac/WSL full file (`7a58ceee...`), 4,666B frozen excerpt (`7682c041...`), and compact legacy (`70bd3fae...`).
  // Only trailing pure `#` comment blocks at EOF are accepted as a legacy m54 compatibility exception.
  const known = new Set([
    "7a58ceee42647ef3a07aed2cfb16bb25ef853bbbd96dafcb86c557c8205ea92c",
    "7682c041a560ebc5d4ff10c4d23e697f1064a14205743eb735f3f9cdb5359b3b",
    "70bd3faefc51bc5930d54a540bfcc5e6bbaea3bcd6e867799b7459f908ef3b43",
  ]);
  const stripTrailingComments = (s) =>
    s.replace(/(?:\n|^)(?:#[^\n]*(?:\n|$))+$/, (comments, offset) =>
      offset + comments.length === s.length ? (comments.startsWith("\n") ? "\n" : "") : comments,
    );
  if (!known.has(hash(text)) && !known.has(hash(stripTrailingComments(text))) && !known.has(hash(text.replace(/(?:^#[^\n]*\n?)+$/gm, (comments, offset) =>
    offset + comments.length === text.length ? "" : comments)))) {
    throw Error("选号脚本原件指纹漂移");
  }
  const start = text.indexOf(header);
  const end = text.indexOf("\n\ndef _magpie_provider_setting", start);
  if (start < 0 || end < 0 || text.slice(start, end) !== oldProviderBody) throw Error("选号脚本锚点漂移");
  const next = (text.slice(0, start) + atomicProviderBody + text.slice(end))
    .replace(oldReader, reader)
    .replace(patchedSort, patchedSortV2);
  const version = v2 ? (upgradedCurrent ? "strategy-v2" : "strategy-v1") : v1 ? "overrides-v1" : "upstream";
  return { version, text: crlf ? next.replaceAll("\n", "\r\n") : next };
}

export function candidateSelectorPatch(source) {
  return candidate(source);
}

function inspect(target) {
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || fs.realpathSync(target) !== path.resolve(target)) throw Error("需要普通文件及直接路径");
  if (!(stat.mode & 0o444)) throw Error("选号脚本不可读");
  const original = fs.readFileSync(target);
  const plan = candidate(original.toString("utf8"));
  return { original, mode: stat.mode & 0o7777, dev: stat.dev, ino: stat.ino, ...plan };
}

export function detectSelector(target) {
  try {
    const plan = inspect(target);
    return { state: plan.original.equals(Buffer.from(plan.text)) ? "matched" : "pending", reason: plan.version };
  } catch (e) {
    if (e.code === "ENOENT") return { state: "not-applicable", reason: "未安装选号组件" };
    const drift = /漂移|标记不完整/.test(e.message);
    return { state: drift ? "drifted" : "blocked", reason: e.message };
  }
}

export function preflightSelector(target, backupRoot) {
  const detection = detectSelector(target);
  if (detection.state !== "pending") return detection;
  try {
    for (let dir of [path.dirname(target), backupRoot]) {
      while (!fs.existsSync(dir)) dir = path.dirname(path.resolve(dir));
      if (!fs.statSync(dir).isDirectory() || fs.realpathSync(dir) !== path.resolve(dir)) throw Error("需要直接可写目录");
      fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    }
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return detection;
  } catch (e) { return { state: "blocked", reason: e.message }; }
}

function withStage(target, fn) {
  const dir = fs.mkdtempSync(path.join(path.dirname(target), ".syn-selector-"));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function stage(dir, bytes, mode) {
  const file = path.join(dir, "account_strategy.py");
  fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
  execFileSync("python3", ["-I", "-m", "py_compile", file], { stdio: "pipe" });
  fs.chmodSync(file, mode);
  return file;
}

function validateLockOwner(owner) {
  if (
    !owner ||
    typeof owner !== "object" ||
    !Number.isInteger(owner.pid) ||
    owner.pid <= 0 ||
    typeof owner.token !== "string" ||
    !owner.token ||
    typeof owner.target !== "string" ||
    typeof owner.beforeSha256 !== "string" ||
    typeof owner.afterSha256 !== "string"
  ) {
    throw Error("选号迁移锁持有者元数据不完整，拒绝自动清理");
  }
}

function acquireMigrationLock(target, receipt, hooks = {}) {
  const resolvedTarget = path.resolve(target);
  return acquireMigrationLockDir({
    lockDir: resolvedTarget + ".syn-migration-lock",
    lockLabel: "选号迁移锁",
    metadata: {
      target: resolvedTarget,
      beforeSha256: receipt.beforeSha256,
      afterSha256: receipt.afterSha256,
    },
    hooks,
    strictOwnerRequired: true,
    validateOwner: (owner) => {
      validateLockOwner(owner);
      if (owner.target !== resolvedTarget) {
        throw Error("选号迁移锁目标不匹配，拒绝自动清理");
      }
      if (owner.beforeSha256 !== receipt.beforeSha256 || owner.afterSha256 !== receipt.afterSha256) {
        throw Error("选号补丁遗留锁与目标文件状态不一致，拒绝自动清理");
      }
    },
    validateBeforeReclaim: () => {
      const currentStat = fs.lstatSync(resolvedTarget);
      if (!currentStat.isFile() || fs.realpathSync(resolvedTarget) !== resolvedTarget) {
        throw Error("遗留锁恢复失败：目标文件不是直接普通文件");
      }
      const currentHash = hash(fs.readFileSync(resolvedTarget));
      if (currentHash !== receipt.beforeSha256 && currentHash !== receipt.afterSha256) {
        throw Error("遗留锁恢复失败：目标文件内容与回执前后镜像均不符");
      }
    },
  });
}

export function prepareSelector(target, backupRoot) {
  const check = preflightSelector(target, backupRoot);
  if (["matched", "not-applicable"].includes(check.state)) return [];
  if (check.state !== "pending") throw Error(check.reason);
  const plan = inspect(target);
  withStage(target, dir => stage(dir, plan.text, plan.mode));
  fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const backupId = path.basename(target) + ".bak." + randomUUID();
  fs.writeFileSync(path.join(backupRoot, backupId), plan.original, { mode: 0o600, flag: "wx" });
  return [{
    version: 0,
    migration: 1,
    target: path.resolve(target),
    beforeVersion: plan.version,
    beforeSha256: hash(plan.original),
    beforeMode: plan.mode,
    backupId,
    afterSha256: hash(plan.text),
    status: "prepared",
  }];
}

export function finishSelector(target, backupRoot, receipts, restore, hooks = {}) {
  if (!receipts.length) return [];
  const [r] = receipts;
  if (
    receipts.length !== 1 ||
    r.target !== path.resolve(target) ||
    r.version !== 0 ||
    r.migration !== 1 ||
    typeof r.backupId !== "string" ||
    !r.backupId.startsWith(path.basename(target) + ".bak.") ||
    !/^[\da-f-]{36}$/.test(r.backupId.slice((path.basename(target) + ".bak.").length)) ||
    !Number.isInteger(r.beforeMode) ||
    r.beforeMode < 0 ||
    r.beforeMode > 0o7777
  ) {
    throw Error("无效的选号迁移回执");
  }
  const backupFile = path.resolve(backupRoot, r.backupId);
  if (fs.realpathSync(backupFile) !== backupFile || !fs.lstatSync(backupFile).isFile()) throw Error("迁移备份不是原始普通文件");
  const backup = fs.readFileSync(backupFile);
  const after = candidate(backup.toString("utf8")).text;
  if (hash(backup) !== r.beforeSha256 || hash(after) !== r.afterSha256) throw Error("迁移内容与回执不符");
  const releaseLock = acquireMigrationLock(target, r, hooks);
  try {
    const current = inspect(target);
    const actual = hash(current.original);
    if (current.mode !== r.beforeMode || (actual !== r.beforeSha256 && actual !== r.afterSha256)) {
      throw Error("外部变更，已停止写入");
    }
    if (actual !== (restore ? r.beforeSha256 : r.afterSha256)) {
      withStage(target, dir => {
        const file = stage(dir, restore ? backup : after, r.beforeMode);
        hooks.beforeReplace?.();
        const latestStat = fs.lstatSync(target);
        if (
          !latestStat.isFile() ||
          fs.realpathSync(target) !== path.resolve(target) ||
          latestStat.dev !== current.dev ||
          latestStat.ino !== current.ino ||
          (latestStat.mode & 0o7777) !== r.beforeMode ||
          hash(fs.readFileSync(target)) !== actual
        ) {
          throw Error("并发修改，已停止写入");
        }
        fs.renameSync(file, target);
      });
    }
    return [{ ...r, status: restore ? "restored" : "applied" }];
  } finally {
    releaseLock();
  }
}

export function dryRunSelector(target, backupRoot, restoreId) {
  const resolvedTarget = path.resolve(target);
  const resolvedRoot = path.resolve(backupRoot ?? path.dirname(resolvedTarget));
  if (restoreId) {
    if (!/^[\da-f-]{36}$/.test(restoreId)) throw Error("无效回执 ID");
    const journal = path.join(resolvedRoot, "selector-receipt-" + restoreId + ".json");
    const rows = JSON.parse(fs.readFileSync(journal, "utf8"));
    const detection = detectSelector(resolvedTarget);
    return {
      dryRun: true,
      mode: "restore",
      restoreId,
      target: resolvedTarget,
      backupRoot: resolvedRoot,
      state: detection.state,
      receipts: rows,
    };
  }
  const check = preflightSelector(resolvedTarget, resolvedRoot);
  if (check.state !== "pending") {
    return {
      dryRun: true,
      mode: "apply",
      target: resolvedTarget,
      backupRoot: resolvedRoot,
      ...check,
    };
  }
  const plan = inspect(resolvedTarget);
  return {
    dryRun: true,
    mode: "apply",
    target: resolvedTarget,
    backupRoot: resolvedRoot,
    state: check.state,
    reason: check.reason,
    beforeVersion: plan.version,
    beforeSha256: hash(plan.original),
    afterSha256: hash(plan.text),
  };
}

if (process.argv[1] && path.basename(process.argv[1]) === "patch-account-strategy.mjs" && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const rawArgs = process.argv.slice(2);
  const dryRun = rawArgs.includes("--dry-run");
  const positional = rawArgs.filter((a) => a !== "--dry-run");
  const [file, backups, restoreId] = positional;
  if (!file) throw Error("请显式指定 account_strategy.py 和备份目录");
  const target = path.resolve(file);
  const root = path.resolve(backups ?? path.dirname(target));
  if (restoreId && !/^[\da-f-]{36}$/.test(restoreId)) throw Error("无效回执 ID");
  if (dryRun) {
    console.log(JSON.stringify(dryRunSelector(target, root, restoreId)));
  } else {
    const id = restoreId ?? randomUUID();
    const journal = path.join(root, "selector-receipt-" + id + ".json");
    const rows = restoreId ? JSON.parse(fs.readFileSync(journal, "utf8")) : prepareSelector(target, root);
    if (rows.length) {
      if (!restoreId) fs.writeFileSync(journal, JSON.stringify(rows), { flag: "wx", mode: 0o600 });
      const result = finishSelector(target, root, rows, !!restoreId);
      const temp = journal + "." + randomUUID();
      fs.writeFileSync(temp, JSON.stringify(result), { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, journal);
      console.log(id, result[0].status);
    }
  }
}
