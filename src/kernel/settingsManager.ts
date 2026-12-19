import { SafeSettingsPatch } from "../shared/protocol";
import { withModuleFileLock } from "./moduleHost";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { isSensitiveKey, redactSecrets, redactValue } from "../shared/redaction";
import { RedlineBlockedError } from "../infra/gateway/redlineGate";
import { createModuleStorage } from "../infra/gateway/moduleStorage";
import { defaultGovernanceDataDir } from "./gavelGate";

const throttleSettings = z
  .strictObject({
    minIntervalMs: z
      .int()
      .nonnegative()
      .transform((ms) => Math.max(15000, ms)),
    maxPerMinute: z
      .int()
      .positive()
      .transform((n) => Math.min(2, n)),
    maxPerHour: z
      .int()
      .positive()
      .transform((n) => Math.min(20, n)),
  })
  .partial();

export function clampClaudeThrottle(raw: unknown) {
  const parsed = throttleSettings.safeParse(raw);
  return { minIntervalMs: 15000, maxPerMinute: 2, maxPerHour: 20, ...(parsed.success ? parsed.data : {}) };
}
export const SafeSettingsSchema = SafeSettingsPatch;
const document = z.record(z.string(), z.json());
const MAX_SNAPSHOT_FILES = 50;
const UUID_JSON_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;

function pruneOldSnapshots(dir: string, keep = MAX_SNAPSHOT_FILES) {
  try {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && UUID_JSON_RE.test(e.name))
      .map((e) => {
        const full = path.join(dir, e.name);
        return { full, mtimeMs: fs.lstatSync(full, { throwIfNoEntry: false })?.mtimeMs ?? 0 };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(keep)) {
      fs.rmSync(stale.full, { force: true });
    }
  } catch (err) {
    console.warn("清理设置历史快照失败:", err);
  }
}
function view(data: unknown) {
  // Legacy settings can repeat a credential in an otherwise public field.
  const known = new Set<string>();
  function collect(value: unknown, protectedField = false) {
    if (protectedField && typeof value === "string" && value.length) known.add(value);
    if (value && typeof value === "object")
      for (const [key, item] of Object.entries(value)) collect(item, protectedField || isSensitiveKey(key));
  }
  collect(data);
  const values = [...known].sort((a, b) => b.length - a.length);
  function cleanString(text: string) {
    for (const secret of values) text = text.replaceAll(secret, "[REDACTED]");
    return redactSecrets(text);
  }
  function clean(value: unknown): unknown {
    if (typeof value === "string") return cleanString(value);
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => !isSensitiveKey(key))
          .map(([key, item]) => [cleanString(key), clean(item)]),
      );
    return value;
  }
  return document.parse(redactValue(clean(data)));
}
const hash = (raw: string | null) =>
  createHash("sha256")
    .update(raw ?? "")
    .digest("hex");
const keysHash = (data: Record<string, unknown>, keys: readonly string[]) => {
  const subset = Object.fromEntries(
    [...keys]
      .sort()
      .filter((k) => Object.hasOwn(data, k))
      .map((k) => [k, data[k]]),
  );
  return hash(JSON.stringify(subset));
};
const fault = (statusCode: number, message: string) => Object.assign(Error(message), { statusCode });
function checkPath(dir: string) {
  let resolved = path.resolve(dir);
  const check = (target: string) => {
    if (/(?:^|[/\\])\.(?:ssh|aws|gnupg)(?:[/\\]|$)/i.test(target))
      throw new RedlineBlockedError("credential");
  };
  check(resolved);
  const suffix: string[] = [];
  while (!fs.lstatSync(resolved, { throwIfNoEntry: false })) {
    suffix.unshift(path.basename(resolved));
    resolved = path.dirname(resolved);
  }
  check(path.join(fs.realpathSync(resolved), ...suffix));
}
function hasUnknownNestedKeys(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const obj = input as Record<string, unknown>;
  for (const key of ["notifications", "lennyAutoResume", "claudeThrottle", "synHubCodeMode"] as const) {
    const nested = obj[key];
    if (nested === undefined || !nested || typeof nested !== "object" || Array.isArray(nested)) continue;
    const sub = SafeSettingsPatch.shape[key];
    const unwrapped = "unwrap" in sub && typeof sub.unwrap === "function" ? sub.unwrap() : sub;
    const shape = (unwrapped as { shape?: Record<string, unknown> }).shape;
    if (shape && Object.keys(nested).some((k) => !Object.hasOwn(shape, k))) return true;
  }
  return false;
}
export class SettingsManager {
  private storage;
  private file;
  private readCache?: { stamp: string; value: Record<string, unknown> };
  constructor(dataDir = defaultGovernanceDataDir()) {
    this.storage = createModuleStorage(dataDir, "settings");
    this.file = path.resolve(dataDir, "settings.json");
  }
  private fileStamp(): string {
    try {
      const st = fs.lstatSync(this.file, { throwIfNoEntry: false });
      return st?.isFile() ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
    } catch {
      return "missing";
    }
  }
  private raw() {
    let fd: number;
    try {
      fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      return fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  }
  readClaudeThrottle() {
    try {
      return clampClaudeThrottle(this.read().claudeThrottle);
    } catch (error) {
      // Invalid legacy JSON must not prevent the queue from starting with its official limits.
      if (error instanceof SyntaxError || error instanceof z.ZodError) return clampClaudeThrottle(undefined);
      throw error;
    }
  }
  read() {
    const stamp = this.fileStamp();
    if (this.readCache && this.readCache.stamp === stamp) {
      return this.readCache.value;
    }
    const parsed = view(JSON.parse(this.raw() ?? "{}"));
    this.readCache = { stamp: this.fileStamp(), value: parsed };
    return parsed;
  }
  private write(raw: string) {
    this.readCache = undefined;
    const tmp = this.file + "." + randomUUID();
    try {
      fs.writeFileSync(tmp, raw, { flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  update(input: unknown) {
    if (hasUnknownNestedKeys(input)) throw fault(400, "Invalid settings patch");
    const parsed = SafeSettingsSchema.safeParse(input);
    if (!parsed.success) throw fault(400, "Invalid settings patch");
    const patch = parsed.data;
    if (patch.claudeThrottle !== undefined) {
      patch.claudeThrottle = clampClaudeThrottle(patch.claudeThrottle);
    }
    if (JSON.stringify(patch) !== JSON.stringify(view(patch))) throw fault(400, "Sensitive settings value");
    if (patch.kbDir) checkPath(patch.kbDir);
    return withModuleFileLock(this.storage, "settings.json", () => {
      const raw = this.raw(),
        data = document.parse(JSON.parse(raw ?? "{}")),
        before = view(data);
      const previous: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(patch)) {
        if (Object.hasOwn(data, k)) {
          if (JSON.stringify(before[k]) !== JSON.stringify(data[k]))
            throw fault(400, "Protected settings value");
          previous[k] = data[k];
        }
        data[k] = v && typeof v === "object" ? { ...(typeof data[k] === "object" ? data[k] : {}), ...v } : v;
      }
      const after = view(data);
      if (Object.keys(patch).some((k) => JSON.stringify(after[k]) !== JSON.stringify(data[k])))
        throw fault(400, "Protected settings value");
      const snapshotId = randomUUID(),
        keys = Object.keys(patch),
        next = JSON.stringify(data, null, 2) + "\n";
      this.storage.writeJson(snapshotId + ".json", {
        previous,
        keys,
        missing: raw === null,
        afterHash: hash(next),
        afterKeysHash: keysHash(data, keys),
      });
      pruneOldSnapshots(this.storage.dir);
      this.write(next);
      return { before, after, snapshotId };
    });
  }
  updateOpsSection(
    buildNextOps: (currentOps: Record<string, unknown>) => Record<string, unknown>,
    afterSettingsWrite?: () => void,
  ): { snapshotId: string } {
    return withModuleFileLock(this.storage, "settings.json", () => {
      const raw = this.raw(),
        data = document.parse(JSON.parse(raw ?? "{}"));
      const currentOps =
        data.ops && typeof data.ops === "object" && !Array.isArray(data.ops)
          ? (data.ops as Record<string, unknown>)
          : {};
      const nextOps = buildNextOps(currentOps);
      const previous: Record<string, unknown> = Object.hasOwn(data, "ops") ? { ops: data.ops } : {};
      const nextData = { ...data, ops: nextOps };
      const snapshotId = randomUUID();
      const nextRaw = JSON.stringify(nextData, null, 2) + "\n";
      this.storage.writeJson(snapshotId + ".json", {
        previous,
        keys: ["ops"],
        missing: raw === null,
        afterHash: hash(nextRaw),
        afterKeysHash: keysHash(nextData, ["ops"]),
      });
      pruneOldSnapshots(this.storage.dir);
      this.write(nextRaw);
      try {
        afterSettingsWrite?.();
      } catch (error) {
        if (raw === null) fs.rmSync(this.file, { force: true });
        else this.write(raw);
        fs.rmSync(this.storage.resolve(snapshotId + ".json"), { force: true });
        throw error;
      }
      return { snapshotId };
    });
  }
  restore(rawSnapshot: unknown) {
    const id = z
      .uuid()
      .parse(
        typeof rawSnapshot === "string"
          ? rawSnapshot
          : z.object({ snapshotId: z.uuid() }).parse(rawSnapshot).snapshotId,
      );
    return withModuleFileLock(this.storage, "settings.json", () => {
      const s = this.storage.readJson(
        id + ".json",
        z.object({
          previous: document,
          keys: z.array(z.union([SafeSettingsSchema.keyof(), z.literal("ops")])),
          missing: z.boolean(),
          afterHash: z.string(),
          afterKeysHash: z.string().optional(),
        }),
      );
      if (!s) throw fault(404, "Unknown snapshot");
      const raw = this.raw();
      if (raw === null) throw fault(409, "Settings changed since snapshot");
      const data = document.parse(JSON.parse(raw ?? "{}"));
      const conflict = s.afterKeysHash
        ? keysHash(data, s.keys) !== s.afterKeysHash
        : hash(raw) !== s.afterHash;
      if (conflict) throw fault(409, "Settings changed since snapshot");
      if (typeof s.previous.kbDir === "string") checkPath(s.previous.kbDir);
      for (const key of s.keys) {
        if (Object.hasOwn(s.previous, key)) data[key] = s.previous[key];
        else delete data[key];
      }
      if (s.missing && Object.keys(data).length === 0) {
        this.readCache = undefined;
        fs.unlinkSync(this.file);
      } else {
        this.write(JSON.stringify(data, null, 2) + "\n");
      }
      return view(data);
    });
  }
}
