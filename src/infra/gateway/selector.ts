import fs from "node:fs";
import path, { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AGY_CODEX_STRATEGIES } from "../../shared/contracts/ssot";
import { createModuleStorage, withModuleFileLock } from "./moduleStorage";
import { atomic } from "./storage";

const strategyValue = z.enum(AGY_CODEX_STRATEGIES).optional();
const names = z.record(z.string(), z.array(z.string()));
const strategySchema = z
  .strictObject({
    antigravity: strategyValue,
    codex: strategyValue,
  })
  .optional();
const lockedMap = z.record(z.string(), z.string()).optional();
const tombstonesMap = z.record(z.string(), z.array(z.string())).optional();
const vendorAutoSwitchMap = z.record(z.string(), z.boolean()).optional();
const autoSwitchExcludedMap = z.record(z.string(), z.array(z.string())).optional();
const schema = z.object({
  order: names,
  excluded: names,
  strategy: strategySchema,
  locked: lockedMap,
  tombstones: tombstonesMap,
  vendorAutoSwitch: vendorAutoSwitchMap,
  autoSwitchExcluded: autoSwitchExcludedMap,
  updatedAt: z.string(),
});
export type Selector = z.infer<typeof schema>;

export function selectorPath(dir: string) {
  return join(dir, "modules/account-gateway/selector-overrides.json");
}

const lastGood = new Map<string, Selector>();
const recoveryPath = (dir: string) => join(dir, "gateway/backups/latest-selector.json");
const MAX_SELECTOR_BACKUPS = 20;

function pruneSelectorBackups(dir: string) {
  const backups = join(dir, "gateway/backups");
  if (!fs.existsSync(backups)) return;
  const files = fs
    .readdirSync(backups)
    .filter((name) => /^\d+-.*\.json$/.test(name))
    .sort((a, b) => {
      const tsA = Number(a.split("-", 1)[0]) || 0;
      const tsB = Number(b.split("-", 1)[0]) || 0;
      return tsB - tsA || b.localeCompare(a);
    });
  for (const staleFile of files.slice(MAX_SELECTOR_BACKUPS)) {
    try {
      fs.rmSync(join(backups, staleFile), { force: true });
    } catch {
      /* Best-effort backup rotation. */
    }
  }
}

function readBackup(dir: string): Selector | undefined {
  const backups = join(dir, "gateway/backups");
  if (!fs.existsSync(backups)) return;
  const files = fs
    .readdirSync(backups)
    .filter((name) => /^\d+-.*\.json$/.test(name))
    .sort()
    .reverse();
  for (const file of ["latest-selector.json", ...files]) {
    try {
      return schema.parse(JSON.parse(fs.readFileSync(join(backups, file), "utf8")));
    } catch {
      /* A backup may be unrelated or incomplete. */
    }
  }
}

function readCurrent(dir: string): Selector {
  try {
    const state = schema.parse(JSON.parse(fs.readFileSync(selectorPath(dir), "utf8")));
    lastGood.set(dir, structuredClone(state));
    return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw Error("选号配置损坏，请检查备份");
    if (lastGood.has(dir) || fs.existsSync(recoveryPath(dir)) || readBackup(dir))
      throw Error("选号配置缺失，请检查备份");
    return { order: {}, excluded: {}, updatedAt: "" };
  }
}

export function readSelector(dir: string): Selector {
  try {
    return readCurrent(dir);
  } catch (error) {
    const candidates = [lastGood.get(dir), readBackup(dir)].filter((s): s is Selector => !!s);
    if (!candidates.length) throw error;
    candidates.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    const state = structuredClone(candidates[0]);
    state.excluded = {};
    const mergedTombstones: Record<string, string[]> = {};
    for (const candidate of candidates) {
      for (const [provider, ids] of Object.entries(candidate.excluded)) {
        const excluded = (state.excluded[provider] ??= []);
        for (const id of ids) if (!removed(state, provider, id)) excluded.push(id);
      }
      if (candidate.tombstones) {
        for (const [provider, ids] of Object.entries(candidate.tombstones)) {
          const list = (mergedTombstones[provider] ??= []);
          for (const id of ids) {
            if (!list.some((existing) => existing.toLowerCase() === id.toLowerCase())) {
              list.push(id);
            }
          }
        }
      }
    }
    if (Object.keys(mergedTombstones).length > 0) {
      state.tombstones = mergedTombstones;
    }
    return state;
  }
}

export function updateSelector(
  dir: string,
  change: (s: Selector) => void,
  hooks?: { onPrimaryCommitted?: () => void },
) {
  const storage = createModuleStorage(dir, "account-gateway");
  withModuleFileLock(storage, "selector-overrides.json", () => {
    const state = readCurrent(dir);
    const before = JSON.stringify(state);
    const excluded = structuredClone(state.excluded);
    change(state);
    if (JSON.stringify(state) === before) return;
    atomic(join(dir, "gateway/backups", Date.now() + "-" + randomUUID() + ".json"), before);
    pruneSelectorBackups(dir);
    state.updatedAt = new Date(Math.max(Date.now(), (Date.parse(state.updatedAt) || 0) + 1)).toISOString();
    // If the process stops between renames, recovery must keep both sets of exclusions.
    for (const [agent, ids] of Object.entries(state.excluded))
      excluded[agent] = [...new Set([...(excluded[agent] ?? []), ...ids])];
    const recFile = recoveryPath(dir);
    const hadPrevRecovery = fs.existsSync(recFile);
    const prevRecoveryBody = hadPrevRecovery ? fs.readFileSync(recFile, "utf8") : undefined;
    atomic(recFile, JSON.stringify({ ...state, excluded }));
    try {
      atomic(selectorPath(dir), JSON.stringify(state));
    } catch (err) {
      try {
        if (prevRecoveryBody !== undefined) atomic(recFile, prevRecoveryBody);
        else fs.rmSync(recFile, { force: true });
      } catch {
        /* Best-effort staging cleanup before propagating pre-commit error. */
      }
      throw err;
    }
    lastGood.set(dir, structuredClone(state));
    hooks?.onPrimaryCommitted?.();
    try {
      atomic(recFile, JSON.stringify(state));
    } catch {
      /* Primary selector-overrides.json is already atomically committed on disk. */
    }
  });
}

export function removed(state: Selector, agent: string, email: string) {
  return state.excluded[agent]?.some((a) => a.toLowerCase() === email.toLowerCase()) ?? false;
}

export function isVendorAutoSwitchEnabled(state: Selector, provider: string): boolean {
  const key = canonicalAgent(provider.trim().toLowerCase());
  if (!key) return true;
  if (state.vendorAutoSwitch && key in state.vendorAutoSwitch) {
    return state.vendorAutoSwitch[key] !== false;
  }
  if (provider !== key && state.vendorAutoSwitch && provider in state.vendorAutoSwitch) {
    return state.vendorAutoSwitch[provider] !== false;
  }
  return true;
}

export function isAccountAutoSwitchExcluded(state: Selector, provider: string, email: string): boolean {
  const key = canonicalAgent(provider.trim().toLowerCase());
  const needle = email.trim().toLowerCase();
  if (!key || !needle) return false;
  return (
    state.autoSwitchExcluded?.[key]?.some((a) => a.toLowerCase() === needle) ||
    (provider !== key && state.autoSwitchExcluded?.[provider]?.some((a) => a.toLowerCase() === needle)) ||
    false
  );
}

export function setVendorAutoSwitchInSelector(state: Selector, provider: string, enabled: boolean): void {
  const key = canonicalAgent(provider.trim().toLowerCase());
  if (!key) return;
  const next = { ...(state.vendorAutoSwitch ?? {}) };
  next[key] = enabled;
  state.vendorAutoSwitch = next;
}

export function setAccountAutoSwitchInSelector(
  state: Selector,
  provider: string,
  email: string,
  enabled: boolean,
): void {
  const key = canonicalAgent(provider.trim().toLowerCase());
  const trimmed = email.trim();
  if (!key || !trimmed) return;
  const nextMap = { ...(state.autoSwitchExcluded ?? {}) };
  const current = (nextMap[key] ?? []).filter((a) => a.toLowerCase() !== trimmed.toLowerCase());
  if (!enabled) current.push(trimmed);
  if (current.length > 0) nextMap[key] = current;
  else delete nextMap[key];
  state.autoSwitchExcluded = Object.keys(nextMap).length > 0 ? nextMap : undefined;
}

export function lockedAccount(state: Selector, agent: string): string | undefined {
  const value = state.locked?.[agent];
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function isAccountLocked(state: Selector, agent: string, email: string): boolean {
  const locked = lockedAccount(state, agent);
  return Boolean(locked && locked.toLowerCase() === email.toLowerCase());
}

export function clearLockedIfMatches(state: Selector, agent: string, email: string): void {
  if (!state.locked) return;
  const current = state.locked[agent];
  if (current && current.toLowerCase() === email.toLowerCase()) {
    delete state.locked[agent];
  }
}

const probes = new Map<string, { fingerprint: string; installed: boolean }>();

export function resetSelectorInstalledCache(file?: string): void {
  if (file === undefined) probes.clear();
  else probes.delete(path.resolve(file));
}

export function selectorInstalled(file: string) {
  const abs = path.resolve(file);
  const st = fs.statSync(abs, { throwIfNoEntry: false });
  const fingerprint = st ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
  const cached = probes.get(abs);
  if (cached && cached.fingerprint === fingerprint) return cached.installed;
  let installed = false;
  try {
    if (st && st.isFile()) {
      installed = fs.readFileSync(abs, "utf8").split(/\r?\n/).includes("# Syn selector overrides v1");
    }
  } catch {
    /* An unavailable launcher is read-only in Syn. */
  }
  probes.set(abs, { fingerprint, installed });
  return installed;
}

export function canonicalAgent(agent: string) {
  return agent.replace(/^plugin:/, "").replace(/^agy$/, "antigravity");
}

export const poolScopeNote = "仅在 Syn 展示与自动续跑生效";
