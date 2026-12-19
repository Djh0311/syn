#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

function isProtectedWindowsVersionsPath(targetDir) {
  const normalized = path.resolve(targetDir).replaceAll("\\", "/").toLowerCase();
  return /^[a-z]:\/users\/.*\/\.syn-v2(\/|$)/.test(normalized) || /^\/mnt\/[a-z]\/users\/.*\/\.syn-v2(\/|$)/.test(normalized);
}

export function extractReferencedVersions(text) {
  const found = new Set();
  if (typeof text !== "string" || !text) return found;
  const regex = /(?:^|[/\\])versions[/\\]([A-Za-z0-9._+-]+)(?:[/\\]|["'\s<>]|$)/g;
  for (const match of text.matchAll(regex)) {
    if (match[1]) found.add(match[1]);
  }
  return found;
}

function readOptionalText(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return "";
    throw err;
  }
}

export function collectServiceReferenceTexts({ homeDir, dataDir, platform = process.platform, taskQuery }) {
  const texts = [];
  const binDir = path.join(dataDir, "bin");
  for (const shim of ["syn", "syn.cmd"]) {
    const content = readOptionalText(path.join(binDir, shim));
    if (content) texts.push({ source: `shim:${shim}`, content });
  }
  if (platform === "linux") {
    const systemdDir = path.join(homeDir, ".config", "systemd", "user");
    if (fs.existsSync(systemdDir)) {
      for (const name of fs.readdirSync(systemdDir)) {
        if (/^syn-.*\.service$/.test(name)) {
          texts.push({ source: `systemd:${name}`, content: readOptionalText(path.join(systemdDir, name)) });
        }
        if (/^syn-.*\.service\.d$/.test(name)) {
          const dropInDir = path.join(systemdDir, name);
          for (const relative of fs.readdirSync(dropInDir, { recursive: true })) {
            if (/\.conf$/.test(relative)) {
              texts.push({ source: `systemd:${name}/${relative}`, content: readOptionalText(path.join(dropInDir, relative)) });
            }
          }
        }
      }
    }
  }
  if (platform === "darwin") {
    const launchAgentsDir = path.join(homeDir, "Library", "LaunchAgents");
    if (fs.existsSync(launchAgentsDir)) {
      for (const name of fs.readdirSync(launchAgentsDir)) {
        if (/^syn\..*\.plist$/.test(name)) {
          texts.push({ source: `launchd:${name}`, content: readOptionalText(path.join(launchAgentsDir, name)) });
        }
      }
    }
  }
  if (typeof taskQuery === "function") {
    const out = taskQuery();
    if (out) texts.push({ source: "windows-task:SynV2Bridge", content: out });
  }
  return texts;
}

export function planVersionCleanup({
  dataDir,
  homeDir,
  platform = process.platform,
  extraReferenceTexts = [],
  taskQuery,
}) {
  if (platform === "win32" || isProtectedWindowsVersionsPath(dataDir)) {
    throw new Error("Refusing to clean Windows .syn-v2/versions directory (protected by safety rule)");
  }
  const resolvedDataDir = path.resolve(dataDir);
  const resolvedHome = path.resolve(homeDir ?? os.userInfo().homedir);
  const versionsDir = path.join(resolvedDataDir, "versions");
  const versionsStatePath = path.join(versionsDir, "state.json");
  const upgradeStatePath = path.join(resolvedDataDir, "upgrade", "state.json");

  const versionsStateRaw = fs.readFileSync(versionsStatePath, "utf8");
  const upgradeStateRaw = fs.readFileSync(upgradeStatePath, "utf8");
  const versionsState = JSON.parse(versionsStateRaw);
  const upgradeState = JSON.parse(upgradeStateRaw);

  if (!versionsState.activeVersion) {
    throw new Error("versions/state.json missing activeVersion; refusing cleanup");
  }
  if (
    upgradeState.activeVersion !== versionsState.activeVersion ||
    (upgradeState.previousVersion ?? null) !== (versionsState.previousVersion ?? null)
  ) {
    throw new Error("versions/state.json and upgrade/state.json active/previous mismatch; refusing cleanup");
  }

  const protectedReasons = new Map();
  const markProtected = (ver, reason) => {
    if (!ver) return;
    const list = protectedReasons.get(ver) ?? [];
    if (!list.includes(reason)) list.push(reason);
    protectedReasons.set(ver, list);
  };

  markProtected(versionsState.activeVersion, "activeVersion");
  markProtected(versionsState.previousVersion, "previousVersion");
  markProtected(versionsState.bridgeVersion, "bridgeVersion");
  markProtected(versionsState.previousBridgeVersion, "previousBridgeVersion");
  markProtected(upgradeState.bridgeVersion, "upgrade.bridgeVersion");
  markProtected(upgradeState.previousBridgeVersion, "upgrade.previousBridgeVersion");

  const refSources = [
    ...collectServiceReferenceTexts({ homeDir: resolvedHome, dataDir: resolvedDataDir, platform, taskQuery }),
    ...extraReferenceTexts.map((item, idx) =>
      typeof item === "string" ? { source: `extra:${idx}`, content: item } : item,
    ),
  ];

  for (const { source, content } of refSources) {
    for (const ver of extractReferencedVersions(content)) {
      markProtected(ver, source);
    }
  }

  const entries = fs.existsSync(versionsDir)
    ? fs.readdirSync(versionsDir, { withFileTypes: true }).filter((d) => d.isDirectory())
    : [];

  const keep = [];
  const remove = [];
  for (const entry of entries) {
    const ver = entry.name;
    const reasons = protectedReasons.get(ver);
    if (reasons && reasons.length > 0) {
      keep.push({ version: ver, reasons });
    } else {
      remove.push(ver);
    }
  }

  keep.sort((a, b) => a.version.localeCompare(b.version));
  remove.sort((a, b) => a.localeCompare(b));

  return {
    dataDir: resolvedDataDir,
    versionsDir,
    activeVersion: versionsState.activeVersion,
    previousVersion: versionsState.previousVersion ?? null,
    keep,
    remove,
  };
}

export function executeVersionCleanup(options) {
  const { apply = false, ...planOptions } = options;
  const resolvedDataDir = path.resolve(planOptions.dataDir);
  const versionsDir = path.join(resolvedDataDir, "versions");
  const runLocked = () => {
    const plan = planVersionCleanup(planOptions);
    const removed = [];
    if (apply) {
      for (const ver of plan.remove) {
        const target = path.join(plan.versionsDir, ver);
        // Double-check target is strictly a direct child directory of versionsDir and never a state file.
        if (path.dirname(target) !== plan.versionsDir || ver === "state.json") {
          throw new Error(`Unsafe removal target: ${target}`);
        }
        if (protectedCheck(plan, ver)) {
          throw new Error(`Refusing to delete protected version: ${ver}`);
        }
        fs.rmSync(target, { recursive: true, force: false });
        removed.push(ver);
      }
    }
    return { ...plan, applied: Boolean(apply), removed };
  };
  if (!apply) {
    return runLocked();
  }
  fs.mkdirSync(versionsDir, { recursive: true });
  const lockDb = new DatabaseSync(path.join(versionsDir, ".upgrade-lock.sqlite"));
  try {
    lockDb.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    try {
      const result = runLocked();
      lockDb.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        lockDb.exec("ROLLBACK");
      } catch {
        /* ignore rollback failure */
      }
      throw err;
    }
  } finally {
    lockDb.close();
  }
}

function protectedCheck(plan, ver) {
  return plan.keep.some((k) => k.version === ver);
}

function defaultWindowsTaskQuery() {
  if (process.platform !== "linux" || !/microsoft/i.test(os.release())) return "";
  try {
    return execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-ScheduledTask -TaskName 'SynV2Bridge' -ErrorAction SilentlyContinue).Actions | ForEach-Object { $_.Execute + ' ' + $_.Arguments }",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000 },
    );
  } catch (err) {
    throw new Error(
      `无法查询 Windows SynV2Bridge 计划任务，为防误删在用版本已中止清理: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply") && !args.includes("--dry-run");
  const dataDirIdx = args.indexOf("--data-dir");
  const homeIdx = args.indexOf("--home");
  const homeDir = homeIdx >= 0 ? args[homeIdx + 1] : os.userInfo().homedir;
  const dataDir = dataDirIdx >= 0 ? args[dataDirIdx + 1] : path.join(homeDir, ".syn-v2");
  const result = executeVersionCleanup({
    dataDir,
    homeDir,
    apply,
    taskQuery: defaultWindowsTaskQuery,
  });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}
