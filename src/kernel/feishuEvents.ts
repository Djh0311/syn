import { httpError } from "./db";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { z } from "zod";
import { createModuleStorage } from "../infra/gateway/moduleStorage";
import { isReadOnlyMachine, loadRuntimeSettings } from "./config";
import { withModuleFileLock } from "./moduleHost";
import { NotificationOutbox, type NotificationEntry } from "./notificationOutbox";
import {
  cleanFeishuText,
  hasUnifiedFeishuSecret,
  isFeishuQuietHours,
  readUnifiedFeishuSecret,
  sendFeishuText,
  validateFeishuUrl,
  writeUnifiedFeishuSecret,
} from "./ops/feishuAlert";

export { isFeishuQuietHours };

export const defaultFeishuEvents = { complete: true, error: true, scheduleComplete: false, scheduleError: true, approval: true, gavel: true, jobDead: true };
const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const policy = z.object({
  enabled: z.boolean(), events: z.object(Object.fromEntries(Object.keys(defaultFeishuEvents).map(k => [k, z.boolean()])) as Record<keyof typeof defaultFeishuEvents, z.ZodBoolean>),
  quietHours: z.object({ enabled: z.boolean(), start: time, end: time }), cooldownSec: z.number().int().min(0).max(86400),
});
const defaults = { enabled: false, events: defaultFeishuEvents, quietHours: { enabled: false, start: "23:00", end: "08:00" }, cooldownSec: 60 };
const FEISHU_CONFIG_FILE = "feishu-config.json";
const FEISHU_COOLDOWNS_FILE = "feishu-cooldowns.json";
const FEISHU_RETRIES_FILE = "feishu-retries.json";
const MAX_FEISHU_DELIVERY_ATTEMPTS = 3;

export function isFeishuGloballyEnabled(dataDir: string): boolean {
  const storage = createModuleStorage(dataDir, "notifications");
  if (fs.existsSync(storage.resolve(FEISHU_CONFIG_FILE))) {
    const cfg = withModuleFileLock(storage, FEISHU_CONFIG_FILE, () => {
      try {
        return storage.readJson(FEISHU_CONFIG_FILE, policy.partial());
      } catch {
        return undefined;
      }
    });
    return cfg?.enabled === true;
  }
  // Legacy ops-only setups may have enabled Feishu in settings.ops before feishu-config.json existed;
  // missing both defaults strictly to disabled (false).
  try {
    return loadRuntimeSettings(dataDir).ops?.feishuEnabled === true;
  } catch {
    return false;
  }
}

export function syncFeishuEnabledConfig(dataDir: string, enabled: boolean): void {
  if (isReadOnlyMachine(dataDir)) return;
  const storage = createModuleStorage(dataDir, "notifications");
  withModuleFileLock(storage, FEISHU_CONFIG_FILE, () => {
    let existing: Partial<z.infer<typeof policy>> | undefined;
    try {
      existing = storage.readJson(FEISHU_CONFIG_FILE, policy.partial());
    } catch {
      existing = undefined;
    }
    const merged = policy.parse({ ...structuredClone(defaults), ...existing, enabled });
    storage.writeJson(FEISHU_CONFIG_FILE, merged);
  });
}

export function readSealedFeishuWebhook(dataDir: string): { webhookUrl: string; signingSecret?: string } | undefined {
  if (!isFeishuGloballyEnabled(dataDir)) return undefined;
  return readUnifiedFeishuSecret(dataDir);
}

export class FeishuEvents {
  private storage;
  private running?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  constructor(private dataDir: string, readonly outbox = new NotificationOutbox(dataDir), private transport?: typeof fetch, private now = () => new Date()) {
    this.storage = createModuleStorage(dataDir, "notifications");
  }
  private secret(throwOnCorrupt = false) {
    return readUnifiedFeishuSecret(this.dataDir, throwOnCorrupt ? { throwOnCorrupt: true } : undefined);
  }
  private readConfigUnlocked() {
    const configPath = this.storage.resolve(FEISHU_CONFIG_FILE);
    if (!fs.existsSync(configPath)) {
      const legacyEnabled = (() => {
        try {
          return loadRuntimeSettings(this.dataDir).ops?.feishuEnabled === true;
        } catch {
          return false;
        }
      })();
      return { ...structuredClone(defaults), enabled: legacyEnabled };
    }
    return this.storage.readJson(FEISHU_CONFIG_FILE, policy) ?? structuredClone(defaults);
  }
  private config() {
    if (!fs.existsSync(this.storage.resolve(FEISHU_CONFIG_FILE))) {
      return this.readConfigUnlocked();
    }
    return withModuleFileLock(this.storage, FEISHU_CONFIG_FILE, () => this.readConfigUnlocked());
  }
  hasConfig() {
    return hasUnifiedFeishuSecret(this.dataDir) || fs.existsSync(this.storage.resolve(FEISHU_CONFIG_FILE));
  }
  get() {
    const secret = this.secret();
    const hasSecret = !!secret;
    return {
      ...this.config(),
      configured: hasSecret,
      hasSigningSecret: Boolean(secret?.signingSecret),
      ...(hasSecret ? { maskedUrl: "https://open.…/[REDACTED]" } : {}),
    };
  }
  update(input: unknown) {
    const patch = policy.partial().extend({
      webhookUrl: z.string().optional(),
      signingSecret: z.string().nullable().optional(),
    }).parse(input);
    const { webhookUrl, signingSecret, ...settings } = patch;
    if (webhookUrl !== undefined || signingSecret !== undefined) {
      const old = this.secret();
      const clearingSigningSecret =
        signingSecret === null || (typeof signingSecret === "string" && signingSecret.trim() === "");
      if (webhookUrl !== undefined || old?.webhookUrl || !clearingSigningSecret) {
        const url = webhookUrl ?? old?.webhookUrl ?? "";
        validateFeishuUrl(url);
        const nextSigningSecret =
          signingSecret === undefined
            ? old?.signingSecret
            : clearingSigningSecret
              ? undefined
              : signingSecret;
        writeUnifiedFeishuSecret(this.dataDir, {
          webhookUrl: url,
          ...(nextSigningSecret ? { signingSecret: nextSigningSecret } : {}),
        });
      }
    }
    return withModuleFileLock(this.storage, FEISHU_CONFIG_FILE, () => {
      const current = this.readConfigUnlocked();
      const merged = policy.parse({ ...current, ...settings });
      const latestSecret = this.secret();
      const hasSecret = !!latestSecret;
      if (merged.enabled && !hasSecret) throw httpError(400, "请先填写飞书 Webhook");
      this.storage.writeJson(FEISHU_CONFIG_FILE, merged);
      return {
        ...merged,
        configured: hasSecret,
        hasSigningSecret: Boolean(latestSecret?.signingSecret),
        ...(hasSecret ? { maskedUrl: "https://open.…/[REDACTED]" } : {}),
      };
    });
  }
  enqueue(type: keyof typeof defaultFeishuEvents, title: string, body: string, identity: string, threadId?: string) {
    const secret = this.secret(true);
    const clean = (s: string) => cleanFeishuText(s, secret?.webhookUrl, secret?.signingSecret);
    return this.outbox.append({ eventType: type, source: "feishu", title: clean(title), body: clean(body).slice(0, 120), level: "info", threadId,
      dedupeKey: "feishu:" + createHash("sha256").update(type + ":" + identity).digest("hex") });
  }
  async test() {
    const secret = this.secret(true);
    if (!secret) throw httpError(409, "请先配置飞书 Webhook");
    await sendFeishuText({ ...secret, text: "Syn 飞书单向事件通知测试", fetch: this.transport });
    return { ok: true };
  }
  start() { if (!this.timer) { this.timer = setInterval(() => { void this.tick().catch(() => {}); }, 5000); this.timer.unref(); void this.tick().catch(() => {}); } }
  async stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; await this.running; }
  tick() {
    if (!this.running) this.running = this.consume().finally(() => { this.running = undefined; });
    return this.running;
  }
  private readCooldowns(ms: number, cooldownSec: number): Record<string, number> {
    if (!fs.existsSync(this.storage.resolve(FEISHU_COOLDOWNS_FILE))) return {};
    return withModuleFileLock(this.storage, FEISHU_COOLDOWNS_FILE, () => {
      const recent = this.storage.readJson(FEISHU_COOLDOWNS_FILE, z.record(z.string(), z.number())) ?? {};
      for (const k of Object.keys(recent)) {
        if (ms - recent[k] >= cooldownSec * 1000) delete recent[k];
      }
      return recent;
    });
  }
  private writeCooldown(cooldownKey: string, ms: number, cooldownSec: number): Record<string, number> {
    return withModuleFileLock(this.storage, FEISHU_COOLDOWNS_FILE, () => {
      const recent = this.storage.readJson(FEISHU_COOLDOWNS_FILE, z.record(z.string(), z.number())) ?? {};
      for (const k of Object.keys(recent)) {
        if (ms - recent[k] >= cooldownSec * 1000) delete recent[k];
      }
      recent[cooldownKey] = ms;
      this.storage.writeJson(FEISHU_COOLDOWNS_FILE, recent);
      return recent;
    });
  }
  private recordFailureAttempt(cursorValue: number): number {
    return withModuleFileLock(this.storage, FEISHU_RETRIES_FILE, () => {
      const retries = this.storage.readJson(FEISHU_RETRIES_FILE, z.record(z.string(), z.number())) ?? {};
      const key = String(cursorValue);
      const nextCount = (retries[key] ?? 0) + 1;
      if (nextCount >= MAX_FEISHU_DELIVERY_ATTEMPTS) {
        delete retries[key];
      } else {
        retries[key] = nextCount;
      }
      this.storage.writeJson(FEISHU_RETRIES_FILE, retries);
      return nextCount;
    });
  }
  private clearFailureAttempt(cursorValue: number): void {
    if (!fs.existsSync(this.storage.resolve(FEISHU_RETRIES_FILE))) return;
    withModuleFileLock(this.storage, FEISHU_RETRIES_FILE, () => {
      const retries = this.storage.readJson(FEISHU_RETRIES_FILE, z.record(z.string(), z.number())) ?? {};
      const key = String(cursorValue);
      if (key in retries) {
        delete retries[key];
        this.storage.writeJson(FEISHU_RETRIES_FILE, retries);
      }
    });
  }
  private async consume() {
    if (isReadOnlyMachine(this.dataDir)) return;
    if (!this.hasConfig() && !fs.existsSync(this.storage.resolve("outbox.json"))) return;
    const config = this.config(), now = this.now(), ms = now.valueOf();
    const minutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
    const minute = now.getHours() * 60 + now.getMinutes(), start = minutes(config.quietHours.start), end = minutes(config.quietHours.end);
    const quiet = config.quietHours.enabled && (start === end || (start < end ? minute >= start && minute < end : minute >= start || minute < end));
    let recent = this.readCooldowns(ms, config.cooldownSec);

    for (;;) {
      const batch = this.outbox.replay({ consumerId: "feishu", limit: 100 });
      if (!batch.entries.length) break;
      for (const entry of batch.entries) {
        const kind = entry.eventType as keyof typeof defaultFeishuEvents;
        const thread = entry.threadId ? createHash("sha256").update(entry.threadId).digest("hex") : undefined;
        const wantsDelivery = entry.source === "feishu" && config.enabled && Boolean(config.events[kind]);
        if (wantsDelivery) {
          // Quiet hours: preserve outbox cursor so overnight alerts are delivered once quiet hours end.
          if (quiet) return;
          const cooldownKey = thread ? `${thread}:${kind}` : undefined;
          const isHighPriorityError = kind === "error" || kind === "scheduleError";
          const cooldownWindowMs = config.cooldownSec * 1000;
          const isRecent = (k: string) => recent[k] !== undefined && ms - recent[k] < cooldownWindowMs;
          // High-priority error notifications must never be swallowed by earlier complete/approval cooldowns.
          const inCooldown = Boolean(
            thread &&
              cooldownKey &&
              (isRecent(cooldownKey) ||
                (!isHighPriorityError && (isRecent(`${thread}:error`) || isRecent(`${thread}:scheduleError`)))),
          );
          if (!inCooldown) {
            const secret = this.secret();
            if (!secret) return;
            try {
              await sendFeishuText({ ...secret, text: this.text(entry, secret), fetch: this.transport, now });
            } catch {
              const attempts = this.recordFailureAttempt(entry.cursor);
              if (attempts < MAX_FEISHU_DELIVERY_ATTEMPTS) {
                return;
              }
              // Poisoned entry exceeded retry budget: dead-letter skip to prevent permanent head-of-line deadlock.
              console.warn(`飞书消息投递失败达到上限 (${MAX_FEISHU_DELIVERY_ATTEMPTS}次)，跳过阻塞条目 cursor=${entry.cursor}`);
              this.outbox.ack("feishu", entry.cursor);
              continue;
            }
            this.clearFailureAttempt(entry.cursor);
            if (cooldownKey) recent = this.writeCooldown(cooldownKey, ms, config.cooldownSec);
          }
        }
        this.outbox.ack("feishu", entry.cursor);
      }
      if (!batch.hasMore) break;
    }
  }
  private text(entry: NotificationEntry, secret: { webhookUrl: string; signingSecret?: string }) {
    const clean = (s: string) => cleanFeishuText(s, secret.webhookUrl, secret.signingSecret).slice(0, 120);
    return clean(entry.title) + (entry.eventType === "gavel" ? "（10 分钟内有效）" : "") + "\n" + clean(entry.body);
  }
}
