import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export interface SealedGcmBox {
  nonceB64: string;
  tagB64: string;
  dataB64: string;
}

export interface GcmBoxInput {
  nonce?: string;
  iv?: string;
  tag: string;
  data?: string;
  ciphertext?: string;
  alg?: string;
}

/**
 * Canonical AES-256-GCM encryption primitive (L2).
 * Produces a 12-byte random nonce, 16-byte authentication tag, and ciphertext encoded as base64.
 * Callers preserve their existing on-disk JSON envelope field names (`nonce|iv`, `data|ciphertext`)
 * to guarantee 100% backward compatibility with existing persisted secrets.
 */
export function sealGcm(
  key: Buffer,
  plaintext: Buffer | string,
  aad?: Buffer | string,
  nonceBytes: 12 | 16 = 12,
): SealedGcmBox {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error("AES-256-GCM requires a 32-byte key");
  }
  const nonce = randomBytes(nonceBytes);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  if (aad !== undefined) {
    cipher.setAAD(typeof aad === "string" ? Buffer.from(aad) : aad);
  }
  const input = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext;
  const encrypted = Buffer.concat([cipher.update(input), cipher.final()]);
  return {
    nonceB64: nonce.toString("base64"),
    tagB64: cipher.getAuthTag().toString("base64"),
    dataB64: encrypted.toString("base64"),
  };
}

/**
 * Canonical AES-256-GCM decryption primitive (L2).
 * Accepts both `{ nonce, tag, data }` and `{ iv, tag, ciphertext }` envelopes (with optional `alg`),
 * supporting both 12-byte standard GCM nonces and 16-byte external CLI keyfile-v2 nonces.
 */
export function unsealGcm(
  key: Buffer,
  box: GcmBoxInput,
  aad?: Buffer | string,
  expectedNonceBytes: 12 | 16 = 12,
): Buffer {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error("AES-256-GCM requires a 32-byte key");
  }
  if (box.alg !== undefined && box.alg !== "aes-256-gcm") {
    throw new Error(`Unsupported cipher algorithm: ${box.alg}`);
  }
  const nonceB64 = box.nonce ?? box.iv;
  const dataB64 = box.data ?? box.ciphertext;
  if (typeof nonceB64 !== "string" || typeof box.tag !== "string" || typeof dataB64 !== "string") {
    throw new Error("Invalid GCM ciphertext envelope");
  }
  const nonce = Buffer.from(nonceB64, "base64");
  const tag = Buffer.from(box.tag, "base64");
  const data = Buffer.from(dataB64, "base64");
  if (nonce.length !== expectedNonceBytes || tag.length !== 16) {
    throw new Error("Invalid GCM nonce or auth tag length");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
  if (aad !== undefined) {
    decipher.setAAD(typeof aad === "string" ? Buffer.from(aad) : aad);
  }
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}
