import fs from "node:fs";
import { join, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import {
  GatewayUpgradesResponse,
  StageVerifyUpgradeRequest,
  RollbackUpgradeRequest,
  type UpgradeCategory,
  type UpgradeHistoryRecord,
  type UpgradeVerificationResult,
  type UpgradeComponentRecord,
} from "../../shared/protocol";
import { configHome, lennyHome } from "../../adapters/legacy-magpie/paths";
import {
  atomic,
  directory,
  fail,
  lines,
  read,
  serialize,
  type Locations,
  type Row,
} from "../../infra/gateway/storage";
import { redactSecrets } from "../../shared/redaction";
import { findExecutable, pathCandidates } from "../processHelpers";
import { detectClaudeBinary } from "../claudeAdapter";
import { resolveNodeCommand } from "../nodeRuntime";
import { Verifier, command, type Candidate, type CustomVerifier } from "./verification";

interface Active {
  command: string;
  currentVersion: string;
  previousVersion?: string;
  verified: Record<string, string>;
  path: string;
}
interface Inventory {
  id: string;
  name: string;
  category: UpgradeCategory;
  slots: Map<string, string>;
  current: string;
  note?: string;
}
export interface UpgradeOptions extends Locations {
  claudeBin?: string;
  codexBin?: string;
  customVerifier?: CustomVerifier;
  notify?: (message: { level: "warn"; title: string; message: string }) => unknown;
  onActiveVersionsChanged?: () => unknown;
}
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
function folders(root: string) {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
}
const sortVersions = (vs: string[]) => vs.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
const files: Record<string, string[]> = {
  "codex-acp": ["dist/index.js", "node_modules/@agentclientprotocol/codex-acp/dist/index.js"],
  "official-pi-cli": [
    "bin/pi",
    "pi",
    "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
  ],
  "pi-acp": ["dist/index.js", "node_modules/pi-acp/dist/index.js"],
  "official-claude-cli": ["bin/claude", "claude"],
  "official-codex-cli": ["bin/codex", "codex"],
  "magpie-engine": ["bin/magpie", "magpie"],
  "lenny-plugins": ["package.json"],
};
function scan(root: string, id: string, slots: Map<string, string>) {
  for (const version of folders(root)) {
    const dir = join(root, version);
    const path = files[id].map((p) => join(dir, p)).find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
    if (path && !slots.has(version)) slots.set(version, id === "lenny-plugins" ? dir : path);
  }
}
export class UpgradeService {
  private dir: string;
  private config: string;
  private lenny: string;
  private manifest: string;
  private historyFile: string;
  constructor(private options: UpgradeOptions) {
    this.dir = join(options.dataDir, "gateway");
    this.config = options.magpieConfigDir ?? configHome;
    this.lenny = options.lennyDir ?? lennyHome;
    this.manifest = join(this.dir, "active-versions.json");
    this.historyFile = join(this.dir, "upgrade-history.jsonl");
  }
  private active(): Record<string, Active> {
    if (!fs.existsSync(this.manifest)) return {};
    return JSON.parse(fs.readFileSync(this.manifest, "utf8"));
  }
  private async inventory() {
    const result: Inventory[] = [];
    const add = (id: string, name: string, category: UpgradeCategory): Inventory => {
      const item: Inventory = { id, name, category, current: "", slots: new Map() };
      scan(join(this.dir, "slots", id), id, item.slots);
      result.push(item);
      return item;
    };
    for (const [id, vendor, wrapper, name] of [
      ["codex-acp", "codex-acp", "codex-acp", "ACP 转接件 · codex-acp"],
      ["official-pi-cli", "pi", "pi", "官方 Agent CLI · Pi"],
      ["pi-acp", "pi-acp", "lenny-pi-acp", "官方 Agent CLI · Pi（pi-acp）"],
    ]) {
      const item = add(id, name, id === "codex-acp" ? "acp-adapter" : "official-cli");
      const installed = new Map<string, string>();
      scan(join(this.lenny, "vendor", vendor), id, installed);
      for (const [v, path] of installed) item.slots.set(v, path);
      const bin = join(this.lenny, "bin", wrapper);
      const launcher = fs.existsSync(bin)
        ? bin
        : id === "official-pi-cli" && this.lenny === lennyHome
          ? findExecutable(pathCandidates("pi"))
          : undefined;
      if (launcher) {
        const fd = fs.openSync(launcher, "r"),
          buf = Buffer.alloc(8192);
        try {
          const n = fs.readSync(fd, buf);
          const body = buf.toString("utf8", 0, n);
          item.current =
            [...installed].find(
              ([, p]) => body.includes(p) || fs.realpathSync(launcher) === fs.realpathSync(p),
            )?.[0] ?? "";
        } finally {
          fs.closeSync(fd);
        }
      }
    }
    await Promise.all(
      [
        ["official-claude-cli", "官方 Agent CLI · Claude", this.options.claudeBin ?? detectClaudeBinary()],
        [
          "official-codex-cli",
          "官方 Agent CLI · Codex",
          this.options.codexBin ??
            findExecutable(pathCandidates("codex").filter((p) => !p.startsWith(this.lenny + "/"))),
        ],
        ["magpie-engine", "你的账号网关", this.options.magpieBin ?? findExecutable(pathCandidates("magpie"))],
      ].map(async ([id, name, bin]) => {
        const item = add(id!, name!, id === "magpie-engine" ? "gateway-engine" : "official-cli");
        if (!bin) return;
        try {
          const path = isAbsolute(bin) ? bin : findExecutable(pathCandidates(bin));
          if (!path) return;
          const output = await command(path, ["--version"], this.options.dataDir);
          const v = output.match(/\b\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?\b/)?.[0] ?? output.match(/\b\d{3,}\b/)?.[0];
          if (v) {
            item.current = v;
            item.slots.set(v, fs.realpathSync(path));
          }
          if (id === "magpie-engine") {
            await command(path, ["status"], this.options.dataDir);
            item.note = "已读取你的账号网关状态";
          }
        } catch {
          item.note = "本机组件版本或状态暂不可读";
        }
      }),
    );
    const plugins = add("lenny-plugins", "你的账号网关 · 订阅插件包", "subscription-plugin");
    const root = join(this.config, "plugins"),
      deps = read<Row>(join(root, "package.json"), {}).dependencies ?? {};
    const locks = Object.entries(deps)
      .filter(([k]) => /^@magpie-community\/opencode-[\w-]+-auth$/.test(k) && !/^@magpie-community\/opencode-(?:devin|factory|cursor)-auth$/.test(k))
      .sort();
    if (locks.length) {
      plugins.current = createHash("sha256").update(JSON.stringify(locks)).digest("hex").slice(0, 12);
      plugins.note = locks.map(([k, v]) => k.split("/")[1] + " " + v).join("，");
      plugins.slots.set(plugins.current, root);
    }
    return result.filter(
      (i) => i.slots.size || i.category === "gateway-engine" || i.category === "subscription-plugin",
    );
  }
  private history() {
    return lines(this.historyFile) as (UpgradeHistoryRecord & { verification?: UpgradeVerificationResult })[];
  }
  async getUpgrades(): Promise<GatewayUpgradesResponse> {
    const active = this.active(),
      history = this.history(),
      items = await this.inventory();
    const components: UpgradeComponentRecord[] = items.map((i) => {
      const a = active[i.id],
        versions = sortVersions([...i.slots.keys()]);
      return {
        componentId: i.id,
        name: i.name,
        category: i.category,
        currentVersion: a?.currentVersion || i.current || "unknown",
        latestVersion: versions.at(-1) ?? "unknown",
        previousVersion: a?.previousVersion,
        activeSlotPath: a?.path ?? i.slots.get(i.current),
        binaryPath: a?.command ?? i.slots.get(i.current),
        canSwitch: !["magpie-engine", "lenny-plugins"].includes(i.id) && versions.some((v) => v !== (a?.currentVersion || i.current)),
        canRollback: !["magpie-engine", "lenny-plugins"].includes(i.id) && !!a?.previousVersion,
        availableVersions: versions,
        note: ["magpie-engine", "lenny-plugins"].includes(i.id) ? "暂仅展示当前版本（引擎与插件热切换尚未开放）" : i.note,
        lastVerification: ["magpie-engine", "lenny-plugins"].includes(i.id) ? undefined : history.findLast((h) => h.componentId === i.id && h.verification)?.verification,
      };
    });
    return GatewayUpgradesResponse.parse({
      at: new Date().toISOString(),
      machine: this.options.machine,
      components,
      history: history.reverse(),
    });
  }
  private record(row: UpgradeHistoryRecord, verification?: UpgradeVerificationResult) {
    directory(this.dir);
    const MAX_UPGRADE_HISTORY = 200;
    const existing = this.history();
    const next = [...existing, { ...row, verification }].slice(-MAX_UPGRADE_HISTORY);
    atomic(this.historyFile, next.map((entry) => JSON.stringify(entry)).join("\n") + "\n", 0o600);
  }
  private commit(
    item: Inventory,
    path: string,
    row: UpgradeHistoryRecord,
    verification?: UpgradeVerificationResult,
  ) {
    const before = fs.existsSync(this.manifest) ? fs.readFileSync(this.manifest, "utf8") : null;
    this.switch(item, row.toVersion, path);
    try {
      this.record(row, verification);
    } catch (error) {
      if (before === null) fs.rmSync(this.manifest, { force: true });
      else atomic(this.manifest, before);
      throw error;
    }
  }
  private switch(item: Inventory, target: string, path: string) {
    const manifest = this.active(),
      old = manifest[item.id],
      previous = old?.currentVersion || item.current;
    const verified = { ...old?.verified };
    if (previous && (old?.path || item.slots.has(previous)))
      verified[previous] = old?.path ?? item.slots.get(previous)!;
    verified[target] = path;
    let launcher = path;
    if (/\.[cm]?js$/.test(path)) {
      const node = resolveNodeCommand(),
        root = join(this.dir, "slots", item.id);
      launcher = join(root, "launch-" + createHash("sha256").update(path).digest("hex").slice(0, 16) + ".sh");
      const exports = Object.entries(node.env).map(([k, v]) => "export " + k + "=" + quote(v!));
      if (item.id === "codex-acp")
        exports.push("export CODEX_PATH=" + quote(join(this.lenny, "bin/codex")), "export NO_BROWSER=1");
      atomic(
        launcher,
        ["#!/bin/sh", ...exports, "exec " + quote(node.command) + " " + quote(path) + ' "$@"', ""].join("\n"),
        0o700,
      );
    }
    const entry = {
      currentVersion: target,
      previousVersion: previous === target ? old?.previousVersion : previous || undefined,
      command: launcher,
      path,
      verified,
    };
    manifest[item.id] = entry;
    if (item.id === "codex-acp" || item.id === "official-codex-cli") {
      const acp = manifest["codex-acp"]?.command ?? join(this.lenny, "bin/codex-acp");
      const official = manifest["official-codex-cli"]?.command;
      let command = acp;
      if (official) {
        command = join(
          this.dir,
          "slots/codex-acp",
          "entry-" +
            createHash("sha256")
              .update(JSON.stringify([acp, official]))
              .digest("hex")
              .slice(0, 16) +
            ".sh",
        );
        atomic(
          command,
          "#!/bin/sh\nexport CODEX_REAL_BIN=" + quote(official) + "\nexec " + quote(acp) + ' "$@"\n',
          0o700,
        );
      }
      manifest.codex = { ...entry, command };
      // This stable entry reads the single commit point, even across a crash.
      const node = resolveNodeCommand(),
        stable = join(this.dir, "slots/codex-acp/active-wrapper.sh");
      const script =
        "process.stdout.write(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).codex.command)";
      atomic(
        stable,
        "#!/bin/sh\nset -eu\ncmd=$(ELECTRON_RUN_AS_NODE=1 " +
          quote(node.command) +
          " -e " +
          quote(script) +
          " " +
          quote(this.manifest) +
          ')\nexec "$cmd" "$@"\n',
        0o700,
      );
    }
    if (item.id === "official-claude-cli") manifest.claude = entry;
    if (item.id === "pi-acp" || item.id === "official-pi-cli") {
      const acp = manifest["pi-acp"]?.command ?? join(this.lenny, "bin/lenny-pi-acp"),
        pi = manifest["official-pi-cli"]?.command;
      const shim = join(
        this.dir,
        "slots/pi-acp",
        "entry-" +
          createHash("sha256")
            .update(JSON.stringify([acp, pi]))
            .digest("hex")
            .slice(0, 16) +
          ".sh",
      );
      atomic(
        shim,
        "#!/bin/sh\n" +
          (pi ? "export PI_ACP_PI_COMMAND=" + quote(pi) + "\n" : "") +
          "exec " +
          quote(acp) +
          ' "$@"\n',
        0o700,
      );
      manifest.lenny = { ...entry, command: shim };
    }
    atomic(this.manifest, JSON.stringify(manifest, null, 2));
  }
  stageAndVerify(input: StageVerifyUpgradeRequest) {
    return serialize(this.manifest, async () => {
      const req = StageVerifyUpgradeRequest.parse(input);
      const item = (await this.inventory()).find((i) => i.id === req.componentId);
      if (!item) fail("未知组件", 404);
      if (["magpie-engine", "lenny-plugins"].includes(item.id)) fail("暂仅展示当前版本（引擎与插件热切换尚未开放）", 409);
      const version = req.targetVersion ?? sortVersions([...item.slots.keys()]).at(-1);
      const path = version && item.slots.get(version);
      if (!version || !path) fail("候选槽位不存在", 404);
      directory(this.dir);
      const cwd = fs.mkdtempSync(join(this.dir, "verify-"));
      const candidate: Candidate = { componentId: item.id, version, path };
      const verifier = new Verifier(candidate, cwd, this.config, this.lenny, this.options.dataDir);
      const steps: UpgradeVerificationResult["steps"] = [];
      try {
        for (const step of ["launch", "models"] as const) {
          const start = Date.now();
          try {
            if (req.forceFailStep === step) throw Error("已触发指定的失败演练");
            const r = this.options.customVerifier
              ? await this.options.customVerifier({ ...candidate, cwd, step })
              : await verifier.check(step);
            if (r === false || (typeof r === "object" && !r.ok)) {
              const reason = typeof r === "object" && r.detail ? r.detail : "自检未通过";
              throw Error(reason);
            }
            steps.push({
              step,
              ok: true,
              detail: typeof r === "string" ? r : typeof r === "object" ? (r.detail ?? "通过") : "通过",
              durationMs: Date.now() - start,
            });
          } catch (error) {
            const safeErr = redactSecrets(error instanceof Error ? error.message : String(error ?? "")).trim();
            steps.push({
              step,
              ok: false,
              detail:
                req.forceFailStep === step
                  ? "指定步骤失败演练"
                  : safeErr
                    ? `候选槽位未通过 ${step} 验证：${safeErr}`
                    : `候选槽位未通过 ${step} 验证`,
              durationMs: Date.now() - start,
            });
            break;
          }
        }
      } finally {
        try {
          await verifier.close();
        } catch (cleanupErr) {
          const safeCleanup = redactSecrets(
            cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr ?? ""),
          ).trim();
          const last = steps.at(-1);
          if (last) {
            last.ok = false;
            last.detail = safeCleanup
              ? `候选进程清理失败，已保留原槽位：${safeCleanup}`
              : "候选进程清理失败，已保留原槽位";
          }
        } finally {
          fs.rmSync(cwd, { recursive: true, force: true });
        }
      }
      const ok = steps.length === 2 && steps.every((s) => s.ok);
      const result: UpgradeVerificationResult = {
        ok,
        steps,
        targetVersion: version,
        checkedAt: new Date().toISOString(),
        autoRolledBack: !ok,
        summary: ok ? "本地零消耗自检通过，已切换" : "组件升级自检失败，已自动退回",
      };
      const fromVersion = this.active()[item.id]?.currentVersion || item.current || "unknown";
      const row: UpgradeHistoryRecord = {
        at: result.checkedAt,
        componentId: item.id,
        fromVersion,
        toVersion: version,
        ok,
        action: ok ? "verify_and_switch" : "auto_rollback",
        summary: result.summary,
      };
      if (ok) this.commit(item, path, row, result);
      else this.record(row, result);
      if (ok) await this.options.onActiveVersionsChanged?.();
      else
        await this.options.notify?.({
          level: "warn",
          title: "组件升级自检失败，已自动退回",
          message: item.name + " · " + steps.at(-1)?.step,
        });
      return { ...(await this.getUpgrades()), ...result };
    });
  }
  rollback(input: RollbackUpgradeRequest) {
    return serialize(this.manifest, async () => {
      const req = RollbackUpgradeRequest.parse(input),
        item = (await this.inventory()).find((i) => i.id === req.componentId);
      if (!item) fail("未知组件", 404);
      if (["magpie-engine", "lenny-plugins"].includes(item.id)) fail("暂仅展示当前版本（引擎与插件热切换尚未开放）", 409);
      const old = this.active()[item.id],
        target = req.targetVersion ?? old?.previousVersion;
      if (!target || !old?.verified?.[target] || item.slots.get(target) !== old.verified[target])
        fail("没有可退回的已验证槽位", 409);
      this.commit(item, old.verified[target], {
        at: new Date().toISOString(),
        componentId: item.id,
        fromVersion: old.currentVersion,
        toVersion: target,
        ok: true,
        summary: "已退回原槽位",
        action: "rollback",
      });
      await this.options.onActiveVersionsChanged?.();
      return this.getUpgrades();
    });
  }
}
