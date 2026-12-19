import fs from "node:fs";
import os from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BotManager } from "../src/kernel/botManager";
import { IndexDb } from "../src/kernel/db";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { EventBus } from "../src/kernel/eventBus";
import { getBackupStatus, restoreBackup, runIncrementalBackup } from "../src/kernel/backup";

let root: string, dataDir: string, dest: string, db: DatabaseSync | undefined;
const file = (key: string) => path.join(dataDir, key);
const mirror = (key: string) => path.join(dest, key);
function put(key: string, value: string) {
  fs.mkdirSync(path.dirname(file(key)), { recursive: true });
  fs.writeFileSync(file(key), value);
}
const run = () => runIncrementalBackup({ dataDir });
const restore = () => restoreBackup({ dataDir });
function close() { db?.close(); db = undefined; }
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-backup-test-"));
  dataDir = path.join(root, "data");
  dest = file("backup/latest");
  put("auth.json", "synthetic placeholder");
  put("settings.json", "{}");
  put("nodes.json", "[]");
  put("threads/chat.jsonl", '{"text":"hello"}\n');
  put("modules/demo/state.json", '{"checked":true}');
  db = new DatabaseSync(file("kernel.sqlite"));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA user_version=1; CREATE TABLE project(name); INSERT INTO project VALUES ('example')");
});
afterEach(() => { vi.restoreAllMocks(); close(); fs.rmSync(root, { recursive: true, force: true }); });

it("默认知识库沙盒增量更新后能恢复到空数据目录", () => {
  put("kb-sandbox/a.md", "第一版");
  run();
  put("kb-sandbox/a.md", "更新后的正文");
  run();
  const target = path.join(root, "empty");
  fs.mkdirSync(target);
  restoreBackup({ dataDir: target, backupDir: dest });
  expect(fs.readFileSync(path.join(target, "kb-sandbox/a.md"), "utf8")).toBe("更新后的正文");
});

it("热备 WAL 提交，按白名单复制，仅保存一份并增量移除消失的文件", () => {
  const skipped = ["auth.json", ".env", "oauth.json", "logs/a", "versions/a", "bin/a", "db-snapshots/a",
    "threads/.env.local", "threads/x.env", "modules/demo/TOKEN.json", "modules/credentials/a",
    "modules/demo/private.pem", "modules/demo/service.key", "threads/auth.json", "threads/logs/a",
    "modules/demo/kernel.lock", "threads/test.sqlite-journal", "renewal-ownership.json", "modules/account-gateway/renewal-ownership.json",
    "modules/session-history/index.sqlite"];
  for (const key of skipped) put(key, "fixture");
  fs.symlinkSync(file("auth.json"), file("modules/demo/link"));
  expect(fs.statSync(file("kernel.sqlite-wal")).size).toBeGreaterThan(0);
  put("machine.json", '{"machineId":"demo"}');
  expect(run()).toMatchObject({ copiedCount: 6, unchangedCount: 0, removedCount: 0 });
  for (const key of [...skipped, "modules/demo/link", "kernel.sqlite-shm", "kernel.sqlite-wal"])
    expect(fs.existsSync(mirror(key))).toBe(false);
  const snap = new DatabaseSync(mirror("kernel.sqlite"), { readOnly: true });
  try { expect(snap.prepare("SELECT name FROM project").get()?.name).toBe("example"); } finally { snap.close(); }
  const inode = fs.statSync(mirror("threads/chat.jsonl")).ino;
  expect(run()).toMatchObject({ copiedCount: 0, unchangedCount: 6, removedCount: 0 });
  expect(fs.statSync(mirror("threads/chat.jsonl")).ino).toBe(inode);
  expect(fs.readdirSync(file("backup"))).toEqual(["latest"]);
  put("settings.json", '{"changed":true}');
  fs.unlinkSync(file("modules/demo/state.json"));
  expect(run()).toMatchObject({ copiedCount: 1, unchangedCount: 4, removedCount: 1 });
  expect(fs.existsSync(mirror("modules/demo"))).toBe(false);
  if (process.platform !== "win32") {
    expect(fs.statSync(mirror("threads")).mode & 0o777).toBe(0o700);
    expect(fs.statSync(mirror("kernel.sqlite")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(mirror("manifest.json")).mode & 0o777).toBe(0o600);
  }
});

it("一次恢复数据库、对话、模块，清掉脏文件并保留凭据和运行目录", () => {
  run();
  db!.exec("DELETE FROM project");
  close();
  for (const key of ["threads/chat.jsonl", "modules/demo/state.json"]) fs.unlinkSync(file(key));
  for (const key of ["threads/extra/deep/a", "modules/demo/extra", "machine.json",
    "kernel.sqlite-wal", "kernel.sqlite-shm", "kernel.sqlite-journal"]) put(key, "old");
  const preserved = ["auth.json", "modules/demo/auth.json", "bin/a", "versions/a", "logs/a", "db-snapshots/a",
    "renewal-ownership.json", "modules/account-gateway/renewal-ownership.json"];
  for (const key of preserved) put(key, "local placeholder");
  restore();
  for (const key of preserved) expect(fs.readFileSync(file(key), "utf8")).toBe("local placeholder");
  expect(fs.readFileSync(file("machine.json"), "utf8")).toBe("old");
  for (const key of ["threads/extra", "modules/demo/extra", "kernel.sqlite-wal",
    "kernel.sqlite-shm", "kernel.sqlite-journal"]) expect(fs.existsSync(file(key))).toBe(false);
  expect(fs.readFileSync(file("threads/chat.jsonl"), "utf8")).toBe('{"text":"hello"}\n');
  expect(fs.readFileSync(file("modules/demo/state.json"), "utf8")).toBe('{"checked":true}');
  db = new DatabaseSync(file("kernel.sqlite"));
  expect(db.prepare("SELECT name FROM project").get()?.name).toBe("example");
});

it("检测同长度内容损坏，拒绝恢复，下一次备份只修复损坏文件", () => {
  run();
  fs.writeFileSync(mirror("settings.json"), "[]");
  put("threads/dirty", "keep");
  expect(restore).toThrow(/完整性/);
  expect(fs.existsSync(file("threads/dirty"))).toBe(true);
  expect(getBackupStatus({ dataDir, verify: true }).integrityOk).toBe(false);
  fs.unlinkSync(file("threads/dirty"));
  expect(run()).toMatchObject({ copiedCount: 1, unchangedCount: 4 });
});

it("以快照中的实际数据库版本执行上限检查", () => {
  db!.exec("PRAGMA user_version=99");
  run(); close();
  put("settings.json", "local");
  expect(restore).toThrow(/版本/);
  expect(fs.readFileSync(file("settings.json"), "utf8")).toBe("local");
  restoreBackup({ dataDir, maxSupportedDbVersion: 99 });
});

it("同次启动的活 PID 拦截恢复，忽略前一次开机留下的锁", () => {
  run(); close();
  const boot = Math.round(Date.now()/1000 - os.uptime());
  for (const owner of [process.pid, { pid: process.pid, bootedAt: boot }]) {
    put("kernel.lock", JSON.stringify(owner));
    const hint = process.platform === "darwin" ? "launchctl bootout gui/$UID/syn.kernel"
      : process.platform === "linux" ? "systemctl --user stop syn-kernel" : "请先停止内核服务";
    expect(restore).toThrow(hint);
    expect(JSON.parse(fs.readFileSync(file("kernel.lock"), "utf8"))).toEqual(owner);
  }
  restoreBackup({ dataDir, allowWhileRunning: true });
  put("kernel.lock", JSON.stringify({ pid: process.pid, bootedAt: boot - 3600 }));
  restore();
});

it("支持外部镜像和状态统计，拒绝重叠路径与软链接路径", () => {
  dest = path.join(root, "external");
  expect(getBackupStatus({ dataDir, destDir: dest }).exists).toBe(false);
  runIncrementalBackup({ dataDir, destDir: dest });
  const status = getBackupStatus({ dataDir, destDir: dest, verify: true });
  expect(status).toMatchObject({ exists: true, integrityOk: true, dbSchemaVersion: 1, fileCount: 5 });
  const manifest = JSON.parse(fs.readFileSync(mirror("manifest.json"), "utf8"));
  expect(status.totalBytes).toBe(Object.keys(manifest.files).reduce((n,k) => n + fs.statSync(mirror(k)).size, 0));
  expect(status.appVersion).toBe(manifest.appVersion);
  close();
  restoreBackup({ dataDir, backupDir: dest });
  fs.symlinkSync(dataDir, path.join(root, "alias"), "dir");
  for (const destDir of [dataDir, root, file("threads/sub"), path.join(root, "alias/backup")])
    expect(() => runIncrementalBackup({ dataDir, destDir })).toThrow();
});

it("拒绝清单注入、备份路径逃逸及恢复目标软链接", () => {
  run(); close();
  const saved = fs.readFileSync(mirror("manifest.json"), "utf8");
  for (const key of ["../auth.json", "modules/../auth.json", "modules/auth.json", "modules/a\\b"]) {
    const bad = JSON.parse(saved);
    bad.files[key] = bad.files["settings.json"];
    fs.writeFileSync(mirror("manifest.json"), JSON.stringify(bad));
    expect(restore).toThrow(/manifest/);
  }
  fs.writeFileSync(mirror("manifest.json"), saved);
  fs.renameSync(file("modules"), file("original"));
  fs.symlinkSync(file("original"), file("modules"), "dir");
  put("settings.json", "keep");
  expect(restore).toThrow();
  expect(fs.readFileSync(file("settings.json"), "utf8")).toBe("keep");
  fs.unlinkSync(mirror("settings.json"));
  fs.symlinkSync(file("auth.json"), mirror("settings.json"));
  expect(restore).toThrow(/完整性/);
});

function remoteNode(nodeId: string) {
  return { nodeId, label: "节点 " + nodeId, baseUrl: "https://" + nodeId + ".example",
    isLocal: false, token: "fixture-pairing-" + nodeId };
}

it("按脱敏后的节点配置生成清单，重复备份和仅轮换令牌均跳过复制", () => {
  const nodes = [remoteNode("desktop"), remoteNode("mac")];
  put("nodes.json", JSON.stringify(nodes));
  expect(run().copiedCount).toBe(5);
  const bytes = fs.readFileSync(mirror("nodes.json"));
  const manifest = JSON.parse(fs.readFileSync(mirror("manifest.json"), "utf8"));
  for (const node of nodes) expect(bytes.includes(node.token)).toBe(false);
  expect(JSON.parse(bytes.toString())).toEqual(nodes.map(node => ({ ...node, token: "" })));
  expect(manifest.files["nodes.json"]).toMatchObject({
    size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  expect(JSON.parse(fs.readFileSync(file("nodes.json"), "utf8"))).toEqual(nodes);
  expect(run().copiedCount).toBe(0);
  put("nodes.json", JSON.stringify(nodes.map(node => ({ ...node, token: "fixture-rotated" }))));
  expect(run().copiedCount).toBe(0);
  expect(getBackupStatus({ dataDir, verify: true }).integrityOk).toBe(true);
});

it("恢复完整节点列表，仅对同 ID、同 origin 且两侧均为远端的节点保留本机令牌", () => {
  const nodes = ["kept", "removed", "moved", "renamed", "was-local", "is-local"].map(remoteNode);
  nodes[5].isLocal = true;
  put("nodes.json", JSON.stringify(nodes));
  run(); close();
  put("nodes.json", JSON.stringify([
    { ...nodes[0], baseUrl: "https://KEPT.example:443/api", label: "已改名", token: "fixture-new-pairing" },
    { ...nodes[2], baseUrl: "https://moved.example:8443" },
    { ...nodes[3], nodeId: "different-id" },
    { ...nodes[4], isLocal: true },
    { ...nodes[5], isLocal: false },
  ]));
  restore();
  expect(JSON.parse(fs.readFileSync(file("nodes.json"), "utf8"))).toEqual(nodes.map((node, index) =>
    ({ ...node, token: index === 0 ? "fixture-new-pairing" : "" })));
  expect(JSON.parse(fs.readFileSync(mirror("nodes.json"), "utf8")))
    .toEqual(nodes.map(node => ({ ...node, token: "" })));
  const retained = JSON.parse(fs.readFileSync(file("backup/pre-restore/nodes.json"), "utf8"));
  expect(retained.every((node: { token: string }) => node.token === "")).toBe(true);
});

it("本机节点表损坏时保全原文件并中止，节点表缺失时恢复脱敏列表", () => {
  const node = remoteNode("desktop");
  put("nodes.json", JSON.stringify([node]));
  run(); close();
  put("nodes.json", "{");
  put("threads/new", "本机新增");
  expect(restore).toThrow(/当前 nodes.json 损坏/);
  expect(fs.readFileSync(file("nodes.json"), "utf8")).toBe("{");
  expect(fs.readFileSync(file("threads/new"), "utf8")).toBe("本机新增");
  expect(fs.existsSync(file("kernel.lock"))).toBe(false);
  fs.unlinkSync(file("nodes.json"));
  restore();
  expect(JSON.parse(fs.readFileSync(file("nodes.json"), "utf8"))).toEqual([{ ...node, token: "" }]);
});

it("受管文件和多层目录可以在连续增量备份和恢复中互换", () => {
  put("threads/branch", "leaf");
  run();
  fs.unlinkSync(file("threads/branch"));
  put("threads/branch/a/b", "nested");
  run();
  expect(fs.readFileSync(mirror("threads/branch/a/b"), "utf8")).toBe("nested");
  fs.rmSync(file("threads/branch"), { recursive: true });
  put("threads/branch", "leaf again");
  run();
  expect(fs.readFileSync(mirror("threads/branch"), "utf8")).toBe("leaf again");
  close();
  fs.unlinkSync(file("threads/branch"));
  put("threads/branch/b/c", "dirty");
  restore();
  expect(fs.readFileSync(file("threads/branch"), "utf8")).toBe("leaf again");
});

it("识别目标 mtime 漂移和文件缺失，源端未改动也会修复镜像", () => {
  run();
  fs.utimesSync(mirror("threads/chat.jsonl"), 1, 1);
  fs.unlinkSync(mirror("kernel.sqlite"));
  expect(run()).toMatchObject({ copiedCount: 2, unchangedCount: 3 });
  expect(run()).toMatchObject({ copiedCount: 0, unchangedCount: 5 });
});

it("写入操作互斥，已有暂存目录时保留镜像供检查", () => {
  run();
  fs.mkdirSync(mirror(".syn-backup-stage"));
  put("settings.json", '{"new":true}');
  expect(run).toThrow(/检查临时目录/);
  expect(fs.readFileSync(mirror("settings.json"), "utf8")).toBe("{}");
});

it("即使清单哈希匹配，也拒绝损坏的 SQLite 快照", () => {
  run(); close();
  const broken = Buffer.from("not a sqlite database");
  fs.writeFileSync(mirror("kernel.sqlite"), broken);
  const manifest = JSON.parse(fs.readFileSync(mirror("manifest.json"), "utf8"));
  Object.assign(manifest.files["kernel.sqlite"], { size: broken.length, sha256: createHash("sha256").update(broken).digest("hex") });
  fs.writeFileSync(mirror("manifest.json"), JSON.stringify(manifest));
  expect(restore).toThrow(/备份数据库完整性校验失败/);
  db = new DatabaseSync(file("kernel.sqlite"));
  expect(db.prepare("SELECT name FROM project").get()?.name).toBe("example");
});

it("无数据库的合法清单不能覆盖本机数据库和对话", () => {
  run(); close();
  const manifest = JSON.parse(fs.readFileSync(mirror("manifest.json"), "utf8"));
  fs.writeFileSync(mirror("manifest.json"), JSON.stringify({ ...manifest, files: {} }));
  const original = fs.readFileSync(file("kernel.sqlite"));
  put("threads/chat.jsonl", "本机对话");
  expect(restore).toThrow("备份不含核心数据库，拒绝恢复");
  expect(fs.readFileSync(file("kernel.sqlite")).equals(original)).toBe(true);
  expect(fs.readFileSync(file("threads/chat.jsonl"), "utf8")).toBe("本机对话");
  expect(fs.existsSync(file("backup/pre-restore"))).toBe(false);
});

it("源库丢失时保护唯一镜像与原清单", () => {
  run(); close();
  const manifest = fs.readFileSync(mirror("manifest.json"), "utf8");
  const expectedHash = JSON.parse(manifest).files["kernel.sqlite"].sha256;
  fs.unlinkSync(file("kernel.sqlite"));
  put("threads/chat.jsonl", "尚未备份");
  expect(run).toThrow("源数据库缺失，疑似数据丢失；为保护唯一备份已停止，请先用 backup restore 恢复");
  expect(fs.readFileSync(mirror("manifest.json"), "utf8")).toBe(manifest);
  expect(createHash("sha256").update(fs.readFileSync(mirror("kernel.sqlite"))).digest("hex")).toBe(expectedHash);
  expect(fs.readFileSync(mirror("threads/chat.jsonl"), "utf8")).toBe('{"text":"hello"}\n');
  restore();
  expect(fs.existsSync(file("kernel.sqlite"))).toBe(true);
});

it("按原路径保留恢复前的库和新增对话，连续恢复只留最近一次现场", () => {
  run();
  db!.exec("UPDATE project SET name='before-restore'");
  close();
  put("threads/after-backup/chat.jsonl", "恢复前新增");
  const { preRestoreDir } = restore();
  expect(preRestoreDir).toBe(file("backup/pre-restore"));
  const saved = new DatabaseSync(path.join(preRestoreDir, "kernel.sqlite"), { readOnly: true });
  try { expect(saved.prepare("SELECT name FROM project").get()?.name).toBe("before-restore"); }
  finally { saved.close(); }
  expect(fs.existsSync(file("threads/after-backup"))).toBe(false);
  expect(fs.readFileSync(path.join(preRestoreDir, "threads/after-backup/chat.jsonl"), "utf8")).toBe("恢复前新增");
  put("threads/next", "second");
  restore();
  expect(fs.existsSync(path.join(preRestoreDir, "threads/after-backup"))).toBe(false);
  expect(fs.readFileSync(path.join(preRestoreDir, "threads/next"), "utf8")).toBe("second");
  expect(fs.readdirSync(file("backup")).sort()).toEqual(["latest", "pre-restore"]);
});

it("原子替换数据库时持有当前进程的内核锁，恢复完成后释放", () => {
  run(); close();
  const rename = fs.renameSync;
  let observed = false;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === file("kernel.sqlite")) {
      const lock = file("kernel.lock");
      const owner = JSON.parse(fs.readFileSync(lock, "utf8"));
      expect(owner.pid).toBe(process.pid);
      expect(Math.abs(owner.bootedAt - (Date.now() / 1000 - os.uptime()))).toBeLessThan(2);
      if (process.platform !== "win32") expect(fs.statSync(lock).mode & 0o777).toBe(0o600);
      observed = true;
    }
    rename(from, to);
  });
  restore();
  expect(observed).toBe(true);
  expect(fs.existsSync(file("kernel.lock"))).toBe(false);
});

it("首次备份拒绝使用非空外部目录", () => {
  const destDir = path.join(root, "existing");
  fs.mkdirSync(destDir);
  fs.writeFileSync(path.join(destDir, "settings.json"), "其他程序的数据");
  expect(() => runIncrementalBackup({ dataDir, destDir })).toThrow("目标目录非空且不是 Syn 备份");
  expect(fs.readdirSync(destDir)).toEqual(["settings.json"]);
  expect(fs.readFileSync(path.join(destDir, "settings.json"), "utf8")).toBe("其他程序的数据");
});

it("备份缺少节点表和机器身份时保留本机原始文件", () => {
  fs.unlinkSync(file("nodes.json"));
  run(); close();
  const nodes = JSON.stringify([remoteNode("desktop")]);
  put("nodes.json", nodes);
  put("machine.json", '{"machineId":"existing"}');
  restore();
  expect(fs.readFileSync(file("nodes.json"), "utf8")).toBe(nodes);
  expect(fs.readFileSync(file("machine.json"), "utf8")).toBe('{"machineId":"existing"}');
});

it("节点备份仅包含标准字段", () => {
  const node = remoteNode("mac");
  put("nodes.json", JSON.stringify([{ ...node, extra: "fixture-private-value", nested: { secret: "fixture-secret" } }]));
  run();
  expect(JSON.parse(fs.readFileSync(mirror("nodes.json"), "utf8"))).toEqual([{ ...node, token: "" }]);
});

it("BotManager 删除后恢复机器人索引和配方，同时恢复网关偏好", () => {
  close();
  dataDir = path.join(root, "bot-data");
  dest = file("backup/latest");
  const state = JSON.stringify({ routing: {}, affinity: "session", revision: 3 });
  put("account-gateway/state.json", state);
  put("account-gateway/auth.json", "fixture");
  function openManager() {
    const index = new IndexDb(dataDir);
    db = index.sql;
    return new BotManager(index, new EventBus(() => {}), new TranscriptStore(dataDir), dataDir, {
      machineId: "test-machine", pickDefaultEntry: () => ({ entryId: "agent" }),
      getEntry: () => ({ id: "agent", label: "Agent", installed: true, command: "agent", models: [],
        capabilities: { nativeCompact: false, mcp: false, loadSession: false, cancel: false } }),
      isThreadBusy: vi.fn(), startThreadTurn: vi.fn(), enqueueThreadTurn: vi.fn(),
      archiveThread: vi.fn(), runNativeCompact: vi.fn(),
    });
  }
  const manager = openManager();
  manager.initDefaults();
  const { botId } = manager.create({ name: "配方回归", mode: "persistent", entryId: "agent" });
  const recipe = "# 本地测试配方\n";
  manager.saveRecipe(botId, recipe);
  run();
  expect(fs.readFileSync(mirror("account-gateway/state.json"), "utf8")).toBe(state);
  expect(fs.readdirSync(mirror("account-gateway"))).toEqual(["state.json"]);
  manager.delete(botId);
  expect(manager.list().some(bot => bot.botId === botId)).toBe(false);
  expect(fs.existsSync(file("bots/recipes/" + botId + ".md"))).toBe(false);
  close();
  fs.rmSync(file("account-gateway"), { recursive: true });
  restore();
  expect(openManager().getRecipe(botId).content).toBe(recipe);
  expect(fs.readFileSync(file("account-gateway/state.json"), "utf8")).toBe(state);
});

it("发布恢复前现场失败会还原本机文件并保留上一份现场", () => {
  run(); close(); restore();
  put("backup/pre-restore/marker", "previous scene");
  put("threads/new.jsonl", "local chat");
  put("settings.json", '{"revision":2}');
  const rename = fs.renameSync;
  let injected = false;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === file("backup/pre-restore") && !injected) {
      injected = true;
      throw Error("fixture: publish failed");
    }
    rename(from, to);
  });
  expect(restore).toThrow("fixture: publish failed");
  expect(fs.readFileSync(file("threads/new.jsonl"), "utf8")).toBe("local chat");
  expect(fs.readFileSync(file("settings.json"), "utf8")).toBe('{"revision":2}');
  expect(fs.readFileSync(file("backup/pre-restore/marker"), "utf8")).toBe("previous scene");
  expect(fs.existsSync(file("kernel.lock"))).toBe(false);
});

it("暂存期间锁被替换时，中止恢复并保留新锁", () => {
  run(); close();
  put("threads/new.jsonl", "local chat");
  const copy = fs.copyFileSync;
  const other = JSON.stringify({ pid: process.pid + 1, bootedAt: 100 });
  vi.spyOn(fs, "copyFileSync").mockImplementation((from, to, flags) => {
    copy(from, to, flags);
    if (from === mirror("kernel.sqlite")) {
      put("replacement", other);
      fs.renameSync(file("replacement"), file("kernel.lock"));
    }
  });
  expect(restore).toThrow("恢复期间内核锁归属变化");
  expect(fs.readFileSync(file("kernel.lock"), "utf8")).toBe(other);
  expect(fs.readFileSync(file("threads/new.jsonl"), "utf8")).toBe("local chat");
});

it("anchors generated-tree exclusions and restores nested names from a legacy manifest",()=>{
  const kept=["kb-sandbox/sub/worktrees/a.md","modules/demo/claude-mcp-guide.md"];
  for(const key of [...kept,"modules/conversations/worktrees/p/t/a.md","claude-mcp-generated.json"]) put(key,"fixture");
  run();
  const manifest=JSON.parse(fs.readFileSync(mirror("manifest.json"),"utf8"));
  expect(Object.keys(manifest.files)).toEqual(expect.arrayContaining(kept));
  expect(fs.existsSync(mirror("modules/conversations/worktrees"))).toBe(false);
  expect(fs.existsSync(mirror("claude-mcp-generated.json"))).toBe(false);
  delete manifest.appVersion;
  delete manifest.dbSchemaVersion;
  fs.writeFileSync(mirror("manifest.json"),JSON.stringify(manifest));
  close();
  for(const key of kept) fs.unlinkSync(file(key));
  restore();
  for(const key of kept) expect(fs.readFileSync(file(key),"utf8")).toBe("fixture");
});
