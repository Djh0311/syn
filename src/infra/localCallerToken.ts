import fs from "node:fs";
import path from "node:path";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { unsealGcm } from "./secretBox";

const callerSchema = z.enum(["desktop", "cli", "mcp", "bot", "remote", "feishu", "legacy"]);
const localCallers = ["desktop", "cli", "mcp"] as const;
export type LocalCaller = (typeof localCallers)[number];

const recordSchema = z.strictObject({
  id: z.string(),
  caller: callerSchema,
  label: z.string(),
  prefix: z.string(),
  salt: z.string().regex(/^[a-f0-9]{32}$/),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string(),
  revokedAt: z.string().optional(),
  lastUsedAt: z.string().optional(),
});
type StoredRecord = z.infer<typeof recordSchema>;

const envelope = z.strictObject({
  alg: z.literal("aes-256-gcm"),
  iv: z.string(),
  tag: z.string(),
  ciphertext: z.string(),
});
const storeSchema = z.strictObject({
  version: z.literal(2),
  tokens: z.array(recordSchema),
  localSealed: z.partialRecord(z.enum(localCallers), envelope),
});
type Store = z.infer<typeof storeSchema>;
const diskSchema = storeSchema.extend({ tokens: z.array(z.unknown()) });
const legacySchema = z.object({
  activeTokens: z.array(z.string()),
  revokedTokens: z.array(z.string()).default([]),
});

function digest(raw: string, salt: string) {
  return createHmac("sha256", Buffer.from(salt, "hex")).update(raw).digest();
}

function matches(record: StoredRecord, raw: string) {
  return timingSafeEqual(digest(raw, record.salt), Buffer.from(record.hash, "hex"));
}

function decodeStore(data: unknown) {
  const disk = diskSchema.parse(data);
  const state: Store = { ...disk, tokens: [] };
  const restricted: unknown[] = [];
  for (const row of disk.tokens) {
    const parsed = recordSchema.safeParse(row);
    if (parsed.success) state.tokens.push(parsed.data);
    else restricted.push(row);
  }
  return { state, restricted };
}

function restrictedMatch(rows: unknown[], raw: string) {
  return rows.some((row) => {
    if (!row || typeof row !== "object") return false;
    const salt = Reflect.get(row, "salt");
    const hash = Reflect.get(row, "hash");
    return (
      typeof salt === "string" &&
      /^[0-9a-f]{32}$/.test(salt) &&
      typeof hash === "string" &&
      /^[0-9a-f]{64}$/.test(hash) &&
      timingSafeEqual(digest(raw, salt), Buffer.from(hash, "hex"))
    );
  });
}

function sealKey(dir: string, machineId: string) {
  const bytes = fs.readFileSync(path.join(dir, "auth.seal"));
  if (bytes.length !== 32) throw Error("Invalid local sealing key");
  return createHmac("sha256", bytes).update(machineId).digest();
}

/** Reads the locally sealed caller token directly from dataDir without importing L3 kernel modules. */
export function readLocalCallerToken(dataDir: string, caller: LocalCaller): string | null {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dataDir, "auth.json"), "utf8"));
    if (data.version === undefined || data.version === 1) {
      const old = legacySchema.parse(data);
      return old.activeTokens.find((raw) => !old.revokedTokens.includes(raw)) ?? null;
    }
    const { state, restricted } = decodeStore(data);
    const box = state.localSealed[caller];
    if (!box) return null;
    const { machineId } = JSON.parse(fs.readFileSync(path.join(dataDir, "machine.json"), "utf8"));
    const raw = unsealGcm(sealKey(dataDir, machineId), box, caller).toString("utf8");
    return !restrictedMatch(restricted, raw) && state.tokens.some((r) => !r.revokedAt && matches(r, raw))
      ? raw
      : null;
  } catch {
    return null;
  }
}
